/* 换书架根目录后的跨窗口提示（WP6 / 审计 N2，中 #7）。
 *
 * 为什么单独一个模块：换根通知要同时碰「本窗口配置刷新 / 书架刷新 / 找孤岛书 / 弹一次性提示 /
 * 复用救稿出口 / 回书架」，塞回 6400 行的 renderer.js 既撑不下行预算，也没法用假 host 在 Node 里
 * 逐条钉住「点哪个按钮会发生什么」。纯判定（路径包含 / 是否孤岛 / 一次性去重）与提示编排都在这里。
 *
 * 场景：多窗口 A 在设置里换了书架根目录 → main.js 的 config:set 广播 config:changed。
 * 渲染层用当前生效的 booksRoot 判「这本书还在不在书架里」：
 *   · 停在书架：刷新成新目录的书架（最近书 / 字数跟着刷新，收编 O6 簇）；
 *   · 开着旧根的书（孤岛）：一次性提示「留在这里 / 复制正文 / 另存这一章为 txt… / 回书架」；
 *     之后真的去保存时主进程的 assertBookPath 会回 BAD_PATH —— save-rescue-ui 的 RESCUE_CODES
 *     已含 BAD_PATH，同一组救稿出口兜底；
 *   · 书在新根下：只 toast 一句「保存照常」，不打断作者。
 *
 * 契约：createConfigChangeUi(host)，host 成员见 REQUIRED_HOST；缺一个在装配时直接 TypeError。
 *   - 只读 state：不写 state 的任何字段（dirty / 当前书身份都由作者在对话框里的选择驱动既有入口）。
 *   - 不直接碰 IPC：救稿走 save-rescue-ui 的 rescueCopy，回书架走既有 backToShelf。
 * 浏览器里挂成全局 CWConfigChangeUi（index.html 排在 renderer.js 之前），Node 里可以直接 require。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/assert-host').assertHost);
  } else if (root) {
    root.CWConfigChangeUi = factory(root.CWAssertHost && root.CWAssertHost.assertHost);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (assertHost) {
  'use strict';

  const REQUIRED_HOST = ['state', 'openModal', 'toast', 'rescueCopy', 'goBackToShelf', 'refreshShelf', 'refreshConfig'];

  const NOTICE_TITLE = '书架目录已更换';
  // 五-M17（SS-08）：模态答复时这本书已经不孤岛（根被换回 / 作者切到新根下的书）→ 提示作废、
  // 不执行任何动作。调用方可用它区分「没动作」与「留在原地」。
  const STALE_ACTION = 'stale';

  // 路径归一化只用于「在不在这个根下」的判定：trim、正反斜杠统一、小写、去掉 /. 段与末尾分隔符。
  // 与 main.js 的 booksRootChanged / core/ipc-paths 的大小写口径一致（Windows 不敏感）；不 realpath
  // （符号链接 / 目录联接仍是 README 记录的已知限制）。
  function normalizeRootPath(value) {
    if (typeof value !== 'string') return '';
    let text = value.trim().replace(/\\/g, '/').toLowerCase();
    text = text.replace(/\/\.(?=\/|$)/g, '');
    text = text.replace(/\/{2,}/g, '/');
    text = text.replace(/\/+$/, '');
    return text;
  }

  // 书路径是否在当前（新）书架根下。相对路径、含 .. 段、空值一律算「不在根下」——
  // 宁可多提示一次，也不要让孤岛书静默留在旧根里继续失败。
  function isInsideRoot(bookPath, booksRoot) {
    if (typeof bookPath !== 'string' || typeof booksRoot !== 'string') return false;
    const root = normalizeRootPath(booksRoot);
    const book = normalizeRootPath(bookPath);
    if (!root || !book) return false;
    if (book.split('/').includes('..')) return false;
    if (book === root) return true;
    return book.startsWith(`${root}/`);
  }

  // 「孤岛」= 非书架视图 + 当前有书 + 这本书不在新根下。阅读模式也算（编辑区仍占着旧根正文）。
  function strandedBook(state, booksRoot) {
    if (!state || typeof state !== 'object') return false;
    if (state.view === 'shelf') return false;
    const bookPath = typeof state.bookPath === 'string' ? state.bookPath : '';
    if (!bookPath.trim()) return false;
    return !isInsideRoot(bookPath, booksRoot);
  }

  // 「当前生效根」：渲染层的 state.config 由 refreshConfig（收到换根广播时）刷新成 main 的最新配置；
  // 取不到就回空串，调用方再用 payload 里的根兜底。五-M17（SS-08）：换根提示的生命周期里根可能
  // 又变了（换回 / 再换），判定与执行动作之前都要按这个「当前根」复核，不能只看收到 payload 那一拍。
  function currentRoot(state) {
    const cfg = state && typeof state === 'object' ? state.config : null;
    const root = cfg && typeof cfg.booksRoot === 'string' ? cfg.booksRoot : '';
    return root;
  }

  // A4-SETTINGS-01：换根广播按 except 跳过发起窗口（E4），发起窗口改由设置保存链自查；
  // 两种情况共用同一份提示与出口，只有「是谁改的」这一句不同。
  function messageFor(booksRoot, bySelf = false) {
    const who = bySelf ? '本窗口把书架目录改成了' : '另一个窗口把书架目录改成了';
    return `${who}「${booksRoot}」。\n\n这本书还在旧目录里，应用不会再往旧目录保存（现在保存会被阻止）。\n` +
      '正文还在编辑区里（未保存）：先另存成本地 txt 或复制正文，再回书架；要接着写这本书，把书文件夹移到新的书架目录后重新打开即可。';
  }

  function createConfigChangeUi(host) {
    // 缺成员当场 TypeError（与其它渲染层模块同一套共享实现 / 文案）。
    assertHost('createConfigChangeUi', host, REQUIRED_HOST);
    const { state, openModal, toast, rescueCopy, goBackToShelf, refreshShelf, refreshConfig } = host;

    // 「一次性」按根去重：同一个根（含大小写 / 斜杠 / 末尾分隔符的不同写法）只处理一次；
    // 真的又换了一个根才重新提示。放在闭包里 = 每个窗口各自一份，不写 state（不新增界面状态）。
    let noticedRoot = '';

    // 五-M17（SS-08）：按「当前生效根」复核这本书还是不是孤岛。没有配置快照（老 host / 首启竞态）
    // 时退回提示里的那个根——宁可多提示一次，也不要让孤岛书静默继续失败。
    function stillStranded(booksRoot) {
      return strandedBook(state, currentRoot(state) || booksRoot);
    }

    async function noticeStranded(booksRoot, options = {}) {
      const bySelf = Boolean(options && options.bySelf);
      const res = await openModal({
        title: NOTICE_TITLE,
        message: messageFor(booksRoot, bySelf),
        buttons: [
          { label: '留在这里', value: 'stay' },
          { label: '复制正文', value: 'copy' },
          { label: '回书架', value: 'shelf' },
          // 主操作固定最右（.modal-buttons 右对齐 + 数组顺序，见 renderer.js promptText / askUnsaved）。
          { label: '另存这一章为 txt…', value: 'save', kind: 'primary' }
        ],
        cancelValue: 'stay'
      });
      const action = (res && res.action) || 'stay';
      // 五-M17（SS-08）：模态可能排队等了一会儿。执行动作前按当前生效根 / 当前书复核一次：
      // 期间根被换回、或作者切到了新根下的另一本书，就撤销过期警告、不执行救稿 / 回书架——
      // 否则「复制正文」复制的是另一本书的正文，「回书架」也与换根无关（旧文案还会误导成保存被阻止）。
      if (!stillStranded(booksRoot)) {
        toast('这本书现在能正常保存：刚才的换根提示已作废');
        return STALE_ACTION;
      }
      if (action === 'copy' || action === 'save') {
        // 救稿复用 save-rescue-ui 的同一份实现（正文取编辑区现值、写盘走 chapter:rescue）；
        // 失败要说清（不能把「没另存成功」装成成功）。
        try {
          await rescueCopy(action);
        } catch (err) {
          toast(`救稿出口失败：${(err && err.message) || String(err)}`, 'error');
        }
        return action;
      }
      if (action === 'shelf') {
        // 回书架交给既有 backToShelf：有未保存修改时它自己会先问（保存失败也会走同一条救稿出口）。
        try {
          await goBackToShelf();
        } catch (err) {
          toast(`返回书架失败：${(err && err.message) || String(err)}`, 'error');
        }
        return action;
      }
      toast('这本书还在旧书架目录里：现在保存会被阻止，先另存正文再回书架', 'warn');
      return 'stay';
    }

    async function handleConfigChanged(payload) {
      const box = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
      const reason = box ? box.reason : '';
      const booksRoot = box && typeof box.booksRoot === 'string' ? box.booksRoot.trim() : '';
      if (reason !== 'booksRoot' || !booksRoot) return { handled: false, reason: 'ignored' };
      const rootKey = normalizeRootPath(booksRoot);
      if (!rootKey) return { handled: false, reason: 'ignored' };
      if (rootKey === noticedRoot) return { handled: false, reason: 'duplicate' };
      noticedRoot = rootKey;

      // 先把本窗口的全局配置换成新值（设置面板 / 显示回填要用）；取不到也要把「书在哪」的提示给出去。
      try {
        await refreshConfig();
      } catch {
        /* 提示才是保命路径：配置刷新失败不阻断 */
      }

      if (state.view === 'shelf') {
        try {
          await refreshShelf();
          toast('书架目录已更换，已切到新目录的书架');
        } catch (err) {
          toast(`书架目录已更换，但刷新书架失败：${(err && err.message) || String(err)}`, 'error');
        }
        return { handled: true, prompted: false, view: 'shelf' };
      }

      // 五-M17（SS-08）：判「孤岛」要用当前生效根（refreshConfig 刚刷新过），不是收到的那条 payload
      // 里的根——广播可能乱序 / 延迟到达，那时按旧根判定会弹出过期的保命提示。
      const effectiveRoot = currentRoot(state) || booksRoot;
      if (!strandedBook(state, effectiveRoot)) {
        // 书还在新根下（或当前没有书）：保存照常，只轻提示一次。
        toast('书架目录已更换；这本书仍在新目录下，保存照常');
        return { handled: true, prompted: false, view: state.view };
      }

      const action = await noticeStranded(effectiveRoot);
      return { handled: true, prompted: true, action };
    }

    // A4-SETTINGS-01（第四轮审计·中）：本窗口在设置里换书架目录（广播按 except 跳过发起窗口）后，
    // 由设置保存链把「旧根 → 新根」交到这里自查 —— 判据 / 提示 / 救稿出口与别的窗口那条通知同源，
    // 只是措辞换成「本窗口」。否则写作页里换根后当前书静默变成孤岛，下一次 Ctrl+S 才 BAD_PATH。
    async function handleOwnBooksRootChange(info) {
      const box = info && typeof info === 'object' && !Array.isArray(info) ? info : {};
      const booksRoot = typeof box.booksRoot === 'string' ? box.booksRoot.trim() : '';
      const previousRoot = typeof box.previousRoot === 'string' ? box.previousRoot.trim() : '';
      if (!booksRoot || !previousRoot) return { handled: false, reason: 'ignored' };
      const rootKey = normalizeRootPath(booksRoot);
      if (!rootKey || rootKey === normalizeRootPath(previousRoot)) return { handled: false, reason: 'unchanged' };
      // 与别的窗口那条通知共用同一份「一次性」去重：同一次换根只处理一次。
      if (rootKey === noticedRoot) return { handled: false, reason: 'duplicate' };
      noticedRoot = rootKey;
      if (state.view === 'shelf') {
        try {
          await refreshShelf();
        } catch {
          /* 书架刷新失败不影响「设置已保存」的结论；下一次进书架会重读 */
        }
        return { handled: true, prompted: false };
      }
      const effectiveRoot = currentRoot(state) || booksRoot;
      if (!strandedBook(state, effectiveRoot)) {
        toast('书架目录已更换；这本书仍在新目录下，保存照常');
        return { handled: true, prompted: false };
      }
      const action = await noticeStranded(effectiveRoot, { bySelf: true });
      return { handled: true, prompted: true, action };
    }

    return { handleConfigChanged, handleOwnBooksRootChange };
  }

  return {
    create: createConfigChangeUi,
    REQUIRED_HOST,
    NOTICE_TITLE,
    STALE_ACTION,
    normalizeRootPath,
    isInsideRoot,
    strandedBook,
    currentRoot
  };
});