'use strict';
// WP-37（审计 D10）：版本单一事实来源 —— 同步脚本的纯逻辑 + 仓库现状锚点。
//
// 版本号以前散在 package.json / renderer/index.html（两处）/ README 标题与下载名 / 验收清单标题，
// 发版靠手工同步。现在 package.json 是唯一权威：界面由运行时注入，文档由 scripts/version-sync.js
// 同步；本文件既验证同步逻辑，也把「仓库当前没有漂移」钉成门禁（漂移即红，按提示跑 --write）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const tmpCleanup = require('./tmp-cleanup');

const ROOT = path.join(__dirname, '..');
const versionSync = require(path.join(ROOT, 'scripts', 'version-sync.js'));

const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PKG = JSON.parse(readText('package.json'));
const README = readText('README.md');
const CHECKLIST = readText('docs/验收清单.md');
const INDEX_HTML = readText('renderer/index.html');
const RENDERER = readText('renderer/renderer.js');
const PRELOAD = readText('preload.js');
const MAIN = readText('main.js');

const CRLF = '\r\n';

// 与真实 README 同形的样例：标题 + 版本沿革 + 下载行（两处安装包名 + Release 链接 + 发布日期）
// + 平台行（当前版本）+ 自检命令里的两个计数。全部锚点都在，替换后历史版本（v1.0.0）必须原样保留。
function readmeSample() {
  return [
    '# 章回 / Chapterly v1.7.2',
    '',
    '> **版本沿革**：本仓库从 **v1.0.0** 起。',
    '',
    '> 下载：`chapterly-1.7.2-win-x64-setup.exe`（[v1.7.2](https://github.com/ANAN1124-OSS/chapterly/releases/tag/v1.7.2)，已于 2026-11-14 发布）；本机产物 `dist\\chapterly-1.7.2-win-x64-setup.exe`',
    '> 平台：Windows 10 1809+ / Windows 11 · 安装版不需要 Node · 许可：Apache-2.0 · 当前 v1.7.2',
    '',
    'pnpm test          # 单元测试（node:test，2235 项，覆盖 书架与写作页）',
    'pnpm run e2e       # 端到端自检：真实启动 Electron 走 1828 项主流程（含菜单键盘可达）'
  ].join(CRLF);
}

// 与真实验收清单同形的样例：标题 + 计数 + 一条历史版本沿革（不是锚点）+ 安装验收行里的旧包名。
function checklistSample() {
  return [
    '# 章回 / Chapterly v1.7.2 · 手工验收清单',
    '',
    '> 自动化部分可先跑：`pnpm test`（2235 项）、`pnpm run e2e`（1828 项）、`node scripts/contrast.js`（510 条扩展态 + 12 条禁用态豁免）。',
    '',
    '- **v1.7.1 + v1.7.2（2026-11-14，合并发布为 v1.7.2）** 是 1.7.1 六项用户路径修复 + 1.7.2 债务批。',
    '',
    '| 36 | 双击 `dist\\chapterly-1.2.0-win-x64-setup.exe` 安装（可选目录），再从桌面快捷方式启动 | ☐ |'
  ].join(CRLF);
}

test('版本同步：README 标题 / 两处安装包名 / Release 链接 / 当前版本一起换，历史版本与换行原样保留', () => {
  const sample = readmeSample();
  const out = versionSync.syncReadme(sample, { version: '1.8.0' });
  assert.ok(out.startsWith(`# 章回 / Chapterly v1.8.0${CRLF}`), '标题要换成新版本并保留 CRLF');
  assert.equal(
    (out.match(/chapterly-1\.8\.0-win-x64-setup\.exe/g) || []).length,
    2,
    '下载行与本机产物两处包名都要换'
  );
  assert.ok(out.includes('[v1.8.0](https://github.com/ANAN1124-OSS/chapterly/releases/tag/v1.8.0)'));
  // 发版 2.1.0 补的第四条锚点：平台行的「当前 vX.Y.Z」以前漏在规则外，改版本后会停在旧值。
  assert.ok(out.includes('当前 v1.8.0'), '平台行的当前版本锚点也要一起换');
  assert.ok(!out.includes('1.7.2'), '样例里的版本锚点不应残留');
  assert.ok(out.includes('**v1.0.0**'), '版本沿革里的历史版本不是锚点，不许被改');
  assert.equal(out.split(CRLF).length, sample.split(CRLF).length, '行数与换行风格不变');
});

