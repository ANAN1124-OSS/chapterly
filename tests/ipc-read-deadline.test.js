// A4-IPC-01（第四轮审计·中）：有界读盘以前只接在导出上。book:proofread / book:sensitive-check /
// book:search / book:format-preview / book:open / chapter:load / chapter:copy-platform 这些持只读
// 租约（或直接决定编辑区可用性）的读盘出口仍是裸 await —— 书库在映射网络盘 / 休眠 USB 上挂起时，
// finally 不执行、租约常驻，同书删除永远 READ_LEASE_BUSY，编辑区永久只读，只能重启。
//
// 本文件把每个域模块装上最小宿主，用「永不 resolve 的读盘」模拟真实挂起，钉三件事：
//   1. 读盘挂起时 IPC 在有界时间内回可判别错误码（不是永远转圈）；
//   2. 只读租约已经释放（isBookReadLeased=false 的等价断言）；
//   3. 小截止值由 host 注入（生产默认 30 秒 / 整本 120 秒，不靠测试改代码）。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');

const bookIpc = require('../ipc/book');
const bookDataIpc = require('../ipc/book-data');
const proofreadIpc = require('../ipc/proofread');
const storage = require('../core/storage');
const ipcLimits = require('../core/ipc-limits');
const proofreadLib = require('../core/proofread');
const sensitiveLib = require('../core/sensitive');
const glossaryLib = require('../core/glossary');
const exporter = require('../core/exporter');
const common = require('../core/common');
const openBooksLib = require('../core/open-books');
const repair = require('../core/repair');
const importer = require('../core/importer');
const ipcPaths = require('../core/ipc-paths');
const ipcRestoreToken = require('../core/ipc-restore-token');
const errorText = require('../core/error-text');
const pathUtils = require('../core/path-utils');

const BOOK = path.join('C:\\', '书库 有空格', '挂起测试书');
const META = {
  title: '挂起测试书',
  chapters: [
    { id: 'ch_001', name: '第一章', file: '001-第一章.txt', chars: 4 },
    { id: 'ch_002', name: '第二章', file: '002-第二章.txt', chars: 4 }
  ]
};
const HANG = () => new Promise(() => {});

// 永不 resolve 的读：同时登记「当前有几个租约在手」，用来断言 finally 真的执行了。
function leaseTracker() {
  const state = { leased: 0 };
  state.beginReadLease = () => {
    state.leased += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.leased -= 1;
    };
  };
  return state;
}

function assemble(register, host) {
  const channels = new Map();
  const base = {
    handle: (name, fn) => channels.set(name, fn),
    handleBook: (name, fn) => channels.set(name, fn)
  };
  register({ ...base, ...host });
  return channels;
}

// 读盘挂起时必须有界失败：超过 8 秒还没回来 = 这次修复没生效（红）。
async function expectTimedOut(promise, code) {
  const started = Date.now();
  const outcome = await Promise.race([
    promise.then(
      (value) => ({ value }),
      (err) => ({ err })
    ),
    new Promise((resolve) => setTimeout(() => resolve({ hung: true }), 8000))
  ]);
  const elapsed = Date.now() - started;
  assert.equal(outcome.hung, undefined, `读盘挂起时 ${code} 必须有界返回，实际 8 秒仍在转圈`);
  assert.ok(outcome.err, `读盘挂起时要回错误，实际回了 ${JSON.stringify(outcome.value)}`);
  assert.equal(outcome.err.code, code, `超时要回可判别错误码 ${code}，实际 ${outcome.err.code}`);
  assert.ok(elapsed < 5000, `截止值（测试注入 30ms）到点就要返回，实际等了 ${elapsed}ms`);
  return outcome.err;
}

test('A4-IPC-01：chapter:load 读盘挂起时 30ms 截止回 CHAPTER_READ_TIMEOUT，编辑区不会永久只读', async () => {
  const leases = leaseTracker();
  const channels = assemble(bookIpc.register, {
    storage: {
      ...storage,
      StorageError: storage.StorageError,
      loadChapterText: HANG,
      beginReadLease: leases.beginReadLease,
      findOpenBookWindow: () => null,
      withBookLock: (_bookPath, task) => task(),
      registerOpenBook: () => ({ ok: true }),
      backfillBookStatsInBackground: () => {}
    },
    repair,
    importer,
    openBooksLib,
    ipcLimits,
    ipcPaths,
    ipcRestoreToken,
    restoreTokens: ipcRestoreToken.createStore(),
    errorText,
    pathUtils,
    fs,
    path,
    shell: { openPath: async () => '', trashItem: async () => {} },
    getConfig: async () => ({ booksRoot: path.join('C:\\', '书库') }),
    getConfigStore: () => ({ set: async () => ({}) }),
    applyConfig: () => {},
    flowSession: () => null,
    sessionById: () => null,
    focusSession: () => {},
    flushLastOpenBeforeRead: async () => {},
    lastOpenWrites: { schedule: () => {}, flushAll: async () => {} },
    bookKeyOf: (p) => String(p).toLowerCase(),
    rememberRecentBook: async () => {},
    notifyShelfChanged: () => {},
    sendToFlow: () => {},
    logError: () => {},
    getSearchIndexStore: () => ({ markDirty: () => {} }),
    showOpenDialog: async () => ({ canceled: true }),
    automation: false,
    isE2E: false,
    // A4-IPC-01：单测注入小截止值（生产默认 30 秒）
    readDeadlineMs: 30
  });

  const err = await expectTimedOut(channels.get('chapter:load')(BOOK, '001-第一章.txt'), 'CHAPTER_READ_TIMEOUT');
  assert.match(err.message, /超时/, '错误文案要讲清「读盘超时、请检查目录」');
  assert.equal(leases.leased, 0, 'chapter:load 失败后租约必须已经释放（否则同书删除永远 READ_LEASE_BUSY）');
});

