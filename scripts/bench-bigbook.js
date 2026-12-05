#!/usr/bin/env node
'use strict';
// 大书性能基线（P3-2，2026-12-05，v2.2.5 起）
//
// 干什么：在**系统临时目录**里现造两本「边界书」，用主进程同一份 core 实现量真实墙钟：
//   1. 2 万章书（书目硬上限 20,000 章，500 字/章）——打开 / 书架扫描 / 全书查找 / 整本复制 / 整本替换；
//   2. 128MB 单章书（134,217,729 字节，刚过 128 MB 读取闸门）——载入拒绝耗时、整本查找跳过行为。
// 数字只用于「同一台机器、同一份脚本、改前改后」的对比；机器 / 杀软 / 盘不同不可横向比快慢。
//
// 为什么单独一个文件：`scripts/bench.js` 是真实 Electron 界面基准（打开书 / 切章 / 章节栏渲染），
// 整本替换 / 复制 / 查找的瓶颈在主进程读盘 + 存储层，不在渲染层；本脚本直接调 `core/storage.js` 的
// 同一批函数（`book:search` / `book:replace` / 复制内核），零 Electron、零界面开销，能量到冷读成本。
// 复制走 `ipc/export.js` 的真实 `book:copy` 频道（宿主只换成最小桩：剪贴板 / 配置 / 对话框），
// 拼装逻辑与生产逐字一致。
//
// 边界：只读产品代码、零第三方依赖；书库与配置全在 `os.tmpdir()` 下（`assertTempRoot` 闸门）；
// 成功跑完即回收，失败 / 超时留现场（与 run-e2e / bench.js 同一份 cleanupDecision）。
//
// 用法：
//   node scripts/bench-bigbook.js                                  # 默认：2 万章 × 500 字，读场景 3 次样本
//   node scripts/bench-bigbook.js --chapters=2000 --runs=2         # 冒烟
//   node scripts/bench-bigbook.js --out=shots/bigbook.json --keep  # 指定 JSON、保留临时书库
//   node scripts/bench-bigbook.js --help

const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const storage = require('../core/storage');
const chaptersLib = require('../core/chapters');
const schemaLib = require('../core/schema');
const exporter = require('../core/exporter');
const common = require('../core/common');
const ipcLimits = require('../core/ipc-limits');
const epubLib = require('../core/epub');
const docxLib = require('../core/docx');
const s2tLib = require('../core/s2t');
const atomic = require('../core/atomic');
const pathUtils = require('../core/path-utils');
const exportIpc = require('../ipc/export');
const { assertTempRoot, machineInfo, reportPath } = require('./spawn-app');
const bench = require('./bench');
const { tableLines } = require('./table');

const { clampInt } = common;
// 与 main.js 装配 ipc 时传的值同口径（CHAPTER_READ_CONCURRENCY / CHAPTER_BATCH_SIZE）。
const CHAPTER_READ_CONCURRENCY = 8;
const CHAPTER_BATCH_SIZE = 32;
// 128 MB 读取闸门的字节上限是 134,217,728；刚过 1 字节就应当被 stat 闸门拒绝（不读正文）。
const OVERSIZE_BYTES = 134217729;
const DEFAULTS = { chapters: 20000, chapterChars: 500, runs: 3, out: null, keep: false };

function intOption(raw, min, max, fallback) {
  if (raw == null || raw === '') return fallback;
  return clampInt(raw, fallback, [min, max]);
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  for (const raw of argv || []) {
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    const hit = /^--([a-z-]+)(?:=(.*))?$/.exec(String(raw));
    if (!hit) continue;
    const key = hit[1];
    const value = hit[2];
    if (key === 'chapters') opts.chapters = intOption(value, 100, 20000, DEFAULTS.chapters);
    else if (key === 'chapter-chars') opts.chapterChars = intOption(value, 20, 5000, DEFAULTS.chapterChars);
    else if (key === 'runs') opts.runs = intOption(value, 1, 10, DEFAULTS.runs);
    else if (key === 'out') opts.out = value ? String(value) : null;
    else if (key === 'keep') opts.keep = true;
  }
  return opts;
}

