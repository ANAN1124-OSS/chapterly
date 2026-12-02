const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const proofreadUi = require('../renderer/proofread-ui');
const staleGuard = require('../renderer/stale-guard');
const chaptersLib = require('../core/chapters');
// T8（三审·低）：UMD 分支闸门只留 tests/assert-host.test.js 一处；这里只用共用的「剥掉 Node 分支」helper。
const { stripAssertHostBranch } = require('./ui-test-preambles');

// 第 4 步 renderer 九刀·第四刀：校对（原 renderer.js 3991–4343，353 行）搬到 renderer/proofread-ui.js。
// 搬之前这一域只有 E2E 黑盒覆盖（打开面板 → 跑校对 → 点结果跳过去）；词表状态文案 / 摘要各分支 /
// 结果行结构 / 截断提示 / 跳转兜底 / 忙碌态 / 选词表 persist 两条路径在 Node 里一步都测不到。
// 搬出来以后用「假 host + 假 DOM」逐条钉住，再用静态闸门保证渲染层不长回第二份。
//
// 契约：host 10 个成员 = 基础 5（$, state, api, call, toast）+ staleGuard + peers{closeFindPanel,renderProofreadSettings}
// + nav{chapterTitle,editorEl,switchChapter} + view{effectiveConfig,hideHeaderMenus,scrollCaretIntoView} + resultJump。

const realDocument = globalThis.document;
test.after(() => {
  if (realDocument === undefined) delete globalThis.document;
  else globalThis.document = realDocument;
});
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

const ROOT = path.join(__dirname, '..');
const rendererSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'renderer.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
const moduleSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'proofread-ui.js'), 'utf8');
const moduleCode = moduleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// ---------- 假 DOM ----------
function makeEl(tag = 'div', id = '') {
  const classes = new Set();
  const listeners = [];
  const el = {
    tagName: tag,
    id,
    className: '',
    _attrs: {},
    textContent: '',
    value: '',
    disabled: false,
    dataset: {},
    children: [],
    parentNode: null,
    _classes: classes,
    _listeners: listeners,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
      toggle(n, on) {
        const next = on === undefined ? !classes.has(n) : Boolean(on);
        if (next) classes.add(n);
        else classes.delete(n);
      }
    },
    append(...nodes) { nodes.forEach((n) => el.appendChild(n)); },
    appendChild(child) {
      if (child && child._isFragment) {
        child.children.slice().forEach((c) => el.appendChild(c));
        child.children.length = 0;
        return child;
      }
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    setAttribute(name, value) { el._attrs[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(el._attrs, name) ? el._attrs[name] : null; },
    removeAttribute(name) { delete el._attrs[name]; },
    focus() { el._focus = (el._focus || 0) + 1; },
    setSelectionRange(start, end) { el.selectionStart = start; el.selectionEnd = end; },
    _fire(type, event) {
      let result;
      for (const l of listeners) if (l.type === type) result = l.fn(event);
      return result;
    }
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return ''; },
    set() { el.children.length = 0; }
  });
  return el;
}

function makeDocument() {
  const map = new Map();
  let lookups = 0;
  const doc = {
    createElement: (tag) => makeEl(tag),
    createTextNode(text) { const n = makeEl('#text'); n._textNode = true; n.textContent = text; return n; },
    getElementById: (id) => { lookups += 1; return map.get(id) || null; }
  };
  return {
    doc,
    map,
    get lookups() { return lookups; },
    $: (id) => doc.getElementById(id),
    ensure(id) { if (!map.has(id)) map.set(id, makeEl('div', id)); return map.get(id); }
  };
}

// 1.5.0 功能-2：默认规则开关（与 core/proofread.DEFAULT_RULES 一致；下面有一致性测试钉住）
const DEFAULT_RULES = {
  'halfwidth-punct': true,
  'long-paragraph': true,
  'repeat-word': true,
  'punct-run': true,
  'blank-lines': true,
  'cjk-latin-spacing': false,
  ellipsis: true,
  dash: true,
  'fullwidth-digit': true,
  'custom-word': true
};

// ---------- 多份校对词表（1.7.0 F3c） ----------
// 主进程 words-info 的形状：{ lists:[{ok,count,error,truncated}], total, ok, configured, count }。
// lists 按 index 对齐配置里的顺序；渲染层拿不到路径，开关也只存会话。
const MULTI_INFO = {
  ok: true, configured: true, total: 27, count: 27,
  name: '3 份词表',
  lists: [
    { ok: true, count: 12, error: '', truncated: false },
    { ok: false, count: 0, error: '文件不存在', truncated: false },
    { ok: true, count: 15, error: '', truncated: true }
  ]
};
const MULTI_INFO_TWO = { ...MULTI_INFO, lists: [MULTI_INFO.lists[0], MULTI_INFO.lists[2]] };

const BASE_IDS = [
  'proofread-backdrop', 'proofread-scope', 'proofread-wordlist-text', 'proofread-busy',
  'btn-proofread-run', 'proofread-summary', 'proofread-results', 'find-backdrop',
  'btn-proofread', 'btn-proofread-close', 'proofread-rules',
  // 1.7.0 F3c：多份校对词表（列表容器 / 会话内提示 / 添加 / 单份选择）
  'proofread-wordlists', 'proofread-wordlists-note', 'btn-proofread-add', 'btn-proofread-pick'
];

function makeChapters() {
  return [
    { id: 'c1', name: '第一章', file: 'c1.txt' },
    { id: 'c2', name: '第二章', file: 'c2.txt' }
  ];
}

function build(options = {}) {
  const dom = options.dom || makeDocument();
  for (const id of BASE_IDS) dom.ensure(id);
  dom.map.get('proofread-backdrop').classList.add('hidden');
  dom.map.get('find-backdrop').classList.add('hidden');
  // 范围下拉的 value 才是运行时事实来源（proofreadScope() 读 DOM）
  dom.map.get('proofread-scope').value = options.scope === undefined ? 'current' : options.scope;
  globalThis.document = dom.doc;
  const state = {
    bookPath: options.bookPath === undefined ? '/书库/书甲' : options.bookPath,
    chapters: options.chapters === undefined ? makeChapters() : options.chapters,
    index: options.index === undefined ? 0 : options.index,
    proofreadScope: options.scope === undefined ? 'current' : options.scope,
    proofreadBusy: false,
    proofread: null,
    proofreadWordList: options.wordList === undefined ? null : options.wordList,
    proofreadWordsDraft: '',
    proofreadWordsInfo: null,
    globalConfig: {},
    config: options.config || {}
  };
  const calls = {
    proofreadWordsInfo: 0, proofreadBook: [], proofreadText: [], pickProofreadWords: 0, setConfig: [],
    addProofreadWordlist: 0, removeProofreadWordlist: [],
    toast: [], closeFindPanel: 0, renderProofreadSettings: 0, hideHeaderMenus: 0, effectiveConfig: 0,
    switchChapter: [], scrollCaretIntoView: []
  };
  const api = {
    async proofreadWordsInfo() {
      calls.proofreadWordsInfo += 1;
      if (options.wordInfoError) throw new Error(options.wordInfoError);
      return options.wordInfo === undefined ? { ok: true, name: '校对词表.txt', count: 10 } : options.wordInfo;
    },
    async proofreadBook(...args) {
      calls.proofreadBook.push(args);
      if (options.proofreadError) throw new Error(options.proofreadError);
      return options.bookResult || {
        total: 2, chapterCount: 2, chapterHitCount: 1, skippedChapters: 0,
        byRule: { 'halfwidth-punct': 2 }, issues: []
      };
    },
    async proofreadText(text, optionsArg) {
      calls.proofreadText.push([text, optionsArg]);
      if (options.proofreadError) throw new Error(options.proofreadError);
      return options.textResult || {
        total: 1, byRule: { 'repeat-word': 1 }, truncated: false,
        issues: [{ rule: 'repeat-word', index: 2, length: 2, match: '的的', message: '重复用词', line: 1, column: 3, snippet: { before: '正文', match: '的的', after: '内容', ellipsisStart: true, ellipsisEnd: true } }]
      };
    },
    async pickProofreadWords() {
      calls.pickProofreadWords += 1;
      if (options.pickError) throw new Error(options.pickError);
      return options.picked === undefined ? { ok: true, path: '/词表/校对.txt', name: '校对词表.txt', count: 10 } : options.picked;
    },
    async setConfig(patch) {
      calls.setConfig.push(patch);
      return { proofreadWordsPath: patch.proofreadWordsPath };
    },
    // 1.7.0 F3c：多份词表（主进程回包 = 最新 info + added / removed / code）
    async addProofreadWordlist() {
      calls.addProofreadWordlist += 1;
      if (options.addError) throw new Error(options.addError);
      if (options.addResult !== undefined) return options.addResult;
      return { canceled: false, added: true, ...MULTI_INFO };
    },
    async removeProofreadWordlist(index, expectedCount) {
      calls.removeProofreadWordlist.push([index, expectedCount]);
      if (options.removeError) throw new Error(options.removeError);
      if (options.removeResult !== undefined) return options.removeResult;
      return { canceled: false, removed: true, ...MULTI_INFO_TWO };
    }
  };
  const editorEl = makeEl('textarea');
  editorEl.value = options.text === undefined ? '正文的的内容' : options.text;
  const host = {
    $: dom.$,
    state,
    api,
    call: async (fn, ...args) => fn(...args),
    toast(message, kind) { calls.toast.push([message, kind]); },
    peers: {
      closeFindPanel() { calls.closeFindPanel += 1; },
      renderProofreadSettings() { calls.renderProofreadSettings += 1; }
    },
    resultJump: require('../renderer/result-jump-ui'),
    nav: {
      chapterTitle: (index, name) => chaptersLib.formatTitle(state.meta || null, index, name),
      editorEl,
      async switchChapter(index) {
        calls.switchChapter.push(index);
        if (options.switchFails) return { ok: false };
        if (options.switchCancel) return { ok: false, canceled: true };
        state.index = index;
        return { ok: true };
      }
    },
    view: {
      effectiveConfig() { calls.effectiveConfig += 1; return state.config; },
      hideHeaderMenus() { calls.hideHeaderMenus += 1; },
      scrollCaretIntoView(pos) { calls.scrollCaretIntoView.push(pos); }
    },
    // WP-15（V202）：回执按发起时的书 / 章身份结算
    staleGuard
  };
  const ui = proofreadUi.create(host);
  return { ui, host, state, dom, calls, editorEl };
}

