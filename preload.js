// 渲染层唯一可用的主进程能力：白名单 IPC，不暴露 Node。
const { contextBridge, ipcRenderer } = require('electron');

// C4（WP18 / 审计中 #23）/ CTXT-A-01：传输层异常（通道没注册 / 参数序列化失败）以前把原始
// err.message 回渲染层，是「错误文案全脱敏」口径里唯一没走过的口子。这里**不再自带第二份
// 路径脱敏实现**：业务错误一律由主进程 handle() 的 fail() 走 core/error-text 脱敏后作为
// { ok:false } 返回，preload 的 catch 只兜基础设施异常（这些消息里没有作者本机路径），
// 回固定文案即可。此前 preload 手抄的那份实现与 core/error-text 已经漂移（URL 被误遮、
// 引号包裹的 POSIX 路径漏遮、长度 400 对 300），修一处漏一处只会让分叉继续扩大。
// sandbox preload 只能 require electron，无法 require core/error-text —— 删掉副本是唯一
// 能保证「全仓只有一份脱敏口径」且不需要在 preload 里同步演进的做法。
// 行为由 tests/wp18-low-batch.test.js › R13 与 tests/security-regression.test.js 钉住。
const TRANSPORT_ERROR_MESSAGE = '主进程通道不可用（IPC_ERROR）';

async function invoke(channel, ...args) {
  try {
    return await ipcRenderer.invoke(channel, ...args);
  } catch {
    // 不引用原始异常信息：路径 / 控制字符 / 超长内容从机制上不可能从这里泄漏。
    return { ok: false, code: 'IPC_ERROR', message: TRANSPORT_ERROR_MESSAGE };
  }
}

// 主进程 → 渲染层的单向通知：只注册函数类型的回调，忽略事件对象本身（和以前每个频道手写一遍等价）。
function on(channel, cb) {
  if (typeof cb !== 'function') return;
  ipcRenderer.on(channel, (_event, ...args) => cb(...args));
}

// E5（v1.8.0 WP-11 / 审计 E5）：4 个自检 API（testPickConfigPath / testPickFont / setUpdateMock /
// setClipboardWatchTestText）只在自动化启动时暴露。主进程 createWindow 按 automation 决定是否把
// core/security-policy.js 的 TEST_HOOKS_SWITCH 加进 webPreferences.additionalArguments，Electron 会把
// 它追加到渲染进程的 process.argv（sandbox 下 process.argv 仍在），这里据此决定挂不挂这 4 个键。
// 生产窗口拿不到开关 → window.api 上根本没有它们（主进程也只在 automation 分支注册对应频道）。
// 取不到 process（非 Electron 环境 / 单测沙箱）时按生产处理：绝不因为探测失败而放宽暴露面。
const TEST_HOOKS_SWITCH = '--chapterly-test-hooks';
const testHooksEnabled = (() => {
  try {
    return (
      typeof process === 'object' &&
      process !== null &&
      Array.isArray(process.argv) &&
      process.argv.includes(TEST_HOOKS_SWITCH)
    );
  } catch {
    return false;
  }
})();

