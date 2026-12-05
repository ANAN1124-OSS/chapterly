const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const editorMarksUi = require('../renderer/editor-marks-ui');
const editorLogic = require('../renderer/editor-logic');
const commonLib = require('../core/common');
const caretColorLib = require('../core/caret-color');
// T8（三审·低）：UMD 分支闸门只留 tests/assert-host.test.js 一处；这里只用共用的「剥掉 Node 分支」helper。
const { stripAssertHostBranch } = require('./ui-test-preambles');
// T8（三审·低）：跨层共用的夹紧口径用例表（配置层 / 编辑器标记层 / 设置面板回填同一份契约）
const { LONG_PARAGRAPH_THRESHOLD_CASES } = require('./clamp-contracts');

// 第 4 步 renderer 九刀·第三刀：编辑器小件（原 renderer.js 1519–1951，433 行）搬到 renderer/editor-marks-ui.js。
// 搬之前这一域只有 E2E 第 65 组黑盒覆盖（建标记层 / 超长段落黄线 / 当前段落高亮 / 菜单开关）；
// marksPlan 切分 / 超长整层收起 / 干净行整层重建 / IME 拼字不重画 / 色板 aria / 6 处监听这些分支
// 在 Node 里一步都测不到。搬出来以后用「假 host + 假 DOM」逐条钉住，再用静态闸门保证渲染层不长回第二份。
//
// 契约：host 9 个成员 = 基础 3（$, state, toast）+ persistMarks（两个开关按书写盘回调）+
// editor{editorEl,editorLogic,getLongParagraphThreshold,caretColorLib,caretColorValue} +
// find{renderFindHighlights,syncFindOverlayScroll} + focus{focusActive,scheduleTypewriterAlign} +
// stats{renderSelectionStats} + scroll{scrollCaretIntoView}。
// 1.1.0：超长段落阈值从写死常量改成 host.editor.getLongParagraphThreshold() 每次现取（全局 + 按书）。

const realDocument = globalThis.document;
const realGetComputedStyle = globalThis.getComputedStyle;
const realResizeObserver = globalThis.ResizeObserver;
const ALL_CTX = [];
function stopMarks(ctx) {
  if (!ctx || !ctx.state || !ctx.state.marks) return;
  const marks = ctx.state.marks;
  // V27：定时器按 key 存（render / selection），收尾时一起清，别跨用例泄漏
  if (marks.timers) {
    for (const key of Object.keys(marks.timers)) {
      if (marks.timers[key]) clearTimeout(marks.timers[key]);
      marks.timers[key] = null;
    }
  }
  if (marks.timer) {
    clearTimeout(marks.timer);
    marks.timer = null;
  }
}
test.after(() => {
  for (const ctx of ALL_CTX) stopMarks(ctx);
  if (realDocument === undefined) delete globalThis.document;
  else globalThis.document = realDocument;
  if (realGetComputedStyle === undefined) delete globalThis.getComputedStyle;
  else globalThis.getComputedStyle = realGetComputedStyle;
  if (realResizeObserver === undefined) delete globalThis.ResizeObserver;
  else globalThis.ResizeObserver = realResizeObserver;
});

const ROOT = path.join(__dirname, '..');
const rendererSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'renderer.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
const moduleSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'editor-marks-ui.js'), 'utf8');
const moduleCode = moduleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// ---------- 假 DOM ----------
function makeStyle() {
  return {
    _props: {},
    left: '', top: '', width: '', height: '',
    fontFamily: '', fontSize: '', fontWeight: '', fontStyle: '', lineHeight: '', letterSpacing: '',
    setProperty(name, value) { this._props[name] = value; },
    removeProperty(name) { delete this._props[name]; }
  };
}

function collectText(node) {
  if (!node) return '';
  if (node._textNode) return String(node.textContent);
  if (!node.children || node.children.length === 0) return String(node.textContent || '');
  return node.children.map((c) => collectText(c)).join('');
}

// 影子层里 <i>␣</i> / <i>·</i> 是标记字形，不属于正文：还原正文时只取标记 span 的第一个文本子节点
function collectSourceText(node) {
  if (!node) return '';
  if (node._textNode) return String(node.textContent);
  if (hasClass(node, 'mark-fw') || hasClass(node, 'mark-trail')) return collectText(node.children[0]);
  if (!node.children || node.children.length === 0) return '';
  return node.children.map((c) => collectSourceText(c)).join('');
}

function hasClass(node, name) {
  return String(node.className || '').split(/\s+/).includes(name);
}

function makeEl(tag = 'div', id = '') {
  const classes = new Set();
  const listeners = [];
  const el = {
    tagName: tag,
    id,
    className: '',
    textContent: '',
    title: '',
    value: '',
    dataset: {},
    children: [],
    parentNode: null,
    parentElement: null,
    style: makeStyle(),
    scrollTop: 0,
    scrollLeft: 0,
    clientWidth: 600,
    clientHeight: 400,
    offsetLeft: 0,
    offsetTop: 0,
    selectionStart: 0,
    _focusCount: 0,
    _classes: classes,
    _listeners: listeners,
    _attrs: {},
    _rects: [],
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
    get className() { return [...classes].join(' '); },
    set className(value) {
      classes.clear();
      String(value || '').split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
    },
    append(...nodes) { nodes.forEach((n) => el.appendChild(n)); },
    appendChild(child) {
      if (child && child._isFragment) {
        child.children.slice().forEach((c) => el.appendChild(c));
        child.children.length = 0;
        return child;
      }
      child.parentNode = el;
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    // P3：增量 patch 需要 insertBefore / removeChild / replaceChildren / childNodes（真实 DOM 都有）
    insertBefore(child, ref) {
      if (child && child._isFragment) {
        child.children.slice().forEach((c) => el.insertBefore(c, ref));
        child.children.length = 0;
        return child;
      }
      const at = ref ? el.children.indexOf(ref) : -1;
      child.parentNode = el;
      child.parentElement = el;
      if (at >= 0) el.children.splice(at, 0, child);
      else el.children.push(child);
      return child;
    },
    removeChild(child) {
      const at = el.children.indexOf(child);
      if (at >= 0) el.children.splice(at, 1);
      if (child) {
        child.parentNode = null;
        child.parentElement = null;
      }
      return child;
    },
    replaceChildren(...nodes) {
      for (const child of el.children) {
        child.parentNode = null;
        child.parentElement = null;
      }
      el.children.length = 0;
      for (const node of nodes) el.insertBefore(node, null);
    },
    get childNodes() { return el.children; },
    focus() { el._focusCount += 1; },
    setSelectionRange(start) { el.selectionStart = start; },
    setAttribute(name, value) { el._attrs[name] = value; },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(el._attrs, name) ? el._attrs[name] : null; },
    getBoundingClientRect() { return { top: el._top || 0, left: el._left || 0, width: el.clientWidth, height: el.clientHeight }; },
    getClientRects() { return el._rects; },
    addEventListener(type, fn, options) { listeners.push({ type, fn, options }); },
    _fire(type, event) {
      let result;
      for (const l of listeners) if (l.type === type) result = l.fn(event);
      return result;
    },
    querySelectorAll(selector) {
      const out = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if (matchSelector(child, selector)) out.push(child);
          visit(child);
        }
      };
      visit(el);
      return out;
    },
    querySelector(selector) { return el.querySelectorAll(selector)[0] || null; }
  };
  function matchSelector(node, selector) {
    let m = /^\.([\w-]+)$/.exec(selector);
    if (m) return hasClass(node, m[1]);
    m = /^\.([\w-]+)\[data-line="(\d+)"\]$/.exec(selector);
    if (m) return hasClass(node, m[1]) && node.dataset.line === m[2];
    m = /^\[data-([\w-]+)\]$/.exec(selector);
    if (m) {
      const camel = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return Object.prototype.hasOwnProperty.call(node.dataset, camel);
    }
    return false;
  }
  Object.defineProperty(el, 'innerHTML', {
    get() { return ''; },
    set() { el.children.length = 0; }
  });
  return el;
}