function usageText() {
  return [
    '章回 · 大书性能基线（P3-2，只读）',
    '',
    '用法：node scripts/bench-bigbook.js [选项]',
    '',
    '  --chapters=N      2 万章书章数（默认 20000，100–20000）',
    '  --chapter-chars=N 每章字数（默认 500，20–5000）',
    '  --runs=N          读场景样本数（默认 3，1–10；写场景固定 1 次）',
    '  --out=路径        结果 JSON 落点（默认 shots/bench-bigbook-<时间>.json）',
    '  --keep            跑完保留临时书库（默认成功即回收）',
    '  --help            打这份说明',
    '',
    '说明：书库全部建在系统临时目录，绝不碰真实书架；数字只用于同一台机器改前改后对比。'
  ].join('\n');
}

function roundMs(ms) {
  return Math.round(ms * 100) / 100;
}

function rssMb() {
  return Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
}

function maxRssMb() {
  const usage = typeof process.resourceUsage === 'function' ? process.resourceUsage() : null;
  return usage ? Math.round((usage.maxRSS / 1024) * 10) / 10 : null;
}

async function measureOnce(name, note, action) {
  const before = rssMb();
  const startedAt = process.hrtime.bigint();
  let result;
  let error = null;
  try {
    result = await action();
  } catch (err) {
    error = err;
  }
  const ms = roundMs(Number(process.hrtime.bigint() - startedAt) / 1e6);
  return {
    name,
    note,
    ms,
    samples: [ms],
    summary: bench.summarize([ms]),
    rssBeforeMb: before,
    rssAfterMb: rssMb(),
    maxRssMb: maxRssMb(),
    errorCode: error && error.code ? String(error.code) : null,
    errorMessage: error && error.message ? String(error.message).slice(0, 300) : null,
    detail: result == null ? null : result,
    failed: Boolean(error) && !(error && error.expected)
  };
}

async function measureRepeated(name, note, runs, action) {
  const samples = [];
  let detail = null;
  let rssBeforeMb = rssMb();
  for (let i = 0; i < runs; i += 1) {
    const startedAt = process.hrtime.bigint();
    detail = await action(i);
    samples.push(roundMs(Number(process.hrtime.bigint() - startedAt) / 1e6));
  }
  return {
    name,
    note,
    ms: bench.summarize(samples).median,
    samples,
    summary: bench.summarize(samples),
    rssBeforeMb,
    rssAfterMb: rssMb(),
    maxRssMb: maxRssMb(),
    errorCode: null,
    errorMessage: null,
    detail,
    failed: false
  };
}

// ---------- 夹具 ----------

async function createBigBook(booksRoot, opts) {
  const title = `大书基线-${opts.chapters}章`;
  const chapters = Array.from({ length: opts.chapters }, (_, i) => ({
    name: `第${i + 1}章`,
    chars: opts.chapterChars,
    volumeId: null
  }));
  const built = await bench.writeFixtureBook(booksRoot, { title, volumes: [], chapters }, 1);
  return { ...built, title };
}

async function writeBigFile(filePath, bytes) {
  const chunk = Buffer.alloc(1024 * 1024, 0x61); // 'a'：纯 ASCII，走字节闸门而不是字符闸门
  const handle = await fsp.open(filePath, 'w');
  try {
    let left = bytes;
    while (left > 0) {
      const size = Math.min(left, chunk.length);
      await handle.write(chunk, 0, size);
      left -= size;
    }
  } finally {
    await handle.close();
  }
}

