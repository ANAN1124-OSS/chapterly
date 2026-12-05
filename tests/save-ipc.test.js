// MAIN-03（审计拆分评估）：chapter:save 下沉 ipc/save.js —— 域装配 / mutation / 保存链路行为。
//
// 旧结构：chapter:save 连同 expectedStamp / 每日快照 / 索引标脏 / 统计增量 / recentBook /
// lastSaveAt 整段留在 main.js 的 registerIpc()，保存链路只能从句 main.js 抠源码做静态断言。
//
// 这里用假 host 装配真实的 ipc/save.js：
//   ① register() 只登记 chapter:save，且显式带 MUTATION.SAVE；
//   ② REQUIRED_HOST 缺成员在装配期直接 TypeError（A8 口径）；
//   ③ 行为：prepareChapterSave 的 stamp / saveChapterText / writeBookMeta（rotateBak + expectedStamp）/
//      索引标脏 / 统计增量 / recentBook / lastSaveAt 全链路；META_CHANGED 与 META_SAVE_FAILED 的
//      抛错字段（mtimeMs / bodySaved / chars / file）与搬前一致。
//
// 说明：handler 直接 throw 给 handleBook 包装器（真实 fail() 在 Electron 主进程里）；回包形状由
// chapter-save-partial / save-preconditions 的静态闸门与 E2E 覆盖，这里钉「搬家后宿主依赖齐全」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const saveIpc = require('../ipc/save');
const { MUTATION } = require('../ipc/book-mutations');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function makeHost(overrides = {}) {
  const channels = new Map();
  const calls = {
    prepare: [],
    recheck: [],
    save: [],
    writeMeta: [],
    dirty: [],
    recent: [],
    stats: [],
    touched: [],
    order: []
  };
  const session = { id: 7 };
  const meta = {
    id: 'b1',
    title: '演练',
    chapters: [{ id: 'c1', name: '第一章', file: '001.md', chars: 4 }]
  };
  const chapter = meta.chapters[0];
  const host = {
    handleBook: (channel, fn, options) => channels.set(channel, { fn, options }),
    assertText: (text) => {
      if (typeof text !== 'string') throw Object.assign(new Error('正文必须是文本'), { code: 'BAD_TEXT' });
      return text;
    },
    flowSession: () => session,
    storage: {
      withBookLock: async (bookPath, fn) => fn(),
      prepareChapterSave: async (bookPath, chapterId, options) => {
        calls.prepare.push({ bookPath, chapterId, options });
        return { meta, chapter, metaStamp: 'stamp-1' };
      },
      loadChapterText: async () => ({ text: '旧文' }),
      takeDailySnapshot: async () => ({ taken: true, reason: 'OK', dir: 'snap', file: chapter.file, bytes: 1, cleanup: null }),
      recheckChapterSaveTarget: async (bookPath, checkedChapter, expectedMtimeMs) => {
        calls.recheck.push({ bookPath, chapter: checkedChapter, expectedMtimeMs });
        calls.order.push('recheck');
      },
      saveChapterText: async (bookPath, file, body, options) => {
        calls.save.push({ bookPath, file, body, options });
        calls.order.push('save');
        return { mtimeMs: 1234, chars: 6, bytes: 6 };
      },
      writeBookMeta: async (bookPath, written, options) => {
        calls.writeMeta.push({ bookPath, written, options });
      },
      openBookRegistry: { touch: (id) => calls.touched.push(id) }
    },
    getConfig: async () => ({
      snapshotEnabled: false,
      snapshotKeepDays: 7,
      dailyGoal: 2000,
      writeDurationEnabled: false
    }),
    chaptersLib: { countChars: (text) => text.length },
    statsLib: {
      saveCharsDelta: () => ({ delta: 2, baselineMissing: false }),
      recordSaveChars: async (store, payload) => {
        calls.stats.push(payload);
        return { ok: true, recorded: { added: 2, day: payload.day, stats: { version: 1, days: {} } } };
      },
      localDayKey: () => '2026-11-22'
    },
    errorText: { describeForUi: (err) => ({ message: String((err && err.message) || err) }) },
    logError: (...args) => {
      calls.logError = (calls.logError || []).concat([args]);
    },
    getStatsStore: () => ({ record: async () => ({}) }),
    getSearchIndexStore: () => ({ markDirty: (bookPath) => calls.dirty.push(bookPath) }),
    statsSummaryPayload: () => ({ summary: true }),
    rememberRecentBook: async (bookPath, info) => calls.recent.push({ bookPath, info }),
    ...overrides
  };
  saveIpc.register(host);
  return { channels, calls, meta, chapter, session };
}