// ---------- host 契约 ----------
test('host 契约：10 个成员 + 分组内每个真实依赖；缺任何一个都抛 TypeError', () => {
  assert.deepEqual([...proofreadUi.REQUIRED_HOST].sort(), ['$', 'api', 'call', 'nav', 'peers', 'resultJump', 'staleGuard', 'state', 'toast', 'view']);
  assert.equal(proofreadUi.REQUIRED_HOST.length, 10);
  const ctx = build();
  assert.doesNotThrow(() => proofreadUi.create(ctx.host));
  assert.throws(() => proofreadUi.create(null), /createProofreadUi 需要 host 对象/);
  for (const key of proofreadUi.REQUIRED_HOST) {
    const broken = { ...ctx.host };
    delete broken[key];
    assert.throws(() => proofreadUi.create(broken), new RegExp('host 缺少 ' + key.replace('$', '\\$')), '缺 ' + key);
  }
  for (const key of ['closeFindPanel', 'renderProofreadSettings']) {
    const broken = { ...ctx.host, peers: { ...ctx.host.peers } };
    delete broken.peers[key];
    assert.throws(() => proofreadUi.create(broken), new RegExp('host\\.peers 缺少 ' + key));
  }
  for (const key of ['chapterTitle', 'editorEl', 'switchChapter']) {
    const broken = { ...ctx.host, nav: { ...ctx.host.nav } };
    delete broken.nav[key];
    assert.throws(() => proofreadUi.create(broken), new RegExp('host\\.nav 缺少 ' + key));
  }
  for (const key of ['effectiveConfig', 'hideHeaderMenus', 'scrollCaretIntoView']) {
    const broken = { ...ctx.host, view: { ...ctx.host.view } };
    delete broken.view[key];
    assert.throws(() => proofreadUi.create(broken), new RegExp('host\\.view 缺少 ' + key));
  }
  assert.throws(() => proofreadUi.create({ ...ctx.host, peers: 'x' }), /host\.peers 必须是对象/);
});

test('create() 只建表：不碰 DOM / 不注册事件 / 不建定时器，交出 11 个入口（A4-PANEL-03 增作废出口）', () => {
  const dom = makeDocument();
  const ctx = build({ dom });
  assert.equal(dom.lookups, 0, 'create() 一次 $ 都不该调');
  assert.deepEqual(Object.keys(ctx.ui).sort(), [
    'addProofreadWordlist', 'closeProofreadPanel', 'currentChapterRef', 'invalidateChapterScopedProofread',
    'matchRangeAt', 'openProofreadPanel', 'pickProofreadWords', 'proofreadScope', 'proofreadWordListText',
    'refreshProofreadWordList', 'removeProofreadWordlist', 'renderProofreadWordList', 'runProofread',
    'setupProofreadUi', 'toggleProofreadList'
  ]);
  assert.equal(moduleCode.includes('setInterval'), false);
});

// ---------- 词表状态文案 ----------
test('proofreadWordListText：未读数 / 未配置 / 读失败 / 正常 / 各种忽略项 的文案逐字钉住', () => {
  const { ui } = build();
  assert.equal(ui.proofreadWordListText(null), '正在读取校对词表…');
  assert.match(ui.proofreadWordListText({ ok: false, code: 'GLOSSARY_NOT_CONFIGURED' }), /还没有指定校对词表/);
  assert.equal(ui.proofreadWordListText({ ok: false, message: '文件没了' }), '文件没了');
  assert.equal(ui.proofreadWordListText({ ok: false }), '校对词表读取失败');
  assert.equal(
    ui.proofreadWordListText({ ok: true, name: '词表.txt', count: 8 }),
    '校对词表：词表.txt（8 个词）'
  );
  assert.equal(
    ui.proofreadWordListText({ ok: true, name: '词表.txt', count: 8, stats: { suggestions: 3 } }),
    '校对词表：词表.txt（8 个词，3 个带建议）'
  );
  assert.equal(
    ui.proofreadWordListText({
      ok: true, name: '词表.txt', count: 8,
      stats: { duplicates: 1, tooLong: 2, invalid: 3, comments: 4, truncated: true }
    }),
    '校对词表：词表.txt（8 个词）（已忽略 1 个重复、2 行超长、3 行没有词、4 行注释、超过 5000 个只取前 5000 个）'
  );
});

test('refreshProofreadWordList：成功写 state + 渲染文案；失败写回错误结构并加 warn', async () => {
  const dom = makeDocument();
  const ctx = build({ dom });
  const info = await ctx.ui.refreshProofreadWordList();
  assert.equal(ctx.calls.proofreadWordsInfo, 1);
  assert.deepEqual(info, { ok: true, name: '校对词表.txt', count: 10 });
  assert.equal(ctx.state.proofreadWordList, info);
  const textEl = dom.map.get('proofread-wordlist-text');
  assert.equal(textEl.textContent, '校对词表：校对词表.txt（10 个词）');
  assert.equal(textEl.classList.contains('warn'), false);

  const failDom = makeDocument();
  const fail = build({ dom: failDom, wordInfoError: 'EACCES' });
  const failInfo = await fail.ui.refreshProofreadWordList();
  assert.equal(failInfo.ok, false);
  assert.match(failInfo.message, /读取校对词表失败：EACCES/);
  assert.equal(failDom.map.get('proofread-wordlist-text').classList.contains('warn'), true);
});

// ---------- matchRangeAt ----------
test('matchRangeAt：位置对上 / 附近找到 / 找不到落回原位置 / 空 match 用 length / 坏输入都不崩', () => {
  const { ui } = build();
  const text = '0123456789abcdefghij';
  assert.deepEqual(ui.matchRangeAt(text, { index: 2, match: '234' }), { start: 2, end: 5 });
  // 原位置对不上，但在附近（往回 500 字）能再找到一次（text 里 'ab' 在 10）
  assert.deepEqual(ui.matchRangeAt(text, { index: 8, match: 'ab' }), { start: 10, end: 12 });
  // 附近也没有：落在原位置
  assert.deepEqual(ui.matchRangeAt(text, { index: 20, match: 'zzz' }), { start: 20, end: 20 });
  // 空 match：按 length 取（至少 1，最多到文末）
  assert.deepEqual(ui.matchRangeAt('abc', { index: 1, length: 2 }), { start: 1, end: 3 });
  assert.deepEqual(ui.matchRangeAt('abc', { index: 99, length: 2 }), { start: 3, end: 4 }, '位置夹到文末，长度至少 1');
  // 坏输入
  assert.deepEqual(ui.matchRangeAt(null, { index: 0, match: 'a' }), { start: 0, end: 0 });
  assert.deepEqual(ui.matchRangeAt('abc', {}), { start: 0, end: 1 });
});

// ---------- 面板开 / 关 / 范围 ----------
test('openProofreadPanel：没书 → 警告 toast 并返回 false，不碰面板', async () => {
  const ctx = build({ bookPath: null });
  assert.equal(await ctx.ui.openProofreadPanel(), false);
  assert.deepEqual(ctx.calls.toast, [['先打开一本书再校对', 'warn']]);
  assert.deepEqual(ctx.calls.proofreadText, []);
});