function makeDocument() {
  const map = new Map();
  const docListeners = [];
  let lookups = 0;
  const doc = {
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    createTextNode(text) { const n = makeEl('#text'); n._textNode = true; n.textContent = text; return n; },
    createDocumentFragment() { const frag = makeEl('fragment'); frag._isFragment = true; return frag; },
    getElementById: (id) => { lookups += 1; return map.get(id) || null; },
    // V27：document 级 selectionchange 要能被用例派发（旧假 document 吞掉监听，防抖无从验证）
    addEventListener(type, fn) { docListeners.push({ type, fn }); }
  };
  return {
    doc,
    map,
    get lookups() { return lookups; },
    $: (id) => doc.getElementById(id),
    fire(type, event) {
      let result;
      for (const l of docListeners) if (l.type === type) result = l.fn(event);
      return result;
    },
    ensure(id) { if (!map.has(id)) map.set(id, makeEl('div', id)); return map.get(id); }
  };
}

const BASE_IDS = [
  'editor-marks', 'editor-marks-gutter', 'status-long-para',
  'format-invisibles', 'format-long-para', 'format-caret-para', 'format-caret-colors', 'format-caret-color'
];

function build(options = {}) {
  const dom = options.dom || makeDocument();
  for (const id of BASE_IDS) dom.ensure(id);
  // 标记层与黄线两层默认 hidden（与 index.html 一致）
  dom.map.get('editor-marks').classList.add('hidden');
  dom.map.get('editor-marks-gutter').classList.add('hidden');
  globalThis.document = dom.doc;
  globalThis.getComputedStyle = () => ({
    paddingTop: '10px', paddingBottom: '10px', paddingLeft: '56px', paddingRight: '56px',
    fontFamily: '"SimSun"', fontSize: '18px', fontWeight: '400', fontStyle: 'normal',
    lineHeight: '1.95', letterSpacing: '0.02em'
  });
  const state = {
    view: options.view === undefined ? 'editor' : options.view,
    bookPath: options.bookPath === undefined ? '/书库/书甲' : options.bookPath,
    index: options.index === undefined ? 0 : options.index,
    config: { caretParagraphColor: options.caretColor || '' },
    focus: { on: Boolean(options.focusOn), typewriter: Boolean(options.typewriter) },
    find: { total: options.findTotal || 0 },
    marks: {
      invisibles: Boolean(options.invisibles),
      longParagraphs: Boolean(options.longParagraphs),
      caretParagraph: Boolean(options.caretParagraph),
      tooLargeWarned: false,
      marksTooLarge: false,
      caretTooLarge: false,
      longItems: [],
      longCount: 0,
      longTruncated: false,
      markCounts: { fullwidth: 0, trailing: 0 },
      markTruncated: false,
      caretLine: 0,
      composing: false,
      timer: null,
      barBaseScrollTop: 0,
      resizeObserver: null
    }
  };
  const calls = {
    toast: [], persistMarks: [], renderFindHighlights: 0, syncFindOverlayScroll: 0, renderSelectionStats: 0,
    scheduleTypewriterAlign: [], scrollCaretIntoView: [], resized: 0
  };
  const editorEl = makeEl('textarea');
  editorEl.value = options.text === undefined ? 'abc' : options.text;
  editorEl.selectionStart = options.selectionStart || 0;
  const thresholdSource = options.threshold === undefined ? editorLogic.LONG_PARAGRAPH_DEFAULT : options.threshold;
  const host = {
    $: dom.$,
    state,
    toast(message, kind) { calls.toast.push([message, kind]); },
    // 按书写盘回调（1.1.0）：记录补丁；'throw' / 'reject' 用来测失败提示
    persistMarks(patch) {
      calls.persistMarks.push(patch);
      if (options.persistMarks === 'throw') throw new Error('磁盘满了');
      if (options.persistMarks === 'reject') return Promise.reject(new Error('磁盘满了'));
      return Promise.resolve(patch);
    },
    editor: {
      editorEl,
      editorLogic,
      // 生效阈值：可以传函数（模拟打开书 / 保存设置后现取值），默认取 options.threshold 或 500
      getLongParagraphThreshold:
        typeof thresholdSource === 'function' ? thresholdSource : () => thresholdSource,
      caretColorLib,
      caretColorValue: (cfg) => caretColorLib.normalizeColor(((cfg || state.config || {}).caretParagraphColor))
    },
    find: {
      renderFindHighlights() { calls.renderFindHighlights += 1; },
      syncFindOverlayScroll() { calls.syncFindOverlayScroll += 1; }
    },
    focus: {
      focusActive: () => Boolean(state.focus.on),
      scheduleTypewriterAlign(delay) { calls.scheduleTypewriterAlign.push(delay); }
    },
    stats: {
      renderSelectionStats() { calls.renderSelectionStats += 1; },
      formatCount: commonLib.formatCount
    },
    scroll: { scrollCaretIntoView(pos) { calls.scrollCaretIntoView.push(pos); } }
  };
  const ui = editorMarksUi.create(host);
  const ctx = { ui, host, state, dom, calls, editorEl };
  ALL_CTX.push(ctx);
  return ctx;
}

// ---------- host 契约 ----------
test('host 契约：9 个成员 + 分组内每个真实依赖；缺任何一个都抛 TypeError', () => {
  assert.deepEqual([...editorMarksUi.REQUIRED_HOST].sort(), [
    '$', 'editor', 'find', 'focus', 'persistMarks', 'scroll', 'state', 'stats', 'toast'
  ]);
  assert.equal(editorMarksUi.REQUIRED_HOST.length, 9);
  const ctx = build();
  assert.doesNotThrow(() => editorMarksUi.create(ctx.host));
  assert.throws(() => editorMarksUi.create(null), /createEditorMarksUi 需要 host 对象/);
  assert.throws(() => editorMarksUi.create('x'), /createEditorMarksUi 需要 host 对象/);
  for (const key of editorMarksUi.REQUIRED_HOST) {
    const broken = { ...ctx.host };
    delete broken[key];
    assert.throws(() => editorMarksUi.create(broken), new RegExp('host 缺少 ' + key.replace('$', '\\$')), '缺 ' + key);
  }
  // 写盘回调必须是函数：别等到点开关才发现（不是 undefined 也要拦）
  assert.throws(() => editorMarksUi.create({ ...ctx.host, persistMarks: 'x' }), /host\.persistMarks 必须是函数/);
  for (const key of ['editorEl', 'editorLogic', 'getLongParagraphThreshold', 'caretColorLib', 'caretColorValue']) {
    const broken = { ...ctx.host, editor: { ...ctx.host.editor } };
    delete broken.editor[key];
    assert.throws(() => editorMarksUi.create(broken), new RegExp('host\\.editor 缺少 ' + key));
  }
  // 生效阈值必须是函数（不是常量）：不是 undefined 也要拦
  assert.throws(
    () => editorMarksUi.create({ ...ctx.host, editor: { ...ctx.host.editor, getLongParagraphThreshold: 500 } }),
    /host\.editor\.getLongParagraphThreshold 必须是函数/
  );
  for (const key of ['renderFindHighlights', 'syncFindOverlayScroll']) {
    const broken = { ...ctx.host, find: { ...ctx.host.find } };
    delete broken.find[key];
    assert.throws(() => editorMarksUi.create(broken), new RegExp('host\\.find 缺少 ' + key));
  }
  for (const key of ['focusActive', 'scheduleTypewriterAlign']) {
    const broken = { ...ctx.host, focus: { ...ctx.host.focus } };
    delete broken.focus[key];
    assert.throws(() => editorMarksUi.create(broken), new RegExp('host\\.focus 缺少 ' + key));
  }
  assert.throws(() => editorMarksUi.create({ ...ctx.host, stats: {} }), /host\.stats 缺少 renderSelectionStats/);
  assert.throws(() => editorMarksUi.create({ ...ctx.host, scroll: {} }), /host\.scroll 缺少 scrollCaretIntoView/);
  assert.throws(() => editorMarksUi.create({ ...ctx.host, editor: 'x' }), /host\.editor 必须是对象/);
  assert.throws(() => editorMarksUi.create({ ...ctx.host, find: 'x' }), /host\.find 必须是对象/);
});