test('A4-IPC-01：book:open 读盘挂起时有界失败并释放只读租约', async () => {
  const leases = leaseTracker();
  const channels = assemble(bookIpc.register, {
    storage: {
      ...storage,
      StorageError: storage.StorageError,
      openBook: HANG,
      beginReadLease: leases.beginReadLease,
      findOpenBookWindow: () => null,
      withBookLock: (_bookPath, task) => task(),
      registerOpenBook: () => ({ ok: true }),
      backfillBookStatsInBackground: () => {}
    },
    repair,
    importer,
    openBooksLib,
    ipcLimits,
    ipcPaths,
    ipcRestoreToken,
    restoreTokens: ipcRestoreToken.createStore(),
    errorText,
    pathUtils,
    fs,
    path,
    shell: { openPath: async () => '', trashItem: async () => {} },
    getConfig: async () => ({ booksRoot: path.join('C:\\', '书库') }),
    getConfigStore: () => ({ set: async () => ({}) }),
    applyConfig: () => {},
    flowSession: () => null,
    sessionById: () => null,
    focusSession: () => {},
    flushLastOpenBeforeRead: async () => {},
    lastOpenWrites: { schedule: () => {}, flushAll: async () => {} },
    bookKeyOf: (p) => String(p).toLowerCase(),
    rememberRecentBook: async () => {},
    notifyShelfChanged: () => {},
    sendToFlow: () => {},
    logError: () => {},
    getSearchIndexStore: () => ({ markDirty: () => {} }),
    showOpenDialog: async () => ({ canceled: true }),
    automation: false,
    isE2E: false,
    readDeadlineMs: 30
  });

  await expectTimedOut(channels.get('book:open')(BOOK), 'BOOK_READ_TIMEOUT');
  assert.equal(leases.leased, 0, 'book:open 超时后租约必须已经释放');
});

test('A4-IPC-01：book:search / book:format-preview 整本读挂起时有界失败并释放租约', async () => {
  const leases = leaseTracker();
  const base = {
    storage: {
      StorageError: storage.StorageError,
      readBookMeta: async () => META,
      searchBook: HANG,
      previewFormatBook: HANG,
      beginReadLease: leases.beginReadLease
    },
    ipcLimits,
    fs,
    path,
    shell: { openPath: async () => '', trashItem: async () => {} },
    errorText,
    sendToFlow: () => {},
    getSearchIndexStore: () => ({ markDirty: () => {} }),
    logError: () => {},
    // A4-IPC-01：整本读放大截止值（生产默认 120 秒，测试 30ms）
    bookReadDeadlineMs: 30
  };
  const channels = assemble(bookDataIpc.register, base);

  await expectTimedOut(channels.get('book:search')(BOOK, { query: '测试' }), 'BOOK_READ_TIMEOUT');
  await expectTimedOut(channels.get('book:format-preview')(BOOK, {}), 'BOOK_READ_TIMEOUT');
  assert.equal(leases.leased, 0, '整本查找 / 排版预览超时后租约必须已经释放');
});

test('A4-IPC-01：book:proofread / book:sensitive-check 逐章读挂起时有界失败并释放租约', async () => {
  const leases = leaseTracker();
  const channels = assemble(proofreadIpc.register, {
    storage: {
      StorageError: storage.StorageError,
      readBookMeta: async () => META,
      loadChapterText: HANG,
      exists: async () => true,
      beginReadLease: leases.beginReadLease
    },
    exporter,
    proofreadLib,
    glossaryLib,
    // 敏感词词表要「已配置」才会走到逐章读；这里只替换读词表这一步，逐章读仍是挂起桩。
    sensitiveLib: {
      ...sensitiveLib,
      readWordListFile: async () => ({ ok: true, configured: true, words: [], name: '测试词表' }),
      publicWordListInfo: () => ({ ok: true, configured: true, name: '测试词表', count: 0 })
    },
    ipcLimits,
    assertText: () => {},
    mapLimit: common.mapLimit,
    CHAPTER_READ_CONCURRENCY: 2,
    CHAPTER_BATCH_SIZE: 2,
    WORDLIST_MAX: 20,
    path,
    fs,
    getConfig: async () => ({ proofreadWordlists: [], sensitiveWordsPath: '' }),
    getConfigStore: () => ({ addProofreadWordlist: async () => ({ ok: false }), set: async (next) => next }),
    applyConfig: () => {},
    showOpenDialog: async () => ({ canceled: true }),
    rememberPickedConfigPath: async () => {},
    // A4-IPC-01：逐章读的截止值（生产默认 30 秒，测试 30ms）
    readDeadlineMs: 30
  });

  await expectTimedOut(channels.get('book:proofread')(BOOK, {}, null), 'CHAPTER_READ_TIMEOUT');
  await expectTimedOut(channels.get('book:sensitive-check')(BOOK, {}, null), 'CHAPTER_READ_TIMEOUT');
  assert.equal(leases.leased, 0, '整本校对 / 敏感词预检超时后租约必须已经释放');
});