async function createOversizeBook(booksRoot) {
  const title = '超大章基线';
  const folder = chaptersLib.safeName(title);
  const bookPath = path.join(booksRoot, folder);
  await fsp.mkdir(bookPath, { recursive: true });
  const bigFile = chaptersLib.buildFileName(1, '超大章');
  const normalFile = chaptersLib.buildFileName(2, '正常章');
  await writeBigFile(path.join(bookPath, bigFile), OVERSIZE_BYTES);
  const normalText = '这一章是正常大小的正文，用来验证整本查找只跳过超限章、其余照常。命中词出现在这里。\n';
  await fsp.writeFile(path.join(bookPath, normalFile), normalText, 'utf8');
  const createdAt = new Date(Date.UTC(2026, 0, 1)).toISOString();
  const meta = {
    version: 1,
    schemaVersion: schemaLib.CURRENT_SCHEMA_VERSION,
    id: 'b_bench_oversize',
    title,
    titleTemplate: chaptersLib.TITLE_TEMPLATE,
    fileSeq: 2,
    volumes: [],
    chapters: [
      { id: 'ch_big', file: bigFile, name: '超大章', volumeId: null, chars: OVERSIZE_BYTES },
      { id: 'ch_normal', file: normalFile, name: '正常章', volumeId: null, chars: chaptersLib.countChars(normalText) }
    ],
    lastOpenChapterId: 'ch_big',
    createdAt,
    updatedAt: createdAt
  };
  await storage.writeBookMeta(bookPath, meta);
  return { path: bookPath, bigFile, normalFile, title };
}

// ---------- 复制：装配真实 ipc/export.js 的 book:copy（宿主换最小桩） ----------

function createCopyChannel() {
  const channels = new Map();
  const clipboard = { text: '', writes: 0 };
  const host = {
    handle: (name, fn) => { channels.set(name, fn); },
    handleBook: (name, fn) => { channels.set(name, fn); },
    storage: {
      StorageError: storage.StorageError,
      readBookMeta: (bookPath) => storage.readBookMeta(bookPath),
      loadChapterText: (bookPath, file) => storage.loadChapterText(bookPath, file),
      beginReadLease: (bookPath) => storage.beginReadLease(bookPath)
    },
    exporter,
    chaptersLib,
    epubLib,
    docxLib,
    s2tLib,
    ipcLimits,
    mapLimit: (items, limit, fn) => common.mapLimit(items, limit, fn),
    CHAPTER_READ_CONCURRENCY,
    CHAPTER_BATCH_SIZE,
    path,
    pathUtils,
    app: { getPath: () => path.join(os.tmpdir(), 'cw-documents') },
    fs: fsp,
    fsSync: fs,
    getConfig: async () => ({ exportConversion: '', lastExportDir: '', booksRoot: '' }),
    getClipboard: () => ({
      writeText: async (text) => {
        clipboard.text = text;
        clipboard.writes += 1;
      }
    }),
    showSaveDialog: async () => ({ canceled: true, filePath: undefined }),
    rememberExportDir: async () => {},
    atomicWriteFile: atomic.atomicWriteFile,
    atomicWriteFileStream: atomic.atomicWriteFileStream
  };
  exportIpc.register(host);
  const copy = channels.get('book:copy');
  if (typeof copy !== 'function') throw new Error('ipc/export.js 没有装配出 book:copy');
  return { copy, clipboard };
}

// ---------- 主流程 ----------