test('版本同步：README 两个计数一起换，正文其它数字不动', () => {
  const sample = readmeSample();
  const out = versionSync.syncReadme(sample, { unitCount: 2500, e2eCount: 1881 });
  assert.ok(out.includes('node:test，2500 项，覆盖 书架与写作页'));
  assert.ok(out.includes('真实启动 Electron 走 1881 项主流程（含菜单键盘可达）'));
  assert.ok(!out.includes('2235') && !out.includes('1828'), '旧计数不应残留');
  assert.ok(out.includes('v1.7.2'), '只同步计数时版本锚点一个字都不许动');
});

test('版本同步：README 发布日期只在显式给了 --date 时换', () => {
  const out = versionSync.syncReadme(readmeSample(), { date: '2026-11-20' });
  assert.ok(out.includes('已于 2026-11-20 发布'));
  assert.ok(!out.includes('2026-11-14'), '旧发布日期不应残留');
  assert.ok(out.includes('v1.7.2'), '只同步日期时版本锚点不动');
});

test('版本同步：验收清单标题 / 安装包名 / 两个计数一起换，历史沿革与对比度数字不动', () => {
  const sample = checklistSample();
  const out = versionSync.syncChecklist(sample, {
    version: '1.8.0',
    unitCount: 2500,
    e2eCount: 1881
  });
  assert.ok(out.startsWith(`# 章回 / Chapterly v1.8.0 · 手工验收清单${CRLF}`));
  assert.ok(out.includes('`dist\\chapterly-1.8.0-win-x64-setup.exe`'), '安装验收行的包名要换');
  assert.ok(out.includes('`pnpm test`（2500 项）、`pnpm run e2e`（1881 项）'));
  assert.ok(out.includes('510 条扩展态 + 12 条禁用态豁免'), '对比度计数不是版本锚点，不许被改');
  assert.ok(
    out.includes('- **v1.7.1 + v1.7.2（2026-11-14，合并发布为 v1.7.2）**'),
    '历史沿革整句原样保留'
  );
  assert.equal(out.split(CRLF).length, sample.split(CRLF).length, '行数与换行风格不变');
});

test('版本同步：结构漂移 / 坏参数一律抛错，不静默漏改', () => {
  assert.throws(() => versionSync.syncReadme(readmeSample(), { version: '1.8' }), /x\.y\.z/);
  const missingAnchor = readmeSample().replace('chapterly-1.7.2-win-x64-setup.exe', 'chapterly-win-x64-setup.exe');
  assert.throws(
    () => versionSync.syncReadme(missingAnchor, { version: '1.8.0' }),
    /「安装包名」锚点应有 2 处/
  );
  assert.throws(() => versionSync.syncReadme(readmeSample(), { unitCount: 10 }), /必须一起给/);
  assert.throws(
    () => versionSync.syncReadme(readmeSample(), { unitCount: 0, e2eCount: 1 }),
    /正整数/
  );
  assert.throws(() => versionSync.syncReadme('没有锚点的文本', {}), /没有要同步的内容/);
  assert.throws(() => versionSync.syncReadme(readmeSample(), { date: '2026-13-40' }), /YYYY-MM-DD/);
});