test('MAIN-03：ipc/save.js 只注册 chapter:save，显式带 MUTATION.SAVE', () => {
  const { channels } = makeHost();
  assert.deepEqual([...channels.keys()], ['chapter:save'], '保存域只能登记 chapter:save');
  assert.deepEqual(channels.get('chapter:save').options, { mutation: MUTATION.SAVE }, 'chapter:save 必须带 MUTATION.SAVE');
});

test('MAIN-03：host 缺成员在 register() 装配期直接 TypeError（A8 口径）', () => {
  assert.throws(
    () => saveIpc.register({ handleBook() {} }),
    /ipc\/save\.registerSaveIpc 的 host 缺少/,
    '缺依赖必须炸在装配阶段'
  );
});

test('MAIN-03：保存链路（stamp / rotateBak / 索引标脏 / 统计 / recentBook / lastSaveAt）', async () => {
  const { channels, calls, meta, chapter, session } = makeHost();
  const result = await channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555);

  assert.equal(result.file, '001.md');
  assert.equal(result.chars, 6);
  assert.equal(result.mtimeMs, 1234);
  assert.equal(result.statsDelta, 2);
  assert.equal(result.statsError, null);
  assert.equal(result.charsBaselineMissing, false);
  assert.deepEqual(result.snapshot, {
    taken: false,
    reason: 'DISABLED',
    dir: null,
    file: '001.md',
    bytes: 0,
    cleanup: null
  });
  assert.deepEqual(calls.prepare[0].options, { windowId: 7, expectedMtimeMs: 555 }, 'prepareChapterSave 要带窗口与 expectedMtimeMs');
  assert.deepEqual(
    calls.recheck[0],
    { bookPath: 'D:\\书库\\书', chapter, expectedMtimeMs: 555 },
    'SAVE-01：写盘前必须用同一份章节记录 / expectedMtimeMs 再核一次窗口'
  );
  assert.deepEqual(calls.order, ['recheck', 'save'], 'SAVE-01：复核必须在 saveChapterText 之前');
  assert.deepEqual(calls.save[0], {
    bookPath: 'D:\\书库\\书',
    file: '001.md',
    body: '新正文',
    options: { ensureDir: false }
  });
  assert.deepEqual(calls.writeMeta[0].options, {
    ensureDir: false,
    rotateBak: true,
    expectedStamp: 'stamp-1'
  }, '写书目必须带 rotateBak + 读到的 metaStamp');
  assert.equal(meta.chapters[0].chars, 6, '内存书目字数同步为落盘结果');
  assert.deepEqual(calls.dirty, ['D:\\书库\\书'], '正文落盘后给搜索索引标脏');
  assert.deepEqual(calls.stats[0], { day: '2026-11-22', bookId: 'b1', delta: 2 });
  assert.deepEqual(calls.recent[0], {
    bookPath: 'D:\\书库\\书',
    info: { title: '演练', chapterId: 'c1', chapterIndex: 0, chapterName: '第一章' }
  });
  assert.deepEqual(calls.touched, [7], '打开登记要 touch 当前窗口');
  assert.ok(Number.isFinite(session.lastSaveAt) && session.lastSaveAt > 0, '保存成功要留关窗回执时间');
  assert.deepEqual(result.stats, { summary: true });
});