async function buildReport(opts, base) {
  const startedAt = new Date();
  const booksRoot = path.join(base, 'books');
  await fsp.mkdir(booksRoot, { recursive: true });
  const buildStartedAt = process.hrtime.bigint();
  const big = await createBigBook(booksRoot, opts);
  const oversize = await createOversizeBook(booksRoot);
  const buildMs = roundMs(Number(process.hrtime.bigint() - buildStartedAt) / 1e6);
  console.log(`[bigbook] 夹具就绪：${big.folder}（${opts.chapters} 章 × ${opts.chapterChars} 字）、` +
    `${oversize.title}（${OVERSIZE_BYTES} 字节），用时 ${buildMs} ms`);

  const bookPath = big.path;
  const scenarios = [];
  const meta = await storage.readBookMeta(bookPath);

  // 1) 打开 2 万章书：与 book:open 内层同一调用（skipStats:true + 清理孤儿 tmp + 全书 stat 缺失章）
  scenarios.push(await measureRepeated('打开 2 万章书（book:open 内核）', 'readBookMeta + 逐章 stat；字数用书目缓存', opts.runs, async () => {
    const opened = await storage.openBook(bookPath, { skipStats: true });
    return {
      chapters: opened.meta.chapters.length,
      missing: opened.missing.length,
      totalChars: opened.totalChars,
      statsPending: Boolean(opened.statsPending)
    };
  }));

  // 2) 书架扫描：2 万章书目 + 冲突副本扫描
  scenarios.push(await measureRepeated('书架扫描（books:list 内核）', 'listBooks：读 2 本书目 + 每本冲突副本扫描', opts.runs, async () => {
    const books = await storage.listBooks(booksRoot);
    return { books: books.length, chapterCount: books.map((item) => item.chapterCount) };
  }));

  // 3) 全书查找：冷读全部章节（查询只命中最后一章一次，避免结果体量干扰读盘成本）
  const searchQuery = `${big.title}-${opts.chapters}`;
  scenarios.push(await measureRepeated('全书查找 2 万章（book:search 内核）', `逐章读正文 + 字面量查找（查询命中 1 处）`, opts.runs, async () => {
    const found = await storage.searchBook(bookPath, { query: searchQuery });
    return { chapterCount: found.chapterCount, totalMatches: found.totalMatches, skippedTooLarge: found.skippedTooLarge };
  }));

  // 4) 整本复制：真实 book:copy 频道（逐块拼装，最终整串进剪贴板）
  const copier = createCopyChannel();
  scenarios.push(await measureOnce('整本复制 2 万章（book:copy 内核）', '逐批读正文 → copyBlock 拼块 → 最终整串交给剪贴板', async () => {
    copier.clipboard.text = '';
    const result = await copier.copy(bookPath, null, null);
    return {
      chapterCount: result.chapterCount,
      chars: result.chars,
      clipboardBytes: Buffer.byteLength(copier.clipboard.text, 'utf8'),
      clipboardWrites: copier.clipboard.writes
    };
  }));

  // 5) 整本替换（命中全部章：备份 + 重写；替换词 = 查找词，正文保持不变，便于后续场景继续量）
  scenarios.push(await measureOnce('整本替换 2 万章（命中全部章，备份 + 重写）', '逐章读 → _trash 备份 → 原子重写；统计 chaptersChanged / occurrences', async () => {
    let progressCalls = 0;
    const result = await storage.replaceInBook(bookPath, { query: '临时正文', replacement: '临时正文' }, () => {
      progressCalls += 1;
    });
    return { chaptersChanged: result.chaptersChanged, occurrences: result.occurrences, progressCalls };
  }));

  // 6) 整本替换（0 命中：只读扫描成本，不建备份目录）
  scenarios.push(await measureOnce('整本替换 2 万章（0 命中，只读扫描）', '逐章读 + 查找，无命中不写盘', async () => {
    const result = await storage.replaceInBook(bookPath, { query: '『整本替换基准绝不会命中的短语』', replacement: 'x' });
    return { chaptersChanged: result.chaptersChanged, occurrences: result.occurrences };
  }));

  // 7) 128MB 单章载入：stat 闸门应直接拒绝（不读正文）
  scenarios.push(await measureRepeated('载入 128MB 单章（chapter:load 内核）', 'readFileWithSizeGate：超过 128 MB 在 open → fstat 后拒绝，不读正文', opts.runs, async () => {
    try {
      await storage.loadChapterText(oversize.path, oversize.bigFile);
      return { rejected: false, code: null };
    } catch (err) {
      if (!err || err.code !== 'CHAPTER_TOO_LARGE') throw err;
      return { rejected: true, code: err.code, message: String(err.message || '').slice(0, 120) };
    }
  }));

  // 8) 128MB 章整本查找：跳过超限章、正常章照常命中
  scenarios.push(await measureRepeated('128MB 章整本查找（跳过超限章）', 'searchBook：超限章 stat 后跳过，正常章照常读', opts.runs, async () => {
    const found = await storage.searchBook(oversize.path, { query: '命中词' });
    return {
      chapterCount: found.chapterCount,
      totalMatches: found.totalMatches,
      skippedTooLarge: found.skippedTooLarge
    };
  }));

  const finishedAt = new Date();
  return {
    ok: true,
    tool: 'chapterly bench-bigbook (P3-2)',
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    machine: machineInfo(),
    options: opts,
    fixtures: {
      booksRoot,
      buildMs,
      bigBook: { path: bookPath, chapters: opts.chapters, chapterChars: opts.chapterChars, metaBytes: JSON.stringify(meta).length },
      oversizeBook: { path: oversize.path, chapterBytes: OVERSIZE_BYTES }
    },
    scenarios,
    processMaxRssMb: maxRssMb(),
    node: process.version
  };
}