test('版本锚点检查：index.html 两个版本元素必须是空占位（运行时注入），写了版本串即报问题', () => {
  assert.deepEqual(versionSync.checkIndexHtml(INDEX_HTML), []);
  const bad = '<span id="app-version" class="version">v1.7.2</span>\r\n<strong id="settings-update-version">v1.7.2</strong>';
  const problems = versionSync.checkIndexHtml(bad);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /#app-version 还写着静态版本/);
  assert.match(problems[1], /#settings-update-version 还写着静态版本/);
  assert.match(versionSync.checkIndexHtml('<span id="app-version"></span>')[0], /找不到 #settings-update-version/);
});

// 审计修复 #26（M1 / M5 / ▲V309）：README 的「防丢稿保证」与结构描述进门禁。
// 下面用合成 README + 临时根目录驱动三个门禁，测「锚点错了会不会报」；仓库现状由下一条钉住。
function guaranteeSampleReadme() {
  return [
    '## 防丢稿设计（当前保证）',
    '',
    '1. **第一条保证**：说明一。',
    '2. **第二条保证**：说明二。',
    '6b. **可连退的破坏性动作**：说明。',
    '',
    '### 保证清单的代码锚点（version-sync 门禁）',
    '',
    '| 编号 | 代码位置（文件 → 实现符号） |',
    '|---|---|',
    '| 1 | `core/one.js` → `function one` |',
    '| 2 | `core/two.js` → `function two`；`core/two.js` → `TWO_FLAG` |',
    '| 6b | `core/one.js` → `ONE_FLAG` |',
    '',
    '> **历史记录**：25–82 条已移出。'
  ].join(CRLF);
}

function makeGuaranteeRoot() {
  const root = tmpCleanup.mkTmpSync('cw-version-sync-');
  fs.mkdirSync(path.join(root, 'core'));
  fs.writeFileSync(path.join(root, 'core', 'one.js'), 'function one() {}\nconst ONE_FLAG = true;\n');
  fs.writeFileSync(path.join(root, 'core', 'two.js'), 'function two() {}\nconst TWO_FLAG = true;\n');
  return root;
}

test('#26 M1/V309：保证清单每条都要有代码锚点，且锚点真的落在源码里', () => {
  const root = makeGuaranteeRoot();
  assert.deepEqual(versionSync.checkGuaranteeAnchors(guaranteeSampleReadme(), root), [], '对齐的清单应通过');

  // 缺锚点：删掉 2 那一行
  const missing = guaranteeSampleReadme().replace(/\| 6b \|.*\r?\n/, '');
  assert.match(
    versionSync.checkGuaranteeAnchors(missing, root).join('\n'),
    /保证条目没有代码锚点：6b/,
    '删掉锚点行要报出缺哪条'
  );
  // 多锚点：表里写了不存在的编号
  const extra = guaranteeSampleReadme().replace('| 6b |', '| 7 |');
  assert.match(versionSync.checkGuaranteeAnchors(extra, root).join('\n'), /不存在的保证编号：7/);
  // 文件不存在 / 符号不存在 / 格式不对
  assert.match(
    versionSync.checkGuaranteeAnchors(guaranteeSampleReadme().replace('core/two.js', 'core/nope.js'), root).join('\n'),
    /保证 2 的代码位置不存在：core\/nope\.js/
  );
  assert.match(
    versionSync.checkGuaranteeAnchors(guaranteeSampleReadme().replace('`function two`', '`function nope`'), root).join('\n'),
    /保证 2 的落点 core\/two\.js 里找不到「function nope」/
  );
  assert.match(
    versionSync.checkGuaranteeAnchors(guaranteeSampleReadme().replace('`core/one.js` → `function one`', 'core/one.js function one'), root).join('\n'),
    /保证 1 的锚点格式不对/
  );
  // 小节缺失 / 锚点小节缺失
  assert.match(
    versionSync.checkGuaranteeAnchors('# 没有保证小节的 README', root).join('\n'),
    /找不到「## 防丢稿设计（当前保证）」小节/
  );
  const noAnchorSection = guaranteeSampleReadme().split('### 保证清单的代码锚点')[0];
  assert.match(
    versionSync.checkGuaranteeAnchors(noAnchorSection, root).join('\n'),
    /找不到「### 保证清单的代码锚点（version-sync 门禁）」小节/
  );
});

test('#26 M1：E2E 组文件数量 / 编号与 README 两处描述一致', () => {
  const root = tmpCleanup.mkTmpSync('cw-e2e-groups-');
  const dir = path.join(root, 'scripts', 'e2e', 'groups');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '00-a.js'), '');
  fs.writeFileSync(path.join(dir, '01-b.js'), '');
  fs.writeFileSync(path.join(dir, 'index.js'), '');
  const readme = [
    '场景与 2 个组文件共用一份',
    '**2 个组文件（00–01）**'
  ].join(CRLF);
  assert.deepEqual(versionSync.checkE2eGroupDocs(readme, root), []);

  assert.match(
    versionSync.checkE2eGroupDocs(readme.replace('场景与 2 个', '场景与 3 个'), root).join('\n'),
    /README\.md 写 3 个组文件，实际 2 个/
  );
  assert.match(
    versionSync.checkE2eGroupDocs(readme.replace('（00–01）', '（0–1）'), root).join('\n'),
    /组文件编号范围应为 00–01/
  );
  // 编号断档（00 / 02）也要报
  fs.renameSync(path.join(dir, '01-b.js'), path.join(dir, '02-b.js'));
  assert.match(
    versionSync.checkE2eGroupDocs(readme, root).join('\n'),
    /组文件编号应从 00 连续排到/
  );
});