const api = {
  appVersion: () => invoke('app:version'),
  appWarning: () => invoke('app:warning'),
  getRecentBook: () => invoke('app:recent-book'),
  // B1（审计 E2）：渲染层的后台失败（没被 catch 的 Promise 拒绝）交给主进程写一条诊断日志。
  // 只带 kind / code / message 三个短字符串；kind 走主进程白名单、其余字段过 core/error-text 脱敏，
  // 正文与完整本机路径都进不来（主进程侧见 handle('app:report-renderer-error')）。
  reportRendererError: (payload) => invoke('app:report-renderer-error', payload),
  // 多窗口：这个窗口的会话信息 / 在新窗口打开书 / 回书架时释放「打开中的书」登记
  // windowInfo 只被自检取用（renderer/test-hooks.js 的测试钩子 + tests/test-hooks.test.js 的快照），
  // 产品界面不读它（作者已定：留着，多窗口会话排查要用）；改名字会同时动到那份快照。
  windowInfo: () => invoke('window:info'),
  openBookInNewWindow: (bookPath) => invoke('window:open-book', bookPath),
  releaseBook: () => invoke('window:release-book'),
  listBooks: () => invoke('books:list'),
  // B2（WP18）：单本书卡片 —— 别的窗口保存 / 改名后，书架只重读这一张卡（增量刷新），
  // 不再整表 books:list 逐书扫书目。只读：不写盘、不拿书锁。
  readBookCard: (bookPath) => invoke('books:card', bookPath),
  createBook: (title) => invoke('book:create', title),
  openBook: (bookPath) => invoke('book:open', bookPath),
  verifyBook: (bookPath) => invoke('book:verify', bookPath),
  renameBook: (bookPath, title) => invoke('book:rename', bookPath, title),
  updateBookInfo: (bookPath, patch) => invoke('book:update-info', bookPath, patch),
  setChapterNumbering: (bookPath, numbering) => invoke('book:set-chapter-numbering', bookPath, numbering),
  setLastOpenChapter: (bookPath, chapterId, info) => invoke('book:set-last', bookPath, chapterId, info),

  loadChapter: (bookPath, file) => invoke('chapter:load', bookPath, file),
  statChapter: (bookPath, file) => invoke('chapter:stat', bookPath, file),
  // 审计修复 #5（V301）：第四个参数 = 载入时那一版磁盘 mtime（0 / 不传 = 不校验，仅覆盖保存用）
  saveChapter: (bookPath, chapterId, text, expectedMtimeMs) =>
    invoke('chapter:save', bookPath, chapterId, text, expectedMtimeMs),
  // 审计修复 #6（V302）：保存被阻断（书 / 章文件在应用外没了）时的救稿出口——把编辑区正文
  // 另存成用户选的 txt 或写进剪贴板；不碰书库（主进程只做保存对话框 + 原子写 / 剪贴板）。
  rescueChapterText: (text, mode, suggestedName) =>
    invoke('chapter:rescue', text, mode, suggestedName),
  formatText: (text, options) => invoke('text:format', text, options),
  // text:find 单次查找：只被 E2E 第 61 组（core/ipc-limits.js 文本上限）当自检入口用，
  // 产品界面的查找走下面的 findAll / findNext / replaceInText；别以为它是死接口就删
  // （删了 61 组就少一条「超长正文被主进程拒绝」的回归证据）。
  findInText: (text, query, options) => invoke('text:find', text, query, options),
  // 当前章全部命中（v0.8-11，提案 N11）：上一处 / 下一处 + 结果持续高亮用；只算文本、不写盘
  findAll: (text, query, options) => invoke('text:find-all', text, query, options),
  findNext: (text, query, fromIndex, options) =>
    invoke('text:find-next', text, query, fromIndex, options),
  replaceInText: (text, query, replacement, options) =>
    invoke('text:replace', text, query, replacement, options),
  // 校对（只报告、不改动）：当前章纯文本检查 / 整本逐章只读检查
  proofreadText: (text, options) => invoke('text:proofread', text, options),
  proofreadBook: (bookPath, options, override) =>
    invoke('book:proofread', bookPath, options, override),
  // 校对词表（v0.8-6）：作者自己的错别字 / 禁用词；主进程只读，渲染层只拿数量与状态
  proofreadWordsInfo: () => invoke('proofread:words-info'),
  pickProofreadWords: () => invoke('proofread:pick-words'),  // 多份校对词表（1.7.0 F3b2）：添加只能走系统对话框（渲染层给不了路径），移除只给索引
  addProofreadWordlist: (expectedCount) => invoke('proofread:wordlists-add', expectedCount),
  removeProofreadWordlist: (index, expectedCount) => invoke('proofread:wordlists-remove', index, expectedCount),
  // 敏感词预检（只报告、不改动）：词表由作者指定，主进程只读词表；渲染层拿不到词表内容
  sensitiveWordsInfo: () => invoke('sensitive:words-info'),
  pickSensitiveWords: () => invoke('sensitive:pick-words'),
  sensitiveCheckText: (text, options) => invoke('text:sensitive-check', text, options),
  sensitiveCheckBook: (bookPath, options, override) =>
    invoke('book:sensitive-check', bookPath, options, override),
  // 朗读（提案 5.3）：只切分正文，发声在渲染层用系统语音；不读盘、不写盘
  ttsChunks: (text, options) => invoke('text:tts-chunks', text, options),
  // Ctrl+G 跳章：章号 / 章名关键词的纯匹配（主进程只算不读盘）
  jumpMatch: (chapters, query, options) => invoke('jump:match', chapters, query, options),
  createChapter: (bookPath, insertIndex, name, volumeId) =>
    invoke('chapter:create', bookPath, insertIndex, name, volumeId),
  renameChapter: (bookPath, chapterId, name) => invoke('chapter:rename', bookPath, chapterId, name),
  updateChapterMeta: (bookPath, chapterId, patch) =>
    invoke('chapter:update-meta', bookPath, chapterId, patch),
  deleteChapter: (bookPath, chapterId) => invoke('chapter:delete', bookPath, chapterId),
  // 撤销删除（1.4.0 P0-2）：只传本书 _trash 下的文件名 + 原位置 + 章节元数据，绝不传绝对路径
  restoreDeletedChapter: (bookPath, payload) => invoke('chapter:restore-deleted', bookPath, payload),
  moveChapter: (bookPath, chapterId, toIndex) => invoke('chapter:move', bookPath, chapterId, toIndex),
  createVolume: (bookPath, name) => invoke('volume:create', bookPath, name),
  renameVolume: (bookPath, volumeId, name) => invoke('volume:rename', bookPath, volumeId, name),
  deleteVolume: (bookPath, volumeId) => invoke('volume:delete', bookPath, volumeId),
  moveChapterToVolume: (bookPath, chapterId, volumeId) =>
    invoke('chapter:move-to-volume', bookPath, chapterId, volumeId),
  moveVolume: (bookPath, volumeId, toIndex) => invoke('volume:move', bookPath, volumeId, toIndex),
  moveChapterTo: (bookPath, chapterId, volumeId, beforeChapterId) =>
    invoke('chapter:move-to', bookPath, chapterId, volumeId, beforeChapterId),
  searchBook: (bookPath, options) => invoke('book:search', bookPath, options),
  replaceBook: (bookPath, options) => invoke('book:replace', bookPath, options),
  listReplaceBackups: (bookPath) => invoke('book:list-replace-backups', bookPath),
  restoreReplaceBackup: (bookPath, backupName) =>
    invoke('book:restore-replace-backup', bookPath, backupName),
  // PERF-HIST-01：默认只回组摘要；展开某组时传 { only: groupId, includeFiles: true } 拉该组文件。
  listHistory: (bookPath, options) => invoke('book:list-history', bookPath, options),
  previewHistoryFile: (bookPath, groupId, fileName) =>
    invoke('book:preview-history-file', bookPath, groupId, fileName),
  restoreHistoryFile: (bookPath, groupId, fileName) =>
    invoke('book:restore-history-file', bookPath, groupId, fileName),
  restoreHistoryDir: (bookPath, groupId) =>
    invoke('book:restore-history-dir', bookPath, groupId),
  // B6（v1.8.0 WP-28）：手动清理三类备份；第三个参数 = { protectedGroupIds }（仍在 10 秒撤销窗口里的组）
  // WP4（审计 S-N1）：清理分两步 —— 先取主进程发的一次性计划令牌（主进程自己解析可清理组），
  // 再带 planToken 执行；执行只会把备份移入 Windows 回收站（可恢复）。
  planDeleteHistoryBackups: (bookPath, groupIds, options) =>
    invoke('book:plan-delete-history-backups', bookPath, groupIds, options),
  deleteHistoryBackups: (bookPath, groupIds, options) =>
    invoke('book:delete-history-backups', bookPath, groupIds, options),
  // 清空某一天的每日快照：第二个参数只传快照目录名（快照-YYYYMMDD），主进程严格校验后移入回收站
  clearSnapshotDay: (bookPath, groupId) => invoke('book:clear-snapshot-day', bookPath, groupId),
  formatPreviewBook: (bookPath, options) => invoke('book:format-preview', bookPath, options),
  formatBook: (bookPath, options) => invoke('book:format', bookPath, options),

  exportPlan: (bookPath, override, range) => invoke('book:export-plan', bookPath, override, range),
  exportBook: (bookPath, override, range) => invoke('book:export', bookPath, override, range),
  exportEpub: (bookPath, override, range) => invoke('book:export-epub', bookPath, override, range),
  exportDocx: (bookPath, override, range) => invoke('book:export-docx', bookPath, override, range),
  copyBook: (bookPath, override, indexes) => invoke('book:copy', bookPath, override, indexes),
  copyChapterPlatform: (bookPath, ref) => invoke('chapter:copy-platform', bookPath, ref),
  repairBook: (bookPath, mode) => invoke('book:repair', bookPath, mode),
  importBooks: (paths, options) => invoke('book:import', paths, options),
  deleteBook: (bookPath) => invoke('book:delete', bookPath),

  getConfig: () => invoke('config:get'),
  setConfig: (patch) => invoke('config:set', patch),
  // 1.6.0 F2：可选筛选参数 { bookId, year } —— 只影响返回里的 aggregate（汇总行 / CSV），
  // 今天字数 / 近 30 天 / 日历仍是全书架口径；不传 = 全部书全部年。
  getStats: (filter) => invoke('stats:get', filter),
  // 码字日历：只读某个月的每日字数（year/month 由渲染层传，主进程清洗），不写盘
  getStatsCalendar: (calendar) => invoke('stats:calendar', calendar),
  // 写作时长（v0.8-2）：只上报「整秒数」，主进程按配置决定记不记；不传正文/按键
  addStatsDuration: (payload) => invoke('stats:duration', payload),
  // 灵感箱（碎片速记）：书架根目录 _碎片 里的普通 txt，不写 书目.json、不碰章节
  listFragments: () => invoke('fragments:list'),
  createFragment: (text) => invoke('fragments:create', text),
  readFragment: (name) => invoke('fragments:read', name),
  // 剪贴板捕获（P0）：捕获必须显式触发；主进程读系统剪贴板 → 一条记录一次新建章节 + 写正文
  // S1（一轮·中）：读系统剪贴板要带上「面板打开」换来的一次性凭证（主进程签发、用掉即废）。
  captureClipboard: (token) => invoke('capture:clipboard', token),
  captureCommitRecord: (bookPath, payload) => invoke('capture:commit-record', bookPath, payload),
  // 2026-11-06 捕获队列：本次运行复制过的几段——列表只回元数据 + 首行预览，正文按条目显式取。
  captureQueueList: () => invoke('capture:queue-list'),
  captureQueueGet: (id) => invoke('capture:queue-get', id),
  // 「正文」插入成功后消费这一条（2026-11-08：正文与章节一样，点完就消失）
  captureQueueRemove: (id) => invoke('capture:queue-remove', id),
  captureQueueClear: () => invoke('capture:queue-clear'),
  // 打开面板前补一拍监听：不漏掉「刚复制就点捕获」的那一条（2026-11-07）
  captureFlushWatch: () => invoke('capture:flush'),
  getBookDisplay: (bookId) => invoke('book:get-display', bookId),
  setBookDisplay: (bookId, patch) => invoke('book:set-display', bookId, patch),
  resetBookDisplay: (bookId) => invoke('book:reset-display', bookId),
  // 查找书签（v0.8-11b，提案 N11b）：只存查询词与大小写到 userData/config.json。
  // 主进程按「书 + 章」原子增删，渲染层拿不到 fs，也不会整份覆盖别人的书签。
  listFindBookmarks: () => invoke('find:bookmark-list'),
  saveFindBookmark: (entry) => invoke('find:bookmark-save', entry),
  removeFindBookmark: (bookId, chapterId) => invoke('find:bookmark-remove', bookId, chapterId),
  pickFont: () => invoke('font:pick'),
  // 自定义字体（代码审计 F1）：渲染层不再传路径——主进程只读「刚在对话框里选的 / 当前书 / 全局配置」的字体
  readFont: () => invoke('font:read'),
  pickFolder: () => invoke('shell:pick-folder'),
  openBookFolder: (bookPath) => invoke('shell:open-book-folder', bookPath),
  // 诊断日志（提案 7.4）：只读目录清单 + 让主进程打开日志文件夹；渲染层仍然没有 fs 权限
  logInfo: () => invoke('logs:info'),
  openLogFolder: () => invoke('logs:open-folder'),
  // v1.8.2 WP5（N1）：可选崩溃草稿（默认关）。只写 userData；恢复 / 丢弃都走主进程，
  // 渲染层拿不到 fs，也不会把草稿写进书库。read 拿全文，list 只拿元数据。
  saveCrashDraft: (payload) => invoke('crash:draft', payload),
  crashRecovery: () => invoke('crash:recovery'),
  readCrashDraft: (draftId) => invoke('crash:read-draft', draftId),
  discardCrashDraft: (target) => invoke('crash:discard-draft', target),
  // CRASH-03：「先留着，下次再恢复」= 给这份草稿写保留标记（独立频道，与 discard 语义分开）。
  keepCrashDraft: (draftId) => invoke('crash:keep-draft', draftId),
  // 正文全文搜索（提案 7.3）：索引在 userData，渲染层只拿状态和搜索结果（拿不到正文文件）
  // searchIndexStatus 只被自检取用（renderer/test-hooks.js 的测试钩子），产品界面用
  // ensureSearchIndex / searchContent；留着是为了自检能单独问「索引现在什么状态」。
  searchIndexStatus: () => invoke('search:index-status'),
  ensureSearchIndex: (options) => invoke('search:ensure-index', options),
  searchContent: (query, options) => invoke('search:content', query, options),
  // 自动更新轻量版（提案 7.1）：只检查版本 + 打开 GitHub Release 下载页；不下载、不安装、不写配置
  checkUpdate: () => invoke('update:check'),
  openUpdateDownload: () => invoke('update:open-download'),

  onCloseRequested: (cb) => on('app:close-requested', cb),
  // 1.6.1 P-01（审查报告）：点「强制退出」后主进程先发 app:force-close、再等 500 ms 才 destroy。
  // 渲染层唯一一次收尾机会就靠这条通知（renderer 收下后 saveCurrent()，失败静默）。
  onForceClose: (cb) => on('app:force-close', cb),
  // 书架数据变了（别的窗口新建 / 删除 / 保存 / 整理）：停在书架的窗口跟着刷新
  onShelfChanged: (cb) => on('shelf:changed', cb),
  // WP6（N2）：别的窗口换了书架根目录 → 本窗口刷新成新目录的书架；开着旧根的书给一次性提示 +
  // 救稿出口（payload 只带 { reason: 'booksRoot', booksRoot }，不带旧根 / 不读盘）
  onConfigChanged: (cb) => on('config:changed', cb),
  onImportProgress: (cb) => on('import:progress', cb),
  onFormatProgress: (cb) => on('format:progress', cb),
  // A3-REPLACE-02：整本替换的逐章进度（与 format:progress 同形状：{ done, total, index, name }）
  onReplaceProgress: (cb) => on('replace:progress', cb),
  // 全局快捷键 / 界面按钮触发捕获：主进程已读好剪贴板纯文本，渲染层只负责弹确认面板
  onCaptureTriggered: (cb) => on('capture:triggered', cb),
  // b8：后台监听发现「新复制的一段文字」——只带字数（派生信息），不带正文；渲染层只弹轻提示
  onClipboardChanged: (cb) => on('clipboard:changed', cb),
  // 每次「记进队列」都发一个只带条数的轻量事件：面板开着时用它即时刷新列表（短复制没有轻提示）
  onClipboardRecorded: (cb) => on('clipboard:recorded', cb),
  // 主进程内部错误（崩溃 / 未处理的 Promise）：界面只弹一句固定提示，错误细节只在日志里
  onInternalError: (cb) => on('app:internal-error', cb),
  // 正文索引的建 / 校验进度（只用于书架搜索提示）
  onSearchProgress: (cb) => on('search:progress', cb),
  // 1.6.0 F4b：顶栏右键菜单的「命令面板」——主进程只发一条空通知，
  // 开面板 / 锁键层判定留在渲染层（与 Ctrl+K 同一个入口）。
  onCommandPalette: (cb) => on('app:command-palette', cb),
  // 五-M32（PM-3）：系统睡眠 / 唤醒（powerMonitor）——写作计时用它在睡眠前冻结、唤醒后续算，
  // 不把睡眠时段算进写作时长。只发空通知，秒表状态留在渲染层。
  onPowerSuspend: (cb) => on('power:suspend', cb),
  onPowerResume: (cb) => on('power:resume', cb),
  // R4（三审·待作者拍板）：窗口最小化（主进程 win.on('minimize')）—— 渲染层收到后停朗读，
  // 避免误触最小化后声音还在响。只发空通知，是否在朗读由朗读状态机自己判。
  onWindowMinimized: (cb) => on('app:window-minimized', cb),
  reportDirty: (dirty) => ipcRenderer.send('app:dirty', Boolean(dirty)),
  closeReady: (allowed) => ipcRenderer.send('app:close-ready', Boolean(allowed)),
  // A4-CRASH-02：等作者选择（close-asking）= 主进程停 8 秒看门狗；真正开始写盘（close-saving）=
  // 重新计时 —— 看门狗只量保存，不量人。
  closeAsking: () => ipcRenderer.send('app:close-asking'),
  closeSaving: () => ipcRenderer.send('app:close-saving')
};