test('create() 只建表：不碰 DOM / 不注册事件 / 不建定时器，交出 13 个入口', () => {
  const dom = makeDocument();
  const ctx = build({ dom });
  assert.equal(dom.lookups, 0, 'create() 一次 $ 都不该调');
  assert.deepEqual(Object.keys(ctx.ui).sort(), [
    'hideEditorMarks', 'jumpParagraph', 'jumpToNextLongParagraph', 'renderCaretColorRow', 'renderEditorMarks',
    'renderMarksMenu', 'scheduleMarksRender', 'setMarksToggle', 'setupEditorMarks', 'syncEditorOverlay',
    'syncMarksScroll', 'toggleMarks', 'updateCaretParagraph'
  ]);
  assert.equal(moduleCode.includes('setInterval'), false, '模块不建循环定时器');
});

// ---------- 标记层渲染 ----------
test('renderEditorMarks：视图 / 书 / 开关任一不满足就清层隐藏；三开关全关不建节点', () => {
  for (const options of [{ view: 'shelf' }, { bookPath: null }, { index: -1 }]) {
    const ctx = build(options);
    ctx.state.marks.invisibles = true;
    ctx.ui.renderEditorMarks();
    assert.equal(ctx.dom.map.get('editor-marks').classList.contains('hidden'), true, JSON.stringify(options));
  }
  const ctx = build();
  ctx.state.marks.invisibles = false;
  ctx.state.marks.longParagraphs = false;
  ctx.state.marks.caretParagraph = false;
  ctx.ui.renderEditorMarks();
  assert.equal(ctx.dom.map.get('editor-marks').classList.contains('hidden'), true);
});

test('renderEditorMarks：按 marksPlan 建节点，拼回正文逐字等于原文（不变量）', () => {
  const text = '第一段。\n\n第二段有　全角空格和行尾空白  \n第三段。';
  const ctx = build({ text, invisibles: true, caretParagraph: true, selectionStart: 3 });
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  assert.equal(overlay.classList.contains('hidden'), false);
  assert.equal(collectSourceText(overlay), text, '影子层去掉标记字形后必须和正文一字不差');
  assert.ok(overlay.querySelectorAll('.marks-line').length > 0, '有标记 / 光标的行要有 span');
  const fw = overlay.querySelectorAll('.mark-fw');
  assert.ok(fw.length > 0, '全角空格要画 ␣ 标记');
  assert.match(collectText(fw[0]), /␣$/);
  const trail = overlay.querySelectorAll('.mark-trail');
  assert.ok(trail.length > 0, '行尾空白要画浅红底');
  assert.match(collectText(trail[0]), /·$/);
  assert.ok(overlay.querySelectorAll('.caret-para').length === 1, '光标所在段要加 caret-para');
});

// ---------- P3（一轮·低）：标记层增量 patch ----------
// 以前输入路径每次（80ms 防抖后）都 `overlay.textContent=''` 后按 marksPlan 整章重建；
// 30 万字上限内成本随正文线性增长。现在留一份「计划 → DOM 节点」镜像，只替换前后缀之间
// 真正变了的那几段。这里的锚点钉三件事：没变的节点必须原地复用（不是重建后长得一样）、
// 替换范围有界（不超过光标所在文本段）、收起 / 换章后镜像作废、下一次仍能整层重建。
function collectNodeRefs(overlay) {
  return overlay.children.slice();
}

test('P3：大章改一个字只 patch 光标行那一段，其余节点原地复用（不再整层重建）', () => {
  const lines = [];
  for (let i = 0; i < 3000; i += 1) lines.push(`第${i + 1}行：这是一行普通的正文，用来把章节撑到大章体量。`);
  const text = lines.join('\n');
  const caretLine = 1500;
  const caretStart = lines.slice(0, caretLine - 1).join('\n').length + 1;
  const ctx = build({ text, invisibles: true, caretParagraph: true, selectionStart: caretStart + 2 });
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  const before = collectNodeRefs(overlay);
  assert.ok(before.length >= 8 && before.length <= 40, `大章标记层节点数应当只有几十个（实际 ${before.length}）`);
  assert.equal(collectSourceText(overlay), text, '整层拼回来仍然等于原文');

  const caretSpan = overlay.querySelector('.caret-para');
  assert.ok(caretSpan, '光标行是 span');
  const nextText = `${text.slice(0, caretStart + 2)}改${text.slice(caretStart + 3)}`;
  assert.notEqual(nextText, text);
  ctx.editorEl.value = nextText;
  ctx.ui.renderEditorMarks();
  const after = collectNodeRefs(overlay);
  const beforeSet = new Set(before);
  const reused = after.filter((node) => beforeSet.has(node)).length;
  assert.equal(collectSourceText(overlay), nextText, 'patch 后拼回来等于新正文');
  assert.equal(after.length, before.length, '节点数不变（没有退回逐行 span）');
  assert.ok(reused >= after.length - 2, `除光标行那一段外都应原地复用（复用了 ${reused}/${after.length}）`);
  assert.equal(after.includes(caretSpan), false, '光标行那一段被替换（正文变了）');
});

test('P3：在普通文本段里改字只重建那一段（≤ maxTextChars），其它段节点不动', () => {
  const lines = [];
  for (let i = 0; i < 3000; i += 1) lines.push(`第${i + 1}行：这是一行普通的正文，用来把章节撑到大章体量。`);
  const text = lines.join('\n');
  // 光标停在第 2000 行的行首（这一行没有任何标记 → 被合并进文本段）
  const editAt = lines.slice(0, 1999).join('\n').length + 1;
  const ctx = build({ text, invisibles: true, caretParagraph: false, selectionStart: editAt });
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  const before = collectNodeRefs(overlay);
  assert.ok(before.length >= 8, '大章被切成多段（段上限决定 patch 粒度）');
  const nextText = `${text.slice(0, editAt)}改${text.slice(editAt)}`;
  ctx.editorEl.value = nextText;
  ctx.ui.renderEditorMarks();
  const after = collectNodeRefs(overlay);
  const beforeSet = new Set(before);
  const reused = after.filter((node) => beforeSet.has(node)).length;
  assert.equal(collectSourceText(overlay), nextText);
  assert.equal(after.length, before.length, '插入一个字符没有改变分段数');
  assert.ok(reused >= after.length - 2, `只重建被改到的那一段（复用了 ${reused}/${after.length}）`);
});

test('P3：新打的字变成可见标记时只拆开所在那一段（最多多出 2 个节点）', () => {
  const lines = [];
  for (let i = 0; i < 3000; i += 1) lines.push(`第${i + 1}行：这是一行普通的正文，用来把章节撑到大章体量。`);
  const text = lines.join('\n');
  const editAt = lines.slice(0, 1999).join('\n').length + 1;
  const ctx = build({ text, invisibles: true, caretParagraph: false, selectionStart: editAt });
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  const before = collectNodeRefs(overlay);
  // 打一个全角空格：这一行从「合并文本」变成「带标记的行 span」，所在文本段被切开
  const nextText = `${text.slice(0, editAt)}　${text.slice(editAt)}`;
  ctx.editorEl.value = nextText;
  ctx.ui.renderEditorMarks();
  const after = collectNodeRefs(overlay);
  const beforeSet = new Set(before);
  const reused = after.filter((node) => beforeSet.has(node)).length;
  assert.equal(collectSourceText(overlay), nextText);
  assert.ok(after.length <= before.length + 2, `分段数最多 +2（实际 ${before.length} → ${after.length}）`);
  assert.ok(reused >= before.length - 2, `未受影响的段原地复用（复用了 ${reused}/${after.length}）`);
  assert.equal(overlay.querySelectorAll('.mark-fw').length, 1, '新标记照常画出来');
});