test('MAIN-03：META_CHANGED 抛错带 mtimeMs（正文已落盘，书目不覆盖外部版本）', async () => {
  const conflict = Object.assign(new Error('书目被外部改了'), { code: 'META_CHANGED' });
  const { channels } = makeHost({
    storage: {
      withBookLock: async (bookPath, fn) => fn(),
      prepareChapterSave: async () => ({
        meta: { id: 'b1', title: '演练', chapters: [{ id: 'c1', name: '第一章', file: '001.md', chars: 4 }] },
        chapter: { id: 'c1', name: '第一章', file: '001.md', chars: 4 },
        metaStamp: 'stamp-1'
      }),
      loadChapterText: async () => ({ text: '旧文' }),
      recheckChapterSaveTarget: async () => {},
      takeDailySnapshot: async () => ({ taken: true }),
      saveChapterText: async () => ({ mtimeMs: 1234, chars: 6, bytes: 6 }),
      writeBookMeta: async () => {
        throw conflict;
      },
      openBookRegistry: { touch: () => {} }
    }
  });
  await assert.rejects(
    () => channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555),
    (err) => {
      assert.equal(err.code, 'META_CHANGED');
      assert.equal(err.mtimeMs, 1234, 'META_CHANGED 要带正文落盘后的 mtime');
      assert.match(err.message, /正文已写入磁盘，但书目在保存途中被应用外的程序改过/);
      return true;
    }
  );
});

// A3-STORAGE-05（第三轮审计·低）：「书目被删 / 移走」与「书目被改过」以前共用 META_CHANGED，但缺失
// 场景的恢复指引不成立 —— 再按一次保存会撞 NO_BOOK（读侧根本没有书目可读），救稿弹窗还会说「重开这
// 本书就不会丢」。现在缺失单独回 META_MISSING，指引指向书架修复入口（.bak / 从目录重建）。
test('A3-STORAGE-05：书目在保存途中被删掉 → META_MISSING（指引指向修复入口，不是「再按一次」）', async () => {
  const missing = Object.assign(new Error('书目被删了'), { code: 'META_MISSING' });
  const { channels } = makeHost({
    storage: {
      withBookLock: async (bookPath, fn) => fn(),
      prepareChapterSave: async () => ({
        meta: { id: 'b1', title: '演练', chapters: [{ id: 'c1', name: '第一章', file: '001.md', chars: 4 }] },
        chapter: { id: 'c1', name: '第一章', file: '001.md', chars: 4 },
        metaStamp: 'stamp-1'
      }),
      loadChapterText: async () => ({ text: '旧文' }),
      recheckChapterSaveTarget: async () => {},
      takeDailySnapshot: async () => ({ taken: true }),
      saveChapterText: async () => ({ mtimeMs: 1234, chars: 6, bytes: 6 }),
      writeBookMeta: async () => {
        throw missing;
      },
      openBookRegistry: { touch: () => {} }
    }
  });
  await assert.rejects(
    () => channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555),
    (err) => {
      assert.equal(err.code, 'META_MISSING', '缺失与改过必须是两个码（界面 / 文案按码分支）');
      assert.equal(err.mtimeMs, 1234, '正文已落盘：要带 mtime');
      assert.match(err.message, /修复/, '指引要指向书架的修复入口');
      assert.match(err.message, /\.bak/, '要说明可以从 .bak 恢复');
      assert.equal(/再按一次保存/.test(err.message), false, '缺失场景不许再让人「再按一次保存」（会撞 NO_BOOK）');
      return true;
    }
  );
});

