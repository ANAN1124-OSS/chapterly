/* 查找 / 替换核心（第 4 步 renderer 九刀·补刀 9a：从 renderer.js 的「查找会话」「查找替换」两个分区
 * 以及「本书历史」分区里残留的查找面板整段搬出来，合计约 474 行）。
 *
 * 搬走的段：
 *   ① 查找会话（v0.8-11，提案 N11）：findOverlayEl / findPanelOpen / findSessionActive / findSessionMatchesOptions /
 *     hideFindHighlights / clearFindSession / findNavCountText / updateFindNavUi / renderFindStatusChip /
 *     syncFindOverlayScroll / markFindCurrentHit / renderFindHighlights / selectFindMatch / startFindSession / stepFind；
 *   ② 查找替换面板：openFindPanel / closeFindPanel / readFindOptions；
 *   ③ 查找面板的渲染与执行：renderFindResults / jumpToFindResult / runFind / replaceEditorText / runReplaceAll。
 * **只搬不改行为**：高亮窗口 / 当前命中 class / 令牌与旧结果 / F3 前后跳 / 整本查找清单 / 当前章替换（execCommand
 * 撤销链）/ 整本替换三次确认与备份提示 / 失败兜底全部一字未改。
 * 事件绑定随域搬进 setupFindUi()（打开面板 / 上一处下一处 / 状态栏小标签 / 词与选项变化 / 替换两个按钮 / 关闭 /
 * 输入框回车三处）。查找书签的按钮绑定不在本域（等补刀 9b）。
 *
 * 契约：createFindUi(host) 由渲染层调用一次。host 12 个成员（含 3 个语义分组，分组内每个真实依赖都列在这里）：
 *   host = {
 *     $, state, api, call, toast,          // 基础 5：DOM 查询 / 共享状态（state.find）/ IPC 白名单 / IPC 包装 / 提示
 *     recordFallbackWrite,                 // 审计残留修复 #39（V402）：兜底整串赋值后由渲染层统一记账 + 提示
 *     staleGuard,                          // WP-15：在途回执的世代令牌（stale-guard.js 的 chapterIdentity）
 *     imeGuard,                            // 输入法组字守卫（ime-guard.js）：查找 / 替换两条 Enter 提交键的判据
 *     backdropRegistry,                    // 可选（RPAN-A-02）：弹层清单唯一事实源；缺省时退回 find↔proofread 互关
 *     longOpLogic,                         // 长操作收尾判定（long-op-logic.js，WP-02/C2）：整本替换回执到达时书换没换
 *     find: {                               // 查找纯逻辑与编辑区
 *       findLogic,                          //   renderer/find-logic.js：计数 / 步进 / 高亮窗口 / 行号
 *       editorEl,                           //   编辑区（查找只读它；当前章替换只改它，未保存）
 *       syncEditorOverlay,                  //   查找高亮层与标记层同一套对齐（编辑器小件域）
 *       scrollCaretIntoView,                 //   选到命中后把光标滚进视野（共享胶水）
 *       onEditorInput                       //   当前章替换写回编辑区后触发一次输入处理（dirty / 字数）
 *     },
 *     nav: {                                // 章节与视图
 *       chapterTitle, switchChapter,        //   整本结果清单的章名 / 点结果切章
 *       loadChapterAt, currentChapterLabel, //   整本替换前的未保存处理
 *       hideHeaderMenus                     //   打开查找面板前收起顶栏菜单
 *     },
 *     collab: {                             // 跨域动作 / 尚未搬走的相邻面板
 *       askUnsaved, saveCurrent, openModal, //   整本替换前的三选一（1.4.0 P0-2 起整本替换不再弹二次确认）
      registerUndo,                       //   登记 10 秒撤销（整本替换用替换备份还原；1.4.0 P0-2）
 *       refreshShelf, renderChapterList, reloadAfterPartialFailure, // 整本替换后的统计 / 章节栏 / 失败兜底
 *       closeProofreadPanel, runReplaceOne, //   打开查找前关校对框 / 「替换当前处」实现（整本替换域）
 *       renderFindBookmarks, refreshFindBookmarks, refreshReplaceBackups // 打开面板时顺带刷书签与替换备份入口（懒调用）
 *     }
 *   }
 * 缺任何一个（含分组内成员）直接抛 TypeError。分组在 create 时一次解构，行为等价（其中四个懒转发见注释）。
 * create() 不注册事件、不建定时器、不碰 DOM；事件绑定在 setupFindUi()，由 bindEvents() 在原位置调用一次。
 *
 * 刻意不搬（留在 renderer.js）：查找书签（补刀 9b）、整本替换的备份还原（后续补刀）、
 * 状态栏 / 编辑区事件里对 findSessionActive 等的运行时调用、Esc 动作表、测试钩子宿主契约。
 *
 * 浏览器里挂成全局 CWFindUi（index.html 排在 renderer.js 之前），Node 里可以直接 require。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/assert-host').assertHost);
  } else if (root) {
    root.CWFindUi = factory(root.CWAssertHost && root.CWAssertHost.assertHost);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (assertHost) {
  'use strict';

  const REQUIRED_HOST = ['$', 'state', 'api', 'call', 'toast', 'recordFallbackWrite', 'imeGuard', 'longOpLogic', 'staleGuard', 'find', 'nav', 'collab'];

  function createFindUi(host) {
    // A8（WP-32）：REQUIRED_HOST 逐成员校验走共享实现（文案不变）。
    assertHost('createFindUi', host, REQUIRED_HOST);
    const { $, state, api, call, toast, recordFallbackWrite, imeGuard, longOpLogic, staleGuard, find, nav, collab } = host;
    if (!staleGuard || typeof staleGuard.createSeq !== 'function') {
      throw new TypeError('createFindUi 的 host.staleGuard 必须是 stale-guard.js 的导出');
    }
    // 审计残留修复 #39（V402）：「当前章全部替换」的兜底整串赋值会和 renderer.js 三处兜底一样
    // 清空浏览器撤销栈 —— 必须由渲染层统一记账 + 提示，不能静默清。
    if (typeof recordFallbackWrite !== 'function') {
      throw new TypeError('createFindUi 的 host.recordFallbackWrite 必须是函数');
    }
    // WP-15（C36）：查找回执的世代令牌——连按回车只有最后一次算数，旧响应不许覆盖新结果。
    const findSeq = staleGuard.createSeq();
    // A3-REPLACE-02（低）：整本替换的长操作锁 + 进度条（与 book:format 对称）。
    // 编排器只注入编辑区锁的 begin / end / locked；进度元素由本模块自己建、自己收（右下角提示位），
    // 宿主没给长操作锁时（旧宿主 / 单测）整条进度条都不出现，替换本身不受影响。
    const longOp = host.longOp && typeof host.longOp === 'object' ? host.longOp : null;
    const replaceLockBegin = longOp && typeof longOp.begin === 'function' ? longOp.begin : () => {};
    const replaceLockEnd = longOp && typeof longOp.end === 'function' ? longOp.end : () => {};
    const replaceLocked = longOp && typeof longOp.locked === 'function' ? longOp.locked : () => false;
    let replaceProgressEl = null;
    function replaceProgressContainer() {
      if (!longOp) return null;
      const area = $('toast-area');
      return area && typeof area.appendChild === 'function' ? area : null;
    }
    function showReplaceProgress(text) {
      if (!replaceProgressContainer()) return;
      if (!replaceProgressEl) {
        if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return;
        replaceProgressEl = document.createElement('div');
        replaceProgressEl.className = 'toast';
        replaceProgressContainer().appendChild(replaceProgressEl);
      }
      replaceProgressEl.textContent = text;
    }
    function hideReplaceProgress() {
      if (replaceProgressEl && replaceProgressEl.parentNode) replaceProgressEl.remove();
      replaceProgressEl = null;
    }
    // 监听只注册一次（preload 的 on() 没有退订）；在途标记不置位时收到的进度一律忽略，
    // 别的窗口 / 迟到的回包不会在查找面板外乱刷进度条。
    let replaceProgressBound = false;
    function bindReplaceProgressOnce() {
      if (replaceProgressBound) return;
      replaceProgressBound = true;
      if (!api || typeof api.onReplaceProgress !== 'function') return;
      api.onReplaceProgress((progress) => {
        if (!state.replaceBookRunning || !progress || !progress.total) return;
        // A4U-03：进度带书身份 —— 别的书（整本替换在途时切了书 / 多窗口）的进度不画到当前进度位。
        if (progress.bookPath && state.bookPath && String(progress.bookPath) !== String(state.bookPath)) return;
        const total = Number(progress.total) || 0;
        const done = Math.max(0, Math.min(Number(progress.done) || 0, total));
        showReplaceProgress(`正在整本替换：${done}/${total} 章（编辑区已暂锁）`);
      });
    }
    if (typeof find !== 'object') throw new TypeError('createFindUi 的 host.find 必须是对象');
    for (const key of ['findLogic', 'editorEl', 'syncEditorOverlay', 'scrollCaretIntoView', 'onEditorInput']) {
      if (find[key] === undefined || find[key] === null) throw new TypeError('createFindUi 的 host.find 缺少 ' + key);
    }
    if (typeof nav !== 'object') throw new TypeError('createFindUi 的 host.nav 必须是对象');
    for (const key of ['chapterTitle', 'switchChapter', 'loadChapterAt', 'currentChapterLabel', 'hideHeaderMenus']) {
      if (nav[key] === undefined || nav[key] === null) throw new TypeError('createFindUi 的 host.nav 缺少 ' + key);
    }
    if (typeof collab !== 'object') throw new TypeError('createFindUi 的 host.collab 必须是对象');
    for (const key of ['askUnsaved', 'saveCurrent', 'openModal', 'registerUndo', 'refreshShelf', 'renderChapterList', 'reloadAfterPartialFailure', 'closeProofreadPanel', 'runReplaceOne', 'renderFindBookmarks', 'refreshFindBookmarks', 'refreshReplaceBackups']) {
      if (collab[key] === undefined || collab[key] === null) throw new TypeError('createFindUi 的 host.collab 缺少 ' + key);
    }
    // RPAN-A-02（第五轮审计）：弹层清单的唯一事实源（backdrop-registry.js，17 层）。
    // 可选成员：旧宿主 / 单测没有它时退回「只和校对面板成对互关」的旧口径。
    const backdropRegistry =
      host.backdropRegistry && typeof host.backdropRegistry.isBlocked === 'function' ? host.backdropRegistry : null;
    const { findLogic, editorEl, syncEditorOverlay, scrollCaretIntoView, onEditorInput } = find;
    const { chapterTitle, switchChapter, loadChapterAt, currentChapterLabel, hideHeaderMenus } = nav;
    const { askUnsaved, saveCurrent, registerUndo, refreshShelf, renderChapterList, reloadAfterPartialFailure, closeProofreadPanel, runReplaceOne, renderFindBookmarks, refreshFindBookmarks, refreshReplaceBackups } = collab;
    // R1（三审）：整章级大段写入的统一通道（renderer.js 的 writeEditorBulk）。可选成员：旧宿主 /
    // 单测没有它时退回原来的 execCommand 路径（行为与修复前一致，只是大章更慢）。
    const writeEditorBulk = typeof host.writeEditorBulk === 'function' ? host.writeEditorBulk : null;

  // ---------- 查找会话（v0.8-11，提案 N11）----------
  // 当前章的「上一处 / 下一处」+「结果持续高亮」：
  //   - 全部命中画在 #editor-find-marks 影子层上（和标记层同一套对齐逻辑），当前那处颜色更重；
  //   - 上一处 / 下一处只移动光标 / 选区 + 换 class，不重画正文，也不碰编辑区内容；
  //   - 会话只记在内存里：改正文、切章、换书、离开写作页就结束；不写配置、不写书库。
  //   - 命中太多时只画当前附近一屏（find-logic.highlightWindow），导航仍对全部命中有效。
  function findOverlayEl() {
    return $('editor-find-marks');
  }

  function findPanelOpen() {
    const backdrop = $('find-backdrop');
    return Boolean(backdrop && !backdrop.classList.contains('hidden'));
  }

  function findSessionActive() {
    return Boolean(state.find.total > 0 && state.find.matches.length && state.view === 'editor');
  }

  // 会话是否就是查找框里现在这组条件（词 + 大小写）：是的话回车 / 下一处直接走，不重新查。
  function findSessionMatchesOptions(options) {
    return (
      state.find.total > 0 &&
      state.find.query === String(options.query == null ? '' : options.query) &&
      state.find.caseSensitive === Boolean(options.caseSensitive)
    );
  }

  function hideFindHighlights() {
    const overlay = findOverlayEl();
    if (!overlay) return;
    overlay.classList.add('hidden');
    overlay.textContent = '';
    state.find.windowKey = '';
    state.find.highlighted = 0;
  }

  function clearFindSession({ toastHint = false } = {}) {
    hideFindHighlights();
    state.find.query = '';
    state.find.caseSensitive = false;
    state.find.matches = [];
    state.find.index = -1;
    state.find.total = 0;
    state.find.windowStart = 0;
    state.find.windowEnd = 0;
    state.find.truncated = false;
    state.find.fromBookmark = false;
    updateFindNavUi();
    if (toastHint) toast('已结束查找高亮（正文没改，也没写盘）');
  }

  function findNavCountText() {
    return findLogic.formatCounter(state.find.index, state.find.total);
  }

  function updateFindNavUi() {
    const count = $('find-nav-count');
    if (count) count.textContent = findNavCountText();
    renderFindStatusChip();
  }

  // 状态栏小标签：有查找会话时显示「查找 3/12」，点一下下一处；Esc 清除。
  function renderFindStatusChip() {
    const chip = $('status-find');
    if (!chip) return;
    const active = Boolean(state.find.total > 0);
    chip.classList.toggle('hidden', !active);
    if (!active) {
      chip.textContent = '查找';
      chip.title = '';
      return;
    }
    const label = state.find.fromBookmark ? '书签' : '查找';
    chip.textContent = `${label} ${findLogic.formatCounter(state.find.index, state.find.total)}`;
    chip.title = state.find.fromBookmark
      ? `书签「${state.find.query}」：第 ${state.find.index + 1}/${state.find.total} 处` +
        `${state.find.truncated ? `（命中太多，正文里只高亮当前附近 ${state.find.highlighted} 处）` : ''}\n` +
        '打开这一章时按最新正文自动高亮；F3 / Shift+F3 = 下一处 / 上一处；Esc = 收起高亮。只显示，不改正文、不写盘。'
      : `查找「${state.find.query}」：第 ${state.find.index + 1}/${state.find.total} 处` +
        `${state.find.truncated ? `（命中太多，正文里只高亮当前附近 ${state.find.highlighted} 处）` : ''}\n` +
        '单击 = 下一处；F3 / Shift+F3 = 下一处 / 上一处；Esc = 清除高亮。只显示，不改正文、不写盘。';
  }

  function syncFindOverlayScroll() {
    const overlay = findOverlayEl();
    if (!overlay || overlay.classList.contains('hidden')) return;
    overlay.scrollTop = editorEl.scrollTop;
    overlay.scrollLeft = editorEl.scrollLeft;
  }

  // 把当前命中标成「正在看的那一处」：只切 class，不重画整层（和当前段落高亮同一个做法）。
  function markFindCurrentHit() {
    const overlay = findOverlayEl();
    if (!overlay) return;
    const previous = overlay.querySelector('.find-hit-current');
    if (previous) previous.classList.remove('find-hit-current');
    if (state.find.index < 0) return;
    const next = overlay.querySelector(`.find-hit[data-ordinal="${state.find.index}"]`);
    if (next) next.classList.add('find-hit-current');
  }

  // 画当前章全部命中（超过一屏时只画当前附近的窗口）。
  // 正文 / 窗口没变就只更新「当前这处」的 class，移动光标不会重画整层。
  function renderFindHighlights({ force = false } = {}) {
    const overlay = findOverlayEl();
    if (!overlay) return;
    if (!findSessionActive() || !state.bookPath || state.index < 0) {
      hideFindHighlights();
      renderFindStatusChip();
      return;
    }
    const win = findLogic.highlightWindow(state.find.matches, state.find.index, {
      max: findLogic.MAX_HIGHLIGHT_ITEMS
    });
    state.find.windowStart = win.windowStart;
    state.find.windowEnd = win.windowEnd;
    state.find.truncated = win.truncated;
    state.find.highlighted = win.items.length;
    const key = [
      editorEl.value.length,
      state.find.query,
      state.find.caseSensitive ? 1 : 0,
      win.windowStart,
      win.windowEnd
    ].join('|');
    if (!force && key === state.find.windowKey) {
      syncEditorOverlay(overlay);
      markFindCurrentHit();
      renderFindStatusChip();
      return;
    }
    state.find.windowKey = key;
    overlay.classList.remove('hidden');
    syncEditorOverlay(overlay);
    overlay.textContent = '';
    const runs = findLogic.highlightRuns(editorEl.value, win.items);
    const fragment = document.createDocumentFragment();
    for (const run of runs) {
      if (!run.hit) {
        fragment.appendChild(document.createTextNode(run.text));
        continue;
      }
      const span = document.createElement('span');
      span.className = 'find-hit';
      span.dataset.ordinal = String(run.ordinal);
      span.textContent = run.text;
      fragment.appendChild(span);
    }
    overlay.appendChild(fragment);
    syncFindOverlayScroll();
    markFindCurrentHit();
    renderFindStatusChip();
  }

  // 把光标 / 选区放到第 index 处命中上（只移动选区与滚动，不改正文）。
  function selectFindMatch(index) {
    if (!state.find.total) return null;
    const safe = Math.min(Math.max(Math.floor(Number(index) || 0), 0), state.find.total - 1);
    state.find.index = safe;
    const match = state.find.matches[safe];
    const start = Math.min(match.index, editorEl.value.length);
    editorEl.focus();
    editorEl.setSelectionRange(start, Math.min(start + match.length, editorEl.value.length));
    scrollCaretIntoView(start);
    renderFindHighlights();
    updateFindNavUi();
    return { index: safe, match };
  }

  // 用一组命中开始新的查找会话（查询结果来自 text:find-all，已含全部命中）。
  function startFindSession(query, caseSensitive, matches, index = 0) {
    const list = Array.isArray(matches)
      ? matches
          .filter((item) => item && Number.isFinite(Number(item.index)) && Number(item.length) > 0)
          .map((item) => ({ index: Math.max(0, Math.floor(Number(item.index))), length: Math.floor(Number(item.length)) }))
      : [];
    state.find.query = String(query == null ? '' : query);
    state.find.caseSensitive = Boolean(caseSensitive);
    state.find.matches = list;
    state.find.total = list.length;
    state.find.index = list.length ? Math.min(Math.max(Math.floor(Number(index) || 0), 0), list.length - 1) : -1;
    state.find.windowKey = '';
    renderFindHighlights({ force: true });
    updateFindNavUi();
    return state.find;
  }

  // 上一处 / 下一处：没有会话（或查找框里换了条件）就先查一遍并选中第一处；否则移动到相邻命中。
  async function stepFind(direction) {
    const options = readFindOptions();
    if (!options.query.trim()) {
      $('find-summary').textContent = '先在查找框里输入内容';
      return { ok: false };
    }
    if (!findSessionMatchesOptions(options)) {
      await runFind();
      return { ok: false, searched: true };
    }
    const step = findLogic.stepMatch(state.find.matches, state.find.index, direction);
    if (!step) return { ok: false };
    selectFindMatch(step.index);
    const match = state.find.matches[step.index];
    const wrapHint = step.wrapped
      ? direction < 0
        ? '（已到开头，回到最后一处）'
        : '（已到末尾，回到第 1 处）'
      : '';
    $('find-summary').textContent =
      `第 ${step.index + 1}/${step.total} 处 · 第 ${findLogic.lineOfIndex(editorEl.value, match.index)} 行${wrapHint}` +
      `${state.find.truncated ? ' · 命中太多，正文里只高亮当前附近这一屏' : ''}`;
    return { ok: true, index: step.index, total: step.total, wrapped: step.wrapped };
  }

  // ---------- 查找替换（全书 / 当前章） ----------
  function openFindPanel() {
    if (!state.bookPath) {
      toast('先打开一本书再查找', 'warn');
      return;
    }
    hideHeaderMenus();
    // RPAN-A-02（第五轮审计）：键盘路径（Ctrl+F）以前完全不查弹层，查找面板能叠到任意已开
    // 弹层上（鼠标路径被 .backdrop 挡住）——捕获 / 历史 / 设置等开着时按 Ctrl+F 会出现两层
    // 遮罩、焦点归属混乱。这里与 capture-ui 接同一份 backdrop-registry 清单；「开查找先收
    // 校对」是既有成对互关，保留，其余层一律提示后返回。
    if (backdropRegistry) {
      if (backdropRegistry.isOpen($, 'proofread')) closeProofreadPanel();
      if (backdropRegistry.isBlocked($, { except: 'find' })) {
        toast('先关闭当前弹窗，再打开查找替换', 'warn');
        return;
      }
    } else if (!$('proofread-backdrop').classList.contains('hidden')) {
      closeProofreadPanel();
    }
    // 编辑器里选中了一段短文本时，直接带进查找框
    // V32（1.6.1 R7）：<textarea> 的选区不体现在 window.getSelection() 里（对 textarea 恒为空字符串），
    // 所以先读编辑器自身的 selectionStart / selectionEnd 取选区文本；编辑器没有选区（光标收起）时
    // 再回落到窗口选区，旧行为（选中正文段落里的字）不变。只读不改，选区留在编辑器里不动。
    let selection = '';
    const selStart = Number(editorEl && editorEl.selectionStart);
    const selEnd = Number(editorEl && editorEl.selectionEnd);
    if (editorEl && Number.isFinite(selStart) && Number.isFinite(selEnd) && selEnd > selStart) {
      selection = String(editorEl.value || '').slice(selStart, selEnd);
    } else {
      selection = String(window.getSelection ? window.getSelection().toString() : '');
    }
    if (selection && selection.length <= 60 && !selection.includes('\n')) {
      $('find-query').value = selection;
    }
    $('find-backdrop').classList.remove('hidden');
    $('find-query').focus();
    $('find-query').select();
    // 打开面板时如果带来的词 / 大小写和上次会话对不上（例如带入了新的选中文字），先把旧高亮收起来
    if (state.find.total && !findSessionMatchesOptions(readFindOptions())) clearFindSession();
    // 查找书签（v0.8-11b）：先用内存里的列表画出来，再从主进程取一次最新的（多窗口 / 手改配置）
    renderFindBookmarks();
    void refreshFindBookmarks();
    // 顺带看一眼这本书有没有「整本替换」的备份（有就显示「还原到替换前」入口）
    refreshReplaceBackups();
    updateFindNavUi();
  }

  function closeFindPanel() {
    $('find-backdrop').classList.add('hidden');
    // 关掉面板不结束查找会话：高亮留在正文上，F3 / Shift+F3 还能继续前后跳，Esc 才清除
    syncFindOverlayScroll();
    updateFindNavUi();
  }

  function readFindOptions() {
    return {
      query: $('find-query').value,
      replacement: $('find-replace').value,
      scope: $('find-scope').value,
      caseSensitive: $('find-case').checked
    };
  }

  function renderFindResults(payload) {
    const box = $('find-results');
    box.innerHTML = '';
    if (!payload.results.length) {
      // 1.3.0 T4（I-06）：查找无结果 = 筛选空（filtered）。说明状态 + 学习线索（字面匹配 / 全角半角）
      // + 直接路径（换词 / 选中正文再按 Ctrl+F），不新增按钮，路径都指向现有入口。
      const empty = document.createElement('div');
      empty.className = 'find-empty';
      empty.dataset.emptyKind = 'filtered';
      empty.textContent =
        `没有找到「${payload.query}」。查找是字面匹配（不做正则），区分全角 / 半角；` +
        '换个更短或更具体的词再试，或先在正文里选中一个词再按 Ctrl+F，查找框会直接带上它。';
      box.appendChild(empty);
      return;
    }
    for (const result of payload.results) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'find-result';
      row.dataset.chapterId = result.chapterId;

      const head = document.createElement('div');
      const index = state.chapters.findIndex((chapter) => chapter.id === result.chapterId);
      const chapterName = document.createElement('span');
      chapterName.className = 'find-chapter';
      chapterName.textContent = index >= 0 ? chapterTitle(index, result.name) : String(result.name || '');
      const count = document.createElement('span');
      count.className = 'find-count';
      // C4（v1.8.0 WP-05）：本章命中被单章上限截断时写「N+ 处」，不把截断值当精确数
      count.textContent = `${result.count}${result.truncated ? '+' : ''} 处`;
      head.append(chapterName, count);

      const snippet = document.createElement('div');
      snippet.className = 'find-snippet';
      const first = result.matches[0];
      if (first) {
        snippet.appendChild(document.createTextNode(first.before || ''));
        const mark = document.createElement('mark');
        mark.textContent = first.match;
        snippet.appendChild(mark);
        snippet.appendChild(document.createTextNode(first.after || ''));
      }
      row.append(head, snippet);
      row.addEventListener('click', () => jumpToFindResult(result));
      box.appendChild(row);
    }
    // V221-FIND-01（2026-11-26 复核）：每行都是 <button> —— 整本命中 5000 章就是 5000 个 Tab 停靠点。
    // 改成 roving tabindex：只有当前行留在 Tab 序列里，↑ / ↓ / Home / End 在结果里移动焦点，
    // Enter / 空格仍由原生 button 激活。命中清单本身一个不少（不截断结果）。
    applyFindResultRoving(0);
  }

  function findResultRows() {
    const box = $('find-results');
    return Array.from(box.children || []).filter((el) => el && el.classList && el.classList.contains('find-result'));
  }

  function applyFindResultRoving(activeIndex = 0) {
    const rows = findResultRows();
    rows.forEach((row, index) => {
      row.tabIndex = index === activeIndex ? 0 : -1;
    });
    return rows;
  }

  function onFindResultsKeyDown(event) {
    const key = event && event.key;
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
    const rows = findResultRows();
    if (!rows.length) return;
    if (event.preventDefault) event.preventDefault();
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const at = rows.indexOf(active);
    let next = at;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = rows.length - 1;
    else if (key === 'ArrowDown') next = at < 0 ? 0 : Math.min(rows.length - 1, at + 1);
    else next = at <= 0 ? 0 : at - 1;
    applyFindResultRoving(next);
    if (rows[next] && typeof rows[next].focus === 'function') rows[next].focus();
  }

  async function jumpToFindResult(result) {
    const index = state.chapters.findIndex((chapter) => chapter.id === result.chapterId);
    if (index < 0) {
      toast('这一章已经不存在了', 'warn');
      return;
    }
    // RNDP-03：进入跳转时先快照查询 / 大小写。切章会在 loadChapterAt 末尾调
    // restoreFindBookmarkForCurrentChapter —— 目标章有查找书签时，那里会把书签的词 / 大小写
    // 写回查找框；等 await 回来再读就会拿书签词去 findAll（高亮 / 计数 / 提示与作者点结果时
    // 的查询对不上）。这次落地只认发起跳转时的条件。
    const { query, caseSensitive } = readFindOptions();
    // T-22：从结果清单跳转同样是「一次查找落地」，发起前取号。在飞的 await 期间作者可能 Ctrl+F
    // 换词回车（runFind 会正常落地新会话）；本路径的旧回包后到不许把新会话盖掉 —— 修前它不推进
    // findSeq，isCurrent 拦不住，高亮 / 摘要会被旧查询顶回。
    const token = findSeq.next();
    closeFindPanel();
    if (index !== state.index) {
      const switched = await switchChapter(index);
      if (!switched || switched.ok === false) return;
      // 切章期间已经发起了新的查找：这次跳转的后续落地（高亮）让位给新查找。
      if (!findSeq.isCurrent(token)) return;
      // RNDP-03：书签恢复改写过的查找框 / 大小写，落地时改回发起时的条件 —— 框、高亮、计数、
      // 状态栏由此说的是同一件事。作者在切章期间真的提交了新查询的话，上面的 isCurrent 已经让位。
      if ($('find-query').value !== query) $('find-query').value = query;
      if ($('find-case').checked !== caseSensitive) $('find-case').checked = caseSensitive;
    }
    // 跳过来以后把这一章的命中全部高亮（v0.8-11，提案 N11）：清单是全书搜出来的，
    // 这里按「编辑区里的最新正文」重新数一遍，未保存的修改也算。
    if (query.trim()) {
      // T-22：与 runFind 同款三重复核（令牌 + 书 / 章身份 + 正文快照）。findAll 在飞期间换了章 /
      // 换了书或在正文里改了字，旧命中下标就不能再画到眼前的编辑区上；作废时不退回首条命中位置
      // （那也是旧正文里的下标）。
      const expectedChapter = staleGuard.chapterIdentity(state);
      const snapshot = editorEl.value;
      const isStale = () =>
        !findSeq.isCurrent(token) ||
        !staleGuard.sameChapterIdentity(expectedChapter, staleGuard.chapterIdentity(state)) ||
        editorEl.value !== snapshot;
      try {
        const res = await call(api.findAll, snapshot, query, { caseSensitive });
        if (isStale()) return { ok: false, stale: true };
        if (res.count) {
          state.find.fromBookmark = false;
          startFindSession(query, caseSensitive, res.matches, 0);
          selectFindMatch(0);
          toast(
            `「${query}」在本章 ${res.truncated ? '至少 ' : ''}${res.count} 处，已高亮；F3 下一处 / Shift+F3 上一处，Esc 清除`
          );
          return;
        }
      } catch {
        // 高亮失败不影响已经跳过来的位置 —— 但期间发起了新查找 / 换了章就不再做下面的旧下标定位。
        if (isStale()) return { ok: false, stale: true };
      }
    }
    const match = result.matches && result.matches[0];
    if (!match) return;
    editorEl.focus();
    const start = Math.min(match.index, editorEl.value.length);
    editorEl.setSelectionRange(start, Math.min(start + match.length, editorEl.value.length));
    scrollCaretIntoView(start);
  }

  // A2-FIND-02：整本查找单飞。每次回车都会起一趟全书读盘 + 扫描，而只有最后一趟会渲染；
  // 等不到结果连按几次就是几趟并发的全量 I/O。发起前按「条件 + 书」去重：
  //   - 在途期间同一条件再回车：让位给在途那趟（它落地时渲染的就是同一份结果）；
  //   - 在途期间换了条件：只记最新一条，等在途落地后再补一趟（不再叠并发）。
  // 当前章查找走内存里的 findAll（先发后到由 WP-15 的令牌兜底），不进单飞。
  let bookFindBusy = false;
  let bookFindBusyKey = '';
  let bookFindPending = null;

  function findRequestKey(options) {
    return [options.scope, options.caseSensitive ? '1' : '0', options.query, String(state.bookPath || '')].join('\u0000');
  }

  async function runFind() {
    const options = readFindOptions();
    if (!options.query.trim()) {
      $('find-summary').textContent = '先在查找框里输入内容';
      $('find-results').innerHTML = '';
      clearFindSession();
      return;
    }
    if (options.scope !== 'book') return runFindOnce(options);
    const key = findRequestKey(options);
    if (bookFindBusy) {
      if (key !== bookFindBusyKey) bookFindPending = { key, bookPath: String(state.bookPath || '') };
      return { ok: false, deduped: true };
    }
    bookFindBusy = true;
    bookFindBusyKey = key;
    try {
      return await runFindOnce(options);
    } finally {
      bookFindBusy = false;
      bookFindBusyKey = '';
      const pending = bookFindPending;
      bookFindPending = null;
      if (pending) {
        // 在途落地后补最新一次；期间条件又回到刚跑过那趟、或已经换了书，就不再补扫。
        queueMicrotask(() => {
          if (String(state.bookPath || '') !== pending.bookPath) return;
          const now = readFindOptions();
          if (!now.query.trim() || findRequestKey(now) === key) return;
          void runFind();
        });
      }
    }
  }

  async function runFindOnce(options) {
    // WP-15（C36）：发起时取号 + 记下书 / 章身份。查找在飞期间连按回车、切章、换书时，
    // 旧回执既不能盖掉新结果，也不能拿旧正文的命中位置去标现在的编辑区。
    const token = findSeq.next();
    const expectedBookPath = state.bookPath;
    const expectedChapter = staleGuard.chapterIdentity(state);
    // A4-PANEL-02：范围也是「发起时那一拍的条件」——整本查找在途时被切成当前章（或反过来）时，
    // 旧回执照旧会按发起时的范围画回，下拉与摘要互相矛盾。
    const expectedScope = options.scope;
    const scopeChanged = () => readFindOptions().scope !== expectedScope;
    const dropForScopeChange = () => {
      clearFindSession();
      $('find-results').innerHTML = '';
      $('find-summary').textContent = '查找范围已经切换，这次结果没有显示；请重新查找';
      return { ok: false, stale: true };
    };
    $('find-summary').textContent = '查找中…';
    try {
      if (options.scope === 'book') {
        // 整本查找走结果清单（点一条跳过去）；当前章的高亮先收起来，免得和清单说的不是一回事
        clearFindSession();
        const payload = await call(api.searchBook, expectedBookPath, {
          query: options.query,
          caseSensitive: options.caseSensitive
        });
        if (!findSeq.isCurrent(token)) return { ok: false, stale: true };
        // 换书后这份清单属于原来那本：不渲染、不把旧书的章名留在新书的面板里。
        if (staleGuard.chapterIdentity(state).bookPath !== expectedChapter.bookPath) {
          $('find-summary').textContent = '查找期间已经换了书，这次结果没有显示；请重新查找';
          $('find-results').innerHTML = '';
          return { ok: false, stale: true };
        }
        if (scopeChanged()) return dropForScopeChange();
        // R4b（V9）：整本查找会跳过超过 128 MB 的章（文件没动），有跳过才在摘要里如实提示
        const skippedNote = payload.skippedTooLarge
          ? `；有 ${payload.skippedTooLarge} 章超过 128 MB，本次已跳过（文件没动）`
          : '';
        // C4（v1.8.0 WP-05）：单章命中超过上限时 totalMatches 只是「至少」——不报精确总数，
        // 也不把「只替换前 N 处」的替换上限藏起来。
        const capLimit = Math.max(0, Math.floor(Number(payload.matchLimit) || 0));
        const capNote = !payload.truncated
          ? ''
          : capLimit
            ? `；单章命中超过 ${capLimit} 处时只统计 / 替换前 ${capLimit} 处`
            : '；有章节命中超过单章上限，只统计 / 替换了前一部分';
        $('find-summary').textContent = payload.totalMatches
          ? `整本${payload.truncated ? '至少' : ''}命中 ${payload.totalMatches} 处，分布在 ${payload.chapterCount} 章${capNote}（点结果跳过去；跳过去后本章会高亮，F3 / Shift+F3 前后跳）${skippedNote}`
          : `整本没有找到「${options.query}」${skippedNote}`;
        renderFindResults(payload);
        return;
      }
      // 五-M1（RF-01）：当前章查找也要拍正文快照——IPC 在飞期间作者继续敲字时 onEditorInput 只清
      // 查找会话、不推进 findSeq，令牌与书 / 章身份两道复核都拦不住；旧正文的命中下标画到新正文上，
      // 高亮 / 选区 / 计数会全部错位（只读，不写盘）。与「当前章替换」的 stillSameText 同口径。
      const snapshot = editorEl.value;
      const res = await call(api.findAll, snapshot, options.query, {
        caseSensitive: options.caseSensitive
      });
      if (!findSeq.isCurrent(token)) return { ok: false, stale: true };
      if (!staleGuard.sameChapterIdentity(expectedChapter, staleGuard.chapterIdentity(state))) {
        $('find-summary').textContent = '查找期间已经换了章节，这次结果没有显示；请重新查找';
        $('find-results').innerHTML = '';
        return { ok: false, stale: true };
      }
      if (scopeChanged()) return dropForScopeChange();
      if (editorEl.value !== snapshot) {
        $('find-summary').textContent = '正文刚改过，这次查找结果没有显示；请重新查找';
        $('find-results').innerHTML = '';
        return { ok: false, stale: true };
      }
      $('find-results').innerHTML = '';
      if (!res.count) {
        clearFindSession();
        $('find-summary').textContent = `本章没有找到「${options.query}」`;
        return;
      }
      state.find.fromBookmark = false;
      startFindSession(options.query, options.caseSensitive, res.matches, 0);
      selectFindMatch(0);
      // C4（v1.8.0 WP-05）：本章命中超过单章上限时 findAll 回 truncated——只列出前 N 处，
      // 替换也只替换前 N 处；摘要写「至少」，不把截断值当精确命中数。
      const cappedNote = res.truncated ? `；超过单章上限，只列出 / 替换前 ${res.count} 处` : '';
      $('find-summary').textContent =
        `本章${res.truncated ? '至少' : ''}命中 ${res.count} 处（第 1/${res.count} 处）` +
        cappedNote +
        (state.find.truncated
          ? `；命中太多，正文里只高亮当前附近 ${state.find.highlighted} 处`
          : '');
    } catch (err) {
      if (!findSeq.isCurrent(token)) return { ok: false, stale: true };
      $('find-summary').textContent = `查找失败：${err.message}`;
    }
  }

  // 当前章替换：小段走原生输入，保住 Ctrl+Z 撤销链；整章级大段改走渲染层的统一快写通道
  // （R1：execCommand 对十几万字是逐行强制布局的秒级路径，剪贴板「正文」插入早已是同口径；
  // 两条通道共用 shouldBulkWrite 阈值 + bulkWriteUndo 一次性撤销快照，撤销条保留）。
  // R3（三审）：全部替换成功后光标落到**第一处替换点**并滚动到位，不再强制回到章首。
  function replaceEditorText(text, firstIndex) {
    const caret = Number.isFinite(firstIndex) ? Math.max(0, Math.min(Math.round(firstIndex), text.length)) : 0;
    editorEl.focus();
    if (writeEditorBulk && writeEditorBulk(text, { caret, label: '全部替换' })) return;
    editorEl.setSelectionRange(0, editorEl.value.length);
    const before = editorEl.value;
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }
    // 审计残留修复 #39（V402）：execCommand 不可用 / 没生效时仍是整串赋值 —— 会清空浏览器撤销栈。
    // 与 renderer.js 的三处兜底统一口径：记一次性快照（渲染层提示条「撤销」+ 正文 Ctrl+Z），
    // 不再静默清栈。按结果判断，原生输入成功（值就是 text）不记账。
    const fallbackUsed = !inserted || editorEl.value !== text;
    if (fallbackUsed) editorEl.value = text;
    editorEl.setSelectionRange(caret, caret);
    scrollCaretIntoView(caret);
    onEditorInput();
    // 记账必须在 onEditorInput() 之后（输入处理会作废旧快照）；值没变时 recordFallbackWrite 自己跳过。
    if (fallbackUsed) recordFallbackWrite({ before, after: text, start: 0, label: '全部替换' });
  }

  // WP-13（审计 C12）：整本替换防重入。连按替换 Enter / 连点按钮以前会并发跑两遍（替换串含查询串
  // 时二次替换），第二份备份已是替换后状态，10 秒撤销只能回退一遍。busy 期间直接忽略。
  let replaceAllBusy = false;

  async function runReplaceAll() {
    if (replaceAllBusy) return;
    replaceAllBusy = true;
    try {
      await runReplaceAllSteps();
    } finally {
      replaceAllBusy = false;
    }
  }

  async function runReplaceAllSteps() {
    // WP-13（C2 口径）：整本替换会写盘并从磁盘重载正文，发起时先捕获书；每个 await 回来核对
    // 「还是不是这本书」，期间换了书就不刷新另一本的界面；期间又敲了字则保留编辑区（正文优先）。
    const bookPath = state.bookPath;
    const options = readFindOptions();
    if (!options.query.trim()) {
      $('find-summary').textContent = '先在查找框里输入内容';
      return;
    }
    if (options.scope === 'current') {
      // WP-14（审计 C13）：replaceInText 用的是 await 前拍的正文快照，回执只能写回给同一份正文。
      // IPC 期间作者又敲了字 → 这份结果作废：不写回、不置脏、不动撤销链（否则在途输入被旧结果整段覆盖）。
      // 换章 / 换书也按发起时捕获的身份作废（正文恰好相同时靠这一层兜住；与 V202 是同族入口）。
      const snapshot = editorEl.value;
      const chapterId = state.loadedChapterId;
      const stillSameText = () =>
        state.bookPath === bookPath && state.loadedChapterId === chapterId && editorEl.value === snapshot;
      try {
        const res = await call(api.replaceInText, snapshot, options.query, options.replacement, {
          caseSensitive: options.caseSensitive
        });
        if (!stillSameText()) {
          $('find-summary').textContent = '替换已取消：替换过程中正文发生了变化，这次结果没有写入（正文未改动）';
          toast('正文已经变了，替换已取消（未改动）', 'warn');
          return;
        }
        if (!res.count) {
          $('find-summary').textContent = `本章没有找到「${options.query}」，未做替换`;
          return;
        }
        replaceEditorText(res.text, res.firstIndex);
        // C4（v1.8.0 WP-05）：超过单章上限时只替换了前 N 处，必须如实说清楚，
        // 不能把「只替换了前 5000 处」报成「本章已替换完成」。
        if (res.truncated) {
          $('find-summary').textContent =
            `本章只替换了前 ${res.count} 处（单章有替换上限，其余命中未改动；还没保存：Ctrl+S 写盘，Ctrl+Z 可撤销）`;
          toast(`本章只替换了前 ${res.count} 处（未保存）`, 'warn');
          return;
        }
        $('find-summary').textContent = `本章已替换 ${res.count} 处（还没保存：Ctrl+S 写盘，Ctrl+Z 可撤销）`;
        toast(`本章替换 ${res.count} 处（未保存）`);
      } catch (err) {
        toast(`替换失败：${err.message}`, 'error');
      }
      return;
    }

    // A3-REPLACE-02：整本整理 / 还原备份在途时编辑区已经锁着，两边都在读完整本书、都在用右下角
    // 进度位，同时跑会互相踩进度与撤销条 —— 与 format 的 longOpLocked() 同口径，直接拒绝。
    if (replaceLocked()) {
      toast('另一个长操作正在进行，请等它结束再整本替换', 'warn');
      return;
    }

    // 整本替换：先处理未保存修改，再确认，替换前由主进程备份原章节
    if (state.dirty) {
      const action = await askUnsaved({
        title: '整本替换前先处理未保存的修改',
        message: `「${currentChapterLabel()}」还有未保存的修改；整本替换会直接写盘，建议先保存。`
      });
      if (action === 'cancel') return;
      if (action === 'save') {
        const saved = await saveCurrent();
        if (!saved.ok) return;
      } else if (action === 'discard') {
        await loadChapterAt(state.index); // 用磁盘上的旧内容继续
      }
      // 询问 / 保存在途期间可能已经换了书：这份回执属于原来那本，不能拿它继续替换现在这本。
      if (!longOpLogic.sameBookPath(state.bookPath, bookPath)) {
        toast('已经换了书，取消整本替换', 'warn');
        return;
      }
    }

    try {
      const preview = await call(api.searchBook, bookPath, {
        query: options.query,
        caseSensitive: options.caseSensitive
      });
      if (!preview.totalMatches) {
        $('find-summary').textContent = `整本没有找到「${options.query}」，未做替换`;
        return;
      }
      // 预览在途期间换了书：搜到的是原来那本，不能拿它去替换现在这本。
      if (!longOpLogic.sameBookPath(state.bookPath, bookPath)) {
        toast('已经换了书，取消整本替换', 'warn');
        return;
      }
      // 1.4.0 P0-2（撤销优先于确认）：整本替换不再弹二次确认 —— 直接替换（写前由主进程把原章节
      // 备份到 _trash/替换备份-*），10 秒内可撤销（撤销 = 用这份替换备份还原）。
      // 未保存拦截仍在前一步：整本替换会直接写盘。
      closeFindPanel();
      // A3-REPLACE-02（低）：整本替换会逐章写盘、持续几十秒到几分钟。与 book:format 对称：
      // 在途期间锁编辑区（只读 + aria-busy）、显示逐章进度，回执到达后才报结果。
      bindReplaceProgressOnce();
      state.replaceBookRunning = true;
      replaceLockBegin();
      showReplaceProgress(`正在整本替换整本书…（共 ${preview.totalMatches} 处命中，编辑区暂锁）`);
      let result;
      try {
        result = await call(api.replaceBook, bookPath, {
          query: options.query,
          replacement: options.replacement,
          caseSensitive: options.caseSensitive
        });
      } finally {
        // 回执（成功或失败）都解锁；失败时下面的 catch 还要 reloadAfterPartialFailure。
        state.replaceBookRunning = false;
        hideReplaceProgress();
        replaceLockEnd();
      }
      // C4（v1.8.0 WP-05）：有章被单章上限截断时，回执 / 撤销条都要写清「只替换了前 N 处」，
      // 不能报成整本替换完成。
      const backupName = result.backupDir ? String(result.backupDir).split(/[\\/]/).pop() : '';
      const capLimit = Math.max(0, Math.floor(Number(result.matchLimit) || 0));
      const truncatedNote = !result.truncated
        ? ''
        : `；有 ${result.chaptersTruncated} 章命中超过单章${capLimit ? ` ${capLimit} 处` : ''}上限，只替换了前${capLimit ? ` ${capLimit} 处` : '一部分'}，其余未改动`;
      if (result.chaptersChanged && backupName && typeof registerUndo === 'function') {
        registerUndo(
          `已整本替换 ${result.chaptersChanged} 章 / ${result.occurrences} 处${result.truncated ? '（部分章截断）' : ''}`,
          async () => {
            // RNDP-01（高）：撤销会拿替换备份整组覆盖磁盘 + 从磁盘重载，发 IPC 之前先过两道闸。
            // ① 书身份走 longOpLogic.sameBookPath（与历史还原 / 整本整理 / 还原前备份三条撤销同口径，
            //    Windows 大小写不敏感、正反斜杠归一），不再裸比较字符串。
            // ② 编辑区有未保存的字时执行，等于把作者刚写的正文连磁盘带编辑区一起盖掉；
            //    loadChapterAt 的脏闸拦不住已经发生的写盘，必须在发 IPC 之前就拒绝。
            if (!longOpLogic.sameBookPath(state.bookPath, bookPath)) throw new Error('已经换了书，不能撤销');
            if (state.dirty) throw new Error('编辑区有未保存的修改，请先保存后再撤销');
            const back = await call(api.restoreReplaceBackup, bookPath, backupName);
            if (!back || !Number(back.restored)) throw new Error('替换备份里没有可还原的章节');
            await loadChapterAt(state.index);
            renderChapterList();
            refreshShelf();
          },
          // B6（v1.8.0 WP-28）：这份撤销引用替换备份；10 秒内清理备份要跳过它（只算这本书）
          { groupId: 'dir:' + backupName, bookPath }
        );
      }
      const doneText = result.truncated
        ? `整本替换：${result.chaptersChanged} 章 / ${result.occurrences} 处${truncatedNote}`
        : `整本替换完成：${result.chaptersChanged} 章 / ${result.occurrences} 处`;
      const backupText = result.backupDir ? ' · 原文已备份到 _trash（10 秒内可撤销）' : '';
      const skippedText =
        (result.skippedTooLarge
          ? `；有 ${result.skippedTooLarge} 章超过 128 MB，本次已跳过（文件没动）`
          : '') +
        // A3-REPLACE-01：替换结果超过单章保存上限的章没写盘（写进去就再也保存不了），要如实提示。
        (result.skippedReplaceTooLarge
          ? `；有 ${result.skippedReplaceTooLarge} 章的替换结果超过单章保存上限，这一部分本次跳过（文件没动）`
          : '');
      // WP-13（C2）：回执到达时再判一次——期间换了书 → 不刷新另一本的界面；期间又敲了字 →
      // 正文优先，不从磁盘重载（否则作者刚写的字被覆盖），只刷目录与书架统计。
      const decision = longOpLogic.decideAfterLongOp({
        expectedBookPath: bookPath,
        currentBookPath: state.bookPath,
        dirty: state.dirty
      });
      if (decision === 'book-changed') {
        toast(`原书${doneText}${backupText}${skippedText}；当前已打开另一本书，界面没有刷新`);
        return;
      }
      if (decision === 'keep-edits') {
        renderChapterList();
        refreshShelf(); // 字数变了，书架统计后台刷新即可
        toast(`${doneText}${backupText}${skippedText}；当前章有未保存修改，没有从磁盘重新载入`);
        return;
      }
      await loadChapterAt(state.index);
      renderChapterList();
      refreshShelf(); // 字数变了，书架统计后台刷新即可
      toast(`${doneText}${backupText}${skippedText}`);
    } catch (err) {
      toast(`整本替换失败：${err.message}`, 'error');
      await reloadAfterPartialFailure(bookPath); // 可能已经替换了好几章，别让编辑区停在旧正文上
    }
  }

  // 事件绑定（与搬前 bindEvents() 里的查找块逐行一致；由渲染层在原位置调用一次）
  function setupFindUi() {
    $('btn-find').addEventListener('click', openFindPanel);
    $('btn-find-run').addEventListener('click', runFind);
    $('btn-find-prev').addEventListener('click', () => void stepFind(-1));
    $('btn-find-next').addEventListener('click', () => void stepFind(1));
    $('status-find').addEventListener('click', () => {
      if (findSessionActive()) void stepFind(1);
    });
    // 查找框里改了词 / 大小写 / 范围：旧的高亮已经对不上了，立刻收起来，按回车才重新查
    const invalidateFindSession = () => {
      if (state.find.total && !findSessionMatchesOptions(readFindOptions())) clearFindSession();
      updateFindNavUi();
    };
    $('find-query').addEventListener('input', invalidateFindSession);
    $('find-case').addEventListener('change', invalidateFindSession);
    $('find-scope').addEventListener('change', () => {
      clearFindSession();
      $('find-results').innerHTML = '';
      // A4-PANEL-02：在途查找的回执按发起时的范围，切换后一到就会被作废 —— 这里先把话说清楚。
      $('find-summary').textContent = '查找范围已经切换，请重新查找';
    });
    $('btn-find-replace-one').addEventListener('click', runReplaceOne);
    $('btn-find-replace').addEventListener('click', runReplaceAll);
    $('btn-find-close').addEventListener('click', closeFindPanel);
    // V221-FIND-01：结果清单的 roving tabindex 键盘导航（列表只占一个 Tab 停靠点）。
    $('find-results').addEventListener('keydown', onFindResultsKeyDown);
    // 查找框回车：还没查过（或换了词）就查一遍并选中第一处；已经查过就走「下一处」。
    // Shift+回车 = 上一处。stopPropagation 避免 document 上的 Enter 处理再跑一遍（那样会连跳两处）。
    const onFindQueryEnter = (event) => {
      const options = readFindOptions();
      if (!options.query.trim()) {
        $('find-summary').textContent = '先在查找框里输入内容';
        return;
      }
      if (options.scope === 'current' && findSessionMatchesOptions(options)) {
        void stepFind(event.shiftKey ? -1 : 1);
      } else {
        void runFind();
      }
    };
    $('find-query').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      // WP-04（审计 C3 / V112）：输入法组字中的 Enter 是上屏候选词——不查、不跳，也不拦默认行为。
      if (imeGuard.isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onFindQueryEnter(event);
    });
    $('find-replace').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        // WP-04（审计 C3 / V112）：组字中按 Enter 不能触发整本替换（1.4.0 起不再二次确认，误触直接写盘）。
        if (imeGuard.isImeComposing(event)) return;
        event.preventDefault();
        runReplaceAll();
      }
    });
  }


    return {
      findOverlayEl,
      findPanelOpen,
      findSessionActive,
      findSessionMatchesOptions,
      hideFindHighlights,
      clearFindSession,
      findNavCountText,
      updateFindNavUi,
      renderFindStatusChip,
      syncFindOverlayScroll,
      markFindCurrentHit,
      renderFindHighlights,
      selectFindMatch,
      startFindSession,
      stepFind,
      openFindPanel,
      closeFindPanel,
      readFindOptions,
      renderFindResults,
      jumpToFindResult,
      runFind,
      replaceEditorText,
      runReplaceAll,
      setupFindUi
    };
  }

  return { create: createFindUi, REQUIRED_HOST };
});