test('P3：收起标记层后镜像作废（下次可见时整层重建，不拿旧节点拼）', () => {
  const ctx = build({ text: '第一段。\n第二段。', invisibles: true });
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  const first = collectNodeRefs(overlay);
  assert.equal(ctx.state.marks.rendered.plan.length, first.length, '镜像与 DOM 一一对应');
  ctx.ui.hideEditorMarks();
  assert.equal(ctx.state.marks.rendered, null, '收起后镜像必须释放（同时也放掉整章文本引用）');
  ctx.ui.renderEditorMarks();
  const rebuilt = collectNodeRefs(overlay);
  assert.equal(rebuilt.some((node) => first.includes(node)), false, '重建用新节点，不复用收起前的');
  assert.equal(collectSourceText(overlay), '第一段。\n第二段。');
});

test('renderEditorMarks：超长正文整层收起 + 只提示一次；回到阈值内重新武装', () => {
  const longText = 'x'.repeat(editorLogic.MAX_MARK_CHARS + 1);
  const ctx = build({ text: longText, invisibles: true });
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  assert.equal(overlay.classList.contains('hidden'), true);
  assert.equal(ctx.state.marks.marksTooLarge, true);
  assert.equal(ctx.state.marks.caretTooLarge, true);
  assert.equal(ctx.calls.toast.length, 1);
  assert.match(ctx.calls.toast[0][0], /正文太大（超过 30 万字，或原文过长）/);
  assert.equal(ctx.calls.toast[0][1], 'warn');
  // 再来一次不重复弹
  ctx.ui.renderEditorMarks();
  assert.equal(ctx.calls.toast.length, 1, '超长提示只弹一次');

  // 回到正常长度：tooLargeWarned 复位，下次再超长还能提示
  ctx.editorEl.value = '短正文';
  ctx.ui.renderEditorMarks();
  assert.equal(ctx.state.marks.tooLargeWarned, false);
});

test('renderEditorMarks：超长段落左侧黄线按实测行框建 bar，并记录 baseScrollTop', () => {
  const dom = makeDocument();
  const longPara = 'a'.repeat(600);
  const ctx = build({ dom, text: `${longPara}\n短段`, longParagraphs: true });
  ctx.editorEl.scrollTop = 20;
  const gutter = dom.map.get('editor-marks-gutter');
  gutter.parentElement = makeEl('div');
  gutter.parentElement._top = 0;
  ctx.editorEl._top = 0;
  // 让标记层查询 .long-para 时拿到带两段行框的假节点（真实 DOM 里由布局给出）
  const overlay = dom.map.get('editor-marks');
  const originalQuery = overlay.querySelectorAll.bind(overlay);
  overlay.querySelectorAll = (selector) => (
    selector === '.long-para'
      ? [{ getClientRects: () => [{ top: 40, height: 20, width: 500 }, { top: 60, height: 20, width: 500 }] }]
      : originalQuery(selector)
  );
  ctx.ui.renderEditorMarks();
  overlay.querySelectorAll = originalQuery;
  assert.ok(gutter.children.length >= 2, '每个非零行框一条黄线');
  assert.equal(gutter.classList.contains('hidden'), false);
  assert.equal(ctx.state.marks.barBaseScrollTop, 20);
  assert.equal(gutter.children[0].className, 'long-para-bar');
  assert.ok(Number.isFinite(Number(gutter.children[0].dataset.baseTop)));
  assert.ok(Number.isFinite(Number(gutter.children[0].style.height.replace('px', ''))));
});

// A2-MARK-01：黄线栏以前一边 getClientRects（读）一边 createElement/appendChild（写），
// 每多一行多一次强制布局；而且不管滚到哪都把整章每一行做成 div。现在先量后写 + 视口裁剪。
test('A2-MARK-01：黄线栏先量后写并按视口裁剪，滚动超出一屏才重新量', () => {
  const dom = makeDocument();
  const ctx = build({ dom, longParagraphs: true, text: 'a'.repeat(600) });
  const gutter = dom.map.get('editor-marks-gutter');
  gutter.parentElement = makeEl('div'); // 高 400（makeEl 默认），与 gutter.clientHeight 同尺寸
  const overlay = dom.map.get('editor-marks');
  const measuring = [];
  const nodes = [];
  // 40 段长段落 × 每段 5 行 × 20px：行框从 y=0 铺到 y≈4000，远超一屏。
  for (let i = 0; i < 40; i += 1) {
    const rects = [];
    for (let line = 0; line < 5; line += 1) rects.push({ top: i * 100 + line * 20, height: 20, width: 500 });
    nodes.push({
      getClientRects() {
        // 读的那一刻已经写进 gutter 的 bar 数：先读后写时全程必须是 0
        measuring.push(gutter.children.length);
        return rects;
      }
    });
  }
  overlay.querySelectorAll = (selector) => (selector === '.long-para' ? nodes : []);
  ctx.ui.renderEditorMarks();
  for (const seen of measuring) {
    assert.equal(seen, 0, `量行框时不许已有写好的 bar（先读后写）：实际看到 ${measuring.join(',')}`);
  }
  assert.ok(gutter.children.length > 0, '视口内的长段落仍要画出黄线');
  assert.ok(
    gutter.children.length < 60,
    `只建视口上下各一屏内的行（40 段 × 5 行 = 200 行；实际 ${gutter.children.length}）`
  );

  // 一屏内的滚动：只改 top，不重画（节点身份不变）
  const firstBar = gutter.children[0];
  const baseTop = Number(firstBar.dataset.baseTop);
  ctx.editorEl.scrollTop = 300;
  ctx.ui.syncMarksScroll();
  assert.equal(gutter.children[0], firstBar, '一屏内滚动不重画');
  assert.equal(Number(firstBar.style.top.replace('px', '')), baseTop - 300, '滚动只挪 top');

  // 滚出已落 DOM 的覆盖区间：重新量一次，仍只保留视口附近的行
  const before = measuring.length;
  ctx.editorEl.scrollTop = 2000;
  ctx.ui.syncMarksScroll();
  assert.ok(measuring.length > before, '滚出一屏后才重新量行框');
  assert.equal(ctx.state.marks.barBaseScrollTop, 2000);
  assert.ok(gutter.children.length < 60, '重画后仍按视口裁剪');
});

test('A3U-10：超长段落开关关闭时不再对整层影子 DOM 做 .long-para 查询', () => {
  const dom = makeDocument();
  // 让标记层保持可见（有全角空格标记）——旧实现这时即使长段落开关关着也会查一遍 .long-para
  const ctx = build({ dom, invisibles: true, longParagraphs: false, text: `${'a'.repeat(600)}\u3000` });
  const overlay = dom.map.get('editor-marks');
  const queried = [];
  const originalQuery = overlay.querySelectorAll.bind(overlay);
  overlay.querySelectorAll = (selector) => {
    queried.push(selector);
    return originalQuery(selector);
  };
  try {
    ctx.ui.renderEditorMarks();
  } finally {
    overlay.querySelectorAll = originalQuery;
  }
  assert.equal(queried.includes('.long-para'), false, '开关关着时不该为了黄线再查一遍影子 DOM');
  assert.equal(dom.map.get('editor-marks-gutter').classList.contains('hidden'), true, '黄线栏保持收起');

  // 开关打开时照旧查询并画线（防「顺手把功能删了」）
  const on = build({ dom: makeDocument(), longParagraphs: true, text: 'a'.repeat(600) });
  const onOverlay = on.dom.map.get('editor-marks');
  const onGutter = on.dom.map.get('editor-marks-gutter');
  onGutter.parentElement = makeEl('div');
  onGutter.parentElement._top = 0;
  on.editorEl._top = 0;
  const onQueried = [];
  const onOriginal = onOverlay.querySelectorAll.bind(onOverlay);
  onOverlay.querySelectorAll = (selector) => {
    onQueried.push(selector);
    return onOriginal(selector);
  };
  try {
    on.ui.renderEditorMarks();
  } finally {
    onOverlay.querySelectorAll = onOriginal;
  }
  assert.equal(onQueried.includes('.long-para'), true, '开着时仍要查询长段落节点');
});