test('openProofreadPanel：收顶栏菜单、关查找框、回填范围、显示面板、先读词表再自动跑一次', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, scope: 'book' });
  dom.map.get('find-backdrop').classList.remove('hidden');
  const res = await ctx.ui.openProofreadPanel();
  assert.equal(res, true);
  assert.equal(ctx.calls.hideHeaderMenus, 1);
  assert.equal(ctx.calls.closeFindPanel, 1, '查找面板开着要先关');
  assert.equal(dom.map.get('proofread-scope').value, 'book');
  assert.equal(dom.map.get('proofread-backdrop').classList.contains('hidden'), false);
  assert.equal(ctx.calls.proofreadWordsInfo, 1);
  assert.equal(ctx.calls.proofreadBook.length, 1, '打开后按范围自动跑一次（scope=book 走整本）');
});

test('closeProofreadPanel / proofreadScope：收起面板；范围只认 book / current', () => {
  const dom = makeDocument();
  const ctx = build({ dom });
  dom.map.get('proofread-backdrop').classList.remove('hidden');
  ctx.ui.closeProofreadPanel();
  assert.equal(dom.map.get('proofread-backdrop').classList.contains('hidden'), true);
  assert.equal(ctx.ui.proofreadScope(), 'current');
  dom.map.get('proofread-scope').value = 'book';
  assert.equal(ctx.ui.proofreadScope(), 'book');
  dom.map.get('proofread-scope').value = '怪值';
  assert.equal(ctx.ui.proofreadScope(), 'current');
});

test('currentChapterRef：没章节返回 null；否则带 chapterId / chapterFile / 编辑区最新正文', () => {
  const empty = build({ chapters: [] });
  assert.equal(empty.ui.currentChapterRef(), null);
  const ctx = build({ text: '编辑区里的正文' });
  assert.deepEqual(ctx.ui.currentChapterRef(), { chapterId: 'c1', chapterFile: 'c1.txt', text: '编辑区里的正文' });
});

// ---------- 跑校对 ----------
test('runProofread：没书 / 没章节 / 忙碌 三种早退', async () => {
  const noBook = build({ bookPath: null });
  noBook.dom.map.get('proofread-summary');
  assert.deepEqual(await noBook.ui.runProofread(), { ok: false, message: '没有章节' });
  assert.equal(noBook.dom.map.get('proofread-summary').textContent, '这本书里还没有章节');

  const busy = build();
  busy.state.proofreadBusy = true;
  assert.deepEqual(await busy.ui.runProofread(), { ok: false, message: '正在校对中' });
  assert.deepEqual(busy.calls.proofreadText, []);
});

test('runProofread（当前章）：用编辑区内容调 proofreadText，结果补上章信息并渲染摘要 / 列表', async () => {
  const dom = makeDocument();
  const ctx = build({ dom });
  const res = await ctx.ui.runProofread();
  assert.equal(res.ok, true);
  assert.equal(res.total, 1);
  assert.equal(res.scope, 'current');
  assert.deepEqual(ctx.calls.proofreadText, [
    ['正文的的内容', { rules: { ...DEFAULT_RULES } }]
  ]);
  const payload = ctx.state.proofread;
  assert.equal(payload.scope, 'current');
  assert.equal(payload.chapterId, 'c1');
  assert.equal(payload.chapterIndex, 0);
  assert.equal(payload.chapterName, '第一章');
  assert.deepEqual(payload.chapters, [{
    chapterId: 'c1', chapterIndex: 0, name: '第一章', total: 1, byRule: { 'repeat-word': 1 }, truncated: false
  }]);
  assert.equal(dom.map.get('proofread-summary').textContent, '本章共 1 处可疑：重复用词 1');
  const box = dom.map.get('proofread-results');
  assert.equal(box.children.length, 1);
  const row = box.children[0];
  assert.equal(row.className, 'proofread-result');
  assert.equal(row.dataset.rule, 'repeat-word');
  assert.equal(row.dataset.chapterId, 'c1');
  assert.equal(row.dataset.index, '2');
  assert.equal(row.children[0].children[0].textContent, '重复用词', '当前章不显示章名');
  assert.equal(row.children[1].textContent, '重复用词');
  assert.equal(row.children[2].children[0].textContent, '…');
  assert.equal(row.children[2].children[1].textContent, '正文');
  assert.equal(row.children[2].children[2].tagName, 'mark');
  assert.equal(row.children[2].children[2].textContent, '的的');
  assert.equal(row.children[2].children[3].textContent, '内容');
  assert.equal(row.children[2].children[4].textContent, '…');
  assert.equal(dom.map.get('proofread-busy').classList.contains('hidden'), true, '跑完收起忙碌态');
  assert.equal(dom.map.get('btn-proofread-run').disabled, false);
});

test('runProofread（整本）：调 proofreadBook 并带上「当前章编辑区内容」override；scope=book', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, scope: 'book', text: '未保存的当前章' });
  const res = await ctx.ui.runProofread();
  assert.equal(res.ok, true);
  assert.equal(ctx.state.proofreadScope, 'book');
  assert.equal(ctx.calls.proofreadBook.length, 1);
  const [bookPath, opts, override] = ctx.calls.proofreadBook[0];
  assert.equal(bookPath, '/书库/书甲');
  assert.deepEqual(opts, { rules: { ...DEFAULT_RULES } });
  assert.deepEqual(override, { chapterId: 'c1', chapterFile: 'c1.txt', text: '未保存的当前章' });
  assert.equal(ctx.state.proofread.scope, 'book');
  assert.equal(dom.map.get('proofread-summary').textContent, '全书 2 章共 2 处可疑，涉及 1 章：半角标点 2');
});

// SE-02（五-L19）：整本校对在途时把范围切到「当前章」—— change 处理器已收起旧结果并写
// 「已切到当前这一章…」，但旧实现在落地只复核书 / 章身份、不核 scope：整本回包又把
// 摘要 / 列表按整本画回来，下拉框却写着「当前章」，两套口径在面板上交替。
test('SE-02（五-L19）：整本跑在途切范围，旧范围结果不再画回、摘要保留切换提示', async () => {
  const ctx = build({ scope: 'book' });
  let release;
  ctx.host.api.proofreadBook = () => new Promise((resolve) => { release = resolve; });
  const pending = ctx.ui.runProofread();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.state.proofreadBusy, true);
  // 作者在整本跑在途时把范围切到当前章（= change 处理器做的那三件事）
  ctx.dom.map.get('proofread-scope').value = 'current';
  ctx.state.proofreadScope = 'current';
  ctx.state.proofread = null;
  ctx.dom.map.get('proofread-results').innerHTML = '';
  const switchHint = '已切到当前这一章：点「开始校对」检查编辑区里的最新内容。';
  ctx.dom.map.get('proofread-summary').textContent = switchHint;
  release({ total: 2, chapterCount: 2, chapterHitCount: 1, skippedChapters: 0, byRule: {}, issues: [] });
  const res = await pending;
  assert.equal(res.stale, true);
  assert.equal(ctx.state.proofread, null, '旧范围的整本结果不许写回');
  assert.equal(ctx.dom.map.get('proofread-results').innerHTML, '', '列表保持清空');
  assert.equal(ctx.dom.map.get('proofread-summary').textContent, switchHint, '摘要保留切换提示，不被旧结果覆盖');
  assert.equal(ctx.state.proofreadBusy, false);

  // 对照：范围没变的整本跑照旧落地（不许把正常结果也判成 stale）
  const ok = build({ scope: 'book' });
  const done = await ok.ui.runProofread();
  assert.equal(done.stale, undefined);
  assert.equal(ok.state.proofread.scope, 'book');
});

// RPAN-A-03（第五轮审计）：整本校对在途时关面板，迟到回执不许画回（隐藏 DOM / 重开面板都会看到
// 不属于当前这一轮的结果）。close 推进面板世代，run 回包时世代对不上整份丢弃。
test('RPAN-A-03：关掉面板会作废在途校对，迟到的整本结果不画回', async () => {
  const ctx = build({ scope: 'book' });
  let release;
  ctx.host.api.proofreadBook = () => new Promise((resolve) => { release = resolve; });
  const pending = ctx.ui.runProofread();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.state.proofreadBusy, true, '整本跑在途');
  const summaryBefore = ctx.dom.map.get('proofread-summary').textContent;
  assert.match(summaryBefore, /正在通读全书/);
  // 作者点「关闭」：面板收起，在途任务作废
  ctx.ui.closeProofreadPanel();
  assert.equal(ctx.dom.map.get('proofread-backdrop').classList.contains('hidden'), true);
  release({ total: 1, chapterCount: 2, chapterHitCount: 1, skippedChapters: 0, byRule: { dash: 1 }, issues: [] });
  const res = await pending;
  assert.equal(res.stale, true);
  assert.equal(ctx.state.proofread, null, '关掉面板后迟到的结果不许写进 state');
  assert.equal(ctx.dom.map.get('proofread-results').innerHTML, '', '隐藏列表也不许被旧结果填充');
  assert.equal(ctx.state.proofreadBusy, false, '收尾要把忙碌指示关掉，重开面板才能再跑');

  // 对照：没关面板的正常整本跑照旧落地
  const ok = build({ scope: 'book' });
  const done = await ok.ui.runProofread();
  assert.equal(done.ok, true);
});

