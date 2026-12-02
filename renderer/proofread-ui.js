/* 校对（第 4 步 renderer 九刀·第四刀：从 renderer.js 的「校对」分区整段搬出来）。
 *
 * 搬走的段（原 renderer.js 3991–4343，353 行）—— 只报告不改动的校对面板（v0.8 提案 5.1）：
 *   规则表（PROOFREAD_ROW_LIMIT / PROOFREAD_RULE_META）、规则开关（1.5.0：只存内存，不写配置）、
 *   词表状态文案与刷新、
 *   面板开 / 关 / 范围、当前章内容快照、摘要与结果列表（含截断提示）、位置定位（matchRangeAt）、
 *   点一条跳到对应章 / 位置（jumpToProofreadIssue）、跑校对（当前章用编辑区内容、整本只读磁盘）、
 *   选校对词表（persist=false 进设置草稿 / persist=true 立刻写配置并重跑）。
 * **只搬不改行为**：文案 / class / DOM 结构 / 返回结构 / 忙碌态 / 失败兜底 / 「一次最多列 300 条」全部一字未改。
 *
 * 契约：createProofreadUi(host) 由渲染层调用一次。host 10 个成员（含 3 个语义分组，分组内每个真实依赖都列在这里）：
 *   host = {
 *     $, state, api, call, toast,          // 基础 5：DOM 查询 / 共享状态 / IPC 白名单 / IPC 包装 / 提示
 *     staleGuard,                          // WP-15：在途回执的世代令牌（stale-guard.js 的 chapterIdentity）
 *     peers: {                              // 与相邻面板 / 设置域协作的回调
 *       closeFindPanel,                     //   打开校对前若查找面板开着先关掉
 *       renderProofreadSettings             //   选完词表后刷新「设置 → 校对词表」那一行
 *     },
 *     nav: {                                // 章节与编辑器
 *       chapterTitle,                       //   「第N章 标题」唯一口径
 *       editorEl,                           //   当前章正文（未保存也算，只参与这次检查）
 *       switchChapter                       //   点整本结果时切章
 *     },
 *     view: {                               // 顶栏菜单 / 生效配置 / 光标滚动
 *       effectiveConfig,                    //   选词表后重算生效配置（全局 + 当前书覆盖）
 *       hideHeaderMenus,                    //   打开面板前收起顶栏菜单
 *       scrollCaretIntoView                 //   跳过去后把光标滚进视野
 *     },
 *     resultJump                            // 结果跳转共用实现（renderer/result-jump-ui.js 的 create）
 *   }
 * 缺任何一个（含分组内成员）直接抛 TypeError。分组在 create 时一次解构，行为等价。
 * create() 不注册事件、不建定时器、不碰 DOM；事件绑定在 setupProofreadUi()，由 bindEvents() 在
 * 原「校对 3 个按钮 + 范围 change」的位置调用一次。
 *
 * 刻意不搬（留在 renderer.js）：设置域的 renderProofreadSettings 本体、查找域、Esc 动作表
 * （'close-proofread'）、测试钩子宿主契约（按名字取本模块入口）。
 *
 * 浏览器里挂成全局 CWProofreadUi（index.html 排在 renderer.js 之前），Node 里可以直接 require。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/assert-host').assertHost);
  } else if (root) {
    root.CWProofreadUi = factory(root.CWAssertHost && root.CWAssertHost.assertHost);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (assertHost) {
  'use strict';

  const REQUIRED_HOST = ['$', 'state', 'api', 'call', 'toast', 'peers', 'nav', 'view', 'staleGuard', 'resultJump'];

  function createProofreadUi(host) {
    // A8（WP-32）：REQUIRED_HOST 逐成员校验走共享实现（文案不变）。
    assertHost('createProofreadUi', host, REQUIRED_HOST);
    const { $, state, api, call, toast, peers, nav, view, staleGuard } = host;
    if (!staleGuard || typeof staleGuard.chapterIdentity !== 'function') {
      throw new TypeError('createProofreadUi 的 host.staleGuard 必须是 stale-guard.js 的导出');
    }
    if (typeof peers !== 'object') throw new TypeError('createProofreadUi 的 host.peers 必须是对象');
    for (const key of ['closeFindPanel', 'renderProofreadSettings']) {
      if (peers[key] === undefined || peers[key] === null) throw new TypeError('createProofreadUi 的 host.peers 缺少 ' + key);
    }
    if (typeof nav !== 'object') throw new TypeError('createProofreadUi 的 host.nav 必须是对象');
    for (const key of ['chapterTitle', 'editorEl', 'switchChapter']) {
      if (nav[key] === undefined || nav[key] === null) throw new TypeError('createProofreadUi 的 host.nav 缺少 ' + key);
    }
    if (typeof view !== 'object') throw new TypeError('createProofreadUi 的 host.view 必须是对象');
    for (const key of ['effectiveConfig', 'hideHeaderMenus', 'scrollCaretIntoView']) {
      if (view[key] === undefined || view[key] === null) throw new TypeError('createProofreadUi 的 host.view 缺少 ' + key);
    }
    if (!host.resultJump || typeof host.resultJump.create !== 'function') {
      throw new TypeError('createProofreadUi 的 host.resultJump 必须提供 create');
    }
    const { closeFindPanel, renderProofreadSettings } = peers;
    const { chapterTitle, editorEl, switchChapter } = nav;
    const { effectiveConfig, hideHeaderMenus, scrollCaretIntoView } = view;
    // 1.7.0 P4-1：和敏感词预检共用的「点结果 → 跳过去选中」（原来两个模块各写一份逐行复制）
    const { jumpToResult } = host.resultJump.create({
      state, toast,
      peers: { matchRangeAt },
      nav: { editorEl, switchChapter },
      view: { scrollCaretIntoView }
    });

  // ---------- 校对（只报告，不改动；提案 5.1） ----------
  // 规则 / 阈值都在主进程 core/proofread.js（单测覆盖）；这里只负责面板、结果列表和「点一条跳过去」。
  // 和查找一样：当前章用编辑区里的内容（未保存也算，只参与检查）；整本由主进程逐章只读磁盘。
  const PROOFREAD_ROW_LIMIT = 300;
  // 一份表出三样：面板行顺序 / 中文名 / 默认开关。core/proofread.js 的 RULE_ORDER /
  // RULE_LABELS / DEFAULT_RULES 是同一份口径（tests/proofread.test.js 有一致性闸门）。
  const PROOFREAD_RULE_META = [
    { id: 'halfwidth-punct', label: '半角标点', defaultOn: true },
    { id: 'long-paragraph', label: '超长段落', defaultOn: true },
    { id: 'repeat-word', label: '重复用词', defaultOn: true },
    { id: 'punct-run', label: '连续标点', defaultOn: true },
    { id: 'blank-lines', label: '多余空行', defaultOn: true },
    { id: 'cjk-latin-spacing', label: '中英间距', defaultOn: false },
    { id: 'ellipsis', label: '省略号', defaultOn: true },
    { id: 'dash', label: '破折号', defaultOn: true },
    { id: 'fullwidth-digit', label: '全角数字', defaultOn: true },
    { id: 'custom-word', label: '自定义词表', defaultOn: true }
  ];
  const PROOFREAD_RULE_ORDER = PROOFREAD_RULE_META.map((meta) => meta.id);
  const PROOFREAD_RULE_LABELS = {};
  for (const meta of PROOFREAD_RULE_META) PROOFREAD_RULE_LABELS[meta.id] = meta.label;

  // 校对词表状态文案（面板 / 设置共用）：未设置、文件没了、编码坏了都直说。
  // 词表是**可选**的：没有词表照样跑内置九条规则。
  function proofreadWordListText(info) {
    if (!info) return '正在读取校对词表…';
    if (!info.ok) {
      if (info.code === 'GLOSSARY_NOT_CONFIGURED') {
        return '还没有指定校对词表（应用不内置词表；没有词表时只跑内置的九条规则）';
      }
      return info.message || '校对词表读取失败';
    }
    let text = `校对词表：${info.name}（${info.count} 个词`;
    if (info.stats && info.stats.suggestions) text += `，${info.stats.suggestions} 个带建议`;
    text += '）';
    const skipped = [];
    if (info.stats && info.stats.duplicates) skipped.push(`${info.stats.duplicates} 个重复`);
    if (info.stats && info.stats.tooLong) skipped.push(`${info.stats.tooLong} 行超长`);
    if (info.stats && info.stats.invalid) skipped.push(`${info.stats.invalid} 行没有词`);
    if (info.stats && info.stats.comments) skipped.push(`${info.stats.comments} 行注释`);
    if (info.stats && info.stats.truncated) skipped.push('超过 5000 个只取前 5000 个');
    if (skipped.length) text += `（已忽略 ${skipped.join('、')}）`;
    return text;
  }

  function renderProofreadWordList() {
    const info = state.proofreadWordList;
    const lists = proofreadListsOf(info);
    // 1.7.1 P6（V52）：多份事实由主进程按配置里的 proofreadWordlists 判定（multi），不再只看 lists 数量——
    // 只挂 1 份也是多份列表（旧单份路径已不参与校对）。multi === false 的旧单份用户仍走旧文案 / 旧按钮。
    const multi = Boolean(info && info.multi === true) || lists.length > 1;
    const el = $('proofread-wordlist-text');
    if (el) {
      el.textContent = multi ? proofreadListsSummaryText(info) : proofreadWordListText(info);
      el.classList.toggle('warn', Boolean(info && info.ok === false));
    }
    const box = $('proofread-wordlists');
    if (box) {
      box.innerHTML = '';
      box.classList.toggle('hidden', !multi);
      if (multi) {
        for (let index = 0; index < lists.length; index += 1) box.appendChild(proofreadListRow(lists[index], index));
      }
    }
    const note = $('proofread-wordlists-note');
    if (note) note.classList.toggle('hidden', !multi);
    // 多份时「选择词表…」那份单份路径已经不参与校对（主进程优先读多份列表），别留个按了没反应的按钮
    const pick = $('btn-proofread-pick');
    if (pick) pick.classList.toggle('hidden', multi);
    return multi;
  }

  // 只读：取当前配置里的校对词表状态（不把词表正文带到渲染层）
  async function refreshProofreadWordList() {
    try {
      state.proofreadWordList = await call(api.proofreadWordsInfo);
    } catch (err) {
      state.proofreadWordList = { ok: false, code: 'ERROR', message: `读取校对词表失败：${err.message}` };
    }
    proofreadWordListSeq += 1; // 五-M11：面板词表刚被刷新，在途跑的旧快照不再回写
    renderProofreadWordList();
    return state.proofreadWordList;
  }

  async function openProofreadPanel() {
    if (!state.bookPath) {
      toast('先打开一本书再校对', 'warn');
      return false;
    }
    hideHeaderMenus();
    if (!$('find-backdrop').classList.contains('hidden')) closeFindPanel();
    // A2-PANEL-01（低）：上一轮结果属于另一本书时，先按归属丢弃 —— 换书后 state.proofread 还留着
    // 上一本的命中与规则计数，而 0 章书 / 忙碌的 runProofread 会早退（清空逻辑在早退之后），
    // 旧结果就顶在面板上冒充「这本书的问题」，作者可能据此误判。
    if (state.proofread && proofreadOwnerPath !== state.bookPath) {
      state.proofread = null;
      $('proofread-results').innerHTML = '';
      $('proofread-summary').textContent = '';
    }
    $('proofread-scope').value = state.proofreadScope === 'book' ? 'book' : 'current';
    $('proofread-backdrop').classList.remove('hidden');
    renderProofreadRules();
    // RPAN-A-03（第五轮审计）：上一轮还在主进程里跑时重开面板，不能停在旧结果上假装空闲。
    // 先把摘要复位成忙碌文案、亮起忙碌指示；旧回执会按「关面板 = 作废」的世代口径丢弃。
    if (state.proofreadBusy) {
      $('proofread-summary').textContent =
        state.proofreadScope === 'book' ? '正在通读全书（只读，不改正文）…' : '正在检查当前章…';
      setProofreadBusy(true);
      return true;
    }
    // 先读一次词表状态（只读），再自动检查当前章；词表有问题只显示提示，不影响内置规则
    await refreshProofreadWordList();
    await runProofread();
    return true;
  }

  // RPAN-A-03：关面板 = 作废这一轮在途校对。主进程没有取消通道（整本只读、跑完就停），
  // 但渲染层必须丢弃迟到回执：否则隐藏的 DOM 会被旧结果覆盖，重开面板看到的不是当前这一轮。
  function closeProofreadPanel() {
    proofreadEpoch += 1;
    $('proofread-backdrop').classList.add('hidden');
  }

  function proofreadScope() {
    return $('proofread-scope').value === 'book' ? 'book' : 'current';
  }

  // 当前章的最新内容（未保存也算；只用于这一次检查，不写盘）
  function currentChapterRef() {
    const chapter = state.chapters[state.index];
    if (!chapter) return null;
    return { chapterId: chapter.id, chapterFile: chapter.file, text: editorEl.value };
  }

  function proofreadRuleSummary(counts) {
    return PROOFREAD_RULE_ORDER.filter((rule) => counts && counts[rule])
      .map((rule) => `${PROOFREAD_RULE_LABELS[rule]} ${counts[rule]}`)
      .join(' · ');
  }

  function setProofreadBusy(busy) {
    state.proofreadBusy = Boolean(busy);
    $('proofread-busy').classList.toggle('hidden', !busy);
    $('btn-proofread-run').disabled = Boolean(busy);
  }

  // ---------- 规则开关（1.5.0 功能-2） ----------
  // 校对跑到一半被点了开关：记一笔，这一轮结束后按最新开关补跑一次（不并发、也不吞点击）
  let proofreadRerunPending = false;
  // RPAN-A-03：面板世代。关面板 / 重开面板各推进一次；在途回执回来时世代对不上就整份丢弃。
  let proofreadEpoch = 0;
  // A2-PANEL-01：这一轮结果属于哪本书（换书后 state.proofread 还留着上一本的命中，打开面板要按归属丢弃）
  let proofreadOwnerPath = '';
  // 每条规则一行「名字 + 本次命中数」，点一下临时关掉。开关只存在 state.proofreadRules
  // （本次会话内存）：不写配置、不新增字段，重开应用回默认（中英间距默认关）。
  function proofreadRuleState() {
    if (!state.proofreadRules || typeof state.proofreadRules !== 'object') state.proofreadRules = {};
    for (const meta of PROOFREAD_RULE_META) {
      if (typeof state.proofreadRules[meta.id] !== 'boolean') {
        state.proofreadRules[meta.id] = meta.defaultOn;
      }
    }
    return state.proofreadRules;
  }

  // 本次结果的命中数（还没跑过就是「—」；关掉的规则重跑后归零）
  function proofreadRuleCount(rule) {
    const counts = state.proofread && state.proofread.byRule;
    if (!counts) return '—';
    return String(Number(counts[rule]) || 0);
  }

  function renderProofreadRules() {
    const box = $('proofread-rules');
    if (!box) return false;
    const rules = proofreadRuleState();
    box.innerHTML = '';
    for (const meta of PROOFREAD_RULE_META) {
      const on = rules[meta.id] !== false;
      const count = proofreadRuleCount(meta.id);
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'proofread-rule-toggle';
      if (!on) row.classList.add('off');
      row.dataset.rule = meta.id;
      row.setAttribute('aria-pressed', on ? 'true' : 'false');
      row.setAttribute('aria-label', `${meta.label}：${on ? '已开启' : '已关闭'}，本次命中 ${count} 处`);
      row.title = on ? `关掉「${meta.label}」` : `重新打开「${meta.label}」`;
      const name = document.createElement('span');
      name.className = 'proofread-rule-name';
      name.textContent = meta.label;
      const hits = document.createElement('span');
      hits.className = 'proofread-rule-count';
      hits.textContent = count;
      row.append(name, hits);
      row.addEventListener('click', () => toggleProofreadRule(meta.id));
      box.appendChild(row);
    }
    return true;
  }

  // 点一下开关：翻转 → 立刻重画 → 面板开着就重跑一次（只读，结果跟着开关走）
  function toggleProofreadRule(rule) {
    const rules = proofreadRuleState();
    if (!Object.prototype.hasOwnProperty.call(rules, rule)) return false;
    rules[rule] = !rules[rule];
    renderProofreadRules();
    if (!state.bookPath || $('proofread-backdrop').classList.contains('hidden')) return rules[rule];
    if (state.proofreadBusy) proofreadRerunPending = true;
    else void runProofread();
    return rules[rule];
  }

  // 传给主进程的选项：规则开关 + （只有多份词表时才有）这一轮启用哪几份，阈值仍走默认
  function proofreadOptions() {
    const options = { rules: { ...proofreadRuleState() } };
    // 单份 / 未配置没有「这一份关掉」这回事：沿用旧选项，不带新字段
    const lists = proofreadListsOf(state.proofreadWordList);
    if (lists.length > 1) {
      const enabled = proofreadEnabledListIndices(state.proofreadWordList);
      // 全开就交给主进程默认（缺省 = 全开）；有明确关掉的才带索引数组
      if (enabled.length < lists.length) options.enabledLists = enabled;
    }
    return options;
  }

  // ---------- 多份校对词表（1.7.0 F3c） ----------
  // 主进程 words-info 回的是 { lists:[{ok,count,error,truncated}], total, ok, configured, count }，
  // lists 按 index 对齐配置里的顺序（渲染层拿不到路径，也不会回写路径）。
  // 启用开关只存本次会话：state.proofreadListsEnabled 是按 index 的布尔表，不写配置、不新增字段；
  // 列表本身（哪几份）由主进程持久化——添加 / 移除立刻写 config，这里只管显示与刷新。
  // 五-M11（PR-01）：词表状态世代。整本校对在途时作者还可能增删词表——回包里的 wordList 是
  // 发起时的快照，不能反向覆盖刚更新的面板状态（否则已删词表「复活」、启用表按旧列表错位）。
  // 每次本地改写 state.proofreadWordList 都推进这一代；落地时不是发起那一代就不采用回包的 wordList。
  let proofreadWordListSeq = 0;

  function proofreadListsOf(info) {
    return info && Array.isArray(info.lists) ? info.lists : [];
  }

  function proofreadListsEnabledMap() {
    if (!state.proofreadListsEnabled || typeof state.proofreadListsEnabled !== 'object') {
      state.proofreadListsEnabled = {};
    }
    return state.proofreadListsEnabled;
  }

  function proofreadListEnabled(index) {
    return proofreadListsEnabledMap()[index] !== false;
  }

  function proofreadEnabledListIndices(info) {
    const lists = proofreadListsOf(info);
    const picked = [];
    for (let index = 0; index < lists.length; index += 1) if (proofreadListEnabled(index)) picked.push(index);
    return picked;
  }

  // 移掉一份以后索引整体前移：开关表跟着挪，别让后面的词表莫名变成关闭
  function shiftProofreadListEnabled(removedIndex) {
    const map = proofreadListsEnabledMap();
    const next = {};
    for (const key of Object.keys(map)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index === removedIndex) continue;
      next[index > removedIndex ? index - 1 : index] = map[key];
    }
    state.proofreadListsEnabled = next;
  }

  function proofreadListText(one) {
    if (!one || one.ok !== true) {
      const error = one && typeof one.error === 'string' ? one.error : '';
      return error ? `读取失败：${error}` : '读取失败';
    }
    let text = `${Number(one.count) || 0} 个词`;
    if (one.truncated) text += '（超过 5000 个只取前 5000 个）';
    return text;
  }

  function proofreadListsSummaryText(info) {
    const lists = proofreadListsOf(info);
    const usable = lists.filter((one) => one && one.ok === true).length;
    let text = `校对词表：共 ${lists.length} 份`;
    if (Number.isFinite(info.total)) text += `，合计 ${info.total} 个词`;
    if (usable < lists.length) text += `（${usable} 份可用）`;
    return text;
  }

  // 每份一行：序号 / 数量或错误 / 启用开关 / 移除（按钮复用现有 .btn tiny，不新增图片与字体）
  function proofreadListRow(one, index) {
    const row = document.createElement('div');
    row.className = 'proofread-wordlist-row small';
    row.dataset.index = String(index);
    if (!one || one.ok !== true) row.classList.add('warn');

    const name = document.createElement('span');
    name.className = 'proofread-wordlist-name';
    name.textContent = `第 ${index + 1} 份`;
    const detail = document.createElement('span');
    detail.className = 'proofread-wordlist-state';
    detail.textContent = proofreadListText(one);

    const on = proofreadListEnabled(index);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'btn ghost tiny';
    toggle.dataset.action = 'toggle';
    toggle.textContent = on ? '已启用' : '已关闭';
    toggle.setAttribute('aria-pressed', on ? 'true' : 'false');
    toggle.setAttribute('aria-label', `第 ${index + 1} 份词表：${on ? '已启用' : '已关闭'}，点击${on ? '关掉' : '打开'}（只对本次会话有效）`);
    toggle.addEventListener('click', () => toggleProofreadList(index));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn ghost tiny';
    remove.dataset.action = 'remove';
    remove.textContent = '移除';
    remove.setAttribute('aria-label', `移除第 ${index + 1} 份词表（会立刻写配置）`);
    remove.addEventListener('click', () => removeProofreadWordlist(index));

    row.append(name, detail, toggle, remove);
    return row;
  }

  // 点一下逐份开关：只翻内存里的布尔表 → 重画 → 面板开着就重跑一次。
  // 全关等于全开（主进程对空数组的兜底），所以最后一份不允许关，避免「界面关了却还在跑」。
  function toggleProofreadList(index) {
    const lists = proofreadListsOf(state.proofreadWordList);
    if (!Number.isInteger(index) || index < 0 || index >= lists.length) return null;
    const next = !proofreadListEnabled(index);
    if (!next && proofreadEnabledListIndices(state.proofreadWordList).length <= 1) {
      toast('至少要留一份词表启用（全关掉等于全部启用）', 'warn');
      return null;
    }
    proofreadListsEnabledMap()[index] = next;
    renderProofreadWordList();
    if (!state.bookPath || $('proofread-backdrop').classList.contains('hidden')) return next;
    if (state.proofreadBusy) proofreadRerunPending = true;
    else void runProofread();
    return next;
  }

  // 添加 / 移除：主进程负责落盘，并把最新 info 一起回给渲染层；这里只做「换成新 info → 重画 → 重跑」。
  // 1.7.1 P6（V52）：回包是按配置重读的 lists——列表非空即配置里挂了 proofreadWordlists（哪怕只 1 份），
  // 把多份事实一起写回；移除到 0 份就回到旧单份 / 未配置样式。
  function applyProofreadWordListInfo(info) {
    if (info && typeof info === 'object') {
      const lists = proofreadListsOf(info);
      state.proofreadWordList = lists.length ? { ...info, multi: true } : info;
      proofreadWordListSeq += 1; // 五-M11：列表被增删（含被拒绝的最新回包）→ 在途跑的旧 wordList 作废
    }
    renderProofreadWordList();
    return state.proofreadWordList;
  }

  async function addProofreadWordlist() {
    try {
      // A3-IPC-01：把点击时看到的份数一起发去核对（列表在别处变过就明确拒绝，不按旧快照追加）
      const expectedCount = proofreadListsOf(state.proofreadWordList).length;
      const res = await call(api.addProofreadWordlist, expectedCount);
      if (!res || res.canceled) return { canceled: true };
      if (res.added === false) {
        toast(res.message || '这份词表不能添加', 'warn');
        applyProofreadWordListInfo(res);
        return res;
      }
      applyProofreadWordListInfo(res);
      toast(`已添加一份校对词表（现在共 ${proofreadListsOf(res).length} 份）`);
      // 五-M11（PR-01）：整本校对在途时重跑会撞 busy 被静默吞掉——与规则 / 逐份开关同口径登记补跑，
      // 这一轮结束后按最新词表再跑一次（不并发、不吞操作）。
      if (!$('proofread-backdrop').classList.contains('hidden')) {
        if (state.proofreadBusy) proofreadRerunPending = true;
        else await runProofread();
      }
      return res;
    } catch (err) {
      toast(`添加校对词表失败：${err.message}`, 'error');
      return { ok: false, message: err.message };
    }
  }

  async function removeProofreadWordlist(index) {
    const lists = proofreadListsOf(state.proofreadWordList);
    if (!Number.isInteger(index) || index < 0 || index >= lists.length) return { ok: false };
    try {
      // 五-M12（PR-02）：索引只是渲染时看到的列表位置，把点击时看到的份数一起发去主进程核对；
      // 两次移除交叠 / 双窗口改动后份数对不上 → 主进程拒绝（WORDLIST_CHANGED），绝不删下一位。
      const res = await call(api.removeProofreadWordlist, index, lists.length);
      if (!res || res.canceled) return { canceled: true };
      if (res.removed === false) {
        toast(res.message || '这份词表不在列表里，可能已经被移除了', 'warn');
        // 列表在别处变过：会话内「启用」是按旧列表索引记的，已经对不上 —— 回到默认全开再重画。
        if (res.code === 'WORDLIST_CHANGED') state.proofreadListsEnabled = {};
        applyProofreadWordListInfo(res);
        return res;
      }
      shiftProofreadListEnabled(index);
      applyProofreadWordListInfo(res);
      toast(`已移除一份校对词表（还剩 ${proofreadListsOf(res).length} 份）`);
      // 五-M11（PR-01）：同添加——busy 期间移除也要登记补跑，避免旧跑回执带着已删词表落地。
      if (!$('proofread-backdrop').classList.contains('hidden')) {
        if (state.proofreadBusy) proofreadRerunPending = true;
        else await runProofread();
      }
      return res;
    } catch (err) {
      toast(`移除校对词表失败：${err.message}`, 'error');
      return { ok: false, message: err.message };
    }
  }

  function proofreadChapterTitle(issue) {
    let index = Number(issue.chapterIndex);
    const byIndex =
      Number.isInteger(index) && index >= 0 && state.chapters[index] && state.chapters[index].id === issue.chapterId;
    if (!byIndex) index = state.chapters.findIndex((chapter) => chapter.id === issue.chapterId);
    if (index < 0) return String(issue.chapterName || '').trim() || '（已删除的章节）';
    return chapterTitle(index, issue.chapterName);
  }

  function proofreadPositionText(issue) {
    const line = Number(issue.line);
    const column = Number(issue.column);
    if (!Number.isFinite(line) || !Number.isFinite(column)) return '';
    return `第 ${line} 行 · 第 ${column} 字`;
  }

  function renderProofreadSummary() {
    const payload = state.proofread;
    const summary = $('proofread-summary');
    if (!payload) {
      summary.textContent = '';
      return;
    }
    const rules = proofreadRuleSummary(payload.byRule);
    const truncatedNote = payload.truncated ? '（明细只列出一部分，总数照实统计）' : '';
    // B4（v1.8.0 WP-27）：正文超过 core/proofread.js 的规模闸时只校对了前 100 万字，
    // 这里必须如实说明（和「明细只列出一部分」不是同一件事，不能共用一句话）。
    const tooLargeNote = payload.tooLarge ? '（正文超过 100 万字，只校对了前 100 万字）' : '';
    if (payload.scope === 'book') {
      const hit = Number(payload.chapterHitCount) || 0;
      const skipped = Number(payload.skippedChapters) || 0;
      summary.textContent = payload.total
        ? `全书 ${payload.chapterCount} 章共 ${payload.total} 处可疑，涉及 ${hit} 章：${rules}${truncatedNote}${tooLargeNote}`
        : `全书 ${payload.chapterCount} 章没有发现可疑的地方${
            skipped ? `（跳过 ${skipped} 个缺文件的章节）` : ''
          }${tooLargeNote}`;
      return;
    }
    summary.textContent = payload.total
      ? `本章共 ${payload.total} 处可疑：${rules}${truncatedNote}${tooLargeNote}`
      : '本章没有发现可疑的地方（只检查空白、标点、段落长度、重复用词和你的校对词表，不判断文字好坏）';
  }

  function renderProofreadResults() {
    const box = $('proofread-results');
    box.innerHTML = '';
    const payload = state.proofread;
    if (!payload) return;
    if (!payload.issues.length) {
      const empty = document.createElement('div');
      empty.className = 'proofread-empty';
      empty.textContent = payload.scope === 'book' ? '整本书没有发现可疑的地方' : '这一章没有发现可疑的地方';
      box.appendChild(empty);
      return;
    }
    const rows = payload.issues.slice(0, PROOFREAD_ROW_LIMIT);
    for (const issue of rows) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'proofread-result';
      row.dataset.rule = issue.rule;
      row.dataset.chapterId = issue.chapterId == null ? '' : issue.chapterId;
      row.dataset.index = String(issue.index);

      const head = document.createElement('div');
      head.className = 'proofread-head';
      const rule = document.createElement('span');
      rule.className = `proofread-rule rule-${issue.rule}`;
      rule.textContent = PROOFREAD_RULE_LABELS[issue.rule] || '可疑';
      head.appendChild(rule);
      if (payload.scope === 'book') {
        const chapter = document.createElement('span');
        chapter.className = 'proofread-chapter';
        chapter.textContent = proofreadChapterTitle(issue);
        head.appendChild(chapter);
      }
      const pos = document.createElement('span');
      pos.className = 'proofread-pos';
      pos.textContent = proofreadPositionText(issue);
      head.appendChild(pos);

      const message = document.createElement('div');
      message.className = 'proofread-message';
      message.textContent = issue.message || '';

      const snippet = document.createElement('div');
      snippet.className = 'proofread-snippet';
      if (issue.snippet) {
        if (issue.snippet.ellipsisStart) snippet.appendChild(document.createTextNode('…'));
        snippet.appendChild(document.createTextNode(issue.snippet.before || ''));
        const mark = document.createElement('mark');
        mark.textContent = issue.snippet.match || '';
        snippet.appendChild(mark);
        snippet.appendChild(document.createTextNode(issue.snippet.after || ''));
        if (issue.snippet.ellipsisEnd) snippet.appendChild(document.createTextNode('…'));
      }
      row.append(head, message, snippet);
      row.addEventListener('click', () => jumpToProofreadIssue(issue));
      box.appendChild(row);
    }
    if (payload.issues.length > rows.length) {
      const more = document.createElement('div');
      more.className = 'proofread-more';
      more.textContent = `还有 ${payload.issues.length - rows.length} 条没有显示（一次最多列 ${PROOFREAD_ROW_LIMIT} 条；可以先只校对当前章）`;
      box.appendChild(more);
    }
  }

  // 正文可能在上次检查之后被改过：先按位置核对，对不上就在附近再找一次，找不到就落回原位置
  // （校对 / 敏感词预检共用：都是「按 index + 命中的文字」在编辑区里定位）
  function matchRangeAt(text, issue) {
    const source = String(text == null ? '' : text);
    const match = String(issue.match || '');
    const fallbackStart = Math.min(Math.max(0, Number(issue.index) || 0), source.length);
    if (!match) {
      const length = Math.max(1, Math.min(Number(issue.length) || 1, source.length - fallbackStart));
      return { start: fallbackStart, end: fallbackStart + length };
    }
    if (source.slice(fallbackStart, fallbackStart + match.length) === match) {
      return { start: fallbackStart, end: fallbackStart + match.length };
    }
    const near = source.indexOf(match, Math.max(0, fallbackStart - 500));
    if (near >= 0) return { start: near, end: near + match.length };
    return {
      start: fallbackStart,
      end: Math.min(source.length, fallbackStart + Math.max(match.length, 1))
    };
  }

  // 实现在 renderer/result-jump-ui.js（和敏感词预检同一份）：先关面板 → 切章 → 定位选中 → 滚进视野。
  async function jumpToProofreadIssue(issue) {
    return jumpToResult(issue, closeProofreadPanel);
  }

  // WP-15（V202）：await 期间换书 / 换章时，这次结果不能标到现在的章名下（点条目会跳错章）。
  // 作废后清掉面板里的结果并说明要重跑；finally 仍照常复位 busy / 补跑。
  function discardStaleProofreadRun() {
    state.proofread = null;
    $('proofread-summary').textContent = '校对期间已经换了书或章节，这次结果没有显示；请重新校对';
    $('proofread-results').innerHTML = '';
    return { ok: false, stale: true, message: '校对期间已经换了书或章节' };
  }

  // 五-L19（SE-02）：范围在途被切换 —— 已按旧范围跑完的结果不再画回。change 处理器已经把旧结果
  // 收起并写了「已切到…」提示，摘要保留它；否则下拉框写「当前章」、摘要 / 列表却重新列整本命中，
  // 与作者刚做的切换意图相反，两套口径在面板上交替。
  function discardSwitchedProofreadScope() {
    state.proofread = null;
    $('proofread-results').innerHTML = '';
    return { ok: false, stale: true, message: '校对范围已经切换' };
  }

  // RPAN-A-07（第五轮审计）：函数签名与首句之间曾被挤在同一行，属搬移时的编辑残留，恢复常规排版。
  async function runProofread() {
    if (!state.bookPath || !state.chapters.length) {
      $('proofread-summary').textContent = '这本书里还没有章节';
      return { ok: false, message: '没有章节' };
    }
    if (state.proofreadBusy) return { ok: false, message: '正在校对中' };
    const scope = proofreadScope();
    const runOptions = proofreadOptions();
    // 五-M11（PR-01）：发起时的词表世代。回执回来时词表已经被增删 / 刷新过 → 不采用旧 wordList。
    const wordListSeqAtStart = proofreadWordListSeq;
    // RPAN-A-03：发起时的面板世代。期间关过面板 → 这一轮回执整份丢弃，不往重开的面板上画旧结果。
    const epochAtStart = proofreadEpoch;
    state.proofreadScope = scope;
    setProofreadBusy(true);
    $('proofread-summary').textContent =
      scope === 'book' ? '正在通读全书（只读，不改正文）…' : '正在检查当前章…';
    $('proofread-results').innerHTML = '';
    try {
      let payload;
      // WP-15（V202）：发起时的书 / 章身份先记下；回执回来只对这份身份结算。
      const expectedBookPath = staleGuard.chapterIdentity(state).bookPath;
      // A2-PANEL-01：结果归属这本书（回执丢弃时也照记，下一次打开面板按它判断要不要清旧结果）。
      proofreadOwnerPath = expectedBookPath;
      if (scope === 'book') {
        const override = currentChapterRef();
        payload = await call(api.proofreadBook, expectedBookPath, runOptions, override);
        if (staleGuard.chapterIdentity(state).bookPath !== expectedBookPath) {
          return discardStaleProofreadRun();
        }
        payload.scope = 'book';
      } else {
        const chapter = state.chapters[state.index];
        const chapterIndex = state.index;
        const expectedChapter = staleGuard.chapterIdentity(state);
        const res = await call(api.proofreadText, editorEl.value, runOptions);
        if (!staleGuard.sameChapterIdentity(expectedChapter, staleGuard.chapterIdentity(state))) {
          return discardStaleProofreadRun();
        }
        // 当前章的结果也带上章信息，点结果时才能定位（和整本结果结构保持一致）。
        // 章 id / 序号全用 await 前捕获的那一份，不用活值。
        payload = {
          ...res,
          issues: res.issues.map((issue) => ({
            ...issue,
            chapterId: chapter ? chapter.id : null,
            chapterIndex,
            chapterName: chapter ? chapter.name : ''
          })),
          scope: 'current',
          chapterId: chapter ? chapter.id : null,
          chapterIndex,
          chapterName: chapter ? chapter.name : '',
          chapters: res.total
            ? [
                {
                  chapterId: chapter ? chapter.id : null,
                  chapterIndex,
                  name: chapter ? chapter.name : '',
                  total: res.total,
                  byRule: res.byRule,
                  truncated: res.truncated
                }
              ]
            : []
        };
      }
      // 五-L19（SE-02）：回包的目标范围必须与当前下拉框一致，否则按 stale 丢弃（不画回旧范围结果）
      if (proofreadScope() !== scope) return discardSwitchedProofreadScope();
      // RPAN-A-03：这期间面板被关过（世代已推进）——迟到的整本结果不许画回（重开的面板会是新一轮）。
      if (epochAtStart !== proofreadEpoch) return { ok: false, stale: true, message: '校对已取消' };
      state.proofread = payload;
      if (payload.wordList && wordListSeqAtStart === proofreadWordListSeq) {
        // 1.7.1 P6（V52）：text / book 校对回包只描述这一轮词条（不带 multi）；
        // 保留 words-info 刚确认的多份事实，别让一次校对把面板打回旧单份样式。
        // 五-M11（PR-01）：只有词表这一代没变过才写回；跑的过程中增删过词表，回包是旧快照。
        const multi = Boolean(state.proofreadWordList && state.proofreadWordList.multi === true);
        state.proofreadWordList = multi ? { ...payload.wordList, multi: true } : payload.wordList;
      }
      renderProofreadWordList();
      renderProofreadRules();
      renderProofreadSummary();
      renderProofreadResults();
      return { ok: true, total: payload.total, scope: payload.scope, customWordCount: payload.customWordCount };
    } catch (err) {
      if (epochAtStart !== proofreadEpoch) return { ok: false, stale: true, message: '校对已取消' };
      state.proofread = null;
      $('proofread-summary').textContent = `校对失败：${err.message}`;
      $('proofread-results').innerHTML = '';
      return { ok: false, message: err.message };
    } finally {
      setProofreadBusy(false);
      // V221-PANEL-01（2026-11-26 复核）：重开面板撞上在途校对时，摘要先被写成「正在通读…」；
      // 这一轮结束（回执常因关过面板被作废）后必须重新结算一次，否则会永久停在忙碌文案、按钮却已可点。
      if (epochAtStart !== proofreadEpoch && !$('proofread-backdrop').classList.contains('hidden')) {
        if (!state.proofread) {
          $('proofread-summary').textContent = '上一轮校对已作废（面板重开过），请重新校对';
        } else {
          renderProofreadSummary();
        }
        renderProofreadResults();
      }
      // 跑的过程中被点过开关（面板还开着、也没被关掉重开）：立刻按最新开关再跑一次
      if (proofreadRerunPending) {
        proofreadRerunPending = false;
        if (epochAtStart === proofreadEpoch && !$('proofread-backdrop').classList.contains('hidden')) {
          void runProofread();
        }
      }
    }
  }

  // 选校对词表：persist=false 只放进设置草稿（点「保存设置」才落配置）；
  // persist=true 用于校对面板里直接选，选完立刻写配置并重跑一次校对。
  async function pickProofreadWords({ persist = false } = {}) {
    try {
      const picked = await call(api.pickProofreadWords);
      if (!picked || picked.canceled) return { canceled: true };
      if (!picked.ok) {
        toast(`这个词表不能用：${picked.message}`, 'error');
        return picked;
      }
      if (persist) {
        const cfg = await call(api.setConfig, { proofreadWordsPath: picked.path });
        state.globalConfig = cfg;
        state.config = effectiveConfig();
        state.proofreadWordsDraft = cfg.proofreadWordsPath || '';
      } else {
        state.proofreadWordsDraft = picked.path;
      }
      state.proofreadWordsInfo = picked;
      state.proofreadWordList = picked;
      proofreadWordListSeq += 1; // 五-M11：换了词表，在途跑的旧 wordList 不许盖回来
      renderProofreadWordList();
      renderProofreadSettings();
      toast(`已选择校对词表：${picked.name}（${picked.count} 个词）`);
      if (persist && !$('proofread-backdrop').classList.contains('hidden')) {
        await runProofread();
      }
      return picked;
    } catch (err) {
      toast(`选择校对词表失败：${err.message}`, 'error');
      return { ok: false, message: err.message };
    }
  }

  // 事件绑定（与搬前 bindEvents() 里的校对块 + 范围 change 逐行一致；由渲染层在原位置调用一次）
  function setupProofreadUi() {
    $('btn-proofread').addEventListener('click', openProofreadPanel);
    // 1.7.0 F3c：多份词表的添加入口（列表内的启用 / 移除按钮在每次重画时各自绑定）
    const addButton = $('btn-proofread-add');
    if (addButton) addButton.addEventListener('click', addProofreadWordlist);
    $('btn-proofread-run').addEventListener('click', runProofread);
    $('btn-proofread-close').addEventListener('click', closeProofreadPanel);
    $('proofread-scope').addEventListener('change', () => {
      state.proofreadScope = proofreadScope();
      // 换了范围就先收起旧结果，免得摘要写着「整本」、列表还是上一章的内容
      state.proofread = null;
      $('proofread-results').innerHTML = '';
      $('proofread-summary').textContent =
        state.proofreadScope === 'book'
          ? '已切到整本书：点「开始校对」通读全书（只读，缺文件的章节会跳过）。'
          : '已切到当前这一章：点「开始校对」检查编辑区里的最新内容。';
    });
  }


    // A4-PANEL-03（第四轮审计·低）：切章链路要能作废「本章」结果 —— 校对面板默认 scope=current，
    // 结果落地后摘要写「本章…」；切到别的章后面板还开着，上一章的可疑条目仍标成「本章」、点条目会
    // 跳回上一章。整本结果与切章无关，不在这里动（由面板自己按书归属处理）。
    function invalidateChapterScopedProofread() {
      if (proofreadScope() !== 'current') return false;
      if (!state.proofread || state.proofread.scope === 'book') return false;
      state.proofread = null;
      $('proofread-results').innerHTML = '';
      $('proofread-summary').textContent =
        '已经切到另一章：上一章的校对结果已作废，点「开始校对」重新检查这一章';
      return true;
    }

    return {
      invalidateChapterScopedProofread,
      proofreadWordListText,
      refreshProofreadWordList,
      openProofreadPanel,
      closeProofreadPanel,
      proofreadScope,
      currentChapterRef,
      matchRangeAt,
      runProofread,
      pickProofreadWords,
      renderProofreadWordList,
      toggleProofreadList,
      addProofreadWordlist,
      removeProofreadWordlist,
      setupProofreadUi
    };
  }

  return { create: createProofreadUi, REQUIRED_HOST };
});