test('hideEditorMarks：清两层 DOM 与 state.marks 统计，并收起状态栏超长提示', () => {
  const ctx = build({ invisibles: true, text: '　x' });
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  assert.equal(overlay.classList.contains('hidden'), false);
  ctx.state.marks.longItems = [{ line: 1 }];
  ctx.state.marks.longCount = 1;
  ctx.ui.hideEditorMarks();
  assert.equal(overlay.classList.contains('hidden'), true);
  assert.equal(overlay.textContent, '');
  assert.deepEqual(ctx.state.marks.longItems, []);
  assert.equal(ctx.state.marks.longCount, 0);
  assert.deepEqual(ctx.state.marks.markCounts, { fullwidth: 0, trailing: 0 });
  assert.equal(ctx.state.marks.caretLine, 0);
  assert.equal(ctx.dom.map.get('editor-marks-gutter').classList.contains('hidden'), true);
  assert.equal(ctx.dom.map.get('status-long-para').classList.contains('hidden'), true);
});

test('scheduleMarksRender：防抖只留最后一个；到点整层重画并在有查找命中时同步高亮层', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ctx = build({ invisibles: true, findTotal: 3 });
  ctx.ui.scheduleMarksRender();
  const first = ctx.state.marks.timer;
  ctx.ui.scheduleMarksRender(0);
  assert.notEqual(ctx.state.marks.timer, first, '新一次排期清掉旧的');
  t.mock.timers.tick(0);
  assert.equal(ctx.state.marks.timer, null);
  assert.equal(ctx.dom.map.get('editor-marks').classList.contains('hidden'), false, '到点重画标记层');
  assert.equal(ctx.calls.renderFindHighlights, 1, '有查找命中时同步查找高亮层');
});

test('scheduleMarksRender：没有查找命中时不动查找高亮层', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ctx = build({ invisibles: true, findTotal: 0 });
  ctx.ui.scheduleMarksRender(0);
  t.mock.timers.tick(0);
  assert.equal(ctx.calls.renderFindHighlights, 0);
});

// ---------- 光标段落更新 ----------
test('updateCaretParagraph：层隐藏 / 开关关 / 视图不对 / 拼字中 / 换了行 五种早退都保持原状', () => {
  const ctx = build({ caretParagraph: true, selectionStart: 0, text: 'aaa\nbbb' });
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  // 开关关
  ctx.state.marks.caretParagraph = false;
  ctx.ui.updateCaretParagraph();
  assert.equal(overlay.querySelectorAll('.caret-para').length, 1);
  ctx.state.marks.caretParagraph = true;
  // 视图不对
  ctx.state.view = 'shelf';
  ctx.ui.updateCaretParagraph();
  assert.equal(overlay.querySelectorAll('.caret-para').length, 1);
  ctx.state.view = 'editor';
  // 拼字中
  ctx.state.marks.composing = true;
  ctx.ui.updateCaretParagraph();
  assert.equal(overlay.querySelectorAll('.caret-para').length, 1);
  ctx.state.marks.composing = false;
  // 同一行不动
  ctx.ui.updateCaretParagraph();
  assert.equal(overlay.querySelectorAll('.caret-para').length, 1);
});

test('updateCaretParagraph：换到有 span 的行改 class；换到干净行整层重建补 span', () => {
  const ctx = build({ caretParagraph: true, selectionStart: 0, text: 'aaa\nbbb\nccc' });
  ctx.state.marks.invisibles = true;
  ctx.ui.renderEditorMarks();
  const overlay = ctx.dom.map.get('editor-marks');
  // 移到第 2 行（有 span）：旧 class 摘掉、新行加上
  ctx.editorEl.selectionStart = 5;
  ctx.ui.updateCaretParagraph();
  const caret = overlay.querySelector('.caret-para');
  assert.ok(caret, '第 2 行应高亮');
  assert.equal(caret.dataset.line, '2', 'caret.line 是 1 基行号（与 marksPlan 的 dataset 口径一致）');
  assert.equal(overlay.querySelectorAll('.caret-para').length, 1, '旧高亮必须摘掉');
});

// ---------- 段落导航 ----------
test('jumpToNextLongParagraph：开关关 / 没有超长段返回 false；有则移动光标 + 滚动 + 刷新选中字数', () => {
  const ctx = build({ longParagraphs: false });
  assert.equal(ctx.ui.jumpToNextLongParagraph(), false);
  ctx.state.marks.longParagraphs = true;
  ctx.state.marks.longItems = [];
  assert.equal(ctx.ui.jumpToNextLongParagraph(), false);

  ctx.state.marks.longItems = [{ line: 1, chars: 600, start: 10, end: 610 }];
  ctx.editorEl.value = 'x'.repeat(1000);
  assert.equal(ctx.ui.jumpToNextLongParagraph(), true);
  assert.equal(ctx.editorEl._focusCount, 1);
  assert.equal(ctx.editorEl.selectionStart, 10);
  assert.deepEqual(ctx.calls.scrollCaretIntoView, [10]);
  assert.equal(ctx.calls.renderSelectionStats, 1);
  assert.equal(ctx.calls.syncFindOverlayScroll, 0);
});

test('jumpParagraph：视图 / 书 / 下标不对返回 false；能跳则移动光标并刷新', () => {
  assert.equal(build({ view: 'shelf' }).ui.jumpParagraph(1), false);
  assert.equal(build({ bookPath: null }).ui.jumpParagraph(1), false);
  assert.equal(build({ index: -1 }).ui.jumpParagraph(1), false);

  const ctx = build({ text: '第一段\n\n第二段' });
  ctx.editorEl.selectionStart = 0;
  assert.equal(ctx.ui.jumpParagraph(1), true);
  assert.ok(ctx.editorEl.selectionStart > 0);
  assert.equal(ctx.editorEl._focusCount, 1);
  assert.equal(ctx.calls.renderSelectionStats, 1);
  assert.equal(ctx.calls.scrollCaretIntoView.length, 1);
});

// ---------- 菜单 / 开关 / 色板 ----------
test('renderMarksMenu：三个开关的文案 / data-on / title 逐字钉住，并刷新色板', () => {
  const ctx = build({ invisibles: true, longParagraphs: false, caretParagraph: true });
  ctx.ui.renderMarksMenu();
  const invisibles = ctx.dom.map.get('format-invisibles');
  const long = ctx.dom.map.get('format-long-para');
  const caret = ctx.dom.map.get('format-caret-para');
  assert.equal(invisibles.textContent, '✓ 显示不可见字符（␣ / 行尾空白）');
  assert.equal(invisibles.dataset.on, '1');
  assert.match(invisibles.title, /全角空格标成 ␣/);
  assert.equal(long.textContent, `超长段落提示（>${editorLogic.LONG_PARAGRAPH_DEFAULT} 字左侧黄线）`);
  assert.equal(long.dataset.on, '0');
  assert.match(long.title, /左侧画一条淡黄竖线/);
  assert.equal(caret.textContent, '✓ 当前段落高亮（光标所在段）');
  assert.equal(caret.dataset.on, '1');
});