test('RPAN-A-03：busy 期间重开面板 → 显示忙碌态，不停在旧结果 / 不假装空闲', async () => {
  const ctx = build({ scope: 'book' });
  let release;
  let started = 0;
  ctx.host.api.proofreadBook = () => {
    started += 1;
    return new Promise((resolve) => { release = resolve; });
  };
  ctx.dom.map.get('proofread-backdrop').classList.remove('hidden');
  const pending = ctx.ui.runProofread();
  await new Promise((resolve) => setImmediate(resolve));
  // 关掉再重开（主进程那轮还没回来）
  ctx.ui.closeProofreadPanel();
  const reopened = await ctx.ui.openProofreadPanel();
  assert.equal(reopened, true);
  assert.equal(ctx.state.proofreadBusy, true, '重开时仍是忙碌态');
  assert.match(ctx.dom.map.get('proofread-summary').textContent, /正在通读全书/);
  assert.equal(ctx.dom.map.get('proofread-busy').classList.contains('hidden'), false);
  assert.equal(started, 1, '重开面板不许并发再发一轮');
  release({ total: 0, chapterCount: 1, chapterHitCount: 0, skippedChapters: 0, byRule: {}, issues: [] });
  await pending;
  assert.equal(ctx.state.proofread, null, '旧一轮结果被作废');
  assert.equal(ctx.state.proofreadBusy, false);
  // V221-PANEL-01：回执作废后摘要也要从「正在通读…」结算掉，按钮恢复可点（不许永久忙碌文案）
  assert.doesNotMatch(ctx.dom.map.get('proofread-summary').textContent, /正在通读全书|正在检查当前章/);
  assert.equal(ctx.dom.map.get('proofread-summary').textContent, '上一轮校对已作废（面板重开过），请重新校对');
  assert.equal(ctx.dom.map.get('btn-proofread-run').disabled, false, '这一轮结束后按钮要可点');
  assert.equal(ctx.dom.map.get('proofread-results').innerHTML, '', '作废结果不许画回列表');
});

test('runProofread：整本 0 处 / 跳过缺文件章节 的摘要文案', async () => {
  const ctx = build({ scope: 'book', bookResult: { total: 0, chapterCount: 5, chapterHitCount: 0, skippedChapters: 2, byRule: {}, issues: [] } });
  await ctx.ui.runProofread();
  assert.equal(ctx.dom.map.get('proofread-summary').textContent, '全书 5 章没有发现可疑的地方（跳过 2 个缺文件的章节）');
});

test('B4/WP-27：正文超过校对规模闸时，摘要如实说明「只校对了前 100 万字」', async () => {
  // 当前章：proofreadText 回包带 tooLarge
  const current = build({
    textResult: { total: 2, byRule: { dash: 2 }, truncated: false, tooLarge: true, issues: [] }
  });
  await current.ui.runProofread();
  assert.equal(
    current.dom.map.get('proofread-summary').textContent,
    '本章共 2 处可疑：破折号 2（正文超过 100 万字，只校对了前 100 万字）'
  );
  // 整本：book:proofread 汇总的 tooLarge
  const book = build({
    scope: 'book',
    bookResult: { total: 0, chapterCount: 3, chapterHitCount: 0, skippedChapters: 0, byRule: {}, issues: [], tooLarge: true }
  });
  await book.ui.runProofread();
  assert.equal(
    book.dom.map.get('proofread-summary').textContent,
    '全书 3 章没有发现可疑的地方（正文超过 100 万字，只校对了前 100 万字）'
  );
});

test('runProofread：当前章 0 处的说明文案（解释只查什么）', async () => {
  const ctx = build({ textResult: { total: 0, byRule: {}, truncated: false, issues: [] } });
  await ctx.ui.runProofread();
  assert.equal(
    ctx.dom.map.get('proofread-summary').textContent,
    '本章没有发现可疑的地方（只检查空白、标点、段落长度、重复用词和你的校对词表，不判断文字好坏）'
  );
  const empty = ctx.dom.map.get('proofread-results').children[0];
  assert.equal(empty.className, 'proofread-empty');
  assert.equal(empty.textContent, '这一章没有发现可疑的地方');
});

test('runProofread：失败 → 摘要「校对失败：」+ 清空列表 + 收起忙碌态', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, proofreadError: '主进程炸了' });
  dom.map.get('proofread-results').appendChild(makeEl('div'));
  const res = await ctx.ui.runProofread();
  assert.deepEqual(res, { ok: false, message: '主进程炸了' });
  assert.equal(dom.map.get('proofread-summary').textContent, '校对失败：主进程炸了');
  assert.equal(dom.map.get('proofread-results').children.length, 0);
  assert.equal(ctx.state.proofread, null);
  assert.equal(dom.map.get('proofread-busy').classList.contains('hidden'), true);
});

test('结果列表：整本时每行带章名；明细超过 300 条时给截断提示', async () => {
  const issues = [];
  for (let i = 0; i < 305; i += 1) {
    issues.push({ rule: 'long-paragraph', index: i, match: 'x', message: '超长', line: i + 1, column: 1, chapterId: 'c1', chapterIndex: 0, chapterName: '第一章' });
  }
  const ctx = build({
    scope: 'book',
    bookResult: { total: 305, chapterCount: 1, chapterHitCount: 1, skippedChapters: 0, byRule: { 'long-paragraph': 305 }, issues }
  });
  await ctx.ui.runProofread();
  const box = ctx.dom.map.get('proofread-results');
  assert.equal(box.children.length, 301, '300 条明细 + 1 条「还有…」提示');
  const firstHead = box.children[0].children[0];
  assert.equal(firstHead.children.length, 3, '整本结果行：规则 + 章名 + 位置');
  assert.equal(firstHead.children[1].className, 'proofread-chapter');
  assert.equal(firstHead.children[1].textContent, chaptersLib.formatTitle(null, 0, '第一章'));
  const more = box.children[300];
  assert.equal(more.className, 'proofread-more');
  assert.equal(more.textContent, '还有 5 条没有显示（一次最多列 300 条；可以先只校对当前章）');
});

test('结果列表：点一行 → 同章直接按 index + match 选中并滚动', async () => {
  const dom = makeDocument();
  const ctx = build({ dom });
  await ctx.ui.runProofread();
  const row = dom.map.get('proofread-results').children[0];
  row._fire('click');
  await flush();
  assert.equal(ctx.editorEl._focus, 1);
  assert.equal(ctx.editorEl.selectionStart, 2, '同章：按 index + match 定位');
  assert.equal(ctx.editorEl.selectionEnd, 4);
  assert.deepEqual(ctx.calls.scrollCaretIntoView, [2]);
  assert.deepEqual(ctx.calls.switchChapter, []);
});

test('结果列表：跨章结果 → 先 switchChapter 再选中；切章被取消 / 失败就停住；章节已删 toast 提示', async () => {
  // 跨章成功
  const cross = build({ scope: 'book' });
  cross.dom.map.get('proofread-backdrop').classList.remove('hidden');
  const bookIssue = { rule: 'repeat-word', index: 1, length: 2, match: '的的', message: '重复用词', line: 1, column: 1, chapterId: 'c2', chapterIndex: 1, chapterName: '第二章' };
  cross.host.api.proofreadBook = async () => ({ total: 1, chapterCount: 2, chapterHitCount: 1, skippedChapters: 0, byRule: { 'repeat-word': 1 }, issues: [bookIssue] });
  await cross.ui.runProofread();
  cross.dom.map.get('proofread-results').children[0]._fire('click');
  await flush();
  assert.deepEqual(cross.calls.switchChapter, [1]);
  assert.equal(cross.editorEl.selectionStart, 2);

  // 切章被取消：不选中、不滚
  const canceled = build({ scope: 'book', switchCancel: true });
  canceled.host.api.proofreadBook = async () => ({ total: 1, chapterCount: 2, chapterHitCount: 1, skippedChapters: 0, byRule: { 'repeat-word': 1 }, issues: [bookIssue] });
  await canceled.ui.runProofread();
  canceled.dom.map.get('proofread-results').children[0]._fire('click');
  await flush();
  assert.deepEqual(canceled.calls.scrollCaretIntoView, []);
  assert.deepEqual(canceled.calls.switchChapter, [1]);

  // 章节已删除：toast 提示，不切章
  const gone = build({ scope: 'book' });
  gone.host.api.proofreadBook = async () => ({ total: 1, chapterCount: 2, chapterHitCount: 1, skippedChapters: 0, byRule: { 'repeat-word': 1 }, issues: [{ ...bookIssue, chapterId: 'gone', chapterIndex: 0 }] });
  await gone.ui.runProofread();
  gone.dom.map.get('proofread-results').children[0]._fire('click');
  await flush();
  assert.deepEqual(gone.calls.toast, [['这一章已经不存在了', 'warn']]);
  assert.deepEqual(gone.calls.switchChapter, []);
});