function formatReport(report) {
  const rows = [['场景', '中位 ms', '样本 ms', 'RSS 前→后 MB', '备注']];
  for (const item of report.scenarios) {
    const samples = item.samples.map((n) => String(n)).join(' / ');
    rows.push([
      item.name,
      String(item.summary.median == null ? item.ms : item.summary.median),
      samples,
      `${item.rssBeforeMb}→${item.rssAfterMb}`,
      item.errorCode ? `错误 ${item.errorCode}` : ''
    ]);
  }
  const lines = tableLines(rows, ['left', 'right', 'right', 'right', 'left'], { separator: true });
  for (const item of report.scenarios) {
    if (item.note) lines.push(`  ${item.name}：${item.note}`);
    if (item.detail && Object.keys(item.detail).length) {
      lines.push(`    detail：${JSON.stringify(item.detail)}`);
    }
  }
  return lines;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usageText());
    return 0;
  }
  const base = assertTempRoot(await fsp.mkdtemp(path.join(os.tmpdir(), 'cw-bigbook-')));
  console.log(`[bigbook] 临时书库：${base}`);
  try {
    const report = await buildReport(opts, base);
    const outPath = reportPath('bench-bigbook', opts.out, new Date(report.finishedAt));
    await atomic.atomicWriteFile(outPath, JSON.stringify(report, null, 2), 'utf8', { ensureDir: true });
    console.log('');
    console.log(formatReport(report).join('\n'));
    console.log('');
    console.log(`结果 JSON：${outPath}`);
    const decision = require('./e2e-runner-logic').cleanupDecision({ ok: true });
    if (!opts.keep && decision.remove) {
      try {
        await fsp.rm(base, { recursive: true, force: true });
        console.log('临时书库已回收（成功跑完）。');
      } catch (err) {
        console.error(`[bigbook] 临时目录回收失败：${err.message}（路径 ${base}）`);
      }
    } else {
      console.log(`临时书库保留（${opts.keep ? '--keep' : decision.reason}，供排查）：${base}`);
    }
    return 0;
  } catch (err) {
    console.error(err && err.stack ? err.stack : err);
    console.error(`[bigbook] 失败，临时书库保留现场：${base}`);
    return 1;
  }
}

if (require.main === module) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err && err.stack ? err.stack : err);
      process.exit(1);
    });
}

module.exports = {
  DEFAULTS,
  OVERSIZE_BYTES,
  parseArgs,
  usageText,
  createCopyChannel,
  buildReport,
  formatReport,
  main
};