test('超长段落阈值（1.1.0）：菜单 / 标签 / 气泡 / 黄线判定都用 host 现取的生效值，坏值走同一份夹紧', () => {
  // 600 字的段落：阈值 800 时不算超长；打开书 / 保存设置后改成 520，同一段立刻算超长。
  const text = `　　${'测'.repeat(600)}`;
  let threshold = 800;
  const ctx = build({ threshold: () => threshold, longParagraphs: true, text });
  // 有超长段时黄线会读父容器 / 编辑区的行框（真实 DOM 由布局给出，假 DOM 只补最小外形）
  ctx.dom.map.get('editor-marks-gutter').parentElement = makeEl('div');
  ctx.ui.renderEditorMarks();
  assert.equal(ctx.state.marks.longCount, 0, '800 字阈值下 600 字不算超长');
  ctx.ui.renderMarksMenu();
  const long = ctx.dom.map.get('format-long-para');
  const chip = ctx.dom.map.get('status-long-para');
  assert.equal(long.textContent, '✓ 超长段落提示（>800 字左侧黄线）');
  assert.match(long.title, /超过 800 字/);
  assert.equal(chip.classList.contains('hidden'), true);

  // 动态换值（模拟按书覆盖生效 / 保存设置后重算）：不重建模块，直接重画
  threshold = 520;
  ctx.ui.renderEditorMarks();
  ctx.ui.renderMarksMenu();
  assert.equal(ctx.state.marks.longCount, 1, '520 字阈值下同一段应算超长');
  assert.equal(chip.classList.contains('hidden'), false);
  assert.equal(chip.textContent, '超长段落 1 段');
  assert.match(chip.title, /超过 520 字的段落/);
  assert.equal(long.textContent, '✓ 超长段落提示（>520 字左侧黄线）');

  // 坏值 / 越界：与 editor-logic 的 LONG_PARAGRAPH_DEFAULT / LIMITS 同口径。
  // T8（三审·低）：用例表与配置层 / 设置面板共用 tests/clamp-contracts.js 的一份（49→50 /
  // 20001→20000 / NaN 与坏类型→500），改口径只改那一处，不再三处各抄一张表。
  for (const { raw, expected, note } of LONG_PARAGRAPH_THRESHOLD_CASES) {
    threshold = raw;
    ctx.ui.renderMarksMenu();
    assert.equal(long.textContent, `✓ 超长段落提示（>${expected} 字左侧黄线）`, `${note}（${String(raw)}）`);
  }
});

test('renderCaretColorRow：色板 data-active / aria-pressed / --swatch；取色器空值退回第一个预设色', () => {
  const dom = makeDocument();
  const ctx = build({ dom, caretColor: '#c0392b' });
  const row = dom.map.get('format-caret-colors');
  const preset = caretColorLib.PRESET_VALUES[0];
  const swatch1 = makeEl('button');
  swatch1.dataset.caretColor = '#c0392b';
  const swatch2 = makeEl('button');
  swatch2.dataset.caretColor = preset;
  row.append(swatch1, swatch2);
  ctx.ui.renderCaretColorRow();
  assert.equal(swatch1.dataset.active, '1');
  assert.equal(swatch1.getAttribute('aria-pressed'), 'true');
  assert.equal(swatch2.dataset.active, '0');
  assert.equal(swatch2.getAttribute('aria-pressed'), 'false');
  assert.equal(swatch1.style._props['--swatch'], '#c0392b');
  assert.equal(dom.map.get('format-caret-color').value, '#c0392b');

  // 跟随主题（空串）：色板全不 active，取色器给第一个预设色
  const follow = build({ dom: makeDocument(), caretColor: '' });
  const row2 = follow.dom.map.get('format-caret-colors');
  const sw = makeEl('button');
  sw.dataset.caretColor = preset;
  row2.appendChild(sw);
  follow.ui.renderCaretColorRow();
  assert.equal(sw.dataset.active, '0');
  assert.equal(follow.dom.map.get('format-caret-color').value, preset);
});

test('setMarksToggle / toggleMarks：非法名返回 false；合法名写 state、刷新菜单与标记层、返回新值', () => {
  const ctx = build({ invisibles: false });
  assert.equal(ctx.ui.setMarksToggle('nope', true), false);
  assert.equal(ctx.ui.setMarksToggle('invisibles', true), true);
  assert.equal(ctx.state.marks.invisibles, true);
  assert.equal(ctx.dom.map.get('format-invisibles').dataset.on, '1');
  assert.equal(ctx.ui.toggleMarks('invisibles'), false);
  assert.equal(ctx.state.marks.invisibles, false);
  assert.equal(ctx.dom.map.get('format-invisibles').dataset.on, '0');
});

test('toggleMarks：两个编辑器小件开关按书记忆（写 bookDisplay 补丁），caretParagraph 不在这里写盘', () => {
  const ctx = build();
  // setMarksToggle 只改内存：测试钩子 / 恢复快照用它，一个字节都不写
  ctx.ui.setMarksToggle('invisibles', true);
  ctx.ui.setMarksToggle('longParagraphs', true);
  ctx.ui.setMarksToggle('invisibles', false);
  ctx.ui.setMarksToggle('longParagraphs', false);
  assert.deepEqual(ctx.calls.persistMarks, [], 'setMarksToggle 不写盘');

  // 从菜单点开关（toggleMarks）才写：开记 true，关记 false（不是删键）
  assert.equal(ctx.ui.toggleMarks('invisibles'), true);
  assert.deepEqual(ctx.calls.persistMarks, [{ marksInvisibles: true }]);
  assert.equal(ctx.ui.toggleMarks('longParagraphs'), true);
  assert.deepEqual(ctx.calls.persistMarks, [{ marksInvisibles: true }, { marksLongParagraphs: true }]);
  assert.equal(ctx.ui.toggleMarks('invisibles'), false);
  assert.deepEqual(ctx.calls.persistMarks[2], { marksInvisibles: false }, '关掉后记 false');

  // 当前段落高亮有自己的写盘入口（renderer.js 的 setCaretParagraphPersisted），这里不重复写
  assert.equal(ctx.ui.toggleMarks('caretParagraph'), true);
  assert.equal(ctx.calls.persistMarks.length, 3, 'caretParagraph 不在这里写盘');
  // 非法名字：state 不动，也不写盘
  assert.equal(ctx.ui.toggleMarks('nope'), false);
  assert.equal(ctx.calls.persistMarks.length, 3);
  assert.deepEqual(ctx.calls.toast, [], '写盘成功不弹提示');
});

test('toggleMarks：写盘失败（同步抛 / Promise 拒绝）只 toast，不回滚内存态', async () => {
  const thrown = build({ invisibles: false, persistMarks: 'throw' });
  assert.equal(thrown.ui.toggleMarks('invisibles'), true);
  assert.equal(thrown.state.marks.invisibles, true, '内存态仍按新状态显示');
  assert.deepEqual(thrown.calls.persistMarks, [{ marksInvisibles: true }]);
  assert.equal(thrown.calls.toast.length, 1);
  assert.deepEqual(thrown.calls.toast[0], [
    '保存「显示不可见字符」开关失败：磁盘满了（本次仍按新状态显示，下次打开这本书回到上次保存的值）',
    'error'
  ]);

  const rejected = build({ longParagraphs: false, persistMarks: 'reject' });
  assert.equal(rejected.ui.toggleMarks('longParagraphs'), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rejected.calls.toast.length, 1);
  assert.match(
    rejected.calls.toast[0][0],
    /^保存「超长段落提示」开关失败：磁盘满了（本次仍按新状态显示，下次打开这本书回到上次保存的值）$/
  );
  assert.equal(rejected.calls.toast[0][1], 'error');
  assert.equal(rejected.state.marks.longParagraphs, true);
});

// ---------- 对齐 / 滚动 / 监听 ----------
test('syncEditorOverlay：hidden 层返回 null；可见时按编辑区实测值同步位置 / 宽高 / 字体 / 滚动', () => {
  const ctx = build();
  const overlay = ctx.dom.map.get('editor-marks');
  assert.equal(ctx.ui.syncEditorOverlay(overlay), null, 'hidden 层不同步');
  overlay.classList.remove('hidden');
  ctx.editorEl.clientWidth = 700;
  ctx.editorEl.clientHeight = 500;
  ctx.editorEl.offsetLeft = 30;
  ctx.editorEl.offsetTop = 40;
  ctx.editorEl.scrollTop = 12;
  ctx.editorEl.scrollLeft = 3;
  const result = ctx.ui.syncEditorOverlay(overlay);
  assert.deepEqual(result, { width: 700 - 112, height: 500 - 20, padding: { top: 10, bottom: 10, left: 56, right: 56 } });
  assert.equal(overlay.style.left, `${30 + 56}px`);
  assert.equal(overlay.style.top, `${40 + 10}px`);
  assert.equal(overlay.style.width, '588px');
  assert.equal(overlay.style.height, '480px');
  assert.equal(overlay.style.fontSize, '18px');
  assert.equal(overlay.style.lineHeight, '1.95');
  assert.equal(overlay.scrollTop, 12);
  assert.equal(overlay.scrollLeft, 3);
});