test('pickProofreadWords：取消 / 词表不可用 / persist=false 只进草稿 / persist=true 立刻写配置并按需重跑', async () => {
  const cancel = build({ picked: { canceled: true } });
  assert.deepEqual(await cancel.ui.pickProofreadWords({ persist: false }), { canceled: true });
  assert.deepEqual(cancel.calls.setConfig, []);

  const bad = build({ picked: { ok: false, message: '编码坏了' } });
  assert.deepEqual(await bad.ui.pickProofreadWords(), { ok: false, message: '编码坏了' });
  assert.deepEqual(bad.calls.toast, [['这个词表不能用：编码坏了', 'error']]);

  const draft = build();
  const picked = await draft.ui.pickProofreadWords({ persist: false });
  assert.equal(picked.ok, true);
  assert.equal(draft.state.proofreadWordsDraft, '/词表/校对.txt');
  assert.equal(draft.state.proofreadWordsInfo, picked);
  assert.equal(draft.state.proofreadWordList, picked);
  assert.equal(draft.calls.renderProofreadSettings, 1);
  assert.deepEqual(draft.calls.toast, [['已选择校对词表：校对词表.txt（10 个词）', undefined]]);
  assert.deepEqual(draft.calls.setConfig, []);

  const persist = build();
  await persist.ui.pickProofreadWords({ persist: true });
  assert.deepEqual(persist.calls.setConfig, [{ proofreadWordsPath: '/词表/校对.txt' }]);
  assert.equal(persist.calls.effectiveConfig, 1);
  assert.equal(persist.state.proofreadWordsDraft, '/词表/校对.txt');
  assert.equal(persist.calls.proofreadText.length, 0, '面板没开就不重跑');

  // 面板开着 + persist → 选完自动重跑
  const open = build();
  open.dom.map.get('proofread-backdrop').classList.remove('hidden');
  await open.ui.pickProofreadWords({ persist: true });
  assert.equal(open.calls.proofreadText.length, 1);

  const fail = build({ pickError: '磁盘满' });
  assert.deepEqual(await fail.ui.pickProofreadWords(), { ok: false, message: '磁盘满' });
  assert.deepEqual(fail.calls.toast, [['选择校对词表失败：磁盘满', 'error']]);
});

// ---------- 事件绑定 ----------
test('setupProofreadUi：3 个按钮 + 范围 change 全部注册；范围切换清结果并按范围给提示', async () => {
  const dom = makeDocument();
  const ctx = build({ dom });
  ctx.ui.setupProofreadUi();
  for (const id of ['btn-proofread', 'btn-proofread-run', 'btn-proofread-close']) {
    assert.equal(dom.map.get(id)._listeners.length, 1, id + ' 注册一次');
    assert.equal(dom.map.get(id)._listeners[0].type, 'click');
  }
  const scope = dom.map.get('proofread-scope');
  assert.deepEqual(scope._listeners.map((l) => l.type), ['change']);

  scope.value = 'book';
  scope._fire('change');
  assert.equal(ctx.state.proofreadScope, 'book');
  assert.equal(ctx.state.proofread, null);
  assert.equal(dom.map.get('proofread-summary').textContent, '已切到整本书：点「开始校对」通读全书（只读，缺文件的章节会跳过）。');
  scope.value = 'current';
  scope._fire('change');
  assert.equal(dom.map.get('proofread-summary').textContent, '已切到当前这一章：点「开始校对」检查编辑区里的最新内容。');

  // 关闭按钮
  dom.map.get('btn-proofread-close')._fire('click');
  assert.equal(dom.map.get('proofread-backdrop').classList.contains('hidden'), true);
});

// ---------- 静态闸门 ----------
test('静态闸门：renderer.js 不再内嵌校对实现，只剩装配与转发', () => {
  for (const shape of [
    'function proofreadWordListText(',
    'async function refreshProofreadWordList(',
    'async function openProofreadPanel(',
    'function closeProofreadPanel(',
    'function proofreadScope(',
    'function currentChapterRef(',
    'function matchRangeAt(',
    'async function runProofread(',
    'async function pickProofreadWords(',
    'function renderProofreadResults('
  ]) {
    assert.equal(rendererSrc.includes(shape), false, 'renderer.js 里还有第二份：' + shape);
  }
  assert.equal(rendererSrc.split('proofreadUiModule.create(').length - 1, 1, '装配只许一处');
  assert.ok(rendererSrc.includes('const proofreadUiModule = window.CWProofreadUi;'));
  for (const line of [
    '    $, state, api, call, toast,',
    '    peers: { closeFindPanel, renderProofreadSettings: () => renderProofreadSettings() },',
    '    nav: { chapterTitle, editorEl, switchChapter },',
    '    view: { effectiveConfig, hideHeaderMenus, scrollCaretIntoView }'
  ]) {
    assert.ok(rendererSrc.includes(line), '装配少了：' + line);
  }
  assert.ok(rendererSrc.includes(
    'const { proofreadWordListText, refreshProofreadWordList, openProofreadPanel, closeProofreadPanel, proofreadScope, currentChapterRef, matchRangeAt, runProofread, pickProofreadWords, setupProofreadUi } = proofreadUi;'
  ), '10 个入口按原名解构');
  // 绑定块搬走：renderer 里不再注册校对 3 按钮 / 范围 change，只留一次 setup 调用
  for (const id of ['btn-proofread', 'btn-proofread-run', 'btn-proofread-close', 'proofread-scope']) {
    assert.equal(rendererSrc.includes(`$('${id}').addEventListener`), false, '绑定应该只在模块里：' + id);
  }
  assert.equal(rendererSrc.split('setupProofreadUi();').length - 1, 1, 'setup 只调一次');
  // Esc 动作表 / 查找替换 / 敏感词 / 设置 / 测试钩子仍按名字取
  assert.match(rendererSrc, /'close-proofread': \(\) => closeProofreadPanel\(\),/);
  assert.ok(rendererSrc.includes('proofreadWordListText'), '设置域仍按名字用 proofreadWordListText');
  assert.ok(rendererSrc.includes('refreshProofreadWordList'), '设置域仍按名字用 refreshProofreadWordList');
  assert.ok(rendererSrc.includes('pickProofreadWords'), '设置面板按钮仍按名字用 pickProofreadWords');
  assert.ok(rendererSrc.includes('currentChapterRef') && rendererSrc.includes('matchRangeAt'), '敏感词域仍按名字用两个共享定位函数');
  for (const key of ['proofreadWordListText', 'refreshProofreadWordList', 'openProofreadPanel', 'closeProofreadPanel', 'proofreadScope', 'runProofread']) {
    assert.match(rendererSrc, new RegExp('^      ' + key + ',$', 'm'), 'testHooksScope 少了 ' + key);
  }
});

test('静态闸门：index.html 在 renderer.js 之前加载 proofread-ui.js，且只加载一次', () => {
  const at = indexSrc.indexOf('<script src="proofread-ui.js"></script>');
  const rendererAt = indexSrc.indexOf('<script src="renderer.js"></script>');
  assert.notEqual(at, -1);
  assert.ok(at < rendererAt);
  assert.equal(indexSrc.split('proofread-ui.js').length - 1, 1);
});