// E5：4 个自检 API 只在自动化启动（process.argv 带 TEST_HOOKS_SWITCH）时挂上去。
// 频道本身仍由主进程在 `if (automation)` 分支注册；这里少挂一层，生产窗口的暴露面就小一层。
if (testHooksEnabled) {
  // 仅自检：模拟「在系统对话框里选中了书架目录 / 词表路径」。
  // 参数顺序与主进程一致：路径在前、字段名在后（静态闸门盯第一参数）。
  api.testPickConfigPath = (pickedPath, field) => invoke('config:test-pick', pickedPath, field);
  // 仅自检：模拟「在系统字体对话框里选中某个文件」。
  api.testPickFont = (fontPath) => invoke('font:test-pick', fontPath);
  // 仅自检 / 截图用：注入假网络。
  api.setUpdateMock = (mock) => invoke('update:test-mock', mock);
  // 仅自检：工作站锁屏时真实剪贴板读不到，E2E 用注入文本代替。
  api.setClipboardWatchTestText = (text) => invoke('clipboard:test-set', text);
  // P1-1（A4U-15 可测化）：让主进程崩掉本窗口的渲染进程（真实 WebContents.forcefullyCrashRenderer）。
  // 用 send 而不是 invoke：渲染进程在回执前就没了，invoke 的 Promise 只会以「frame disposed」失败。
  api.e2eCrashRenderer = () => {
    ipcRenderer.send('e2e:crash-renderer');
    return true;
  };
}

contextBridge.exposeInMainWorld('api', api);