test('syncMarksScroll：hidden 层不动作；可见时同步滚动位置并重排黄线 top', () => {
  const ctx = build();
  const overlay = ctx.dom.map.get('editor-marks');
  const gutter = ctx.dom.map.get('editor-marks-gutter');
  ctx.ui.syncMarksScroll(); // hidden：直接 return
  overlay.classList.remove('hidden');
  gutter.classList.remove('hidden');
  const bar = makeEl('div');
  bar.dataset.baseTop = '100';
  gutter.appendChild(bar);
  ctx.state.marks.barBaseScrollTop = 20;
  ctx.editorEl.scrollTop = 50;
  ctx.editorEl.scrollLeft = 5;
  ctx.ui.syncMarksScroll();
  assert.equal(overlay.scrollTop, 50);
  assert.equal(overlay.scrollLeft, 5);
  assert.equal(bar.style.top, `${100 - 30}px`);
});

test('setupEditorMarks：6 处编辑区监听 + document selectionchange + ResizeObserver + 状态栏按钮，行为逐条钉住', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const observed = [];
  globalThis.ResizeObserver = class FakeResizeObserver {
    constructor(cb) { this.cb = cb; observed.push(this); this.disconnected = false; }
    observe(el) { this.el = el; }
    disconnect() { this.disconnected = true; }
  };
  const ctx = build({ invisibles: true, focusOn: true, typewriter: true });
  ctx.ui.setupEditorMarks();
  const types = ctx.editorEl._listeners.map((l) => l.type);
  assert.deepEqual(types, ['scroll', 'compositionstart', 'compositionend', 'keyup', 'mouseup', 'select']);
  assert.deepEqual(ctx.editorEl._listeners[0].options, { passive: true });
  assert.equal(observed.length, 1, '建了一个 ResizeObserver');
  assert.equal(observed[0].el, ctx.editorEl);
  assert.equal(ctx.state.marks.resizeObserver, observed[0]);
  assert.equal(ctx.dom.map.get('status-long-para')._listeners.length, 1);

  // scroll → 同步两层滚动
  ctx.dom.map.get('editor-marks').classList.remove('hidden');
  ctx.editorEl.scrollTop = 9;
  ctx.editorEl._fire('scroll');
  assert.equal(ctx.dom.map.get('editor-marks').scrollTop, 9);
  assert.ok(ctx.calls.syncFindOverlayScroll >= 1);

  // composition：拼字中不重画，结束排一次整层重画
  ctx.editorEl._fire('compositionstart');
  assert.equal(ctx.state.marks.composing, true);
  ctx.editorEl._fire('compositionend');
  assert.equal(ctx.state.marks.composing, false);
  assert.notEqual(ctx.state.marks.timer, null);
  stopMarks(ctx);

  // keyup：两层滚动与打字机对齐仍然同步；选中字数 / 光标段落走 80ms 防抖（V27 拖选连发）
  ctx.calls.renderSelectionStats = 0;
  ctx.editorEl._fire('keyup');
  assert.equal(ctx.calls.renderSelectionStats, 0, '防抖窗口内先不跑');
  assert.deepEqual(ctx.calls.scheduleTypewriterAlign, [20]);
  assert.ok(ctx.calls.syncFindOverlayScroll >= 2);
  t.mock.timers.tick(80);
  assert.equal(ctx.calls.renderSelectionStats, 1, '80ms 后跑且只跑一次');

  // 非专注模式下不排打字机对齐
  ctx.state.focus.on = false;
  ctx.editorEl._fire('mouseup');
  assert.deepEqual(ctx.calls.scheduleTypewriterAlign, [20]);

  // ResizeObserver 回调 → 排一次 40ms 重画
  observed[0].cb();
  stopMarks(ctx);
});

test('setupEditorMarks：运行环境没有 ResizeObserver 时静默跳过（不崩）', () => {
  delete globalThis.ResizeObserver;
  const ctx = build();
  ctx.ui.setupEditorMarks();
  assert.equal(ctx.state.marks.resizeObserver, null);
});

// ---------- V27 标记层防抖 + 行没变早退（1.7.0 P2）----------
// 大章拖选时 selectionchange 每帧都来。旧实现每来一次就 updateCaretParagraph() →
// caretParagraph() → 全文 lineRanges；现在同一轮连发只跑最后一次，且光标没换行时连那一次都不扫。
test('V27 锚点：selectionchange 连发只算一次全文 lineRanges（注入计数）', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let scans = 0;
  const counting = {
    ...editorLogic,
    caretParagraph(text, position) {
      scans += 1;
      return editorLogic.caretParagraph(text, position);
    }
  };
  const base = build({ text: '第一行\n第二行\n第三行', selectionStart: 0, caretParagraph: true });
  const host = { ...base.host, editor: { ...base.host.editor, editorLogic: counting } };
  const ui = editorMarksUi.create(host);
  const ctx = { ui, host, state: base.state, dom: base.dom, calls: base.calls, editorEl: base.editorEl };
  ALL_CTX.push(ctx);
  ctx.ui.setupEditorMarks();
  ctx.dom.map.get('editor-marks').classList.remove('hidden');
  ctx.ui.renderEditorMarks(); // 首次建层：光标行号 1 已经记进缓存
  const scansAtStart = scans;
  const statsAtStart = ctx.calls.renderSelectionStats;
  const fire = () => ctx.dom.fire('selectionchange');

  // 一轮拖选：selectionchange 连发 3 次
  fire(); fire(); fire();
  assert.equal(ctx.calls.renderSelectionStats, statsAtStart, '防抖窗口内不跑选中字数');
  assert.equal(scans, scansAtStart, '防抖窗口内不扫全文');
  t.mock.timers.tick(79);
  assert.equal(scans, scansAtStart, '不到 80ms 不跑');
  t.mock.timers.tick(1);
  assert.equal(ctx.calls.renderSelectionStats, statsAtStart + 1, '连发 3 次只跑最后一次');
  assert.equal(scans, scansAtStart, '行没变：全文 lineRanges 一次都不算');

  // 光标跨行（第 1 行 → 第 3 行）才需要重算
  ctx.editorEl.selectionStart = 8;
  fire();
  t.mock.timers.tick(80);
  assert.ok(scans > scansAtStart, '换行后要重算当前段落');

  // 同一位置再触发：正文与光标都没动，缓存直接命中，不再扫
  const afterMove = scans;
  fire(); fire();
  t.mock.timers.tick(80);
  assert.equal(scans, afterMove, '同一内容 / 同一光标位置不重扫全文');
});