test('静态闸门：模块不 require / 不摸 Electron·fs·网络，也不注册全局监听', () => {
  // A8（WP-32）：唯一允许的 require 是 UMD 的 Node 分支取 core/assert-host.js（浏览器走 window.CWAssertHost）；
  // 运行时代码仍不许 require 任何东西。
  // T8（三审·低）：UMD 分支闸门只留 tests/assert-host.test.js 一处（那里逐个模块核对 require / 全局名 / 工厂签名）。
  const runtimeCode = stripAssertHostBranch(moduleCode);
  for (const forbidden of ['require(', 'ipcRenderer', 'node:fs', 'child_process', 'localStorage', 'fetch(', 'window.', 'process.']) {
    assert.equal(runtimeCode.includes(forbidden), false, 'proofread-ui.js 不许出现 ' + forbidden);
  }
  assert.equal(/window\.addEventListener|document\.addEventListener/.test(moduleCode), false, '模块不注册全局监听');
  assert.equal((moduleCode.match(/setTimeout\(/g) || []).length, 0, '模块不建定时器');
});

test('UMD 浏览器分支：没有 module 的沙箱里挂到 window.CWProofreadUi，且不乱造别的全局', () => {
  const win = {};
  const context = vm.createContext(win);
  vm.runInContext(moduleSrc, context, { filename: 'renderer/proofread-ui.js' });
  assert.equal(typeof win.CWProofreadUi, 'object');
  assert.deepEqual(Object.keys(win.CWProofreadUi).sort(), ['REQUIRED_HOST', 'create']);
  assert.equal(win.CWProofreadUi.REQUIRED_HOST.length, 10);
  assert.equal(win.CWEditorMarksUi, undefined);
});

// ---------- 1.5.0 功能-2：规则开关 ----------

test('规则表一致性：面板画的 10 行与 core/proofread 的 RULE_ORDER / 文案 / 默认开关逐个对齐', async () => {
  const core = require('../core/proofread');
  const dom = makeDocument();
  const ctx = build({ dom });
  await ctx.ui.runProofread();
  const box = dom.map.get('proofread-rules');
  assert.deepEqual(box.children.map((row) => row.dataset.rule), [...core.RULE_ORDER]);
  assert.deepEqual(
    box.children.map((row) => row.children[0].textContent),
    core.RULE_ORDER.map((rule) => core.RULE_LABELS[rule])
  );
  assert.deepEqual(
    box.children.map((row) => row.getAttribute('aria-pressed') === 'true'),
    core.RULE_ORDER.map((rule) => core.DEFAULT_RULES[rule])
  );
});

test('规则开关：默认只关「中英间距」；命中数取本次 byRule，没跑过是「—」', async () => {
  const dom = makeDocument();
  const ctx = build({
    dom,
    textResult: {
      total: 3,
      byRule: { ellipsis: 2, dash: 1 },
      truncated: false,
      issues: []
    }
  });
  assert.deepEqual(ctx.dom.map.get('proofread-rules').children, [], 'create() 不画 DOM');
  await ctx.ui.runProofread();
  const box = dom.map.get('proofread-rules');
  const row = (rule) => box.children.find((item) => item.dataset.rule === rule);
  assert.equal(row('ellipsis').children[1].textContent, '2');
  assert.equal(row('dash').children[1].textContent, '1');
  assert.equal(row('cjk-latin-spacing').children[1].textContent, '0');
  assert.equal(row('cjk-latin-spacing').classList.contains('off'), true);
  assert.equal(row('cjk-latin-spacing').getAttribute('aria-pressed'), 'false');
  assert.equal(row('ellipsis').classList.contains('off'), false);
  assert.equal(row('ellipsis').getAttribute('aria-pressed'), 'true');
  // 每行给屏幕阅读器一份完整说明（名字 + 状态 + 本次命中数）
  assert.match(row('ellipsis').getAttribute('aria-label'), /省略号：已开启，本次命中 2 处/);
  assert.match(row('cjk-latin-spacing').getAttribute('aria-label'), /中英间距：已关闭，本次命中 0 处/);
});

test('规则开关：点一下翻转、立刻按新开关重跑，命中数跟着归零；再点回来恢复', async () => {
  let byRule = { ellipsis: 1, dash: 1 };
  const dom = makeDocument();
  const ctx = build({
    dom,
    textResult: { total: 2, byRule, truncated: false, issues: [] }
  });
  await ctx.ui.runProofread();
  // 模拟面板开着（真实流程是 openProofreadPanel 里去掉 hidden）
  dom.map.get('proofread-backdrop').classList.remove('hidden');
  const box = dom.map.get('proofread-rules');
  const row = (rule) => box.children.find((item) => item.dataset.rule === rule);
  assert.equal(ctx.calls.proofreadText.length, 1);

  // 关掉省略号：重跑一次，选项里 ellipsis=false
  row('ellipsis')._fire('click');
  assert.equal(ctx.state.proofreadRules.ellipsis, false);
  assert.equal(row('ellipsis').getAttribute('aria-pressed'), 'false');
  assert.equal(row('ellipsis').classList.contains('off'), true);
  await flush();
  await flush();
  assert.equal(ctx.calls.proofreadText.length, 2, '面板开着要立刻重跑');
  assert.deepEqual(ctx.calls.proofreadText[1][1], {
    rules: { ...DEFAULT_RULES, ellipsis: false }
  });

  // 再点回来
  row('ellipsis')._fire('click');
  assert.equal(ctx.state.proofreadRules.ellipsis, true);
  assert.equal(row('ellipsis').getAttribute('aria-pressed'), 'true');
  await flush();
  await flush();
  assert.equal(ctx.calls.proofreadText.length, 3);
  assert.deepEqual(ctx.calls.proofreadText[2][1], { rules: { ...DEFAULT_RULES } });
});

test('规则开关：面板没开时只改内存不跑校对；整本范围也带同一份开关', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, scope: 'book' });
  await ctx.ui.runProofread();
  assert.equal(ctx.calls.proofreadBook.length, 1);
  assert.deepEqual(ctx.calls.proofreadBook[0][1], { rules: { ...DEFAULT_RULES } });

  // 关掉面板再点：不再重跑
  dom.map.get('proofread-backdrop').classList.add('hidden');
  const box = dom.map.get('proofread-rules');
  box.children.find((item) => item.dataset.rule === 'dash')._fire('click');
  await flush();
  await flush();
  assert.equal(ctx.state.proofreadRules.dash, false);
  assert.equal(ctx.calls.proofreadBook.length, 1);
  // 不写配置：整段开关只在内存
  assert.equal(ctx.calls.setConfig.length, 0);
});

test('规则开关：校对进行中被点开关不吞点击，跑完立刻按最新开关补跑一次', async () => {
  const dom = makeDocument();
  const ctx = build({ dom });
  const original = ctx.host.api.proofreadText;
  let release;
  let calls = 0;
  ctx.host.api.proofreadText = async (...args) => {
    calls += 1;
    if (calls === 1) await new Promise((resolve) => { release = resolve; });
    return original(...args);
  };
  const opening = ctx.ui.openProofreadPanel();
  await flush();
  await flush();
  assert.equal(calls, 1);
  assert.equal(ctx.state.proofreadBusy, true, '第一轮还卡在 IPC 上');
  const box = dom.map.get('proofread-rules');
  box.children.find((row) => row.dataset.rule === 'ellipsis')._fire('click');
  assert.equal(ctx.state.proofreadRules.ellipsis, false);
  assert.equal(calls, 1, '正在跑时不并发第二次');
  release();
  await opening;
  await flush();
  await flush();
  assert.equal(calls, 2, '跑完按新开关补跑一次');
  assert.deepEqual(ctx.calls.proofreadText[1][1], { rules: { ...DEFAULT_RULES, ellipsis: false } });
});

test('规则开关：不写配置、不新增字段——模块里没有把 proofreadRules 传进 setConfig', () => {
  assert.equal(moduleCode.includes('proofreadRulesPath'), false);
  assert.equal(moduleCode.includes('proofreadRules:'), false, '没有把开关写进任何配置 patch');
  assert.equal(/setConfig\([^)]*proofreadRules/.test(moduleCode), false);
  // 面板里有规则容器 + 「开关不保存」小字
  assert.match(indexSrc, /id="proofread-rules"/);
  assert.match(indexSrc, /开关只对本次会话有效/);
});

// ---------- 多份校对词表（1.7.0 F3c · 渲染层面板） ----------
test('多份词表：info 渲染成逐份列表（序号 / 数量或错误 / 启用开关 / 移除按钮）', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, wordInfo: MULTI_INFO });
  await ctx.ui.refreshProofreadWordList();
  const box = dom.map.get('proofread-wordlists');
  assert.equal(box.classList.contains('hidden'), false, '多份时列表要露出来');
  assert.equal(box.children.length, 3);
  const row = (index) => box.children[index];
  assert.equal(row(0).dataset.index, '0');
  assert.equal(row(0).children[0].textContent, '第 1 份');
  assert.equal(row(0).children[1].textContent, '12 个词');
  assert.equal(row(1).children[1].textContent, '读取失败：文件不存在');
  assert.equal(row(1).classList.contains('warn'), true, '读失败的那份自己标黄');
  assert.equal(row(2).children[1].textContent, '15 个词（超过 5000 个只取前 5000 个）');
  // 启用开关：文案 + aria-pressed + 给屏幕阅读器的完整说明
  assert.equal(row(0).children[2].textContent, '已启用');
  assert.equal(row(0).children[2].getAttribute('aria-pressed'), 'true');
  assert.match(row(0).children[2].getAttribute('aria-label'), /第 1 份词表：已启用/);
  // 移除按钮
  assert.equal(row(0).children[3].textContent, '移除');
  assert.match(row(0).children[3].getAttribute('aria-label'), /移除第 1 份词表/);
  // 摘要文案 + 多份时「选择词表…」收起（单份槽位已被列表取代）
  assert.equal(dom.map.get('proofread-wordlist-text').textContent, '校对词表：共 3 份，合计 27 个词（2 份可用）');
  assert.equal(dom.map.get('btn-proofread-pick').classList.contains('hidden'), true);
  assert.equal(dom.map.get('proofread-wordlists-note').classList.contains('hidden'), false);
});

test('多份词表：单份 / 未配置退回旧文案（不渲染列表、不藏选择按钮）', async () => {
  const singleDom = makeDocument();
  const single = build({
    dom: singleDom,
    wordInfo: {
      ok: true, configured: true, total: 8, count: 8, name: '词表.txt',
      lists: [{ ok: true, count: 8, error: '', truncated: false }]
    }
  });
  await single.ui.refreshProofreadWordList();
  assert.equal(singleDom.map.get('proofread-wordlist-text').textContent, '校对词表：词表.txt（8 个词）');
  assert.equal(singleDom.map.get('proofread-wordlists').classList.contains('hidden'), true);
  assert.equal(singleDom.map.get('proofread-wordlists').children.length, 0);
  assert.equal(singleDom.map.get('btn-proofread-pick').classList.contains('hidden'), false);

  const noneDom = makeDocument();
  const none = build({
    dom: noneDom,
    wordInfo: { ok: false, configured: false, code: 'GLOSSARY_NOT_CONFIGURED', total: 0, lists: [] }
  });
  await none.ui.refreshProofreadWordList();
  assert.match(noneDom.map.get('proofread-wordlist-text').textContent, /还没有指定校对词表/);
  assert.equal(noneDom.map.get('proofread-wordlists').classList.contains('hidden'), true);
});

