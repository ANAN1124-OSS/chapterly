// P1-5（文档-实现一致性闸门）：README 的「行为描述」↔ 代码符号双向核对。
//
// 背景（第五轮修复夜班总结 §7.3 / A4-DOC-01/02/03）：README 除了一张「保证清单的代码锚点」表
// （26 条编号保证，由 scripts/version-sync.js --check 逐条核对文件 + 实现符号）之外，正文里还有
// 一批散落的行为描述——崩溃草稿的保留期 / 轮转 / keep（先留着）语义、查找书签上限、碎片文件序号
// 规则等。这些以前只靠人工 grep，出现过「文档写得比实现多」的漂移（DOC-01/02/03）。
//
// 本闸门的口径与 version-sync 锚点表一致，不发明第二套：
//   · 行为描述必须仍在 README 里（原文包含 claim 字符串）；
//   · 每条描述指定的锚点文件必须存在，且源码文本里确实有这个实现符号（substring，不是 AST）。
// 它防的是「删实现 / 改常量名 / 改函数名后旧名从源码里消失」这类漂移，**不是**语义级实现证明
// （审计残留 #R16 同一句话）；注释 / 字符串里出现也算命中。
//
// 为什么放在 tests/ 而不是再给 scripts/ 加一个入口：`npm test` 已经跑 tests/**/*.test.js，
// 新闸门天然进 CI；纯函数 + 变异负控保证「闸门本身真的会红」，不需要第二个 CLI。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').replace(/\r\n/g, '\n');

// 每条 = README 里的一段行为描述 + 它落地的实现符号。
// 新增产品行为 / 改口径时两边一起改；删实现而不改 README（或反过来）都会在这里红。
const ANCHORS = [
  {
    id: 'crash-draft-dir',
    claim: '可选崩溃草稿只写 userData',
    anchors: [
      { file: 'core/crash-draft.js', symbol: "const DRAFT_DIR_NAME = 'crash-drafts';" },
      { file: 'main.js', symbol: "handle('crash:draft'" }
    ]
  },
  {
    id: 'crash-draft-rotation',
    claim: '最多 8 份',
    anchors: [{ file: 'core/crash-draft.js', symbol: 'const MAX_DRAFTS = 8;' }]
  },
  {
    id: 'crash-draft-expiry',
    claim: '未保留的草稿超过 7 天自动清理',
    anchors: [{ file: 'core/crash-draft.js', symbol: 'const STALE_MS = 7 * 24 * 60 * 60 * 1000;' }]
  },
  {
    id: 'crash-draft-keep-exempt',
    claim: '不受 7 天过期和 8 份轮转清理',
    anchors: [
      { file: 'core/crash-draft.js', symbol: 'if (entry.keep === true) keptIds.add(entry.draftId);' },
      // 「先留着」入口：独立频道 + 元数据 keep 标记（CRASH-03 / A4-CRASH-01）
      { file: 'main.js', symbol: "handle('crash:keep-draft'" }
    ]
  },
  {
    id: 'crash-draft-text-limit',
    claim: '单条最多 500 万字',
    anchors: [{ file: 'core/crash-draft.js', symbol: 'const MAX_TEXT_CHARS = limits.MAX_CHAPTER_SAVE_CHARS;' }]
  },
  {
    id: 'crash-draft-clean-exit',
    claim: '干净退出删运行标记与本次运行',
    anchors: [{ file: 'core/crash-draft.js', symbol: 'async endSession(options = {})' }]
  },
  {
    id: 'find-bookmark-limit',
    claim: '最多 200 条',
    anchors: [{ file: 'core/bookmarks.js', symbol: 'const MAX_BOOKMARKS = 200;' }]
  },
  {
    id: 'fragment-serial',
    claim: '当天最大序号 + 1',
    anchors: [{ file: 'core/fragments.js', symbol: 'const MAX_FRAGMENT_SEQ = 999999;' }]
  }
];

// 纯函数：readme 文本 + 一个按相对路径读源码的回调 → 违规列表（空数组 = 闸门通过）。
// 单独抽出来是为了变异负控能在内存里喂「删掉某段文档 / 某个符号」的副本，不碰真实仓库。
function auditDocs({ readmeText, readFile }) {
  const violations = [];
  for (const entry of ANCHORS) {
    if (!readmeText.includes(entry.claim)) {
      violations.push({
        id: entry.id,
        kind: 'doc-text-missing',
        detail: `README 里找不到行为描述「${entry.claim}」（描述改了 / 删了就要同步本闸门的锚点表）`
      });
    }
    for (const anchor of entry.anchors) {
      let source = null;
      try {
        source = readFile(anchor.file);
      } catch (err) {
        violations.push({
          id: entry.id,
          kind: 'file-missing',
          detail: `锚点文件不存在：${anchor.file}（${(err && err.code) || 'READ_FAILED'}）`
        });
        continue;
      }
      if (typeof source !== 'string') {
        violations.push({ id: entry.id, kind: 'file-missing', detail: `锚点文件读不到文本：${anchor.file}` });
        continue;
      }
      if (!source.includes(anchor.symbol)) {
        violations.push({
          id: entry.id,
          kind: 'code-symbol-missing',
          detail: `${anchor.file} 里找不到实现符号「${anchor.symbol}」（实现删了 / 改名了就要同步文档与本表）`
        });
      }
    }
  }
  return violations;
}