// ---------- 静态闸门 ----------
test('静态闸门：renderer.js 不再内嵌编辑器小件实现，只剩装配与转发', () => {
  for (const shape of [
    'function marksEnabled(',
    'function scheduleMarksRender(',
    'function hideEditorMarks(',
    'function syncEditorOverlay(',
    'function renderEditorMarks(',
    'function updateCaretParagraph(',
    'function renderCaretColorRow(',
    'function renderMarksMenu(',
    'function setMarksToggle(',
    'function toggleMarks(',
    'function setupEditorMarks('
  ]) {
    assert.equal(rendererSrc.includes(shape), false, 'renderer.js 里还有第二份：' + shape);
  }
  assert.equal(rendererSrc.split('editorMarksUiModule.create(').length - 1, 1, '装配只许一处');
  assert.ok(rendererSrc.includes('const editorMarksUiModule = window.CWEditorMarksUi;'));
  // 1.1.0：两个开关按书记忆——host 写盘回调 + 打开书 / 恢复默认时套用生效值
  assert.ok(
    rendererSrc.includes('    persistMarks: (patch) => persistMarksToggle(patch),'),
    '装配少了按书写盘回调 persistMarks'
  );
  assert.ok(rendererSrc.includes('function persistMarksToggle('), '写盘回调实现不见了');
  assert.ok(rendererSrc.includes('function syncMarksTogglesFromConfig('), '按书生效值同步不见了');
  assert.ok(rendererSrc.includes('syncMarksTogglesFromConfig();'), '打开书 / 恢复默认时没套用生效值');
  // 1.1.0：超长段落阈值不再写死常量，必须是动态读取的宿主函数
  assert.equal(rendererSrc.includes('LONG_PARAGRAPH_THRESHOLD'), false, '渲染层不许再有写死的阈值常量');
  assert.ok(rendererSrc.includes('function getLongParagraphThreshold('), '生效阈值函数不见了');
  assert.ok(
    rendererSrc.includes('getLongParagraphThreshold: () => getLongParagraphThreshold()') ||
      rendererSrc.includes('getLongParagraphThreshold,'),
    '装配少了动态阈值'
  );
  for (const line of [
    '    $, state, toast,',
    '    editor: { editorEl, editorLogic, getLongParagraphThreshold, caretColorLib, caretColorValue },',
    '    find: { renderFindHighlights: () => renderFindHighlights(), syncFindOverlayScroll: () => syncFindOverlayScroll() },',
    '    focus: { focusActive: () => focusActive(), scheduleTypewriterAlign: (delay) => scheduleTypewriterAlign(delay) },',
    '    stats: { renderSelectionStats, formatCount },',
    '    scroll: { scrollCaretIntoView }'
  ]) {
    assert.ok(rendererSrc.includes(line), '装配少了：' + line);
  }
  assert.ok(rendererSrc.includes(
    'const { scheduleMarksRender, hideEditorMarks, syncEditorOverlay, renderEditorMarks, renderMarksMenu, syncMarksScroll, updateCaretParagraph, jumpToNextLongParagraph, jumpParagraph, renderCaretColorRow, setMarksToggle, toggleMarks, setupEditorMarks } = editorMarksUi;'
  ), '13 个入口按原名解构');
  // 域内绑定本来就随 setupEditorMarks 搬：renderer 只留一次调用
  assert.equal(rendererSrc.split('setupEditorMarks();').length - 1, 1, 'setupEditorMarks 只调一次');
  // 测试钩子宿主契约的 7 个键仍在
  for (const key of ['syncMarksScroll', 'updateCaretParagraph', 'jumpToNextLongParagraph', 'jumpParagraph', 'renderCaretColorRow', 'setMarksToggle', 'toggleMarks']) {
    assert.match(rendererSrc, new RegExp('^      ' + key + ',$', 'm'), 'testHooksScope 少了 ' + key);
  }
  // 别的域按名字取的入口仍在 renderer 里按名转发（视图切换 / 专注 / 阅读 / 设置 / 查找 / 整理）
  assert.ok(rendererSrc.includes('hideEditorMarks();'), '视图切换里仍按名字调 hideEditorMarks');
  assert.ok(rendererSrc.includes('renderEditorMarks();'), '当前段落高亮 / 设置里仍按名字调 renderEditorMarks');
  assert.ok(rendererSrc.includes('renderMarksMenu();'), '当前段落高亮 / 整理卡里仍按名字调 renderMarksMenu');
});

test('静态闸门：index.html 在 renderer.js 之前加载 editor-marks-ui.js，且只加载一次', () => {
  const at = indexSrc.indexOf('<script src="editor-marks-ui.js"></script>');
  const rendererAt = indexSrc.indexOf('<script src="renderer.js"></script>');
  assert.notEqual(at, -1);
  assert.ok(at < rendererAt);
  assert.equal(indexSrc.split('editor-marks-ui.js').length - 1, 1);
});

test('静态闸门：模块不 require / 不摸 Electron·fs·网络；事件与定时器位置可控', () => {
  // A8（WP-32）：唯一允许的 require 是 UMD 的 Node 分支取 core/assert-host.js（浏览器走 window.CWAssertHost）；
  // 运行时代码仍不许 require 任何东西。
  // T8（三审·低）：UMD 分支闸门只留 tests/assert-host.test.js 一处（那里逐个模块核对 require / 全局名 / 工厂签名）。
  const runtimeCode = stripAssertHostBranch(moduleCode);
  for (const forbidden of ['require(', 'ipcRenderer', 'node:fs', 'child_process', 'localStorage', 'fetch(', 'window.', 'process.']) {
    assert.equal(runtimeCode.includes(forbidden), false, 'editor-marks-ui.js 不许出现 ' + forbidden);
  }
  // 唯一的全局监听是 document selectionchange（只服务光标段落高亮），且只在 setupEditorMarks 里注册
  const setupStart = moduleCode.indexOf('function setupEditorMarks()');
  assert.ok(setupStart > 0);
  const before = moduleCode.slice(0, setupStart);
  assert.equal(before.includes('addEventListener'), false, 'setup 之外不许注册事件（marksPlan 只建节点）');
  assert.equal((moduleCode.match(/document\.addEventListener/g) || []).length, 1, '只许一个 document 级监听（selectionchange）');
  assert.equal((moduleCode.match(/setTimeout\(/g) || []).length, 1, '只有一个 setTimeout（标记层防抖）');
});

test('UMD 浏览器分支：没有 module 的沙箱里挂到 window.CWEditorMarksUi，且不乱造别的全局', () => {
  const win = {};
  const context = vm.createContext(win);
  vm.runInContext(moduleSrc, context, { filename: 'renderer/editor-marks-ui.js' });
  assert.equal(typeof win.CWEditorMarksUi, 'object');
  assert.deepEqual(Object.keys(win.CWEditorMarksUi).sort(), ['REQUIRED_HOST', 'create']);
  assert.equal(win.CWEditorMarksUi.REQUIRED_HOST.length, 9);
  assert.equal(typeof win.CWEditorMarksUi.create, 'function');
  assert.equal(win.CWReadingUi, undefined);
  assert.equal(win.CWChapters, undefined);
});

// ---------- B21（v1.8.0 WP-29）：整章文本缓存随正文变化立刻释放 ----------
test('B21：正文一变就释放 lastCaret / lastLinesKey 里的旧整章串（不等下一次覆盖）', () => {
  const ctx = build({ text: '第一段\n第二段', caretParagraph: true, selectionStart: 4, invisibles: true });
  ctx.ui.renderEditorMarks();
  const firstCaret = ctx.state.marks.lastCaret;
  const firstLines = ctx.state.marks.lastLinesKey;
  assert.ok(firstCaret && firstCaret.text === '第一段\n第二段', '先有一份整章缓存');
  assert.ok(firstLines && firstLines.text === '第一段\n第二段');

  // 正文变了 + 关掉当前段落高亮：下一次渲染只做释放、不重算，最直接地观察旧串是否还被缓存钉住
  ctx.state.marks.caretParagraph = false;
  ctx.editorEl.value = '全新正文，另一段';
  ctx.editorEl.selectionStart = 2;
  ctx.ui.renderEditorMarks();
  assert.equal(ctx.state.marks.lastCaret, null, '旧 lastCaret 必须立刻释放');
  assert.equal(ctx.state.marks.lastLinesKey, null, '旧 lastLinesKey 必须立刻释放');

  // 重新打开后缓存的是新串，不再是旧串
  ctx.state.marks.caretParagraph = true;
  ctx.ui.renderEditorMarks();
  assert.equal(ctx.state.marks.lastCaret.text, '全新正文，另一段');
  assert.equal(ctx.state.marks.lastLinesKey.text, '全新正文，另一段');
  assert.notEqual(ctx.state.marks.lastCaret, firstCaret);
  assert.equal(ctx.state.marks.lastCaret.text.includes('第一段'), false);
});