test('多份词表开关：关掉一份后跑校对，options.enabledLists 不含该索引；开关只存会话不写配置', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, wordInfo: MULTI_INFO });
  await ctx.ui.openProofreadPanel();
  assert.equal(ctx.calls.proofreadText.length, 1);
  assert.deepEqual(ctx.calls.proofreadText[0][1], { rules: { ...DEFAULT_RULES } }, '全开时不多带字段');
  const box = dom.map.get('proofread-wordlists');
  box.children[1].children[2]._fire('click'); // 关掉第 2 份
  assert.equal(ctx.state.proofreadListsEnabled[1], false);
  assert.equal(box.children[1].children[2].getAttribute('aria-pressed'), 'false');
  await flush();
  await flush();
  assert.equal(ctx.calls.proofreadText.length, 2, '面板开着要立刻按新开关重跑');
  assert.deepEqual(ctx.calls.proofreadText[1][1].enabledLists, [0, 2]);
  assert.deepEqual(ctx.calls.proofreadText[1][1].rules, { ...DEFAULT_RULES });
  assert.deepEqual(ctx.calls.setConfig, [], '开关只在内存，不写配置');

  // 再点回来：全开就回到不带新字段的旧形状
  box.children[1].children[2]._fire('click');
  await flush();
  await flush();
  assert.equal(ctx.calls.proofreadText.length, 3);
  assert.deepEqual(ctx.calls.proofreadText[2][1], { rules: { ...DEFAULT_RULES } });
});

test('多份词表开关：最后一份不允许关（全关等于全开），给警告并保持启用', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, wordInfo: MULTI_INFO_TWO });
  await ctx.ui.refreshProofreadWordList();
  const box = dom.map.get('proofread-wordlists');
  box.children[0].children[2]._fire('click');
  assert.equal(ctx.state.proofreadListsEnabled[0], false);
  box.children[1].children[2]._fire('click');
  assert.equal(ctx.state.proofreadListsEnabled[1], undefined, '第二份不能被关掉');
  assert.deepEqual(ctx.calls.toast.at(-1), ['至少要留一份词表启用（全关掉等于全部启用）', 'warn']);
  assert.equal(box.children[1].children[2].getAttribute('aria-pressed'), 'true');
});

test('多份词表：添加按钮走 api.addProofreadWordlist 并刷新列表；取消 / 失败只说原因', async () => {
  const dom = makeDocument();
  const ctx = build({
    dom,
    wordInfo: { ok: true, configured: true, total: 8, count: 8, name: '词表.txt', lists: [{ ok: true, count: 8, error: '', truncated: false }] },
    addResult: { canceled: false, added: true, ...MULTI_INFO }
  });
  ctx.ui.setupProofreadUi();
  await ctx.ui.refreshProofreadWordList();
  assert.equal(dom.map.get('proofread-wordlists').children.length, 0, '加之前只有一份，不列');
  dom.map.get('btn-proofread-add')._fire('click');
  await flush();
  await flush();
  assert.equal(ctx.calls.addProofreadWordlist, 1);
  assert.equal(ctx.state.proofreadWordList.lists.length, 3);
  assert.equal(dom.map.get('proofread-wordlists').children.length, 3);
  assert.match(ctx.calls.toast.at(-1)[0], /已添加一份校对词表（现在共 3 份）/);

  // 用户点系统对话框的「取消」：什么都不变，也不弹错
  const cancelDom = makeDocument();
  const cancel = build({ dom: cancelDom, wordInfo: MULTI_INFO, addResult: { canceled: true } });
  const before = cancel.state.proofreadWordList;
  assert.deepEqual(await cancel.ui.addProofreadWordlist(), { canceled: true });
  assert.equal(cancel.state.proofreadWordList, before);
  assert.deepEqual(cancel.calls.toast, []);

  // 重复 / 限额 / 不是绝对路径：主进程给原因，列表照回包刷新
  const dupDom = makeDocument();
  const dup = build({
    dom: dupDom,
    wordInfo: MULTI_INFO,
    addResult: { canceled: false, added: false, code: 'WORDLIST_DUPLICATE', message: '这份词表已经在列表里了', ...MULTI_INFO }
  });
  const dupRes = await dup.ui.addProofreadWordlist();
  assert.equal(dupRes.added, false);
  assert.deepEqual(dup.calls.toast.at(-1), ['这份词表已经在列表里了', 'warn']);
});

test('多份词表：移除按钮走 api.removeProofreadWordlist(index)，开关表跟着前移', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, wordInfo: MULTI_INFO, removeResult: { canceled: false, removed: true, ...MULTI_INFO_TWO } });
  ctx.ui.setupProofreadUi();
  await ctx.ui.refreshProofreadWordList();
  const box = dom.map.get('proofread-wordlists');
  // 先关掉第 1 份，再把它移除：剩下的开关表要整体前移，后面的词表不会莫名变关闭
  box.children[0].children[2]._fire('click');
  assert.equal(ctx.state.proofreadListsEnabled[0], false);
  box.children[0].children[3]._fire('click');
  await flush();
  await flush();
  assert.deepEqual(ctx.calls.removeProofreadWordlist, [[0, 3]], '五-M12：带上点击时看到的份数，主进程才核对得出索引错位');
  assert.equal(ctx.state.proofreadListsEnabled[0], undefined, '被移除那一份的开关跟着丢掉');
  assert.equal(dom.map.get('proofread-wordlists').children.length, 2);
  assert.match(ctx.calls.toast.at(-1)[0], /已移除一份校对词表（还剩 2 份）/);

  // 越界索引：不打 IPC
  const gone = build({
    dom: makeDocument(),
    wordList: MULTI_INFO,
    removeResult: { canceled: false, removed: false, code: 'WORDLIST_NOT_FOUND', message: '这一份词表不在列表里，可能已经被移除了', ...MULTI_INFO }
  });
  assert.deepEqual(await gone.ui.removeProofreadWordlist(5), { ok: false });
  assert.deepEqual(gone.calls.removeProofreadWordlist, []);
  // 主进程说已经被移除了：只说一句，不崩
  const goneRes = await gone.ui.removeProofreadWordlist(0);
  assert.equal(goneRes.removed, false);
  assert.deepEqual(gone.calls.toast.at(-1), ['这一份词表不在列表里，可能已经被移除了', 'warn']);
});

test('多份词表：容器 / 添加按钮在 index.html，设置页保留单份选择器并指向面板', () => {
  assert.match(indexSrc, /id="proofread-wordlists"/);
  assert.match(indexSrc, /id="btn-proofread-add"/);
  assert.match(indexSrc, /多份词表在写作页「校对」面板管理/);
  // 开关只存会话：模块里没有把开关塞进任何配置 patch
  assert.equal(/setConfig\([^)]*proofreadListsEnabled/.test(moduleCode), false, '开关不写配置');
  assert.equal(moduleCode.includes('proofreadListsEnabled:'), false, '开关不写进任何配置 patch');
  // 不新增图片 / 字体
  assert.equal(/<img|@font-face/.test(moduleCode), false);
});

// ---------- P6/V52：设置页与校对面板同源 ----------
// 1.7.0 F3 之后面板用 lists.length > 1 猜多份，而配置里的 proofreadWordlists 才是唯一事实：
// 只挂 1 份也是多份列表（旧单份路径已不参与校对），面板要按多份渲染、旧按钮收起；
// 但 multi === false 的旧单份用户（words-info 没标 multi 为真）一个字都不变。
test('multi=true + lists=1 → 逐份行可见、旧「选择词表…」隐藏（V52）', async () => {
  const dom = makeDocument();
  const ctx = build({
    dom,
    wordInfo: {
      ok: true, multi: true, configured: true, total: 8, count: 8, name: '词表.txt',
      lists: [{ ok: true, count: 8, error: '', truncated: false }]
    }
  });
  await ctx.ui.refreshProofreadWordList();
  assert.equal(
    dom.map.get('proofread-wordlists').classList.contains('hidden'),
    false,
    '配置里有 proofreadWordlists 就算多份事实，1 份也要逐份列'
  );
  assert.equal(dom.map.get('proofread-wordlists').children.length, 1);
  assert.equal(dom.map.get('proofread-wordlist-text').textContent, '校对词表：共 1 份，合计 8 个词');
  assert.equal(dom.map.get('proofread-wordlists-note').classList.contains('hidden'), false);
  assert.equal(
    dom.map.get('btn-proofread-pick').classList.contains('hidden'),
    true,
    '多份事实下旧单份路径不参与校对，按钮必须收起'
  );
});