test('#26 M1：README 的 Electron fuse 说明必须与 package.json 实配一致', () => {
  const pkg = { build: { electronFuses: { enableEmbeddedAsarIntegrityValidation: true, onlyLoadAppFromAsar: true } } };
  const readme = '打包配置**已开** `enableEmbeddedAsarIntegrityValidation` 与 `onlyLoadAppFromAsar` 这两个 fuse';
  assert.deepEqual(versionSync.checkFuseDocs(readme, pkg), []);
  assert.match(
    versionSync.checkFuseDocs('打包配置没有开 enableEmbeddedAsarIntegrityValidation', pkg).join('\n'),
    /要如实写明/
  );
  const fusedOff = { build: { electronFuses: { enableEmbeddedAsarIntegrityValidation: false, onlyLoadAppFromAsar: true } } };
  assert.match(
    versionSync.checkFuseDocs(readme, fusedOff).join('\n'),
    /enableEmbeddedAsarIntegrityValidation 应为 true/
  );
  assert.match(versionSync.checkFuseDocs(readme, {}).join('\n'), /缺 build\.electronFuses/);
});

test('版本单一事实来源：仓库现状无漂移（锚点 = package.json、两处计数一致、界面 0 处静态版本串）', () => {
  const problems = versionSync.checkDocs({
    readme: README,
    checklist: CHECKLIST,
    indexHtml: INDEX_HTML,
    version: PKG.version,
    // 审计 #26：结构描述（保证清单锚点 / 组数 / fuse）也一起核对
    packageJson: PKG
  });
  assert.deepEqual(
    problems,
    [],
    `版本锚点漂移了：跑 node scripts/version-sync.js --write（计数用 --unit / --e2e 一起给）\n${problems.join('\n')}`
  );
});

// A2-GATE-02（2026-11-26 审计）：计数锚必须有机器真值来源 —— npm test / npm run e2e 跑完把
// 实测条数写进临时计数文件，默认 --check 直接与文档比对；不再依赖人记得传 --unit / --e2e。
test('A2-GATE-02：计数锚默认读门禁实测记录（unit/e2e），不一致即红；显式值优先', () => {
  const sample = { readme: readmeSample(), checklist: checklistSample(), indexHtml: '', version: '1.7.2' };
  const countProblems = (options) =>
    versionSync.checkDocs({ ...sample, ...options }).filter((problem) => /计数/.test(problem));
  assert.deepEqual(countProblems({ recordedCounts: { unitCount: 2235, e2eCount: 1828 } }), []);
  assert.match(
    countProblems({ recordedCounts: { unitCount: 2300, e2eCount: 1828 } }).join('\n'),
    /单测计数.*2235.*2300/,
    '实测单测数与文档不一致必须报红'
  );
  assert.match(
    countProblems({ recordedCounts: { unitCount: 2235, e2eCount: 1888 } }).join('\n'),
    /E2E 计数.*1828.*1888/,
    '实测 E2E 数与文档不一致必须报红'
  );
  // 显式 --unit / --e2e 优先于记录文件（门禁命令仍可显式钉本次期望）
  assert.deepEqual(
    countProblems({ unitCount: 2235, e2eCount: 1828, recordedCounts: { unitCount: 9999, e2eCount: 9999 } }),
    []
  );
  // 没有记录文件（CI 未在本地跑过）时跳过实测核对，不能因为「没跑过」判红
  assert.deepEqual(countProblems({ recordedCounts: null }), []);
});

