/* 书籍信息 + 书架渲染（第 4 步 renderer 九刀·第六刀：从 renderer.js 的「书籍信息」分区整段搬出来）。
 *
 * 搬走的段（原 renderer.js 827–1141，315 行）：
 *   ① 书籍信息弹层（作者 / 简介 / 分组 / 标签，v0.8-3）：打开 / 关闭 / 读表单 / 保存（只改 书目.json 的可选字段，
 *      书文件夹名 / 章节文件名 / 正文 txt 一个字节都不动；书目损坏的书先拒绝）；
 *   ② 书架渲染（renderShelf + renderShelfGroupBar）：书卡（书名 / 分组签 / 作者 / 标签 / 简介 / 章数字数 /
 *      完稿 / 冲突徽标 / 章节命中 / 最后修改 / 修复按钮 / ⋯ 更多 / 新书卡）、分组筛选条、空态文案、搜索命中态；
 *   ③ 新建书流程（onNewBookClick → createBookWithTitle）；
 *   ④ 首次运行提示（1.3.0 T5 / 规范 I-10）：书架底部状态行一条 4s 一次性提示，只在书架真空 +
 *      config.firstRunTipShown 还不是 true 时显示，显示过写回 config.json。
 * **只搬不改行为**：文案 / class / aria / dataset / DOM 结构 / 事件绑定（卡片 click / contextmenu / ⋯ / 徽标 /
 *   修复 / 新书卡）全部一字未改。事件绑定随域搬进 setupBookinfoUi()（弹层 Enter 提交 / 取消 / 保存 / 分组筛选）。
 *   1.3.0 T4 空状态三件套与 T5 首次运行提示是本轮新增，均为显示层。
 *
 * 契约：createBookinfoUi(host) 由渲染层调用一次。host 9 个成员（含 3 个语义分组，分组内每个真实依赖都列在这里）：
 *   host = {
 *     $, state, api, call, toast,          // 基础 5：DOM 查询 / 共享状态（books、shelfGroup、shelfContent、bookInfoBook）/ IPC 白名单 / IPC 包装 / 提示
 *     imeGuard,                            // 输入法组字守卫（ime-guard.js）：弹层 Enter 提交键的判据（WP-04 / V112）
 *     render: {                             // 书卡与筛选条渲染用的纯逻辑 / 格式化口径
 *       bookInfoLib,                        //   core/bookinfo.js：读 / 清洗作者、简介、分组、标签
 *       bookGroupOf,                        //   core/bookinfo.js 的分组归一（书架筛选条用）
 *       chapterTitle,                       //   「第N章 标题」唯一口径（章节命中行用）
 *       formatChars,                        //   「N 章 · X 字」的字数口径（与状态栏 / 统计同一份）
 *       formatRelativeTime                  //   「最后修改 今天 12:34」唯一口径
 *     },
 *     shelf: {                              // 书架查询 / 继续写作 / 正文命中区
 *       shelfGroupList,                     //   当前书库的分组清单
 *       shelfQueryText,                     //   书名搜索词（渲染空态 / 是否显示「新建一本书」）
 *       shelfSearchResults,                 //   过滤后的 [{ book, info }] 行
 *       updateShelfSearchUi,                //   同步搜索框的「找到 N 本 / 正文命中」提示
 *       renderContinueWriting,              //   书架头的「继续写作」卡
 *       renderShelfContent                  //   正文命中结果区
 *     },
 *     actions: {                            // 打开书 / 修复 / 更多菜单 / 新建书等动作
 *       openBookByPath,                     //   点书卡打开书（回到这本书上次的章节）
 *       openBookAtChapter,                  //   点「章节命中」里的章名：打开这本书并定位到那一章
 *       openRepair,                         //   损坏书卡的「修复」
 *       openConflictDialog,                 //   冲突徽标点开清单
 *       showBookMenu,                       //   ⋯ / 右键菜单
 *       updateWindowTitle,                  //   渲染完更新窗口标题
 *       promptText,                         //   新建书时问书名
 *       refreshShelf                        //   保存书籍信息 / 新建书后刷新书架
 *     }
 *   }
 * 缺任何一个（含分组内成员）直接抛 TypeError。分组在 create 时一次解构，行为等价。
 * create() 不注册事件、不建定时器、不碰 DOM；事件绑定在 setupBookinfoUi()，由 bindEvents() 在原位置调用一次。
 * 首次运行提示由渲染层在首屏书架刷新完成后显式调 maybeShowFirstRunTip()（4s 定时器只在这个函数里建）。
 * 书卡内部的内联 handler 仍随 renderShelf 一起搬（它们本来就是每次渲染时重建的 DOM 事件）。
 *
 * 刻意不搬（留在 renderer.js）：打开书 / 修复本体、右键菜单 / 导出菜单本体、Esc 动作表（'close-bookinfo'）、
 * 测试钩子宿主契约（按名字取本模块入口）。
 *
 * 浏览器里挂成全局 CWBookinfoUi（index.html 排在 renderer.js 之前），Node 里可以直接 require。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/assert-host').assertHost);
  } else if (root) {
    root.CWBookinfoUi = factory(root.CWAssertHost && root.CWAssertHost.assertHost);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (assertHost) {
  'use strict';

  const REQUIRED_HOST = ['$', 'state', 'api', 'call', 'toast', 'imeGuard', 'render', 'shelf', 'actions'];

  // V75：保存进行中标记。模块级只有一份（生产环境每个窗口只 create 一次）：
  // 同一时刻只允许一次 updateBookInfo 在飞，连按 Enter / 保存按钮不会重复发 IPC。
  let saving = false;
  // WP-15（C15）：在飞的是哪一本书。作者没等 A 回来就切到 B 再点保存时，不能用同一句
  // 「返回 {ok:false}」把 B 静默吞掉——至少要在 B 的弹层里说清「上一本还在保存」。
  let savingBook = null;
  // RSHE-B-02（第五轮审计）：弹层会话令牌。同一本书「关掉再重开」时 book 对象引用不变，
  // 只比引用认不出这是两次打开：在飞保存的收尾会通过 stale 检测、关掉新弹层并吞掉新输入。
  // open / close 各推进一次，保存收尾按令牌判断自己是否已经过期。
  let bookInfoSession = 0;
  // A3-BOOKINFO-01（第三轮审计·中）：开窗时的书籍信息快照。保存时只提交**相对这一版改过**的字段 ——
  // 旧实现把表单四个字段整份回写，存储层「读最新书目再合并」的防覆盖意图被废掉：另一个窗口刚存进
  // 书目的作者 / 分组 / 标签 / 简介会被开窗快照的旧值静默盖回去（界面还提示「已保存」）。
  let bookInfoBaseline = null;
  // B14（v1.8.0 WP-29）：分组 / 标签下拉的内容签名。renderShelf 每次刷新（保存 / 索引进度 /
  // 统计）都会调 renderShelfGroupBar；下拉选项只由「分组名 + 计数 + 标签名 + 计数」决定，
  // 签名没变就不重建 innerHTML —— 否则下拉正展开时会被整段重绘打断。
  let shelfFilterSignature = '';

  function createBookinfoUi(host) {
    // A8（WP-32）：REQUIRED_HOST 逐成员校验走共享实现（文案不变）。
    assertHost('createBookinfoUi', host, REQUIRED_HOST);
    const { $, state, api, call, toast, imeGuard, render, shelf, actions } = host;
    if (typeof render !== 'object') throw new TypeError('createBookinfoUi 的 host.render 必须是对象');
    for (const key of ['bookInfoLib', 'bookGroupOf', 'chapterTitle', 'formatChars', 'formatRelativeTime']) {
      if (render[key] === undefined || render[key] === null) throw new TypeError('createBookinfoUi 的 host.render 缺少 ' + key);
    }
    if (typeof shelf !== 'object') throw new TypeError('createBookinfoUi 的 host.shelf 必须是对象');
    for (const key of ['shelfGroupList', 'shelfQueryText', 'shelfSearchResults', 'updateShelfSearchUi', 'renderContinueWriting', 'renderShelfContent']) {
      if (shelf[key] === undefined || shelf[key] === null) throw new TypeError('createBookinfoUi 的 host.shelf 缺少 ' + key);
    }
    if (typeof actions !== 'object') throw new TypeError('createBookinfoUi 的 host.actions 必须是对象');
    for (const key of ['openBookByPath', 'openBookAtChapter', 'openRepair', 'openConflictDialog', 'showBookMenu', 'updateWindowTitle', 'promptText', 'refreshShelf']) {
      if (actions[key] === undefined || actions[key] === null) throw new TypeError('createBookinfoUi 的 host.actions 缺少 ' + key);
    }
    const { bookInfoLib, bookGroupOf, chapterTitle, formatChars, formatRelativeTime } = render;
    const { shelfGroupList, shelfQueryText, shelfSearchResults, updateShelfSearchUi, renderContinueWriting, renderShelfContent } = shelf;
    const { openBookByPath, openBookAtChapter, openRepair, openConflictDialog, showBookMenu, updateWindowTitle, promptText, refreshShelf } = actions;

  // ---------- 书籍信息（作者 / 简介 / 分组 / 标签，v0.8-3） ----------
  // 只写 书目.json 的可选字段：书文件夹名、章节文件名、正文 txt 都不动。
  // 书目损坏的书先走「修复」，这里直接拒绝（读不出 meta 就没法安全改）。
  function openBookInfoDialog(book) {
    if (!book || !book.path) return false;
    if (book.status === 'corrupt') {
      toast('这本书的书目损坏，先点「修复」再改书籍信息', 'warn');
      return false;
    }
    state.bookInfoBook = book;
    bookInfoSession += 1; // RSHE-B-02：这是一次新的弹层会话（同一本书关掉再重开也算）
    const info = bookInfoLib.readBookInfo(book);
    // A3-BOOKINFO-01：记下这一版，保存时据此只提交真的改过的字段。
    bookInfoBaseline = info;
    $('bookinfo-book').textContent = `《${book.title || book.folder || ''}》`;
    $('bookinfo-book').title = book.path || '';
    $('bookinfo-author').value = info.author;
    $('bookinfo-group').value = info.group;
    $('bookinfo-tags').value = info.tags.join('、');
    $('bookinfo-brief').value = info.brief;
    $('bookinfo-error').textContent = '';
    const suggestions = $('bookinfo-group-list');
    suggestions.innerHTML = '';
    for (const group of shelfGroupList()) {
      const option = document.createElement('option');
      option.value = group;
      suggestions.appendChild(option);
    }
    $('bookinfo-backdrop').classList.remove('hidden');
    $('bookinfo-author').focus();
    return true;
  }

  function closeBookInfoDialog() {
    bookInfoSession += 1; // RSHE-B-02：关掉即作废在飞保存的收尾
    bookInfoBaseline = null; // A3-BOOKINFO-01：快照只在这一次弹层会话里有效
    state.bookInfoBook = null;
    $('bookinfo-backdrop').classList.add('hidden');
    $('bookinfo-error').textContent = '';
  }

  function readBookInfoForm() {
    return {
      author: $('bookinfo-author').value,
      group: $('bookinfo-group').value,
      tags: $('bookinfo-tags').value,
      brief: $('bookinfo-brief').value
    };
  }

  // A3-BOOKINFO-01：表单 → 只含「相对开窗快照真的改了」的字段。
  // 与 readBookInfo 同一套清洗口径逐字段比对（不是拿原始输入比，尾随空格 / 标签重复不会被当成修改）；
  // 标签逐元素比（不 join —— 标签里带分隔符时 join 会误判「没变」）。
  function bookInfoPatchFromForm(form, baseline) {
    const tags = bookInfoLib.sanitizeTags(form.tags);
    const next = bookInfoLib.readBookInfo({ author: form.author, group: form.group, brief: form.brief, tags });
    const patch = {};
    for (const key of ['author', 'group', 'brief']) {
      if (next[key] !== baseline[key]) patch[key] = next[key];
    }
    const sameTags =
      tags.length === baseline.tags.length && tags.every((tag, index) => tag === baseline.tags[index]);
    if (!sameTags) patch.tags = next.tags;
    return patch;
  }

  async function saveBookInfoDialog() {
    const book = state.bookInfoBook;
    if (!book) return { ok: false };
    // V75：连按（Enter + 保存按钮 / 双击）只发一次 IPC；在飞时后来的直接返回，不排队。
    // WP-15（C15）：同一本书的连按静默忽略；在飞的是另一本书时，B 的保存不能装作成功，
    // 也不该静默——在 B 的弹层里给出可见提示，作者才知道要等上一本存完再按一次。
    if (saving) {
      if (savingBook && savingBook !== book) {
        const message = '正在保存上一本书的信息，请稍候再保存';
        $('bookinfo-error').textContent = message;
        return { ok: false, stale: true, message };
      }
      return { ok: false };
    }
    saving = true;
    savingBook = book;
    // RSHE-B-02：记下这次保存所属的弹层会话；关掉 / 重开同一本书都会让令牌失效。
    const sessionAtStart = bookInfoSession;
    try {
      const form = readBookInfoForm();
      // A3-BOOKINFO-01：只提交相对「开窗时那一版」改过的字段 —— 没改的字段一个都不发给存储层，
      // 另一窗口刚存的作者 / 分组 / 标签 / 简介就不会被这次保存的陈旧快照静默回退。
      // （清洗口径见 bookInfoPatchFromForm：标签去空 / 去重 / 最多 10 个，与 readBookInfo 同源。）
      const baseline = bookInfoBaseline || bookInfoLib.readBookInfo(book);
      const patch = bookInfoPatchFromForm(form, baseline);
      if (!Object.keys(patch).length) {
        // 一个字段都没改：不写盘、不报错（旧行为由存储层 sameBookInfo 判「没有变化」，这里提前判掉）。
        closeBookInfoDialog();
        toast('书籍信息没有变化');
        await refreshShelf();
        return { ok: true, changed: false };
      }
      const result = await call(api.updateBookInfo, book.path, patch);
      // V75：await 期间作者可能已经关掉 A 的弹层、打开了 B（甚至换了同一本书的另一次编辑）。
      // 身份不一致说明这次保存的「收尾」已经过期：不关窗、不提示、不刷新书架，交给当前弹层。
      // RSHE-B-02：同一本书的「关掉再重开」也必须判过期 —— 只比 book 引用认不出两次打开。
      if (bookInfoSession !== sessionAtStart || state.bookInfoBook !== book) return { ok: false, stale: true };
      closeBookInfoDialog();
      toast(result.changed ? '书籍信息已保存（只改书目，不改正文和文件名）' : '书籍信息没有变化');
      await refreshShelf();
      return { ok: true, changed: Boolean(result.changed) };
    } catch (err) {
      // WP-15（C15）：失败回执也只属于发起时那本书。期间关掉 A 的弹层 / 切到 B 时，
      // 不能把 A 的报错写进 B 的错误行（作者会以为是 B 存不上）；改用 toast 点名 A，
      // 至少让作者知道那次保存没成功、需要重来。
      const message = `保存失败：${err.message}`;
      if (bookInfoSession !== sessionAtStart || state.bookInfoBook !== book) {
        toast(`《${book.title || book.folder || '刚才那本书'}》${message}`, 'error');
        return { ok: false, stale: true, message: err.message };
      }
      $('bookinfo-error').textContent = message;
      return { ok: false, message: err.message };
    } finally {
      saving = false;
      savingBook = null;
    }
  }

  // ---------- 分组管理（1.6.0 F5）：改名 / 合并 ----------
  // 只改每本书 书目.json 的 group 字段（清空 = 删字段）：书文件夹 / 章节文件 / 书签 /
  // 「继续上次写作」都不动，所以改名后旧书签与最近打开照旧有效。
  // 每本一次 updateBookInfo（沿用现有 IPC，不加新频道）：单本失败不影响其他书，失败清单报给作者。
  // ---------- 分组清单（2026-11-25 作者要求：支持空分组） ----------
  // 分组原先只存在每本书的 书目.json 里；「新建分组」把组名同时记进配置 bookGroups，
  // 这样没有书的组也能出现在筛选条 / 书籍信息 / 移到分组菜单里，直到作者在「管理分组」里删掉。
  function configuredGroups() {
    const raw = state.globalConfig && Array.isArray(state.globalConfig.bookGroups)
      ? state.globalConfig.bookGroups
      : [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      const name = bookInfoLib.sanitizeGroup(item);
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(name);
    }
    return out;
  }

  // RNDS-03（低）：只提交增量（add / remove），不再把本窗口读到的整表写回 —— 两个窗口各自
  // 「读快照 → 追加 → 整表写回」时，后写者会把先写者刚加的空分组静默盖掉。主进程在配置写
  // 队列里用最新 current 重算，改名 / 合并 = remove 旧名 + add 新名。
  async function saveConfigGroups(patch) {
    const add = [];
    const seen = new Set();
    for (const item of Array.isArray(patch && patch.add) ? patch.add : []) {
      const name = bookInfoLib.sanitizeGroup(item);
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      add.push(name);
    }
    const remove = [];
    for (const item of Array.isArray(patch && patch.remove) ? patch.remove : []) {
      const name = bookInfoLib.sanitizeGroup(item);
      if (name) remove.push(name);
    }
    if (!add.length && !remove.length) return { ok: true };
    const request = {};
    if (add.length) request.bookGroupsAdd = add;
    if (remove.length) request.bookGroupsRemove = remove;
    try {
      const cfg = await call(api.setConfig, request);
      if (cfg && typeof cfg === 'object') state.globalConfig = cfg;
      return { ok: true };
    } catch (err) {
      toast(`分组清单保存失败：${err.message}`, 'error');
      return { ok: false, message: err.message };
    }
  }

  // 组名清单 = 书目里的真实分组 + 配置里的空分组（大小写不敏感去重；有书的写法优先）。
  function groupStatsWithConfig() {
    const stats = bookInfoLib.collectGroupStats(state.books);
    const known = new Set(stats.groups.map((item) => item.name.toLowerCase()));
    const extras = [];
    for (const name of configuredGroups()) {
      if (known.has(name.toLowerCase())) continue;
      extras.push({ name, count: 0 });
    }
    const groups = stats.groups.concat(extras).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    return { groups, ungrouped: stats.ungrouped, total: stats.total };
  }

  // 书架顶部「新建分组」：只建组名，不要求先有书；空分组立即出现在筛选条 / 书籍信息建议里。
  // 注意：只有这个显式入口（与「管理分组」里的改名 / 合并 / 删除）会写 config.bookGroups；
  // 书籍信息里自由填写的分组仍只写 书目.json —— 与既有契约「书籍信息只改书目」一致，
  // 也不会因为某本书用过一次分组，就在书移走后留下一个永久空分组。
  async function createShelfGroup() {
    const answer = await promptText({
      title: '新建分组',
      message:
        '输入分组名（最多 40 字）。建好后在书卡「⋯」→「移到分组…」里把书放进去；' +
        '空分组会一直保留，直到在「管理分组」里删掉它。',
      placeholder: '例如：短篇'
    });
    if (answer === null) return { ok: false, canceled: true };
    const name = bookInfoLib.sanitizeGroup(answer);
    if (!name) {
      toast('分组名不能为空');
      return { ok: false };
    }
    const stats = groupStatsWithConfig();
    const canonical = bookInfoLib.canonicalGroupName(stats.groups.map((item) => item.name), name);
    if (stats.groups.some((item) => item.name.toLowerCase() === canonical.toLowerCase())) {
      toast(`分组「${canonical}」已经存在`);
      return { ok: false, exists: true };
    }
    const saved = await saveConfigGroups({ add: [canonical] });
    if (!saved.ok) return saved;
    renderShelfGroupBar();
    renderShelf();
    toast(`已新建分组「${canonical}」`);
    return { ok: true, name: canonical };
  }

  // 删除空分组（还有书的分组必须先移走书）：只删配置清单，不动任何书目 / 正文。
  async function deleteEmptyShelfGroup(group) {
    const stat = findGroupStat(group);
    if (stat && stat.count > 0) {
      toast('这个分组里还有书，先把书移到别的分组或「未分组」再删');
      return { ok: false };
    }
    const saved = await saveConfigGroups({ remove: [group] });
    if (!saved.ok) return saved;
    if (state.shelfGroup === group) state.shelfGroup = '';
    renderShelfGroupBar();
    renderShelf();
    toast(`已删除分组「${group}」`);
    return { ok: true };
  }

  function findGroupStat(group) {
    return groupStatsWithConfig().groups.find((item) => item.name === group) || null;
  }

  function appendGroupManageRow(list, group) {
    const row = document.createElement('div');
    row.className = 'group-manage-row';
    row.dataset.group = group.name;
    const name = document.createElement('span');
    name.className = 'group-manage-name';
    name.textContent = group.name;
    name.title = group.name;
    const count = document.createElement('span');
    count.className = 'group-manage-count muted small';
    count.textContent = `${group.count} 本`;
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'btn ghost tiny';
    rename.dataset.action = 'rename';
    rename.textContent = '改名…';
    rename.title = `把「${group.name}」改成别的名字；留空 = 移到未分组`;
    rename.addEventListener('click', () => {
      closeGroupManageDialog();
      void renameShelfGroup(group.name);
    });
    const merge = document.createElement('button');
    merge.type = 'button';
    merge.className = 'btn ghost tiny';
    merge.dataset.action = 'merge';
    merge.textContent = '合并到…';
    merge.title = `把「${group.name}」并进另一个分组（只改 书目.json）`;
    merge.addEventListener('click', () => {
      closeGroupManageDialog();
      void mergeShelfGroup(group.name);
    });
    row.appendChild(name);
    row.appendChild(count);
    row.appendChild(rename);
    row.appendChild(merge);
    // 2026-11-25：空分组给一个「删除」（只删配置清单）。有书的分组要先合并 / 把书移走，
    // 避免一键把书的分组字段也清掉却没有任何提示。
    if (!group.count) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn ghost tiny';
      del.dataset.action = 'delete';
      del.textContent = '删除';
      del.title = '删除这个空分组（只删分组清单，不动任何书目与正文）';
      del.addEventListener('click', async () => {
        const result = await deleteEmptyShelfGroup(group.name);
        if (result.ok) {
          renderGroupManageList();
          // KNOWN-FOCUS（2026-11-26 复核）：这一行是刚才的焦点所在，重建后焦点会掉回 body。
          // 把焦点交给新列表第一行的操作；列表空了（删掉最后一个分组）就交给「关闭」按钮 ——
          // 键盘用户不会突然失去上下文，也不用从头 Tab 一遍。
          const rowsNow = Array.from($('group-manage-list').children || []).filter(
            (row) => row && row.className === 'group-manage-row'
          );
          const firstAction =
            rowsNow.length && Array.from(rowsNow[0].children || []).find((el) => el.dataset && el.dataset.action);
          const target = firstAction || $('btn-group-manage-close');
          if (target && typeof target.focus === 'function') target.focus();
        }
      });
      row.appendChild(del);
    }
    list.appendChild(row);
  }

  function renderGroupManageList() {
    const list = $('group-manage-list');
    if (!list) return;
    list.innerHTML = '';
    const stats = groupStatsWithConfig();
    if (!stats.groups.length) {
      const empty = document.createElement('div');
      empty.className = 'group-manage-empty muted small';
      empty.textContent =
        '还没有分组。可以在书架顶部点「新建分组」直接建一个空分组，或在书卡「⋯」→「书籍信息」里给书填一个分组，再回来改名 / 合并。';
      list.appendChild(empty);
      return;
    }
    for (const group of stats.groups) appendGroupManageRow(list, group);
  }

  // 改名 / 合并都先关掉管理弹层再问：通用询问框（z-index 300）不跟它叠在一起，
  // 焦点 / Esc 各自只有一层，作者也看得清当前在回答哪一个问题。
  function openGroupManageDialog() {
    const backdrop = $('group-manage-backdrop');
    if (!backdrop) return false;
    const error = $('group-manage-error');
    if (error) error.textContent = '';
    renderGroupManageList();
    backdrop.classList.remove('hidden');
    const close = $('btn-group-manage-close');
    if (close) close.focus();
    return true;
  }

  function closeGroupManageDialog() {
    const backdrop = $('group-manage-backdrop');
    if (backdrop) backdrop.classList.add('hidden');
  }

  // 一本一本写（顺序执行，避免同时写多个 书目.json）：返回 { changed, failed:[{ title, message }] }；
  // 失败的保持原分组，不静默吞掉失败。
  async function applyGroupChanges(changes) {
    const failed = [];
    let changed = 0;
    for (const change of changes) {
      try {
        const result = await call(api.updateBookInfo, change.path, { group: change.to });
        if (!result || result.changed !== false) changed += 1;
      } catch (err) {
        failed.push({ title: change.title, message: err.message });
      }
    }
    await refreshShelf();
    return { changed, failed };
  }

  function reportGroupChange(verb, target, result) {
    const label = target ? `「${target}」` : '未分组';
    if (result.failed.length) {
      toast(
        `已${verb} ${result.changed} 本到${label}；${result.failed.length} 本失败（${result.failed[0].message}），失败的保持原分组`,
        'warn'
      );
      return;
    }
    toast(`已${verb} ${result.changed} 本到${label}（只改书目，正文与文件名没动）`);
  }

  // 改名：把 from 组的书改成作者输入的新名字（留空 = 移到未分组）。2026-11-25：空分组也支持
  // 改名 —— 先改配置清单，有书时再逐本改 书目.json；两处口径用同一个规范名（大小写归一）。
  async function renameShelfGroup(from) {
    const group = bookInfoLib.sanitizeGroup(from);
    if (!group) return { ok: false };
    const stat = findGroupStat(group);
    const answer = await promptText({
      title: '重命名分组',
      message: `把「${group}」的 ${stat ? stat.count : 0} 本书改成分组名…（留空 = 移到未分组）`,
      value: group,
      placeholder: '分组名'
    });
    if (answer === null) return { ok: false, canceled: true };
    const stats = groupStatsWithConfig();
    const canonical = bookInfoLib.canonicalGroupName(stats.groups.map((item) => item.name), answer);
    if (group.toLowerCase() === canonical.toLowerCase()) {
      toast('分组名没有变化');
      return { ok: true, changed: 0, failed: [] };
    }
    const saved = await saveConfigGroups({ remove: [group], add: canonical ? [canonical] : [] });
    if (!saved.ok) return saved;
    const changes = bookInfoLib.planGroupChange(state.books, group, canonical);
    const result = changes.length ? await applyGroupChanges(changes) : { changed: 0, failed: [] };
    if (changes.length) reportGroupChange('改名', canonical, result);
    else {
      renderShelfGroupBar();
      renderShelf();
      toast(canonical ? `已改名：「${group}」→「${canonical}」` : `已删除空分组「${group}」`);
    }
    return { ok: true, ...result };
  }

  // 合并：把 from 组并进另一个分组（目标大小写归一到已有写法；留空 = 并入未分组）。
  async function mergeShelfGroup(from) {
    const group = bookInfoLib.sanitizeGroup(from);
    if (!group) return { ok: false };
    const stats = groupStatsWithConfig();
    const stat = stats.groups.find((item) => item.name === group) || null;
    const others = stats.groups.map((item) => item.name).filter((name) => name !== group);
    const answer = await promptText({
      title: '合并分组',
      message:
        `把「${group}」的 ${stat ? stat.count : 0} 本书并到哪个分组？` +
        `可以输入已有分组名（${others.length ? others.join(' / ') : '暂无其它分组'}）；留空 = 未分组。`,
      value: '',
      placeholder: '目标分组名'
    });
    if (answer === null) return { ok: false, canceled: true };
    const canonical = bookInfoLib.canonicalGroupName(stats.groups.map((item) => item.name), answer);
    if (group.toLowerCase() === canonical.toLowerCase()) {
      toast('分组名没有变化');
      return { ok: true, changed: 0, failed: [] };
    }
    const saved = await saveConfigGroups({ remove: [group], add: canonical ? [canonical] : [] });
    if (!saved.ok) return saved;
    const changes = bookInfoLib.planGroupChange(state.books, group, canonical);
    const result = changes.length ? await applyGroupChanges(changes) : { changed: 0, failed: [] };
    if (changes.length) reportGroupChange('合并', canonical, result);
    else {
      renderShelfGroupBar();
      renderShelf();
      toast(`已把空分组「${group}」并入${canonical ? `「${canonical}」` : '未分组'}`);
    }
    return { ok: true, ...result };
  }

  // 书卡右键「移到分组…」（1.6.0 F5）：书架没有多选，只做单本；仅改 书目.json。
  // 1.6.0b：不再让作者手打分组名——点开就在菜单里展开已有分组（带本数、当前分组打勾）、
  // 「未分组」与「新建分组…」，选一个即执行；与「移到卷…」（1.4.0 P0-2）同一套做法，
  // 选择类操作走菜单内联列表，不弹模态。菜单收起时由渲染层调 closeBookGroupChooser() 清场。
  function closeBookGroupChooser() {
    const holder = $('book-menu-groups');
    if (!holder) return false;
    holder.textContent = '';
    holder.classList.add('hidden');
    return true;
  }

  function openBookGroupChooser(book) {
    const holder = $('book-menu-groups');
    if (!holder || !book || !book.path) return false;
    if (book.status === 'corrupt') {
      toast('这本书的书目损坏，先点「修复」再改分组', 'warn');
      return false;
    }
    const info = bookInfoLib.readBookInfo(book);
    const stats = groupStatsWithConfig();
    holder.textContent = '';
    const title = document.createElement('div');
    title.className = 'context-menu-label';
    title.textContent = `把《${book.title || book.folder || ''}》移到`;
    holder.appendChild(title);
    const addOption = (group, count, current) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.action = 'move-group-pick';
      btn.dataset.group = group;
      btn.textContent = `${current ? '✓ ' : ''}${group || '未分组'} · ${count} 本`;
      if (current) btn.setAttribute('aria-current', 'true');
      holder.appendChild(btn);
    };
    // 分组按中文排序（collectGroupStats 同一口径）；「未分组」放最后，当前分组打勾。
    for (const group of stats.groups) addOption(group.name, group.count, group.name === info.group);
    addOption('', stats.ungrouped, !info.group);
    const create = document.createElement('button');
    create.type = 'button';
    create.dataset.action = 'move-group-new';
    create.textContent = '新建分组…';
    holder.appendChild(create);
    holder.classList.remove('hidden');
    return true;
  }

  // 「新建分组…」：沿用通用询问框问一个名字，再走与列表选择同一条写入路径。
  async function newGroupForBook(book) {
    if (!book || !book.path) return { ok: false };
    if (book.status === 'corrupt') {
      toast('这本书的书目损坏，先点「修复」再改分组', 'warn');
      return { ok: false };
    }
    const answer = await promptText({
      title: '新建分组',
      message: `给《${book.title}》新建一个分组名（只改这一本的书目；留空 = 未分组）。`,
      placeholder: '分组名'
    });
    if (answer === null) return { ok: false, canceled: true };
    return moveBookToGroup(book, answer);
  }

  // 执行「移到分组」：target 由列表 / 新建分组传入。用整架书算目标分组的规范写法
  // （能对上别的书已有的「Group A」），再只保留这一本。
  async function moveBookToGroup(book, target) {
    if (!book || !book.path) return { ok: false };
    if (book.status === 'corrupt') {
      toast('这本书的书目损坏，先点「修复」再改分组', 'warn');
      return { ok: false };
    }
    if (typeof target !== 'string') return { ok: false };
    const info = bookInfoLib.readBookInfo(book);
    const changes = bookInfoLib
      .planGroupChange(state.books, info.group, target)
      .filter((change) => change.path === book.path);
    if (!changes.length) {
      toast('分组没有变化');
      return { ok: true, changed: 0, failed: [] };
    }
    const result = await applyGroupChanges(changes);
    reportGroupChange('移入', changes[0].to, result);
    return { ok: true, ...result };
  }

  // 书架分组 / 标签筛选（v0.8-3 起；1.6.0 F5 补标签与计数徽标）：
  // 分组来自 书目.json 的可选 group 字段、标签来自 tags；两者都只影响书架视图，筛选状态只记在
  // state 里（不写配置、不写盘）。选中项被改名 / 合并 / 清空后自动回到「全部」。
  function filterOption(value, label) {
    return { value, label };
  }

  function renderShelfGroupBar() {
    const bar = $('shelf-group-bar');
    const select = $('shelf-group-filter');
    const tagSelect = $('shelf-tag-filter');
    const tagLabel = $('shelf-tag-label');
    const manage = $('btn-shelf-group-manage');
    if (!bar || !select) return;
    const stats = groupStatsWithConfig();
    const groupNames = stats.groups.map((item) => item.name);
    const tagStats = bookInfoLib.collectTagStats(state.books);
    if (!groupNames.length && !tagStats.length) {
      shelfFilterSignature = '';
      state.shelfGroup = '';
      state.shelfTag = '';
      bar.classList.add('hidden');
      select.innerHTML = '';
      if (tagSelect) {
        tagSelect.innerHTML = '';
        tagSelect.classList.add('hidden');
      }
      if (tagLabel) tagLabel.classList.add('hidden');
      if (manage) manage.classList.add('hidden');
      return;
    }
    // 选中项不存在了（分组被改名 / 合并、标签被清空、书被删）→ 回到「全部」
    if (state.shelfGroup && state.shelfGroup !== '__none__' && !groupNames.includes(state.shelfGroup)) {
      state.shelfGroup = '';
    }
    if (state.shelfGroup === '__none__' && !stats.ungrouped) state.shelfGroup = '';
    if (state.shelfTag && !tagStats.some((item) => item.name === state.shelfTag)) state.shelfTag = '';

    const showUngrouped = state.books.some((book) => !bookGroupOf(book));
    // B14：下拉内容签名（只含会影响选项文本的字段；当前选中值不算 —— 它只改 select.value）。
    const signature = JSON.stringify([
      stats.total,
      stats.ungrouped,
      showUngrouped,
      stats.groups.map((group) => [group.name, group.count]),
      tagStats.map((tag) => [tag.name, tag.count])
    ]);
    const expectedGroupOptions = 1 + (showUngrouped ? 1 : 0) + stats.groups.length;
    const expectedTagOptions = tagStats.length ? 1 + tagStats.length : 0;
    const canReuse =
      shelfFilterSignature === signature &&
      select.children.length === expectedGroupOptions &&
      (!tagSelect || tagSelect.children.length === expectedTagOptions);
    if (canReuse) {
      // 选项没变：只同步选中值 / 显隐（不重建 innerHTML，展开中的下拉不闪）。
      select.value = state.shelfGroup;
      if (tagSelect && tagLabel) {
        const hasTags = tagStats.length > 0;
        tagLabel.classList.toggle('hidden', !hasTags);
        tagSelect.classList.toggle('hidden', !hasTags);
        if (hasTags) tagSelect.value = state.shelfTag;
      }
      if (manage) manage.classList.toggle('hidden', !groupNames.length);
      bar.classList.remove('hidden');
      return;
    }

    const options = [filterOption('', `全部分组（${stats.total}）`)];
    // 「未分组」提醒仍走 host 的分组归一（与书籍信息弹层的建议清单同一口径：清洗后为空 = 未分组）；
    // 计数本身走 collectGroupStats（同一份规则，避免两处口径漂移）。
    if (showUngrouped) {
      options.push(filterOption('__none__', `未分组（${stats.ungrouped}）`));
    }
    for (const group of stats.groups) options.push(filterOption(group.name, `${group.name}（${group.count}）`));
    select.innerHTML = '';
    for (const option of options) {
      const el = document.createElement('option');
      el.value = option.value;
      el.textContent = option.label;
      select.appendChild(el);
    }
    select.value = state.shelfGroup;

    // 标签筛选：只有真的存在标签时才出现（旧书没有标签，不多占一个下拉）
    if (tagSelect && tagLabel) {
      const hasTags = tagStats.length > 0;
      tagLabel.classList.toggle('hidden', !hasTags);
      tagSelect.classList.toggle('hidden', !hasTags);
      tagSelect.innerHTML = '';
      if (hasTags) {
        const tagOptions = [filterOption('', `全部标签（${tagStats.length}）`)];
        for (const tag of tagStats) tagOptions.push(filterOption(tag.name, `#${tag.name}（${tag.count}）`));
        for (const option of tagOptions) {
          const el = document.createElement('option');
          el.value = option.value;
          el.textContent = option.label;
          tagSelect.appendChild(el);
        }
        tagSelect.value = state.shelfTag;
      }
    }
    shelfFilterSignature = signature;
    // 分组管理入口：有分组才需要（未分组是「没有 group 字段」，不在这里改名 / 合并）
    if (manage) manage.classList.toggle('hidden', !groupNames.length);
    bar.classList.remove('hidden');
  }

  function renderShelf() {
    $('books-root-label').textContent = state.config ? `书架：${state.config.booksRoot}` : '';
    $('books-root-label').title = state.config ? state.config.booksRoot : '';
    const grid = $('book-grid');
    renderContinueWriting();
    renderShelfGroupBar();

    const query = shelfQueryText();
    const rows = shelfSearchResults();
    updateShelfSearchUi(rows.length);

    // B6（审计 P6）：书卡内容没变就不重建 —— 索引进度 / 统计刷新都会调 renderShelf，
    // 整块重建会丢键盘焦点 / 滚动位置，也白建一堆 DOM。签名里只有会改卡片 DOM 的内容
    // （见 shelfRenderSignature），一致时保留现有卡片。
    // V86（1.7.2 D6）：每本书的 readBookInfo 一次渲染只清洗一遍，渲染签名与建卡共用同一份
    // （以前各算一份 = 2N 次；书多、字段长时书架刷新白花一倍清洗）。
    const infos = new Map();
    for (const { book } of rows) {
      if (!infos.has(book)) infos.set(book, bookInfoLib.readBookInfo(book));
    }
    const infoOf = (book) => infos.get(book) || bookInfoLib.readBookInfo(book);
    const signature = shelfRenderSignature(query, rows, infoOf);
    if (grid.dataset.renderSignature !== signature) {
      grid.dataset.renderSignature = signature;
      buildShelfGrid(grid, query, rows, infoOf);
    }

    updateWindowTitle();
    renderShelfContent();
  }

  // ---------- 首次运行提示（1.3.0 T5 / 规范 I-10） ----------
  // 不做多步向导：书架空态（T4）承担主引导，这里在书架底部状态行再给一条 4s 一次性提示。
  // 只在「书架真的是一本都没有 + 配置里还没提示过」时出现一次——有书的老用户升级上来不打扰。
  // 写作页 34px 状态栏在书架页不可见，而首次运行先看到的就是书架，所以这条落在书架的底部状态行。
  // 不改正文 / 书目 / 数据格式：只读 config 的 firstRunTipShown，显示过才把标记写回 config.json。
  const FIRST_RUN_TIP_MS = 4000;
  const FIRST_RUN_TIP_TEXT =
    '开始写吧：点顶部「新建作品」从零开始；已有稿子就点「导入小说」把 txt 文件夹导进来。';
  let firstRunTipTimer = null;
  let firstRunTipChecked = false;

  function hideFirstRunTip() {
    if (firstRunTipTimer) {
      clearTimeout(firstRunTipTimer);
      firstRunTipTimer = null;
    }
    const tip = $('shelf-first-run-tip');
    const base = $('shelf-footer-default');
    if (tip) tip.textContent = '';
    if (base) base.classList.remove('hidden');
  }

  // 由渲染层在首屏书架刷新完成后调用一次。返回值 = 这一次有没有真的显示提示。
  async function maybeShowFirstRunTip() {
    if (firstRunTipChecked) return false; // 一个窗口只判断一次（回书架刷新不重来）
    firstRunTipChecked = true;
    const cfg = state.globalConfig || state.config || {};
    if (cfg.firstRunTipShown === true) return false;
    if (Array.isArray(state.books) && state.books.length) return false; // 有书 = 不是第一次用，不打扰
    const tip = $('shelf-first-run-tip');
    const base = $('shelf-footer-default');
    if (!tip || !base) return false;
    tip.textContent = FIRST_RUN_TIP_TEXT; // role=status + aria-live：读屏也能收到这一条
    base.classList.add('hidden');
    clearTimeout(firstRunTipTimer);
    firstRunTipTimer = setTimeout(() => {
      firstRunTipTimer = null;
      hideFirstRunTip();
    }, FIRST_RUN_TIP_MS);
    // 显示即记为「已提示」；写盘失败不影响使用（下次启动最多再提示一次）。
    try {
      const next = await call(api.setConfig, { firstRunTipShown: true });
      if (next) state.globalConfig = next;
    } catch {
      /* 记不住不影响使用 */
    }
    return true;
  }

  // B6（审计 P6）：书架 grid 的重建部分（空态 / 书卡 / 「新建一本书」），只在渲染签名变化时调用。
  // 书卡顺序来自 rows（按书架扫描顺序），签名一致时整个 grid 原样保留（焦点 / 滚动位置都不丢）。
  //
  // 1.3.0 T4（规范 I-06 空状态三件套）：每个空态都按「说明状态 / 学习线索 / 直接路径」写，并用
  // data-empty-kind 区分三类——vacuum（真空：一本都没有）/ loading（加载中：正文还在找）/
  // filtered（筛选空：分组或搜索把书筛掉了）。不加插画、不加新按钮，路径都指向现有入口。
  function buildShelfGrid(grid, query, rows, infoOf) {
    grid.innerHTML = '';
    if (!state.books.length) {
      const empty = document.createElement('div');
      empty.className = 'shelf-empty';
      empty.dataset.emptyKind = 'vacuum';
      empty.textContent =
        '这里还没有书。一本书 = 一个文件夹，正文就是里面的普通 txt 文件，用记事本也能打开。' +
        '点右上「新建作品」从零开始，或点「导入小说」把现有稿子导进来；' +
        '也可以直接把书文件夹放进书架目录。';
      grid.appendChild(empty);
    } else if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'shelf-empty';
      const content = state.shelfContent;
      const contentHits = content.meta && content.meta.results ? content.meta.results.length : 0;
      // 分组 / 标签筛选把书筛空：两种筛选各自的说明都留着（1.6.0 F5 补标签那句），
      // 同时选中时两句一起说，省得作者以为只按其中一条筛。
      const groupEmptyText = () =>
        state.shelfGroup === '__none__'
          ? '「未分组」里还没有书。把某本书的分组留空（书卡「⋯」→「书籍信息」），它就会出现在这里；也可以切回「全部分组」。'
          : '这个分组里还没有书。给书填上这个分组（书卡「⋯」→「书籍信息」），它就会出现在这里；也可以切回「全部分组」。';
      const tagEmptyText = () =>
        `没有带「#${state.shelfTag}」标签的书。给书加这个标签（书卡「⋯」→「书籍信息」），它就会出现在这里；也可以切回「全部标签」。`;
      if (!query && (state.shelfGroup || state.shelfTag)) {
        empty.dataset.emptyKind = 'filtered';
        empty.textContent = [state.shelfGroup ? groupEmptyText() : '', state.shelfTag ? tagEmptyText() : '']
          .filter(Boolean)
          .join(' ');
      } else if (content.loading) {
        empty.dataset.emptyKind = 'loading';
        empty.textContent =
          '书名 / 作者 / 章节名没有匹配。正在正文里继续找，找到后会出现在上方「正文命中」，不用重新搜。';
      } else {
        empty.dataset.emptyKind = 'filtered';
        empty.textContent =
          contentHits > 0
            ? `书名 / 作者 / 章节名没有匹配；正文找到 ${contentHits} 处，见上方「正文命中」。`
            : `没有找到匹配「${query}」的书。搜索会看书名 / 作者 / 分组 / 标签 / 章节名，也会在正文里找；` +
              '换一个更短或更具体的词再试，按 Esc 清空搜索。';
      }
      grid.appendChild(empty);
    }

    for (const { book, info } of rows) {
      const card = document.createElement('div');
      const conflictCount = Array.isArray(book.conflicts) ? book.conflicts.length : 0;
      card.className =
        'book-card' +
        (book.status === 'corrupt' ? ' corrupt' : '') +
        (conflictCount ? ' has-conflict' : '');
      card.dataset.path = book.path;
      card.dataset.folder = book.folder;
      // 键盘可达（v0.9 A-5b）：整张书卡可 Tab 到、Enter / 空格打开这本书；「⋯」自己的
      // Enter / 空格仍走它自己的点击，不被卡片抢。
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.setAttribute('aria-label', `打开《${book.title}》`);

      // 书卡第一行（v1.0 M3 第二刀）：书名 + 右上角分组小签，与设计稿 .book-head 一致。
      // 以前书名和「分组：… · #标签…」长签是两兄弟，签绝对定位在右上，5 列时把签名截得读不懂、
      // 还跟「⋯」按钮抢位置；现在签里只放分组名，标签跟作者同一行。
      const head = document.createElement('div');
      head.className = 'book-card-head';
      const title = document.createElement('div');
      title.className = 'book-card-title';
      title.textContent = book.status === 'corrupt' ? `⚠ ${book.title}` : book.title;
      head.appendChild(title);
      card.appendChild(head);

      // 书籍信息（v0.8-3）：作者 / 分组 / 标签 / 简介。旧书没有这些字段就什么都不多显示。
      // V86：用 renderShelf 传下来的同一份清洗结果，不再自己重算一次。
      const bookInfo = infoOf(book);
      if (book.status !== 'corrupt') {
        if (bookInfo.group) {
          const group = document.createElement('span');
          group.className = 'book-card-tags';
          group.textContent = bookInfo.group;
          group.title = `分组：${bookInfo.group}`;
          head.appendChild(group);
        }
        const infoParts = [];
        if (bookInfo.author) infoParts.push(`作者：${bookInfo.author}`);
        for (const tag of bookInfo.tags) infoParts.push(`#${tag}`);
        if (infoParts.length) {
          const author = document.createElement('div');
          author.className = 'book-card-author';
          author.textContent = infoParts.join(' · ');
          author.title = author.textContent;
          card.appendChild(author);
        }
        if (bookInfo.brief) {
          const brief = document.createElement('div');
          brief.className = 'book-card-brief';
          brief.textContent = bookInfo.brief.replace(/\s*\n+\s*/g, ' ');
          brief.title = bookInfo.brief;
          card.appendChild(brief);
        }
      }

      const meta = document.createElement('div');
      meta.className = 'book-card-meta';
      const done = Number(book.doneChapters) || 0;
      if (book.status === 'corrupt') {
        meta.textContent = `书目损坏：${book.reason || '无法读取'}`;
      } else {
        // 底部发丝线下一行：左边「章数 · 字数」，右边「完稿 a/b 章」（设计稿 .book-line）。
        // 拆成两个 span 各自省略，5 列卡里不会被整串折行顶出卡片。
        const main = document.createElement('span');
        main.textContent = `${book.chapterCount} 章 · ${formatChars(book.totalChars)}`;
        meta.appendChild(main);
        if (done > 0) {
          const doneEl = document.createElement('span');
          doneEl.textContent = `完稿 ${done}/${book.chapterCount} 章`;
          meta.appendChild(doneEl);
        }
      }
      card.appendChild(meta);

      // 同步盘冲突副本：醒目提示，点开看是哪几个文件；绝不自动合并/删除
      if (conflictCount) {
        const badge = document.createElement('button');
        badge.type = 'button';
        badge.className = 'book-conflict-badge';
        badge.textContent = `⚠ 检测到同步冲突副本（${conflictCount} 个）`;
        badge.title = `这些文件不会被自动合并：\n${(book.conflicts || []).join('\n')}`;
        badge.addEventListener('click', (event) => {
          event.stopPropagation();
          openConflictDialog(book);
        });
        card.appendChild(badge);
      }

      // 书名没命中、靠章名命中时，把命中的章名列出来。
      // 每个章名是一枚原生 button（1.1.0）：点它直接打开这本书并定位到那一章。
      // 2026-11-22：「、」不再单独建文本节点，而是写在上一枚章名按钮的末尾（分隔符留在原位置，
      // 整行的 textContent 仍是「章节命中：A、B」，单测与 E2E 第 33 组按这一串断言）。原因是
      // button 是原子行内盒，独立的分隔符会被浏览器单独折到下一行：231px 的 5 列书卡里会多出
      // 一条只有「、」的空行，把卡撑高、读起来也断句。放进按钮里，它就跟章名的最后一行在一起。
      if (info.chapterHits && info.chapterHits.length) {
        const hitLine = document.createElement('div');
        hitLine.className = 'book-card-match';
        hitLine.appendChild(document.createTextNode('章节命中：'));
        info.chapterHits.forEach((hit, i) => {
          const chapterIndex = Number(hit.index);
          const label = chapterTitle(chapterIndex, hit.name);
          const link = document.createElement('button');
          link.type = 'button';
          link.className = 'book-card-match-chapter';
          link.dataset.chapterIndex = String(chapterIndex);
          link.textContent = i < info.chapterHits.length - 1 ? `${label}、` : label;
          link.title = `打开《${book.title}》并定位到${label}`;
          link.setAttribute('aria-label', `打开《${book.title}》并定位到${label}`);
          link.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (Number.isFinite(chapterIndex)) openBookAtChapter(book.path, chapterIndex);
          });
          hitLine.appendChild(link);
        });
        card.appendChild(hitLine);
      }

      const time = document.createElement('div');
      time.className = 'book-card-time';
      time.textContent =
        book.status === 'corrupt' ? '点开可以修复' : `最后修改 ${formatRelativeTime(book.lastModified)}`;
      card.appendChild(time);

      if (book.status === 'corrupt') {
        const repairBtn = document.createElement('button');
        repairBtn.type = 'button';
        repairBtn.className = 'btn primary';
        repairBtn.textContent = '修复';
        repairBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          openRepair(book);
        });
        card.appendChild(repairBtn);
      }

      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'book-card-more';
      // A4（三审）：accessible name 以前取内容文本「⋯」（读屏只念「⋯ 按钮」），title 又只写了
      // 「打开文件夹 / 删除」两项、与菜单实际的 7 项不符。名字给「更多操作」+ 书名，
      // title 覆盖真实菜单（打开 / 新窗口 / 书籍信息 / 移到分组 / 打开文件夹 / 本书历史 / 删除）。
      more.setAttribute('aria-label', `更多操作：《${book.title}》`);
      more.title = '更多操作（打开 / 新窗口 / 书籍信息 / 移到分组 / 打开文件夹 / 本书历史 / 删除）';
      more.textContent = '⋯';
      more.addEventListener('click', (event) => {
        event.stopPropagation();
        const rect = more.getBoundingClientRect();
        showBookMenu(book, rect.right - 186, rect.bottom + 4);
      });
      card.appendChild(more);

      card.addEventListener('click', (event) => {
        if (event.target.closest('.book-card-more')) return;
        openBookByPath(book.path);
      });
      card.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        showBookMenu(book, event.clientX, event.clientY);
      });
      grid.appendChild(card);
    }
  }

  // B6：书架 grid 的渲染签名 —— 只包含会改变卡片 DOM 的内容：书名 / 状态 / 冲突数 / 章数字数 /
  // 完成度 / 书籍信息 / 章节命中 / 分组筛选 / 查询词，以及书目的最后修改时间（卡片底部「最后修改」
  // 是相对时间文案，保存刷新 updatedAt 时必须重建，E2E 第 03 组钉着这一点）。
  // V86：书籍信息由调用方一次算好传进来（infoOf），与建卡共用，签名里不再自己清洗一遍。
  function shelfRenderSignature(query, rows, infoOf) {
    const cards = rows.map(({ book, info }) => {
      const bookInfo = infoOf(book);
      const hits = info && Array.isArray(info.chapterHits)
        ? info.chapterHits.map((hit) => [hit.index, hit.name])
        : null;
      return [
        book.path,
        book.title,
        book.status,
        Array.isArray(book.conflicts) ? book.conflicts.length : 0,
        book.chapterCount,
        book.totalChars,
        book.doneChapters,
        book.lastModified,
        bookInfo.group,
        bookInfo.author,
        bookInfo.tags,
        bookInfo.brief,
        hits
      ];
    });
    return JSON.stringify({ query, group: state.shelfGroup, tag: state.shelfTag, books: state.books.length, cards });
  }

  // RSHE-C-01（审计）：只建一张书卡 —— 复用 buildShelfGrid 的同一条建卡代码（不另写第二份），
  // 建在离屏容器里再取出来。书卡的内联事件 / aria / 结构因此与整表渲染逐字一致。
  function buildSingleCard(book, info) {
    const holder = document.createElement('div');
    buildShelfGrid(holder, shelfQueryText(), [{ book, info }], () => info);
    return holder.querySelector('.book-card[data-path]');
  }

  // A2-FOCUS-01（低）：书架在后台收到 shelf:changed 时，键盘焦点可能正停在这张卡的某个按钮上；
  // replaceWith 会把旧子树整个摘掉 → activeElement 掉回 body，之后 Tab 从页首开始。
  // 用「子节点索引路径」在结构相同的新卡里找回同一控件（两卡由同一段建卡代码产出，路径一一对应；
  // 只记索引，不把书名 / 路径拼进选择器）。
  function isInsideSubtree(root, node) {
    let cursor = node;
    while (cursor) {
      if (cursor === root) return true;
      cursor = cursor.parentNode || null;
    }
    return false;
  }

  function childIndexPath(root, node) {
    const path = [];
    let cursor = node;
    while (cursor && cursor !== root) {
      const parent = cursor.parentNode;
      if (!parent || !parent.children) return null;
      path.unshift(Array.prototype.indexOf.call(parent.children, cursor));
      cursor = parent;
    }
    return cursor === root ? path : null;
  }

  function nodeAtChildPath(root, path) {
    let cursor = root;
    for (const index of path) {
      if (!cursor || !cursor.children) return null;
      cursor = cursor.children[index];
    }
    return cursor || null;
  }

  // A3-RENDER-01：控件身份指纹 —— 标签 + 类名 + data-* 键值。章名按钮靠 data-chapter-index
  // 区分是哪一章，所以逐值比对（只比标签 / 类名会让「另一章的按钮」也过关，按 Enter 就开错章）。
  // 不比文本：文本是数据（书名 / 章名会变），只比结构身份。
  function controlIdentity(node) {
    if (!node || !node.tagName) return null;
    const data = {};
    const source = node.dataset || {};
    for (const key of Object.keys(source)) data[key] = String(source[key]);
    return {
      tag: String(node.tagName).toLowerCase(),
      className: String(node.className || ''),
      data
    };
  }

  function sameControlIdentity(left, right) {
    if (!left || !right) return false;
    if (left.tag !== right.tag || left.className !== right.className) return false;
    const keys = Object.keys(left.data);
    if (keys.length !== Object.keys(right.data).length) return false;
    return keys.every((key) => left.data[key] === right.data[key]);
  }

  // 结构变了时按身份在新卡里找回同一个控件；命中不止一个就不猜（返回 null，调用方退回聚焦书卡）。
  function findControlByIdentity(root, identity) {
    if (!root || !identity) return null;
    let found = null;
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (node !== root && sameControlIdentity(identity, controlIdentity(node))) {
        if (found) return null;
        found = node;
      }
      const children = node.children || [];
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
    }
    return found;
  }

  // RSHE-C-01：shelf:changed 的单卡增量以前只更新数据层，书卡 DOM 仍由 renderShelf 整块重建
  // （书多时白建 N 张卡，焦点 / 滚动位置也会丢）。这里只换那一张卡：筛选集与顺序都没变时
  // 返回 true；书被筛掉 / 排序改变 / 当前是空态时返回 false，调用方退回整表渲染。
  function renderShelfCard(bookPath) {
    const grid = $('book-grid');
    if (!grid || !bookPath) return false;
    if (!state.books.length) return false;
    const rows = shelfSearchResults();
    if (!rows.length) return false;
    const infos = new Map();
    for (const { book } of rows) {
      if (!infos.has(book)) infos.set(book, bookInfoLib.readBookInfo(book));
    }
    const infoOf = (book) => infos.get(book) || bookInfoLib.readBookInfo(book);
    const paths = rows.map((row) => row.book.path);
    const at = paths.indexOf(bookPath);
    if (at < 0) return false; // 不在当前筛选 / 搜索结果里：整表渲染负责移除 / 空态
    const domCards = Array.from(grid.querySelectorAll('.book-card[data-path]'));
    const domPaths = domCards.map((node) => node.dataset.path);
    if (domPaths.length !== paths.length || domPaths.some((path, index) => path !== paths[index])) {
      return false; // 顺序变了（最后修改时间把它挪了位）：整表渲染才能摆正
    }
    const row = rows[at];
    const fresh = buildSingleCard(row.book, row.info || infoOf(row.book));
    if (!fresh) return false;
    const oldCard = domCards[at];
    // A2-FOCUS-01：换卡前记下卡内焦点（如果有），换完在新卡的同一位置恢复。
    // A3-RENDER-01：索引路径只保证「位置」，不保证「还是那个控件」——书卡子节点会随数据增减
    //（分组 / 作者 / 简介行、冲突徽标、章节命中行、修复按钮），同一个索引可能落到另一章的按钮
    // 或不可聚焦的 div 上。所以先按身份（标签 + 类名 + data-*）核对，再在子树里按身份找回；
    // 找不到原控件就退回聚焦新卡本身（tabIndex=0，键盘仍停在这本书上），绝不猜。
    const docRef = typeof document !== 'undefined' && document ? document : null;
    const active = docRef && docRef.activeElement ? docRef.activeElement : null;
    const focusPath = active && isInsideSubtree(oldCard, active) ? childIndexPath(oldCard, active) : null;
    const focusIdentity = focusPath ? controlIdentity(active) : null;
    oldCard.replaceWith(fresh);
    if (focusPath) {
      const restored = nodeAtChildPath(fresh, focusPath);
      const target = restored && sameControlIdentity(focusIdentity, controlIdentity(restored))
        ? restored
        : findControlByIdentity(fresh, focusIdentity);
      if (target && typeof target.focus === 'function') target.focus();
      else if (typeof fresh.focus === 'function') fresh.focus();
    }
    grid.dataset.renderSignature = shelfRenderSignature(shelfQueryText(), rows, infoOf);
    // 继续写作卡 / 分组条 / 搜索命中数 / 窗口标题都跟这一本书有关，单卡路径也要刷新
    // （它们不是书卡网格，刷新成本与书数无关）。
    renderContinueWriting();
    renderShelfGroupBar();
    updateShelfSearchUi(rows.length);
    updateWindowTitle();
    renderShelfContent();
    return true;
  }

  async function onNewBookClick() {
    const title = await promptText({
      title: '新建作品',
      message: '给这本书起个名字；直接点确定就叫「我的新书」。建好后是 0 章，自己点「＋ 新建章节」开始写第一章。',
      placeholder: '书名'
    });
    if (title === null) return;
    await createBookWithTitle(title);
  }

  async function createBookWithTitle(title) {
    try {
      const data = await call(api.createBook, title);
      // N2（二轮·低）：书名超限被截短时明确说明（限长唯一源在主进程 core/limits.js，
      // 渲染层不自己算长度，只消费 titleTruncated）。
      toast(
        data.titleTruncated
          ? `已创建：${data.meta.title}（书名太长，已自动截短）`
          : `已创建：${data.meta.title}`
      );
      await refreshShelf();
      await openBookByPath(data.path);
    } catch (err) {
      toast(`新建失败：${err.message}`, 'error');
    }
  }

  // 事件绑定（与搬前 bindEvents() 里的书籍信息块逐行一致；由渲染层在原位置调用一次）
  function setupBookinfoUi() {
    $('bookinfo-backdrop').addEventListener('keydown', (event) => {
      // 1.7.1 P1（审计 V73）/ WP-04（V112）：组字中的 Enter 是输入法上屏，不是「保存」——
      // 不加这一判，中文作者打书名 / 作者时按 Enter 会把半截表单存下去并关掉弹层。
      // 判据统一走 ime-guard.js（isComposing || keyCode 229）。
      // RSHE-B-01（第五轮审计）：只在「正在输入的文本框」里接管 Enter，并排除带修饰键的组合。
      // 旧条件只排除了 brief 文本域：焦点停在「取消」按钮上按 Enter 时，preventDefault 会抑制
      // 按钮自身的激活行为，转而执行保存——作者本想放弃改动，结果把表单写进书目并关了弹层。
      const target = event.target;
      const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
      const isTextField = tag === 'INPUT' || tag === 'TEXTAREA';
      if (
        event.key === 'Enter' &&
        !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey &&
        !imeGuard.isImeComposing(event) &&
        isTextField &&
        target.id !== 'bookinfo-brief'
      ) {
        event.preventDefault();
        void saveBookInfoDialog();
      }
    });
    $('btn-bookinfo-cancel').addEventListener('click', closeBookInfoDialog);
    $('btn-bookinfo-save').addEventListener('click', () => void saveBookInfoDialog());
    $('shelf-group-filter').addEventListener('change', (event) => {
      state.shelfGroup = String(event.target.value || '');
      renderShelf();
    });
    // 1.6.0 F5：标签筛选与上面这条同一口径（只改内存里的筛选状态，再重渲染书架）。
    $('shelf-tag-filter').addEventListener('change', (event) => {
      state.shelfTag = String(event.target.value || '');
      renderShelf();
    });
    $('btn-shelf-group-manage').addEventListener('click', () => {
      openGroupManageDialog();
    });
    $('btn-group-manage-close').addEventListener('click', closeGroupManageDialog);
    // 2026-11-25 作者要求：新建作品 / 新建分组固定放在书架顶部工具条（网格里的新书卡片已移除）。
    $('btn-new-book').addEventListener('click', onNewBookClick);
    $('btn-new-group').addEventListener('click', () => void createShelfGroup());
  }


    return {
      openBookInfoDialog,
      closeBookInfoDialog,
      readBookInfoForm,
      saveBookInfoDialog,
      // 1.6.0 F5：分组管理（改名 / 合并）、单本「移到分组…」
      openGroupManageDialog,
      closeGroupManageDialog,
      renameShelfGroup,
      mergeShelfGroup,
      // 2026-11-25：书架顶部「新建分组」（空分组）/ 管理分组里的「删除空分组」
      createShelfGroup,
      deleteEmptyShelfGroup,
      // 1.6.0b：书卡右键「移到分组…」的菜单内联分组列表（不再弹询问框）
      openBookGroupChooser,
      closeBookGroupChooser,
      newGroupForBook,
      moveBookToGroup,
      renderShelf,
      // RSHE-C-01：shelf:changed 的单卡 DOM 增量入口（返回 false 时调用方整表渲染）
      renderShelfCard,
      createBookWithTitle,
      onNewBookClick,
      setupBookinfoUi,
      maybeShowFirstRunTip
    };
  }

  return { create: createBookinfoUi, REQUIRED_HOST };
});