test('multi=false + lists=1 → 旧按钮仍在（旧单份用户不变，V52）', async () => {
  const dom = makeDocument();
  const ctx = build({
    dom,
    wordInfo: {
      ok: true, multi: false, configured: true, total: 8, count: 8, name: '词表.txt',
      lists: [{ ok: true, count: 8, error: '', truncated: false }]
    }
  });
  await ctx.ui.refreshProofreadWordList();
  assert.equal(dom.map.get('proofread-wordlist-text').textContent, '校对词表：词表.txt（8 个词）');
  assert.equal(dom.map.get('proofread-wordlists').classList.contains('hidden'), true);
  assert.equal(dom.map.get('proofread-wordlists').children.length, 0);
  assert.equal(dom.map.get('btn-proofread-pick').classList.contains('hidden'), false, '旧单份用户保留「选择词表…」');
});

// ---------- WP-15 / V202：校对结果按发起时的书 / 章身份结算 ----------
test('runProofread（WP-15 / V202）：当前章在飞期间切章 → 结果作废，不标到新章名下', async () => {
  const ctx = build();
  let release;
  ctx.host.api.proofreadText = () => new Promise((resolve) => { release = resolve; });
  const pending = ctx.ui.runProofread();
  ctx.state.index = 1; // 校对在飞期间作者切到第二章
  release({
    total: 1,
    byRule: { 'repeat-word': 1 },
    truncated: false,
    issues: [{ rule: 'repeat-word', index: 0, length: 2, match: '的的', message: '重复用词', line: 1, column: 1 }]
  });
  assert.deepEqual(await pending, { ok: false, stale: true, message: '校对期间已经换了书或章节' });
  assert.equal(ctx.state.proofread, null, '旧结果不许进 state 被当成新章的结果');
  assert.equal(
    ctx.dom.map.get('proofread-summary').textContent,
    '校对期间已经换了书或章节，这次结果没有显示；请重新校对'
  );
  assert.equal(ctx.dom.map.get('proofread-results').children.length, 0);
});

test('runProofread（WP-15 / V202）：整本校对在飞期间换书 → 结果作废，摘要要求重跑', async () => {
  const ctx = build({ scope: 'book' });
  let release;
  ctx.host.api.proofreadBook = () => new Promise((resolve) => { release = resolve; });
  const pending = ctx.ui.runProofread();
  ctx.state.bookPath = '/书库/书乙';
  release({ total: 1, chapterCount: 1, chapterHitCount: 1, skippedChapters: 0, byRule: {}, issues: [] });
  assert.deepEqual(await pending, { ok: false, stale: true, message: '校对期间已经换了书或章节' });
  assert.equal(ctx.state.proofread, null);
  assert.equal(
    ctx.dom.map.get('proofread-summary').textContent,
    '校对期间已经换了书或章节，这次结果没有显示；请重新校对'
  );
});

// ---------- 五-M11（PR-01）：整本校对在途时增删词表 ----------
test('五-M11：整本校对在途移除词表——旧回执的 wordList 不许覆盖新状态，撞 busy 要补跑一次', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, wordInfo: MULTI_INFO });
  await ctx.ui.refreshProofreadWordList();
  assert.equal(ctx.state.proofreadWordList.lists.length, 3);
  dom.map.get('proofread-backdrop').classList.remove('hidden'); // 面板开着：词表操作会触发重跑

  // 整本跑卡在 proofreadText 的 await 上；回执里的 wordList 是发起时（3 份）的快照。
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  ctx.host.api.proofreadText = async () => {
    calls += 1;
    if (calls === 1) {
      await gate;
      return {
        total: 1, byRule: { 'custom-word': 1 }, issues: [],
        wordList: { ok: true, name: '发起时的三份', count: 27, lists: MULTI_INFO.lists }
      };
    }
    return { total: 0, byRule: {}, issues: [], wordList: { ok: true, name: '两份', count: 27, lists: MULTI_INFO_TWO.lists } };
  };
  const pending = ctx.ui.runProofread();
  await flush();
  assert.equal(ctx.state.proofreadBusy, true, '整本跑在途');

  // 作者在 busy 期间移除第 1 份词表：配置成功 → 撞 busy 应登记补跑（不是静默吞掉）
  const removed = await ctx.ui.removeProofreadWordlist(0);
  assert.equal(removed.removed, true);
  assert.equal(ctx.state.proofreadWordList.lists.length, 2);

  release();
  await pending;
  assert.equal(ctx.state.proofreadWordList.lists.length, 2, '旧回执的三份词表快照不许把已移除的那份画回来');

  await flush();
  await flush();
  assert.equal(calls, 2, 'busy 期间改了词表：跑完要按最新词表补跑一次');
  assert.equal(ctx.state.proofreadWordList.lists.length, 2, '补跑回执同样按最新列表落地');
});

// ---------- 五-M12（PR-02）：错位索引的移除请求 ----------
test('五-M12：主进程拒绝错位移除（WORDLIST_CHANGED）→ 按回包最新列表重画，会话启用表回到默认全开', async () => {
  const dom = makeDocument();
  const changed = {
    canceled: false, removed: false, code: 'WORDLIST_CHANGED',
    message: '词表列表已经变了（可能在另一个窗口改过），请确认后再移除', ...MULTI_INFO_TWO
  };
  const ctx = build({ dom, wordInfo: MULTI_INFO, removeResult: changed });
  ctx.ui.setupProofreadUi();
  await ctx.ui.refreshProofreadWordList();
  // 先关掉第 2 份（旧列表索引 1）；列表已在别处变过时，这套按旧索引记的开关不可信
  dom.map.get('proofread-wordlists').children[1].children[2]._fire('click');
  assert.equal(ctx.state.proofreadListsEnabled[1], false);

  const res = await ctx.ui.removeProofreadWordlist(0);
  assert.equal(res.removed, false);
  assert.deepEqual(ctx.calls.removeProofreadWordlist, [[0, 3]], '请求带上点击时的份数');
  assert.deepEqual(ctx.state.proofreadListsEnabled, {}, '列表变过：会话启用表按旧索引不可信，回到默认全开');
  assert.equal(dom.map.get('proofread-wordlists').children.length, 2, '按回包的最新列表重画');
  assert.deepEqual(ctx.calls.toast.at(-1), [changed.message, 'warn']);
});

// A2-PANEL-01（低）：书 A 跑过校对 → 换到 0 章书 B → 打开校对面板沿用 A 的结果与规则计数
// （打开面板与「没有章节」早退两条路径都没把上一轮 payload 当书切换处理）。
test('A2-PANEL-01：换书后打开校对面板不许沿用上一本书的结果', async () => {
  const dom = makeDocument();
  const ctx = build({ dom, bookPath: '/书库/书甲' });
  const first = await ctx.ui.runProofread();
  assert.equal(first.ok, true);
  assert.ok(ctx.state.proofread, '前提：书甲有一轮结果');
  // 换到 0 章书乙（开书流程会改 state；这里直接模拟）
  ctx.state.bookPath = '/书库/书乙';
  ctx.state.chapters = [];
  assert.equal(await ctx.ui.openProofreadPanel(), true);
  assert.equal(ctx.state.proofread, null, '上一本书的结果不许留在面板上');
  assert.equal(dom.map.get('proofread-results').children.length, 0, '结果列表要清空');
  assert.equal(dom.map.get('proofread-summary').textContent, '这本书里还没有章节');
});
// A4-PANEL-03（第四轮审计·低）：校对面板（默认当前章）结果出来后切章，面板仍开着 —— 上一章的可疑
// 条目继续标成「本章」、点条目会跳回上一章。切章链路现在会调这里的作废出口：清结果 + 提示重新检查。
// （整本结果按书归属，不受切章影响。）
test('A4-PANEL-03：切章后「本章」校对结果作废并提示重新检查（整本结果不动）', async () => {
  const ctx = build({ scope: 'current' });
  const summary = ctx.dom.map.get('proofread-summary');
  ctx.state.proofread = { scope: 'current', issues: [], chapters: [], total: 2 };
  summary.textContent = '本章共 2 处可疑：半角标点 2';
  assert.equal(ctx.ui.invalidateChapterScopedProofread(), true);
  assert.equal(ctx.state.proofread, null, '旧章的明细必须清掉');
  assert.equal(ctx.dom.map.get('proofread-results').children.length, 0);
  assert.match(summary.textContent, /已经切到另一章/, '摘要要说明结果为什么没了');
  assert.match(summary.textContent, /重新检查/, '给出下一步');

  // 整本结果与切章无关：不清理
  const book = build({ scope: 'book' });
  book.state.proofread = { scope: 'book', issues: [], chapters: [], total: 2 };
  assert.equal(book.ui.invalidateChapterScopedProofread(), false);
  assert.ok(book.state.proofread, '整本结果保留');
});
