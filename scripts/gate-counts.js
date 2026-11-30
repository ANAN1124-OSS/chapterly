'use strict';
// A2-GATE-02（2026-11-26 审计）：文档计数锚（单测 / E2E）的机器真值来源。
//
// 问题：README / 验收清单里的「单测 N 项 / E2E N 项」被定义成机器实测锚点，但默认
// `version-sync --check` 只核对两处文档互相对得上 —— 三个真实调用点都没传 --unit / --e2e，
// 于是头条数字可以长期失真而门禁全绿。
//
// 做法：每个会产出「实测条数」的门禁命令跑完把数字落到**临时目录**里的一个 JSON：
//   · npm test     → node scripts/run-tests.js 落 unit；
//   · npm run e2e  → scripts/run-e2e.js 落 e2e。
// `version-sync --check` 默认读这两个文件并与文档比对（文件不存在时跳过：CI 没有本地
// 跑数记录，不能因此误红）。文件按仓库根路径分键，同一台机器上的多个检出互不污染。
// 临时目录不可写时所有函数静默返回 null —— 只影响自动核对，绝不影响门禁本身。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
// 同一台机器可能有多个检出：按仓库根的归一化路径分键，计数不会互相盖掉。
const KEY = crypto
  .createHash('sha1')
  .update(path.resolve(ROOT).toLowerCase())
  .digest('hex')
  .slice(0, 12);

function fileFor(kind) {
  const safe = String(kind || '').replace(/[^a-z0-9_-]/gi, '');
  return path.join(os.tmpdir(), `chapterly-gate-counts-${KEY}-${safe}.json`);
}

// A3-GATE-02（2026-11-30 第三轮审计）：记录必须带 provenance，否则「部分运行 / 陈旧记录」会被
// 当成本次全量实测。字段：full（是否默认全量 glob 跑出来的）、at（时间）、commit（HEAD）。
// 部分运行的计数写到独立的 *-partial 文件，**不覆盖**全量锚 —— 门禁核对永远只看全量记录。
function gitHead() {
  try {
    // 懒加载：正常读记录不需要起子进程。
    const { execFileSync } = require('node:child_process');
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    });
    const head = String(out || '').trim();
    return head || null;
  } catch {
    return null; // 不在 git 仓库 / 没有 git：只是少了 provenance，不阻塞记录
  }
}

// 记录一次实测值。meta: { full?: boolean, at?: ISO, commit?: string }。
// full === false 的记录写 *-partial 文件（只留诊断痕迹，不覆盖全量锚）。
// 返回写入的数字；形状不合法 / 写盘失败返回 null（不抛错）。
function record(kind, value, meta) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number) || number < 0) return null;
  const options = meta || {};
  const full = options.full !== false;
  const at = typeof options.at === 'string' && options.at ? options.at : new Date().toISOString();
  const commit = Object.prototype.hasOwnProperty.call(options, 'commit') ? options.commit || null : gitHead();
  const target = fileFor(full ? kind : `${kind}-partial`);
  try {
    fs.writeFileSync(target, `${JSON.stringify({ kind: String(kind), value: number, at, full, commit })}\n`);
    return number;
  } catch {
    return null;
  }
}

// 读回最近一次记录（含 provenance）；没有记录 / 坏 JSON 返回 null。
// 兼容 A3-GATE-02 之前写的旧格式（只有 kind/value/at）：没有 full 字段按全量处理 —— 旧记录无法
// 追溯来源，但新代码起部分运行永远不会再写进全量文件，旧记录会在下一次门禁跑完后被替换。
function readEntry(kind) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileFor(kind), 'utf8'));
    const value = Math.round(Number(raw && raw.value));
    if (!Number.isFinite(value) || value < 0) return null;
    return {
      kind: String((raw && raw.kind) || kind),
      value,
      at: raw && typeof raw.at === 'string' ? raw.at : null,
      full: !(raw && raw.full === false),
      commit: raw && typeof raw.commit === 'string' && raw.commit ? raw.commit : null
    };
  } catch {
    return null;
  }
}

// 读回最近一次「全量」实测值；没有记录 / 坏 JSON / 非全量记录返回 null（调用方据此跳过核对）。
function read(kind) {
  const entry = readEntry(kind);
  return entry && entry.full ? entry.value : null;
}

// 一次性读回两项实测值。**键名与 version-sync 的 COUNT_LABELS（unitCount / e2eCount）一致**：
// NF-01（2026-11-30 第三轮审计）前这里返回 { unit, e2e }，而消费端按 unitCount / e2eCount 取键，
// 恒为 undefined —— 记录文件里的实测计数从未真正参与校验。改键名而不是改消费端，是因为
// 「读取形状」是本模块的对外契约，消费端只认 COUNT_LABELS 一套键。
function readAll() {
  return { unitCount: read('unit'), e2eCount: read('e2e') };
}

// 一次性读回两项完整记录（provenance 一并交给 version-sync 判定）。
function readAllEntries() {
  return { unitCount: readEntry('unit'), e2eCount: readEntry('e2e') };
}

module.exports = { ROOT, fileFor, record, read, readEntry, readAll, readAllEntries, gitHead };