test('MAIN-03：META_SAVE_FAILED 部分成功带 bodySaved / chars / file / mtimeMs', async () => {
  const { channels } = makeHost({
    storage: {
      withBookLock: async (bookPath, fn) => fn(),
      prepareChapterSave: async () => ({
        meta: { id: 'b1', title: '演练', chapters: [{ id: 'c1', name: '第一章', file: '001.md', chars: 4 }] },
        chapter: { id: 'c1', name: '第一章', file: '001.md', chars: 4 },
        metaStamp: 'stamp-1'
      }),
      loadChapterText: async () => ({ text: '旧文' }),
      recheckChapterSaveTarget: async () => {},
      takeDailySnapshot: async () => ({ taken: true }),
      saveChapterText: async () => ({ mtimeMs: 1234, chars: 6, bytes: 6 }),
      writeBookMeta: async () => {
        throw Object.assign(new Error('EACCES: 书目.json 写不进去'), { code: 'EACCES' });
      },
      // A2-STORAGE-03：书目失败后的定点 chars 补写（真实存储层的尽力而为；这里同样失败也不影响回包）
      persistCharsAfterFailure: async () => {},
      openBookRegistry: { touch: () => {} }
    }
  });
  await assert.rejects(
    () => channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555),
    (err) => {
      assert.equal(err.code, 'META_SAVE_FAILED');
      assert.equal(err.bodySaved, true);
      assert.equal(err.chars, 6);
      assert.equal(err.file, '001.md');
      assert.equal(err.mtimeMs, 1234);
      return true;
    }
  );
});

// A3-STORAGE-01（第三轮审计·中）：META_SAVE_FAILED 的 chars 自愈成功后，重试保存会丢当日字数增量。
// 首次保存：正文落盘（4 → 10 字）、书目写失败，但 persistCharsAfterFailure 把新 chars 自愈写进磁盘
// 书目；若这次增量留给重试，重试时 prepareChapterSave 读到的基线已是 10，delta 恒为 0 —— 这一天
// 永久少记 6 字。修法：自愈成功就趁手里还有旧基线当场记一次；自愈没成功才留给重试（此时磁盘基线
// 还是旧的，重试按旧的算，不会双记）。
function partialSaveHost(options = {}) {
  const realStats = require('../core/stats');
  const state = {
    diskChars: options.diskChars == null ? 4 : options.diskChars,
    metaWrites: 0,
    healSucceeds: options.healSucceeds !== false,
    statsCalls: []
  };
  const { channels } = makeHost({
    storage: {
      withBookLock: async (bookPath, fn) => fn(),
      prepareChapterSave: async () => {
        const chapter = { id: 'c1', name: '第一章', file: '001.md', chars: state.diskChars };
        return {
          meta: { id: 'b1', title: '演练', chapters: [chapter] },
          chapter,
          metaStamp: 'stamp-1'
        };
      },
      loadChapterText: async () => ({ text: '旧文' }),
      recheckChapterSaveTarget: async () => {},
      takeDailySnapshot: async () => ({ taken: true }),
      saveChapterText: async () => ({ mtimeMs: 1234, chars: 10, bytes: 10 }),
      writeBookMeta: async () => {
        state.metaWrites += 1;
        if (state.metaWrites === 1) throw Object.assign(new Error('书目被占用'), { code: 'EBUSY' });
      },
      persistCharsAfterFailure: async () => {
        if (!state.healSucceeds) return false;
        state.diskChars = 10; // 自愈成功：磁盘书目里这一章的字数已是新值
        return true;
      },
      openBookRegistry: { touch: () => {} }
    },
    statsLib: {
      saveCharsDelta: realStats.saveCharsDelta,
      recordSaveChars: async (store, payload) => {
        state.statsCalls.push(payload);
        return { ok: true, recorded: { added: payload.delta, day: payload.day, stats: {} } };
      },
      localDayKey: () => '2026-11-22'
    }
  });
  return { channels, state };
}

test('A3-STORAGE-01：书目失败但 chars 自愈成功时，本次字数增量当场记账（重试不丢、不双记）', async () => {
  const { channels, state } = partialSaveHost({ healSucceeds: true });
  await assert.rejects(
    () => channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555),
    (err) => {
      assert.equal(err.code, 'META_SAVE_FAILED');
      assert.equal(err.bodySaved, true);
      return true;
    }
  );
  assert.deepEqual(
    state.statsCalls,
    [{ day: '2026-11-22', bookId: 'b1', delta: 6 }],
    'chars 已经自愈写进书目：增量必须当场记，不能留给重试（重试基线已是新值）'
  );

  // 重试：基线已是自愈后的 10 字 → delta 0，不会双记。
  const retried = await channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555);
  assert.equal(retried.statsDelta, 0, '重试的增量必须是 0（第一次已经记过）');
  assert.deepEqual(
    state.statsCalls,
    [
      { day: '2026-11-22', bookId: 'b1', delta: 6 },
      { day: '2026-11-22', bookId: 'b1', delta: 0 }
    ],
    '重试再记一次 0 是正常口径（当天总增量仍是 6）'
  );
  assert.equal(state.statsCalls.reduce((sum, call) => sum + call.delta, 0), 6, '一天只多记这一章的真实增量');
});