// A3-GATE-01 / NF-01（2026-11-30 第三轮审计）：上面那条用例把 recordedCounts 直接按
// unitCount / e2eCount 喂进去，绕开了「脚本默认读回的形状」—— gate-counts.readAll() 当时返回
// { unit, e2e }，而 checkDocs 按 Object.keys(COUNT_LABELS)（unitCount / e2eCount）取键，恒为
// undefined，于是真实记录从未参与核对（文档 3727、实测 3741，--check 仍绿）。
// 这里只钉契约：readAll() 的键必须就是 checkDocs 消费的键，且按该形状喂进去必须真的报红。
test('A3-GATE-01 / NF-01：门禁实测记录的键名必须被 --check 真正消费', () => {
  const gateCounts = require('../scripts/gate-counts.js');
  const recorded = gateCounts.readAll();
  assert.deepEqual(
    Object.keys(recorded).sort(),
    Object.keys(versionSync.COUNT_LABELS).sort(),
    'gate-counts.readAll() 的键必须与 version-sync 的计数键一致（否则实测记录恒被忽略）'
  );
  // 用读回记录的形状（值换成必然不一致的数）驱动 checkDocs：必须真报红。
  const probe = {};
  for (const key of Object.keys(recorded)) probe[key] = 9999;
  const problems = versionSync
    .checkDocs({ readme: readmeSample(), checklist: checklistSample(), indexHtml: '', version: '1.7.2', recordedCounts: probe })
    .join('\n');
  assert.match(problems, /单测计数.*9999/, '按 readAll() 形状喂入的实测单测数必须参与核对');
  assert.match(problems, /E2E 计数.*9999/, '按 readAll() 形状喂入的实测 E2E 数必须参与核对');
});