function realReadFile(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

test('P1-5 文档-实现闸门：README 行为描述与代码符号逐条对上（真实仓库 0 违规）', () => {
  assert.ok(ANCHORS.length >= 6, `锚点表太短（${ANCHORS.length} 条），挡不住一次批量删描述`);
  const violations = auditDocs({ readmeText: README, readFile: realReadFile });
  assert.deepEqual(
    violations,
    [],
    'README 行为描述与实现漂移：\n' + violations.map((item) => `[${item.kind}] ${item.detail}`).join('\n')
  );
  // 每条锚点都必须真的命中过（防止锚点表复制粘贴出「永远绿的重复项」）
  const ids = new Set(ANCHORS.map((entry) => entry.id));
  assert.equal(ids.size, ANCHORS.length, '锚点 id 重复');
  assert.ok(ANCHORS.every((entry) => entry.anchors.length >= 1), '每条描述至少一个实现锚点');
});

test('P1-5 变异负控：README 删掉一条行为描述 → doc-text-missing 并点名该条', () => {
  const entry = ANCHORS[0];
  const mutated = README.split(entry.claim).join('（这段描述被删了）');
  const violations = auditDocs({ readmeText: mutated, readFile: realReadFile });
  const hit = violations.find((item) => item.id === entry.id && item.kind === 'doc-text-missing');
  assert.ok(hit, '删掉 README 行为描述后闸门没红：' + JSON.stringify(violations));
  assert.match(hit.detail, new RegExp(entry.claim), '违规信息要点名是哪条描述');
});

test('P1-5 变异负控：实现符号改名 / 删除 → code-symbol-missing 并点名文件与符号', () => {
  const entry = ANCHORS.find((item) => item.id === 'crash-draft-rotation');
  const anchor = entry.anchors[0];
  // 只改这份源码副本：真实仓库一个字节都不动。
  const fakeSource = realReadFile(anchor.file).split(anchor.symbol).join('const MAX_DRAFTS_RENAMED = 8;');
  const violations = auditDocs({
    readmeText: README,
    readFile: (file) => (file === anchor.file ? fakeSource : realReadFile(file))
  });
  const hit = violations.find((item) => item.id === entry.id && item.kind === 'code-symbol-missing');
  assert.ok(hit, '改掉实现符号后闸门没红：' + JSON.stringify(violations));
  assert.match(hit.detail, /MAX_DRAFTS/, '违规信息要点名具体实现符号');
});

test('P1-5 变异负控：锚点文件不存在 → file-missing（不是静默跳过）', () => {
  const entry = ANCHORS[0];
  const anchor = entry.anchors[0];
  const violations = auditDocs({
    readmeText: README,
    readFile: (file) => {
      if (file === anchor.file) throw Object.assign(new Error('模拟文件缺失'), { code: 'ENOENT' });
      return realReadFile(file);
    }
  });
  const hit = violations.find((item) => item.id === entry.id && item.kind === 'file-missing');
  assert.ok(hit, '锚点文件缺失后闸门没红：' + JSON.stringify(violations));
  assert.match(hit.detail, /ENOENT/);
});

test('P1-5 正控：夹具全对时 0 违规（闸门不是恒红）', () => {
  const fakeFiles = new Map();
  for (const entry of ANCHORS) {
    for (const anchor of entry.anchors) {
      // 同一文件可能被多条描述引用：追加而不是覆盖，夹具才和真实仓库一样「一份源码多个符号」。
      fakeFiles.set(anchor.file, `${fakeFiles.get(anchor.file) || ''}// fixture\n${anchor.symbol}\n`);
    }
  }
  const fakeReadme = ANCHORS.map((entry) => entry.claim).join('\n');
  const violations = auditDocs({
    readmeText: fakeReadme,
    readFile: (file) => {
      if (!fakeFiles.has(file)) throw Object.assign(new Error('没有这个文件'), { code: 'ENOENT' });
      return fakeFiles.get(file);
    }
  });
  assert.deepEqual(violations, []);
});