test('A3-STORAGE-01：chars 自愈没成功时不记账，留给重试按旧基线记（不双记）', async () => {
  const { channels, state } = partialSaveHost({ healSucceeds: false });
  await assert.rejects(
    () => channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555),
    (err) => {
      assert.equal(err.code, 'META_SAVE_FAILED');
      return true;
    }
  );
  assert.deepEqual(state.statsCalls, [], '自愈没写成功：磁盘基线还是旧的，留给重试记');
  // 重试成功：基线仍是 4 字 → 这次按旧基线记 +6。
  const retried = await channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555);
  assert.equal(retried.statsDelta, 6);
  assert.deepEqual(state.statsCalls, [{ day: '2026-11-22', bookId: 'b1', delta: 6 }]);
});

test('MAIN-03：接线闸门 —— main.js 只装配，channel:save 的注册点只在 ipc/save.js', () => {
  const main = read('main.js');
  const save = read('ipc/save.js');
  assert.match(main, /const ipcSave = require\('\.\/ipc\/save'\);/, 'main.js 要引保存域');
  assert.match(main, /ipcSave\.register\(domainHost\);/, 'registerIpc() 要装配保存域');
  assert.equal(main.includes("handleBook('chapter:save'"), false, 'chapter:save 不许回潮 main.js');
  assert.match(save, /handleBook\('chapter:save'/, 'ipc/save.js 要自己登记 chapter:save');
  assert.match(save, /require\('\.\/book-mutations'\)/, '保存域要引 mutation 常量表');
});

// A4U-04（待确认→确认）：书目在保存途中被删（META_MISSING）时正文已落盘；修复 / 从目录重建之后
// 书目没有 chars 缓存，下一次保存的基线会读成新正文 → delta=0，这次增量永久丢失。现在抛救稿指引
// 之前先把这次增量记进当日统计（失败只留痕）。
test('A4U-04：META_MISSING 抛错前先把已落盘的这次字数增量记进统计', async () => {
  const missing = Object.assign(new Error('书目被删了'), { code: 'META_MISSING' });
  const { channels, calls } = makeHost({
    storage: {
      withBookLock: async (bookPath, fn) => fn(),
      prepareChapterSave: async () => ({
        meta: { id: 'b1', title: '演练', chapters: [{ id: 'c1', name: '第一章', file: '001.md', chars: 4 }] },
        chapter: { id: 'c1', name: '第一章', file: '001.md', chars: 4 },
        metaStamp: 'stamp-1'
      }),
      loadChapterText: async () => ({ text: '旧文' }),
      recheckChapterSaveTarget: async () => {},
      takeDailySnapshot: async () => ({ taken: true }),
      saveChapterText: async () => ({ mtimeMs: 1234, chars: 6, bytes: 6 }),
      writeBookMeta: async () => {
        throw missing;
      },
      openBookRegistry: { touch: () => {} }
    }
  });
  const before = calls.stats.length;
  await assert.rejects(
    () => channels.get('chapter:save').fn('D:\\书库\\书', 'c1', '新正文', 555),
    (err) => err.code === 'META_MISSING'
  );
  assert.equal(calls.stats.length, before + 1, '正文已落盘：增量要在抛错前记入当日统计');
  assert.equal(calls.stats.at(-1).delta, 2, '记的是这次保存的真实增量');
  assert.equal(calls.stats.at(-1).day, '2026-11-22');
  assert.equal(calls.stats.at(-1).bookId, 'b1');
});