test('A2-GATE-02：门禁命令把实测计数落盘（npm test / e2e / lint-gate 扫描面 >= 500）', () => {
  assert.match(PKG.scripts.test, /scripts\/run-tests\.js/, 'npm test 要经 run-tests.js 记录实测单测数');
  assert.match(PKG.scripts.test, /tests\/\*\*/, 'npm test 仍只扫 tests/ 目录');
  const runTests = readText('scripts/run-tests.js');
  assert.match(runTests, /--test-reporter=spec/);
  assert.match(runTests, /gateCounts\.record\('unit'/, '单测跑完要落 unit 计数');
  const runE2e = readText('scripts/run-e2e.js');
  assert.match(runE2e, /gateCounts\.record\('e2e'/, 'E2E 跑完要落 e2e 计数');
  const lintGate = readText('scripts/lint-gate.js');
  assert.match(lintGate, /MIN_SCAN_FILES = 500/, '扫描面下限从 200 提到 500');
  const { parseUnitCount } = require('../scripts/run-tests.js');
  assert.equal(parseUnitCount('ok 1\r\nℹ tests 3689\r\nℹ pass 3689\r\n'), 3689);
  assert.equal(parseUnitCount('没有摘要'), null);
});

// A3-GATE-02（2026-11-30 第三轮审计）：计数记录以前只写 {kind,value,at}、read() 丢弃 at，任何
// pattern 的 run-tests 都无条件覆盖 unit 锚 —— 部分运行 / 切分支后的陈旧记录都会被当成「本次全量
// 实测」。现在记录带 {full, at, commit}：部分运行不覆盖全量锚；--check 拒绝非全量记录、陈旧
//（>24h）记录只告警不比对、HEAD 不同明确告警。
test('A3-GATE-02：部分运行不覆盖全量计数锚；--check 拒绝非全量、陈旧记录不比对、HEAD 不同告警', () => {
  const gateCounts = require('../scripts/gate-counts.js');
  const probeKind = `unit-probe-${process.pid}`;
  try {
    assert.equal(gateCounts.record(probeKind, 100, { full: true, commit: 'commit-a', at: '2026-11-30T10:00:00.000Z' }), 100);
    // 部分运行（只跑了几个测试文件）不能覆盖全量锚
    gateCounts.record(probeKind, 7, { full: false, commit: 'commit-a' });
    assert.equal(gateCounts.read(probeKind), 100, '部分运行的计数不得覆盖全量锚');
    const entry = gateCounts.readEntry(probeKind);
    assert.equal(entry.full, true, '全量记录要带 full 标记');
    assert.equal(entry.commit, 'commit-a', '记录要带 commit provenance');
    assert.equal(entry.at, '2026-11-30T10:00:00.000Z', '记录要带时间');
    // 部分记录单独留痕（诊断用），不会被当成实测
    const partial = gateCounts.readEntry(`${probeKind}-partial`);
    assert.equal(partial && partial.value, 7, '部分运行要留下诊断记录');
    assert.equal(gateCounts.read(`${probeKind}-partial`), null, '部分记录不得被读成计数锚');
  } finally {
    for (const kind of [probeKind, `${probeKind}-partial`]) {
      try {
        fs.unlinkSync(gateCounts.fileFor(kind));
      } catch {
        /* 已不存在 */
      }
    }
  }

  const base = { readme: readmeSample(), checklist: checklistSample(), indexHtml: '', version: '1.7.2' };
  const now = new Date().toISOString();
  const countProblems = (options) =>
    versionSync.checkDocs({ ...base, ...options }).filter((problem) => /计数/.test(problem));
  // 部分运行的记录：明确拒绝，不能拿来比对文档
  assert.match(
    countProblems({ recordedEntries: { unitCount: { value: 2235, full: false, at: now }, e2eCount: null } }).join('\n'),
    /没有「全量运行」标记/,
    '部分运行的计数记录必须被拒绝'
  );
  // 陈旧（>24h）记录：不拿它比对，但要有明确告警
  const staleWarnings = [];
  assert.deepEqual(
    countProblems({
      recordedEntries: {
        unitCount: { value: 9999, full: true, at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() },
        e2eCount: null
      },
      warnings: staleWarnings
    }),
    [],
    '超过 24 小时的记录不得被当成本次实测（切分支 / 隔天后旧数字会误红或误绿）'
  );
  assert.match(staleWarnings.join('\n'), /超过 24 小时/, '陈旧记录必须有明确告警');
  // HEAD 不同：告警，但同一份文档计数仍按记录比对（这里文档 2235 = 记录 2235 → 无计数问题）
  const headWarnings = [];
  assert.deepEqual(
    countProblems({
      recordedEntries: { unitCount: { value: 2235, full: true, at: now, commit: 'deadbeef' }, e2eCount: null },
      headCommit: 'cafebabe',
      warnings: headWarnings
    }),
    []
  );
  assert.match(headWarnings.join('\n'), /HEAD/, '记录来自别的 commit 时要告警');
  // 全量 + 新鲜：照旧参与比对（9999 ≠ 2235 必须红）
  assert.match(
    countProblems({ recordedEntries: { unitCount: { value: 9999, full: true, at: now }, e2eCount: null } }).join('\n'),
    /2235.*9999/,
    '全量新鲜记录必须照旧参与比对'
  );
  // run-tests 只把默认全量 glob 记为 full
  const { isFullRun } = require('../scripts/run-tests.js');
  assert.equal(isFullRun([]), true);
  assert.equal(isFullRun(['tests/**/*.test.js']), true);
  assert.equal(isFullRun(['tests/version-sync.test.js']), false, '只跑部分文件时不能标全量');
});

// A3-GATE-04（2026-11-30 第三轮审计）：版本锚点族只校验文件互相对得上，从不看 git tag ——
// 发布时打了 v2.2.4 而 package.json 仍 2.2.3（或忘打 tag）也全绿。现在发版前跑
// `npm run release:verify`（version-sync --check-tag）：HEAD 必须正好有一个 exact tag，
// 且 tag 去掉 v 前缀后等于 package.json version；不一致 / 没有 tag 都红。
test('A3-GATE-04：release:verify 校验 git tag 与 package.json 版本一致（不一致 / 没 tag 都红）', () => {
  // 纯判定：一致绿、不一致红、没 tag 红
  assert.deepEqual(versionSync.checkReleaseTag({ version: '1.7.2', tag: 'v1.7.2' }), []);
  assert.match(
    versionSync.checkReleaseTag({ version: '1.7.2', tag: 'v1.7.1' }).join('\n'),
    /tag 是 v1\.7\.1.*package\.json 是 1\.7\.2/
  );
  assert.match(
    versionSync.checkReleaseTag({ version: '1.7.2', tag: null }).join('\n'),
    /没有 exact git tag/
  );
  // 真 git 仓库：打 tag 后 gitExactTag 认得出，HEAD 前进后不再 exact
  const tmp = tmpCleanup.mkTmpSync('cw-release-tag-');
  try {
    const git = (...args) =>
      spawnSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(git('init', '-q').status, 0, '测试需要 git（发版门禁本身就是 git tag 校验）');
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ version: '1.7.2' }), 'utf8');
    git('add', 'package.json');
    const commit = git(
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=test',
      'commit',
      '-q',
      '-m',
      'release'
    );
    assert.equal(commit.status, 0, `临时仓库提交失败：${commit.stderr}`);
    assert.equal(versionSync.gitExactTag(tmp), null, '还没打 tag 时必须回 null');
    git('tag', 'v1.7.2');
    assert.equal(versionSync.gitExactTag(tmp), 'v1.7.2', 'HEAD 正好在 tag 上时要认出 v1.7.2');
    assert.deepEqual(
      versionSync.checkReleaseTag({ version: '1.7.2', tag: versionSync.gitExactTag(tmp) }),
      [],
      'tag 与 package.json 一致时必须绿'
    );
    fs.writeFileSync(path.join(tmp, 'next.txt'), 'x', 'utf8');
    git('add', 'next.txt');
    git('-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-q', '-m', 'next');
    assert.equal(versionSync.gitExactTag(tmp), null, 'HEAD 离开 tag 后不再 exact');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // 发版门禁已登记成命令
  assert.equal(PKG.scripts['release:verify'], 'node scripts/version-sync.js --check --check-tag');
});

// V221-DOC-03（2026-11-26 复核）：README 平台行的「· 当前 vX.Y.Z」是第四条版本锚点 —— 旧 --check
// 只在 --write 时同步它，漂移不会被门禁发现。现在缺失 / 与 package.json 不一致都报红。
test('V221-DOC-03：README 平台行的「当前 vX.Y.Z」进 --check（第四条版本锚点）', () => {
  const base = { checklist: checklistSample(), indexHtml: '', version: '1.7.2', recordedCounts: null };
  const drifted = readmeSample().replace('当前 v1.7.2', '当前 v1.6.0');
  assert.match(
    versionSync.checkDocs({ ...base, readme: drifted }).join('\n'),
    /平台行的当前版本是 1\.6\.0/,
    '平台行版本漂移必须报红'
  );
  const missing = readmeSample().replace(' · 当前 v1.7.2', '');
  assert.match(
    versionSync.checkDocs({ ...base, readme: missing }).join('\n'),
    /找不到平台行的「· 当前 vX\.Y\.Z」版本锚点/,
    '锚点缺失也要报红（不许静默通过）'
  );
});

test('版本单一事实来源：界面只走运行时注入，package.json 是唯一权威（静态闸门）', () => {
  // index.html：注释之外不许再出现 x.y.z 版本串（两个元素都是空占位，由启动时注入）。
  const htmlNoComments = INDEX_HTML.replace(/<!--[\s\S]*?-->/g, '');
  assert.doesNotMatch(htmlNoComments, /\d+\.\d+\.\d+/, 'index.html 不许再出现写死的版本号');
  // 运行时注入链：渲染层 → preload → 主进程 app.getVersion()。
  assert.match(RENDERER, /await call\(api\.appVersion\)/);
  assert.match(RENDERER, /state\.appVersion = \(appInfo && appInfo\.version\) \|\| ''/);
  assert.match(RENDERER, /versionEl\.textContent = `v\$\{appInfo\.version\}`/);
  assert.match(PRELOAD, /appVersion: \(\) => invoke\('app:version'\)/);
  assert.match(MAIN, /handle\('app:version', async \(\) => \(\{ version: app\.getVersion\(\) \}\)\)/);
  // 发版脚本：package.json 有入口、README 记录用法；安装包名由 ${version} 派生，不手写。
  assert.equal(PKG.scripts['version:sync'], 'node scripts/version-sync.js');
  assert.ok(README.includes('node scripts/version-sync.js'), 'README 要记录版本同步命令');
  assert.equal(PKG.build.win.artifactName, 'chapterly-${version}-win-x64-setup.${ext}');
});

test('版本同步 CLI：--check 在干净仓库上退出 0', () => {
  const res = spawnSync(process.execPath, [path.join('scripts', 'version-sync.js'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000
  });
  assert.equal(res.status, 0, `--check 应退出 0：stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /版本单一事实来源校验通过/);
});
// DOC-01（低）：README 只允许一处 E2E 总数表述。E2E 总数是实测锚点，只能由 --write 同步那一处；
// 第二个句式（旧 README 的「跑全量 1933 项」）不会被同步，留着必然与验收清单漂移 —— 出现即报错。
test('DOC-01：README 只允许一处 E2E 总数表述，第二个句式出现即报错', () => {
  const second = readmeSample() + CRLF + '- 本地与发版前的 `pnpm run e2e` 不带该开关，跑全量 1933 项。';
  assert.throws(
    () => versionSync.syncReadme(second, { unitCount: 2500, e2eCount: 1881 }),
    /只允许一处 E2E 总数表述/,
    '--write 遇到第二个总数句式必须拒绝，不能留下不同步的数字'
  );
  const problems = versionSync.checkDocs({
    readme: second,
    checklist: checklistSample(),
    indexHtml: '',
    version: '1.7.2'
  });
  assert.match(problems.join('\n'), /只允许一处 E2E 总数表述/, '--check 同样要报出来');
  // 干净样例（只有唯一锚点句式）不误报
  assert.doesNotThrow(() => versionSync.syncReadme(readmeSample(), { unitCount: 2500, e2eCount: 1881 }));
});

// A4-GATE-03（第四轮审计·低）：--check 以前对「没有实测记录」静默跳过 —— 计数核对可以在 CI
// 全绿的前提下彻底失效。--require-counts 要求本次必须核对过：missing / 过期都算问题。
test('A4-GATE-03：--require-counts 下记录缺失 / 过期即红（unit / e2e / all 三种粒度）', () => {
  const sample = { readme: readmeSample(), checklist: checklistSample(), indexHtml: '', version: '1.7.2' };
  const countProblems = (options) =>
    versionSync.checkDocs({ ...sample, ...options }).filter((problem) => /计数/.test(problem));

  // 没有记录文件：默认放行（CI 没跑过本地门禁），--require-counts unit 必须报红
  assert.deepEqual(countProblems({ recordedCounts: null }), [], '未开启强校验时保持原行为');
  assert.match(
    countProblems({ recordedCounts: null, requireCounts: 'unit' }).join('\n'),
    /单测计数没有本次实测记录/,
    'requireCounts=unit 时缺单测记录必须报红'
  );
  assert.match(
    countProblems({ recordedCounts: { unitCount: 2235 }, requireCounts: 'all' }).join('\n'),
    /E2E 计数没有本次实测记录/,
    'requireCounts=all 时缺 E2E 记录也必须报红'
  );
  assert.deepEqual(
    countProblems({ recordedCounts: { unitCount: 2235, e2eCount: 1828 }, requireCounts: 'all' }),
    [],
    '两份记录都在且一致时不报'
  );
  // 过期记录（>24h）在强校验下也是问题，不能再只 warning
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  assert.match(
    countProblems({
      recordedEntries: {
        unitCount: { value: 2235, at: old, full: true },
        e2eCount: { value: 1828, at: old, full: true }
      },
      requireCounts: 'all'
    }).join('\n'),
    /超过 24 小时/,
    '过期记录不能充当本次证据'
  );
  assert.deepEqual(
    countProblems({
      recordedEntries: {
        unitCount: { value: 2235, at: old, full: true },
        e2eCount: { value: 1828, at: old, full: true }
      }
    }),
    [],
    '未开启强校验时过期记录仍只 warning（不改变默认口径）'
  );
});
