// WP5（N1 / 中 #6）：可选崩溃草稿仓库（core/crash-draft.js）的行为锚点。
//
// 产品红线（作者拍板项 1=B）：
//   - 默认关：默认配置下一个字节都不写（不建目录 / 不写标记 / 不写草稿）；
//   - 打开后只写 userData（%APPDATA%\chapter-writer\crash-drafts\），绝不写书库 / 书目 / 章节 txt；
//   - 只用于崩溃恢复，不是自动保存；干净退出清标记与草稿；
//   - 任何 IO 失败（ENOSPC / EPERM / 占用）都只能回错误码，绝不抛、绝不影响正文保存。
//
// 本文件用真临时目录（测试隔离）+ 可注入 fs 做失败注入；require 的模块在红阶段尚不存在。
const test = require('node:test');
const assert = require('node:assert/strict');
const fsSync = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const draftLib = require('../core/crash-draft');
const tmpCleanup = require('./tmp-cleanup');

const BOOK = path.join('C:\\', '书库 有空格', '测试 书');
const roots = [];

async function newRoot() {
  const dir = await tmpCleanup.mkTmp('cw-crash-draft-');
  roots.push(dir);
  return dir;
}

test.after(async () => {
  for (const dir of roots) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function fileErr(code) {
  return Object.assign(new Error(`模拟 ${code}`), { code });
}

// 只包一层会被仓库调到的 fs 方法；失败注入只罩「写临时文件 / rename / mkdir / readFile / unlink」。
// writeFile 的失败只作用于临时文件（和真实 ENOSPC 一样，正式文件的旧版本不会被写坏）。
function failingFs(fail = {}) {
  return {
    mkdir: (...args) => (fail.mkdir ? Promise.reject(fileErr(fail.mkdir)) : fsp.mkdir(...args)),
    writeFile: (file, ...rest) =>
      fail.writeFile && String(file).includes('.tmp-')
        ? Promise.reject(fileErr(fail.writeFile))
        : fsp.writeFile(file, ...rest),
    rename: (...args) => (fail.rename ? Promise.reject(fileErr(fail.rename)) : fsp.rename(...args)),
    readdir: (...args) => fsp.readdir(...args),
    readFile: (...args) => (fail.readFile ? Promise.reject(fileErr(fail.readFile)) : fsp.readFile(...args)),
    stat: (...args) => fsp.stat(...args),
    unlink: (file) => (fail.unlink ? Promise.reject(fileErr(fail.unlink)) : fsp.unlink(file))
  };
}

function storeAt(root, options = {}) {
  return draftLib.createCrashDraftStore(root, options);
}

function draft(overrides = {}) {
  return {
    bookPath: BOOK,
    bookTitle: '测试书',
    chapterId: 'ch_001',
    chapterTitle: '第一章',
    chapterIndex: 0,
    text: '草稿正文',
    ...overrides
  };
}

test('R1 默认关不写盘：建仓库本身不落任何文件；main 只在 crashDraftEnabled === true 时 beginSession', async () => {
  const root = await newRoot();
  const store = storeAt(root);
  assert.equal(store.dir, path.join(path.resolve(root), draftLib.DRAFT_DIR_NAME));
  assert.equal(fsSync.existsSync(store.dir), false, '只 create 不 begin / 不 write 时不能建目录');

  // 静态闸门（政策类）：默认关闭这一事实的接线在 main.js / core/config.js 两处。
  const main = fsSync.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = main.indexOf('async function syncCrashDraftSession');
  assert.ok(start > 0, 'main.js 必须有 syncCrashDraftSession()');
  const block = main.slice(start, main.indexOf('\n}\n', start));
  assert.match(block, /crashDraftEnabled === true/, '只有真正的 true 才开会话（默认关 = 不写盘）');
  assert.match(block, /beginSession\(\)/, '打开时调 beginSession()');
  assert.match(block, /endSession\(\)/, '关闭 / 退出时调 endSession()');
  assert.match(block, /if \(enabled && !crashSessionStarted\)/, '已开始的会话不重复 begin');

  const config = fsSync.readFileSync(path.join(__dirname, '..', 'core', 'config.js'), 'utf8');
  assert.match(config, /crashDraftEnabled: false/, 'DEFAULTS 必须登记 crashDraftEnabled: false');
  assert.match(config, /cfg\.crashDraftEnabled = cfg\.crashDraftEnabled === true/, '清洗只认真正的 true');
});

test('R2 异常退出标记：别的 pid 留下的标记 = 上次异常退出；干净退出清标记、只清本进程草稿', async () => {
  const root = await newRoot();
  const first = storeAt(root, {
    pid: 11111,
    ownerToken: 'token-first',
    now: () => new Date('2026-11-17T21:00:00.000Z')
  });
  const began = await first.beginSession();
  assert.equal(began.ok, true);
  assert.equal(began.abnormal, false, '没有旧标记 = 上次干净退出');
  assert.deepEqual(began.drafts, []);
  const markerPath = path.join(first.dir, draftLib.SESSION_FILE_NAME);
  assert.ok(fsSync.existsSync(markerPath), '启动时要写本进程标记');
  const marker = JSON.parse(await fsp.readFile(markerPath, 'utf8'));
  assert.equal(marker.pid, 11111);
  assert.equal(marker.version, 1);
  assert.equal(typeof marker.startedAt, 'string');

  await first.writeDraft(draft({ at: '2026-11-17T21:01:00.000Z' }), { ownerToken: 'token-first' });
  assert.equal((await first.listDrafts()).length, 1);

  const second = storeAt(root, {
    pid: 22222,
    ownerToken: 'token-second',
    now: () => new Date('2026-11-17T21:02:00.000Z')
  });
  const next = await second.beginSession();
  assert.equal(next.ok, true);
  assert.equal(next.abnormal, true, '另一个 pid 留下的标记 = 上次异常退出');
  assert.equal(next.previous && next.previous.pid, 11111);
  assert.equal(next.drafts.length, 1, '异常退出时把上次草稿一起交回');

  // CRASH-02（方案 a）：上次运行留下的草稿不是本进程写的 → 干净退出保留（作者可能选了「先留着」）。
  const closed = await second.endSession();
  assert.equal(closed.ok, true);
  assert.equal(closed.cleared, 0, '别的进程 ownerToken 的草稿不许在干净退出时删');
  assert.equal(fsSync.existsSync(markerPath), false, '干净退出删标记');
  const kept = await second.listDrafts();
  assert.equal(kept.length, 1, '上次运行的草稿跨退出保留');
  assert.equal(kept[0].ownerToken, 'token-first');

  const third = storeAt(root, {
    pid: 33333,
    ownerToken: 'token-third',
    now: () => new Date('2026-11-17T21:03:00.000Z')
  });
  const after = await third.beginSession();
  assert.equal(after.abnormal, false, '干净退出后下次启动不报异常');
  assert.equal(after.drafts.length, 1, '上次留下、作者选「先留着」的草稿下次启动仍在列表里');
  await third.endSession();
});

// CRASH-02（方案 a）：endSession 只清「本进程 ownerToken 写的草稿」，仍删标记。
test('CRASH-02：干净退出只清本进程草稿，上次运行的草稿保留且仍可读', async () => {
  const root = await newRoot();
  const previous = storeAt(root, { pid: 1001, ownerToken: 'token-old' });
  const oldDraft = await previous.writeDraft(
    draft({ chapterId: 'ch_old', at: new Date().toISOString(), text: '上次运行、作者选先留着' }),
    { ownerToken: 'token-old' }
  );
  assert.equal(oldDraft.ok, true);

  const current = storeAt(root, { pid: 2002, ownerToken: 'token-new' });
  const newDraft = await current.writeDraft(
    draft({ chapterId: 'ch_new', at: new Date().toISOString(), text: '本进程写的' }),
    { ownerToken: 'token-new' }
  );
  assert.equal(newDraft.ok, true);

  const closed = await current.endSession();
  assert.equal(closed.ok, true);
  assert.equal(closed.cleared, 1, '只清本进程那一份');
  assert.equal(fsSync.existsSync(path.join(current.dir, draftLib.SESSION_FILE_NAME)), false, '标记仍要删');
  const left = await current.listDrafts();
  assert.equal(left.length, 1, '上次运行的草稿保留');
  assert.equal(left[0].draftId, oldDraft.draftId);
  const read = await current.readDraft(oldDraft.draftId);
  assert.equal(read.ok, true, '保留下来的草稿仍可读');
  assert.equal(read.draft.text, '上次运行、作者选先留着');
});

// CRASH-03（中）：作者在恢复提示里选「先留着，下次再恢复」= 明确要求这份草稿跨干净退出保留。
// 以前 endSession 只按 ownerToken 过滤：本次运行（渲染进程崩溃重载后）写进草稿位的那份带的正是
// 本进程令牌，干净退出时照样删掉 —— 作者选了「先留着」，退出即丢，那段未保存正文只剩编辑区
// （重载后已是空白），唯一的磁盘兜底没了。
test('CRASH-03：「先留着」的草稿带保留标记，干净退出不删、下次运行仍可恢复', async () => {
  const root = await newRoot();
  const store = storeAt(root, { pid: 4004, ownerToken: 'token-run' });
  assert.equal((await store.beginSession()).ok, true);
  const keptDraft = await store.writeDraft(draft({ text: '作者说先留着的那段' }), { ownerToken: 'token-run' });
  assert.equal(keptDraft.ok, true);
  const otherDraft = await store.writeDraft(
    draft({ chapterId: 'ch_other', chapterName: '另一章', text: '没被选择、正常清理的' }),
    { ownerToken: 'token-run' }
  );
  assert.equal(otherDraft.ok, true);

  // ① 行为面（不依赖新接口）：盘上带保留标记 = 作者选过「先留着」。直接按存储格式打标记，
  //    钉住「endSession 必须尊重保留标记」这条产品承诺。
  const keptMetaPath = path.join(store.dir, `draft-${keptDraft.draftId}.json`);
  const keptMeta = JSON.parse(await fsp.readFile(keptMetaPath, 'utf8'));
  keptMeta.keep = true;
  await fsp.writeFile(keptMetaPath, `${JSON.stringify(keptMeta)}\n`, 'utf8');

  const closed = await store.endSession();
  assert.equal(closed.ok, true);
  assert.equal(closed.cleared, 1, '只清没有保留标记的那一份');
  const keptRead = await store.readDraft(keptDraft.draftId);
  assert.equal(keptRead.ok, true, '带保留标记的草稿不许在干净退出时删掉');
  assert.equal(keptRead.draft.text, '作者说先留着的那段');
  assert.equal((await store.readDraft(otherDraft.draftId)).ok, false, '没标记的草稿照旧在干净退出时清掉');

  // ② 下次运行（新进程 / 新令牌）：保留的那份仍在列表里，作者还能选「恢复」。
  const next = storeAt(root, { pid: 5005, ownerToken: 'token-next' });
  const after = await next.beginSession();
  assert.equal(after.abnormal, false, '干净退出后不报异常（运行标记已删）');
  assert.equal(after.drafts.length, 1, '保留的草稿下次启动仍在列表里');
  assert.equal(after.drafts[0].draftId, keptDraft.draftId);
  assert.equal(after.drafts[0].ownerToken, 'token-run', '保留的原草稿归属不变');

  // ③ 接口面：渲染层点「先留着」时由主进程调 markKeep 写标记。
  const marked = await next.markKeep(keptDraft.draftId);
  assert.equal(marked.ok, true);
  assert.equal(marked.kept, 1);
  const stamped = JSON.parse(await fsp.readFile(path.join(next.dir, `draft-${keptDraft.draftId}.json`), 'utf8'));
  assert.equal(stamped.keep, true, '保留标记要落盘（下一次崩溃 / 退出仍然有效）');
  assert.equal((await next.markKeep('../../etc/passwd')).ok, false, '非法 draftId 不给标记');
  await next.endSession();
});

// A4-CRASH-01（续 · 第四轮）：prune 的返回值只该是「真的删掉了」的 draftId。锁内复核
//（unlinkDraftUnlessKept）发现刚写上 keep 时不会删，但旧实现仍把这份 id 回报给 beginSession ——
// 那一侧用 gone 过滤草稿列表，于是一份「作者刚说先留着」的草稿从恢复提示里消失（文件还在，
// 却没人看得到）。基线与断言：只有真删的那份进 gone。
test('A4-CRASH-01 续：prune 只返回真正删掉的 draftId —— 锁内复核发现 keep 的那份不被列表过滤', async () => {
  const root = await newRoot();
  const writer = storeAt(root, { now: () => new Date('2026-11-10T20:00:05.000Z') });
  const newer = await writer.writeDraft(
    draft({ chapterId: 'ch_a', chapterName: '甲', at: '2026-11-10T20:00:00.000Z', text: '过期甲' })
  );
  const older = await writer.writeDraft(
    draft({ chapterId: 'ch_b', chapterName: '乙', at: '2026-11-09T20:00:00.000Z', text: '过期乙' })
  );
  assert.equal(newer.ok, true);
  assert.equal(older.ok, true);

  // 时序：prune 先按 scan 快照算清「甲、乙都过期」，再逐份进锁删除；删甲途中另一扇窗口（同一实例）
  // 把乙标记为「先留着」—— markKeep 与本实例共用 metaCache，锁内复核就会看到 keep=true 而不删。
  let store = null;
  let hooked = false;
  let markResult = null;
  const fsHook = {
    ...failingFs(),
    unlink: async (file) => {
      if (!hooked && String(file).endsWith(`draft-${newer.draftId}.json`)) {
        hooked = true;
        markResult = await store.markKeep(older.draftId);
      }
      return fsp.unlink(file);
    }
  };
  store = storeAt(root, { fs: fsHook, now: () => new Date('2026-11-18T20:00:00.000Z') });
  const began = await store.beginSession();
  assert.equal(hooked, true, '夹具前提：保留标记确实插在 prune 删除途中');
  assert.equal(markResult && markResult.ok, true, '夹具前提：保留标记写成功');

  const ids = began.drafts.map((item) => item.draftId);
  assert.equal(
    ids.includes(older.draftId),
    true,
    '锁内复核发现 keep、没有真删的草稿不许被 remove 列表过滤掉（作者要还能在恢复提示里看到它）'
  );
  assert.equal(ids.includes(newer.draftId), false, '真被删掉的过期草稿照旧不出现在列表里');
  assert.equal(
    fsSync.existsSync(path.join(store.dir, `draft-${older.draftId}.json`)),
    true,
    '保留标记的那份元数据还在'
  );
  assert.equal(
    fsSync.existsSync(path.join(store.dir, `draft-${newer.draftId}.json`)),
    false,
    '过期那份元数据已清'
  );
  assert.equal((await store.readDraft(older.draftId)).ok, true, '保留的那份仍可读出（不是只留在列表里的空壳）');
});

test('CGRD-02：pid 复用的残留标记仍判异常退出（主判据 = 标记还在）', async () => {
  const root = await newRoot();
  // 第一次启动后不 endSession = 模拟崩溃，标记留在盘上
  const first = storeAt(root, { pid: 4242 });
  const began = await first.beginSession();
  assert.equal(began.abnormal, false, '没有旧标记 = 上次干净退出');
  // 下一次启动恰巧分到同一个 pid（Windows pid 空间小，复用不罕见）
  const second = storeAt(root, { pid: 4242 });
  const next = await second.beginSession();
  assert.equal(next.abnormal, true, '标记还在就说明上次没走完退出流程，pid 是否相同无关');
  assert.equal(next.previous && next.previous.pid, 4242, 'pid 仍保留在回包里（日志辅助）');
  await second.endSession();
  const third = storeAt(root, { pid: 4242 });
  assert.equal((await third.beginSession()).abnormal, false, '干净退出（标记已删）后不报异常');
  await third.endSession();
});

test('CGRD-01：写草稿只读元数据缓存，不再把全部草稿正文读回解析（写放大）', async () => {
  const root = await newRoot();
  let draftReads = 0;
  const countingFs = {
    ...failingFs(),
    readFile: async (file, ...rest) => {
      if (/draft-[a-f0-9]{16}\.json$/.test(String(file))) draftReads += 1;
      return fsp.readFile(file, ...rest);
    }
  };
  const store = storeAt(root, { fs: countingFs, now: () => new Date('2026-11-17T20:20:00.000Z') });
  // 每份正文 1000 字；旧实现第二次起每次写都会把所有草稿正文读回并 JSON.parse。
  for (let i = 1; i <= 3; i += 1) {
    const written = await store.writeDraft(
      draft({ chapterId: `ch_${String(i).padStart(3, '0')}`, at: `2026-11-17T20:0${i}:00.000Z` })
    );
    assert.equal(written.ok, true);
  }
  assert.equal(draftReads, 0, '连续写三份草稿不应读回任何草稿正文');
  assert.equal((await store.listDrafts()).length, 3, '三份都在，元数据缓存不影响列表');

  // 超过 maxDrafts（8）后仍按 at 删最旧；写路径同样不读正文。
  // （listDrafts 自己是一条完整扫描：P2 起草稿拆了元数据 / 正文，它只读元数据，正文一个字节都不碰。）
  draftReads = 0;
  for (let i = 4; i <= 10; i += 1) {
    await store.writeDraft(
      draft({ chapterId: `ch_${String(i).padStart(3, '0')}`, at: `2026-11-17T20:${String(i).padStart(2, '0')}:00.000Z` })
    );
  }
  assert.equal(draftReads, 0, '清理按元数据排序，不读正文');
  const kept = await store.listDrafts();
  assert.equal(kept.length, 8, '只留最近 8 份');
  assert.equal(kept.some((item) => item.chapterId === 'ch_001'), false, '最旧的被清掉');
});

test('R3 写入 / 列表 / 读取 / 删除：同书同章只留最新一条，列表不回正文', async () => {  const root = await newRoot();
  // 固定 now 与写入时间同一天：这批用例的日期是固定的，别让真实时钟跨过 7 天过期窗把草稿清掉。
  const store = storeAt(root, { now: () => new Date('2026-11-17T20:20:00.000Z') });
  const one = await store.writeDraft(draft({ at: '2026-11-17T20:00:00.000Z', text: '第一次正文' }));
  assert.equal(one.ok, true);
  assert.match(one.draftId, /^[a-f0-9]{16}$/);
  assert.equal(one.chars, 5);

  const list = await store.listDrafts();
  assert.equal(list.length, 1);
  assert.equal('text' in list[0], false, '列表只给元数据，不回正文');
  assert.equal(list[0].bookTitle, '测试书');
  assert.equal(list[0].chapterTitle, '第一章');
  assert.equal(list[0].chars, 5);
  assert.equal(list[0].draftId, one.draftId);

  const full = await store.readDraft(one.draftId);
  assert.equal(full.ok, true);
  assert.equal(full.draft.text, '第一次正文');
  assert.equal(full.draft.bookPath, BOOK);
  assert.equal(full.draft.chapterIndex, 0);

  // 同一书 + 同一章固定一个草稿位：只更新，不堆多条
  const two = await store.writeDraft(draft({ at: '2026-11-17T20:05:00.000Z', text: '第二次更长的正文' }));
  assert.equal(two.draftId, one.draftId);
  assert.equal((await store.listDrafts()).length, 1);
  assert.equal((await store.readDraft(one.draftId)).draft.text, '第二次更长的正文');

  const other = await store.writeDraft(
    draft({
      chapterId: 'ch_002',
      chapterTitle: '第二章',
      chapterIndex: 1,
      at: '2026-11-17T20:10:00.000Z',
      text: '第二章草稿'
    })
  );
  assert.equal(other.ok, true);
  const both = await store.listDrafts();
  assert.equal(both.length, 2);
  assert.equal(both[0].chapterId, 'ch_002', '列表按时间新→旧');

  // 大小写 / 斜杠写法不同仍算同一本书同一章（pathKey 口径）
  const sameKey = await store.writeDraft(draft({ bookPath: BOOK.toUpperCase(), at: '2026-11-17T20:06:00.000Z' }));
  assert.equal(sameKey.draftId, one.draftId);

  assert.deepEqual(await store.removeDraft(other.draftId), { ok: true, removed: 1 });
  assert.equal((await store.listDrafts()).length, 1);
  assert.deepEqual(await store.removeFor({ bookPath: BOOK, chapterId: 'ch_001' }), { ok: true, removed: 1 });
  assert.deepEqual(await store.removeFor({ bookPath: BOOK, chapterId: '不存在' }), { ok: true, removed: 0 });
  assert.equal((await store.info()).count, 0);
});

test('R4 坏草稿 / 外来文件 / 上限：跳过坏 JSON 不删外来文件，超过 8 份只留最近 8 份', async () => {
  const root = await newRoot();
  const store = storeAt(root, { now: () => new Date('2026-11-17T20:20:00.000Z') });
  await store.writeDraft(draft({ at: '2026-11-17T20:00:00.000Z' }));
  const dir = store.dir;
  await fsp.writeFile(path.join(dir, 'notes.txt'), '作者自己的文件');
  await fsp.writeFile(path.join(dir, 'draft-not-a-hash.json'), '{bad');
  await fsp.writeFile(path.join(dir, 'draft-0123456789abcdef.json'), '{not json');
  await fsp.writeFile(
    path.join(dir, 'draft-1111111111111111.json'),
    JSON.stringify({ draftId: '1111111111111111', bookPath: BOOK, chapterId: 'ch_x', text: '' })
  );

  const list = await store.listDrafts();
  assert.equal(list.length, 1, '只有一条合法草稿');
  assert.equal(list[0].chapterId, 'ch_001');

  for (let i = 0; i < 12; i += 1) {
    const at = new Date(Date.parse('2026-11-17T20:10:00.000Z') + i * 60000).toISOString();
    const result = await store.writeDraft(
      draft({ chapterId: `ch_${100 + i}`, chapterTitle: `第${i}章`, chapterIndex: i, at })
    );
    assert.equal(result.ok, true);
  }
  const kept = await store.listDrafts();
  assert.equal(kept.length, draftLib.MAX_DRAFTS, '只留最近 8 份');
  assert.equal(kept.some((item) => item.chapterId === 'ch_001'), false, '最早的一批被清掉');
  assert.equal(kept[0].chapterId, 'ch_111', '最新一份在最前');
  assert.equal((await store.readDraft('1111111111111111')).ok, false, '缺 text 的坏草稿读不出来');

  await store.removeAll();
  assert.equal(fsSync.existsSync(path.join(dir, 'notes.txt')), true, 'removeAll 不删外来文件');
  assert.equal(fsSync.existsSync(path.join(dir, 'draft-not-a-hash.json')), true);
  assert.equal(fsSync.existsSync(path.join(dir, 'draft-0123456789abcdef.json')), true);
});

test('R5 IO 失败注入：ENOSPC / EPERM / mkdir 失败不抛、不留临时文件、旧版本不被破坏', async () => {
  const root = await newRoot();
  const real = storeAt(root, { now: () => new Date('2026-11-17T20:20:00.000Z') });
  const seeded = await real.writeDraft(draft({ at: '2026-11-17T20:00:00.000Z', text: '旧版本' }));
  assert.equal(seeded.ok, true);

  const enospc = storeAt(root, { fs: failingFs({ writeFile: 'ENOSPC' }), now: () => new Date('2026-11-17T20:20:00.000Z') });
  const failed = await enospc.writeDraft(draft({ at: '2026-11-17T20:05:00.000Z', text: '新版本' }));
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'ENOSPC');
  assert.equal((await real.listDrafts()).length, 1);
  assert.equal((await real.readDraft(seeded.draftId)).draft.text, '旧版本', '写失败不破坏旧草稿');
  const names = await fsp.readdir(real.dir);
  assert.equal(names.some((name) => name.includes('.tmp-')), false, '失败后不留临时文件');

  const eperm = storeAt(root, { fs: failingFs({ rename: 'EPERM' }), now: () => new Date('2026-11-17T20:20:00.000Z') });
  const renameFailed = await eperm.writeDraft(draft({ at: '2026-11-17T20:06:00.000Z', text: '再新版本' }));
  assert.equal(renameFailed.ok, false);
  assert.equal(renameFailed.code, 'EPERM');
  assert.equal((await real.readDraft(seeded.draftId)).draft.text, '旧版本');

  const mkdirRoot = await newRoot();
  const noMkdir = storeAt(mkdirRoot, { fs: failingFs({ mkdir: 'EPERM' }) });
  const mkdirFailed = await noMkdir.writeDraft(draft());
  assert.equal(mkdirFailed.ok, false);
  assert.equal(mkdirFailed.code, 'EPERM');
  assert.equal(fsSync.existsSync(path.join(mkdirRoot, draftLib.DRAFT_DIR_NAME)), false);

  // 标记写失败：beginSession 回错误码但不抛；已有草稿仍能列出
  const brokenStart = storeAt(root, { fs: failingFs({ writeFile: 'ENOSPC' }), now: () => new Date('2026-11-17T20:20:00.000Z') });
  const began = await brokenStart.beginSession();
  assert.equal(began.ok, false);
  assert.equal(began.code, 'ENOSPC');
  assert.equal((await real.listDrafts()).length, 1);

  // 读失败：list 跳过、read 回错误码，不抛
  const readBroken = storeAt(root, { fs: failingFs({ readFile: 'EPERM' }) });
  assert.deepEqual(await readBroken.listDrafts(), []);
  assert.equal((await readBroken.readDraft('whatever')).ok, false);
});

// I1（三审·中）：写盘失败的 message 以前是「裸 err.message 截 200 码点」—— EACCES / EBUSY 的
// Node 原文形如 `EACCES: permission denied, open 'C:\Users\<用户名>\...\draft-x.json'`，会带着
// 本机绝对路径跨 IPC 进渲染层。现在与 fail() 同走 core/error-text.js：错误码原样、路径只留最后一节。
test('I1（三审）：安全错误文案走 error-text 脱敏，本机绝对路径不许跨 IPC 回包', async () => {
  const root = await newRoot();
  const leakyPath = path.join(root, draftLib.DRAFT_DIR_NAME, 'draft-x.json');
  const leaky = Object.assign(new Error(`EACCES: permission denied, open '${leakyPath}'`), { code: 'EACCES' });
  const fsSeam = { ...failingFs(), writeFile: () => Promise.reject(leaky) };
  const store = storeAt(root, { fs: fsSeam });

  const failed = await store.writeDraft(draft());
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'EACCES', '错误码原样保留（界面按 code 分支）');
  assert.equal(failed.message.includes(root), false, '本机绝对路径不许原样出现在回包里');
  assert.equal(failed.message.includes('Users'), false);
  assert.match(failed.message, /没有访问权限/, '常见文件系统错误码换成中文');
  assert.match(failed.message, /…\\draft-x\.json$/, '路径只留最后一节');

  // beginSession 的标记写失败走同一条口径（同一个 safeMessage）
  const began = await store.beginSession();
  assert.equal(began.ok, false);
  assert.equal(began.code, 'EACCES');
  assert.equal(began.message.includes(root), false);
  assert.match(began.message, /没有访问权限/);
});

test('R6 极值：2 万字正文 / 含空格中文路径往返；500 万字上限；坏形状拒绝', async () => {
  const root = await newRoot();
  const store = storeAt(root, { now: () => new Date('2026-11-17T20:20:00.000Z') });
  assert.equal(draftLib.MAX_TEXT_CHARS, 5000000, '与 core/ipc-limits 的正文上限同口径');
  // I8（三审）：草稿正文上限不再自带第二份字面量 —— 直接引用 core/limits.js 的唯一常量，
  // 现场比较两边（与保存上限同源），改一处不会漏另一处。
  assert.equal(draftLib.MAX_TEXT_CHARS, require('../core/limits').MAX_CHAPTER_SAVE_CHARS);
  assert.equal(draftLib.MAX_TEXT_CHARS, require('../core/ipc-limits').MAX_TEXT_CHARS);

  const body = '字'.repeat(20000);
  const ok = await store.writeDraft(draft({ bookTitle: '书名'.repeat(300), text: body }));
  assert.equal(ok.ok, true);
  assert.equal(ok.chars, 20000);
  const list = await store.listDrafts();
  assert.equal(list[0].chars, 20000);
  assert.equal(list[0].bookTitle.length, draftLib.MAX_TITLE_CHARS, '超长书名截断而不是拒绝');
  const full = await store.readDraft(ok.draftId);
  assert.equal(full.ok, true);
  assert.equal(full.draft.text, body);
  assert.equal(full.draft.bookPath, BOOK);
  assert.equal(full.draft.chapterIndex, 0);

  const tooLarge = await store.writeDraft(draft({ text: 'x'.repeat(draftLib.MAX_TEXT_CHARS + 1) }));
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.code, 'DRAFT_TOO_LARGE');
  assert.equal((await store.listDrafts()).length, 1, '拒绝的超长草稿不落盘');

  for (const bad of [
    null,
    'text',
    [],
    {},
    draft({ bookPath: '' }),
    draft({ chapterId: '' }),
    draft({ text: 123 }),
    draft({ text: '' })
  ]) {
    const result = await store.writeDraft(bad);
    assert.equal(result.ok, false, `应拒绝：${JSON.stringify(bad)}`);
  }
  // 坏形状的 chapterIndex 归一成 0，不把 NaN 写进 JSON
  const weird = await store.writeDraft(
    draft({ chapterId: 'ch_weird', chapterIndex: 'not-a-number', at: '2026-11-17T20:30:00.000Z' })
  );
  assert.equal(weird.ok, true);
  const stored = await store.readDraft(weird.draftId);
  assert.equal(stored.draft.chapterIndex, 0);
  assert.equal((await store.listDrafts()).length, 2);
});

test('R7 过期清理与干净退出：超过 7 天的草稿在 beginSession 清掉；endSession 尽力而为不抛', async () => {
  const root = await newRoot();
  const old = storeAt(root, { now: () => new Date('2026-11-10T20:00:00.000Z') });
  await old.writeDraft(draft({ at: '2026-11-10T20:00:00.000Z' }));
  assert.equal((await old.listDrafts()).length, 1);

  const fresh = storeAt(root, { now: () => new Date('2026-11-18T20:00:00.000Z') });
  const began = await fresh.beginSession();
  assert.equal(began.ok, true);
  assert.deepEqual(await fresh.listDrafts(), [], '超过 7 天的草稿清掉');
  assert.deepEqual(began.drafts, []);

  await fresh.writeDraft(draft({ at: '2026-11-18T20:00:00.000Z' }));
  const brokenClose = storeAt(root, { fs: failingFs({ unlink: 'EPERM' }) });
  const closed = await brokenClose.endSession();
  assert.equal(closed.ok, true, 'endSession 尽力而为：删不掉也不抛、不影响退出');
  assert.ok(closed.cleared >= 0);
});

// ---------- S2（一轮·中/低）/ T6（三审·中）：多窗口归属 ----------
// 草稿以前是全局的：任何窗口都能列 / 读全文 / 删。现在写的时候记「进程令牌 + 窗口 id」，
// 列 / 读 / 删只对写它的那扇窗口放行；上次运行留下的草稿（令牌不同 / 没有令牌）仍然谁先打开谁处理，
// 否则崩溃重启后所有草稿都会变成不可见 = 丢稿。
test('S2 / T6：草稿记 owner 元数据，listDrafts 只给写它的窗口；上次运行的草稿仍然可见', async () => {
  const root = await newRoot();
  const store = storeAt(root);

  // 渲染层 payload 里自带 owner 字段也不采信：归属只由主进程注入。
  const mine = await store.writeDraft(
    draft({ chapterId: 'ch_mine', bookPath: path.join(BOOK, '我 的'), ownerWindowId: 999 }),
    { ownerToken: 'tok-a', ownerWindowId: 7 }
  );
  assert.equal(mine.ok, true);
  const legacy = await store.writeDraft(draft({ chapterId: 'ch_legacy', bookPath: path.join(BOOK, '旧 的') }));

  const asWindow7 = await store.listDrafts({ ownerToken: 'tok-a', ownerWindowId: 7 });
  assert.deepEqual(asWindow7.map((entry) => entry.chapterId).sort(), ['ch_legacy', 'ch_mine'], '本窗口写的 + 上次运行的都可见');
  const asWindow8 = await store.listDrafts({ ownerToken: 'tok-a', ownerWindowId: 8 });
  assert.deepEqual(asWindow8.map((entry) => entry.chapterId), ['ch_legacy'], '别的窗口只看到没有主 / 上次运行的草稿');
  const asOtherProcess = await store.listDrafts({ ownerToken: 'tok-next', ownerWindowId: 7 });
  assert.equal(asOtherProcess.length, 2, '换了进程令牌 = 上次运行的草稿，谁先打开谁能处理（否则重启后永远看不到）');
  assert.equal((await store.listDrafts()).length, 2, '不传 viewer = 全部（诊断 / info 口径不变）');

  // 元数据里带着归属（主进程用它做 read / discard 的归属校验）
  const mineMeta = asWindow7.find((entry) => entry.chapterId === 'ch_mine');
  assert.equal(mineMeta.ownerToken, 'tok-a');
  assert.equal(mineMeta.ownerWindowId, 7, '渲染层传的 ownerWindowId 999 不许覆盖主进程注入的 7');
  const legacyMeta = asWindow7.find((entry) => entry.chapterId === 'ch_legacy');
  assert.equal(legacyMeta.ownerToken, '', '没有归属的老草稿 ownerToken 为空串');
  assert.equal(legacyMeta.ownerWindowId, null);

  // draftOwner()：只读归属元数据，不返回正文；非法 id 回 null。
  const owner = await store.draftOwner(mine.draftId);
  assert.deepEqual(owner, { draftId: mine.draftId, ownerToken: 'tok-a', ownerWindowId: 7 });
  assert.ok(!('text' in owner), '归属查询不返回正文');
  assert.equal(await store.draftOwner('../../etc/passwd'), null, '非法 draftId 直接拒绝');
  assert.equal(await store.draftOwner('0123456789abcdef'), null, '不存在的草稿回 null');

  // #5（待修清单）：按「书 + 章」查归属（discard 的 { bookPath, chapterId } 分支用），同样不返回正文。
  const ownerByTarget = await store.ownerFor({ bookPath: path.join(BOOK, '我 的'), chapterId: 'ch_mine' });
  assert.deepEqual(ownerByTarget, { draftId: mine.draftId, ownerToken: 'tok-a', ownerWindowId: 7 });
  assert.ok(!('text' in ownerByTarget), '归属查询不返回正文');
  assert.equal(await store.ownerFor({ bookPath: path.join(BOOK, '我 的'), chapterId: 'ch_missing' }), null, '没有这份草稿回 null');
  assert.equal(await store.ownerFor({ bookPath: path.join(BOOK, '我 的') }), null, '缺 chapterId 回 null');
  assert.equal(await store.ownerFor({ bookPath: '', chapterId: 'ch_mine' }), null, '空 bookPath 回 null');
  assert.equal(await store.ownerFor(null), null, '坏 target 回 null');

  // 同一草稿位被新正文覆盖：归属跟着新写入走（同进程另一扇窗口立刻看不到它）。
  await store.writeDraft(
    draft({ chapterId: 'ch_legacy', bookPath: path.join(BOOK, '旧 的'), text: '新一版正文' }),
    { ownerToken: 'tok-a', ownerWindowId: 9 }
  );
  const window7Again = await store.listDrafts({ ownerToken: 'tok-a', ownerWindowId: 7 });
  assert.deepEqual(window7Again.map((entry) => entry.chapterId), ['ch_mine'], '同进程另一扇窗口看不到被覆盖的草稿');
  const window9 = await store.listDrafts({ ownerToken: 'tok-a', ownerWindowId: 9 });
  assert.deepEqual(window9.map((entry) => entry.chapterId), ['ch_legacy']);
  assert.equal(window9[0].ownerWindowId, 9);
  assert.equal(await store.draftOwner(legacy.draftId).then((meta) => meta.ownerWindowId), 9);
  assert.equal((await store.readDraft(legacy.draftId)).draft.text, '新一版正文', '覆盖后读回的是新正文');

  // readDraft 的元数据同样带归属（主进程按它拒绝别的窗口读全文）
  const read = await store.readDraft(mine.draftId);
  assert.equal(read.ok, true);
  assert.equal(read.draft.ownerWindowId, 7);
  assert.equal(read.draft.ownerToken, 'tok-a');
  assert.equal(read.draft.text, '草稿正文');
});

test('S2：draftVisibleTo 纯函数——无令牌 / 别进程 / 无窗口归属都算可见，本进程别窗口算不可见', () => {
  const viewer = { ownerToken: 'tok-a', ownerWindowId: 7 };
  assert.equal(draftLib.draftVisibleTo(null, viewer), true);
  assert.equal(draftLib.draftVisibleTo({}, viewer), true, '没有 ownerToken 的老草稿谁都可见');
  assert.equal(draftLib.draftVisibleTo({ ownerToken: 'tok-old', ownerWindowId: 3 }, viewer), true, '上次运行留下的大可见');
  assert.equal(draftLib.draftVisibleTo({ ownerToken: 'tok-a', ownerWindowId: null }, viewer), true, '没有窗口归属的大可见');
  assert.equal(draftLib.draftVisibleTo({ ownerToken: 'tok-a', ownerWindowId: 7 }, viewer), true, '写它的窗口可见');
  assert.equal(draftLib.draftVisibleTo({ ownerToken: 'tok-a', ownerWindowId: 8 }, viewer), false, '本进程别的窗口不可见');
  // 没有查看者上下文（更早调用方 / 拿不到进程令牌）：按「别的进程」处理 —— 宁可多显示一次，
  // 也不能让崩溃重启后的草稿变成不可见（看不到 = 丢稿）。
  assert.equal(draftLib.draftVisibleTo({ ownerToken: 'tok-a', ownerWindowId: 8 }, null), true);
  // 窗口 id 归一化：数字 / 数字字符串等价
  assert.equal(draftLib.draftVisibleTo({ ownerToken: 'tok-a', ownerWindowId: 7 }, { ownerToken: 'tok-a', ownerWindowId: '7' }), true);
});

// ---------- P2（一轮·中）：草稿拆「元数据 .json + 正文 .txt」 ----------
// 旧实现 scan() 对每份草稿都 readFile + JSON.parse 整份正文（8 份 500 万字草稿 ≈ 80–120MB / 4000 万
// 元素的数组），启动恢复与列表都跟着正文大小线性变慢。现在列表 / prune / info 只读元数据，
// readDraft 才读那一份正文；字数是增量码点计数（不再 Array.from）。
test('P2：草稿拆元数据 + 正文文件；列表 / info 不读正文，readDraft 只读一次', async () => {
  const root = await newRoot();
  const reads = [];
  const countingFs = {
    ...failingFs(),
    readFile: async (file, ...rest) => {
      reads.push(String(file));
      return fsp.readFile(file, ...rest);
    }
  };
  const store = storeAt(root, { fs: countingFs });
  const text = '正文'.repeat(10);
  const written = await store.writeDraft(draft({ text }));
  assert.equal(written.ok, true);
  assert.equal(written.chars, 20, '字数在入口只算一次（旧实现 writeDraft 里算三遍）');
  const names = await fsp.readdir(store.dir);
  assert.ok(names.includes(`draft-${written.draftId}.json`), '元数据文件');
  assert.ok(names.includes(`draft-${written.draftId}.txt`), '正文文件');
  const meta = JSON.parse(await fsp.readFile(path.join(store.dir, `draft-${written.draftId}.json`), 'utf8'));
  assert.equal(meta.version, 2);
  assert.equal(meta.text, undefined, '正文不再进 JSON');
  assert.equal(meta.body, `draft-${written.draftId}.txt`);
  assert.equal(meta.chars, 20);
  assert.equal(await fsp.readFile(path.join(store.dir, meta.body), 'utf8'), text);

  reads.length = 0;
  const list = await store.listDrafts();
  assert.equal(list.length, 1);
  assert.equal(list[0].chars, 20);
  assert.deepEqual(reads.filter((file) => file.endsWith('.txt')), [], '列表不许读正文');

  reads.length = 0;
  assert.equal((await store.info()).chars, 20);
  assert.deepEqual(reads.filter((file) => file.endsWith('.txt')), [], 'info 不许读正文');

  reads.length = 0;
  const full = await store.readDraft(written.draftId);
  assert.equal(full.ok, true);
  assert.equal(full.draft.text, text);
  assert.equal(full.draft.chars, 20);
  assert.equal(reads.filter((file) => file.endsWith('.txt')).length, 1, 'readDraft 只读这一份正文');
});

test('P2：旧版本单文件草稿（text 在 JSON 里）仍能读；chars 与保存链同口径（码元、去空白）', async () => {
  const root = await newRoot();
  const store = storeAt(root);
  const legacyId = 'aaaaaaaaaaaaaaaa';
  await fsp.mkdir(store.dir, { recursive: true });
  await fsp.writeFile(
    path.join(store.dir, `draft-${legacyId}.json`),
    JSON.stringify({
      version: 1,
      draftId: legacyId,
      bookPath: BOOK,
      chapterId: 'ch_legacy',
      chapterTitle: '旧章',
      at: '2026-11-17T20:00:00.000Z',
      text: '旧版正文😀'
    })
  );
  const list = await store.listDrafts();
  assert.equal(list.length, 1);
  assert.equal(list[0].chars, 6, '旧版正文😀 = 4 + 代理对 2（与状态栏 / 保存链同一口径）');
  const full = await store.readDraft(legacyId);
  assert.equal(full.ok, true);
  assert.equal(full.draft.text, '旧版正文😀');
  // 同书同章的下一次写入覆盖成 v2：JSON 里不再有 text，字数按码点
  const rewritten = await store.writeDraft({ bookPath: BOOK, chapterId: 'ch_001', text: '新正文😀' });
  assert.equal(rewritten.ok, true);
  const meta = JSON.parse(await fsp.readFile(path.join(store.dir, `draft-${rewritten.draftId}.json`), 'utf8'));
  assert.equal(meta.text, undefined);
  assert.equal(meta.chars, 5, '新正文😀 = 3 + 代理对 2（码元口径）');
  assert.equal((await store.readDraft(rewritten.draftId)).draft.text, '新正文😀');
});

// A3-CRASH-03（第三轮审计·低）：v1 旧文件是在 V221-LIMIT-01 之前按**码点**上限写入的，读侧却改成了
// 码元上限 —— 「码点 ≤ 上限、码元 > 上限」的跨版本大草稿（含 emoji / 扩展 B 汉字）会永远不可见：
// scan 当非法跳过（文件还占着草稿位）、readDraft 报「内容不完整」。这里用注入的小上限（10）把同一条
// 边界压到可测规模：8 个 BMP + 2 个 emoji = 码点 10 / 码元 12；v2 正文（.txt）仍是码元口径。
test('A3-CRASH-03：v1 旧草稿按码点上限放行（码元超限但码点合规的能列出 / 读回）', async () => {
  const root = await newRoot();
  const store = storeAt(root, { maxTextChars: 10 });
  const atLimit = '字'.repeat(8) + '😀😀'; // 码点 10、码元 12
  const overLimit = '字'.repeat(9) + '😀😀'; // 码点 11、码元 13
  const legacyId = 'eeee000000000001';
  const overId = 'eeee000000000002';
  const bodyId = 'eeee000000000003';
  await fsp.mkdir(store.dir, { recursive: true });
  const writeLegacy = (id, text) =>
    fsp.writeFile(
      path.join(store.dir, `draft-${id}.json`),
      JSON.stringify({ version: 1, draftId: id, bookPath: BOOK, chapterId: `ch_${id.slice(-4)}`, at: '2026-11-17T20:00:00.000Z', text })
    );
  await writeLegacy(legacyId, atLimit);
  await writeLegacy(overId, overLimit);

  const list = await store.listDrafts();
  assert.deepEqual(
    list.map((entry) => entry.draftId),
    [legacyId],
    '码点合规的 v1 草稿必须列出；真超过码点上限的仍跳过'
  );
  const full = await store.readDraft(legacyId);
  assert.equal(full.ok, true, '读回不许再报「内容不完整」');
  assert.equal(full.draft.text, atLimit, '原文一个字不差');
  assert.equal(full.draft.chars, 12, 'chars 仍是显示口径（码元、去空白）');
  assert.equal((await store.readDraft(overId)).code, 'DRAFT_MISSING', '真超过码点上限的 v1 草稿仍判不可用');

  // v2 正文（独立 .txt）继续按码元上限：同一段 12 码元正文照样读不出来（新写入不许放宽）。
  await fsp.writeFile(
    path.join(store.dir, `draft-${bodyId}.json`),
    JSON.stringify({
      version: 2,
      draftId: bodyId,
      bookPath: BOOK,
      chapterId: 'ch_body',
      at: '2026-11-17T20:00:00.000Z',
      body: `draft-${bodyId}.txt`
    })
  );
  await fsp.writeFile(path.join(store.dir, `draft-${bodyId}.txt`), 'x'.repeat(12));
  assert.equal((await store.readDraft(bodyId)).code, 'DRAFT_UNREADABLE', 'v2 正文仍按码元上限拒超限');
});

// A3-CRASH-04（第三轮审计·低）：32MB 元数据闸以前只罩 scan / metaEntries；按 id 的出口
// （readDraft / markKeep / releaseKeep / draftOwner）仍会 readFile + JSON.parse 整份文件 —— 与
// info().oversized 声称的「>32MB 不读进内存」不一致，markKeep 还会把整份重写一遍。
test('A3-CRASH-04：>32MB 元数据在按 id 的出口也不读进内存、不重写', async () => {
  const root = await newRoot();
  const reads = [];
  const io = {
    mkdir: (...args) => fsp.mkdir(...args),
    writeFile: (...args) => fsp.writeFile(...args),
    rename: (...args) => fsp.rename(...args),
    readdir: (...args) => fsp.readdir(...args),
    readFile: (file, ...rest) => {
      reads.push(String(file));
      return fsp.readFile(file, ...rest);
    },
    stat: (...args) => fsp.stat(...args),
    unlink: (...args) => fsp.unlink(...args)
  };
  const store = storeAt(root, { fs: io });
  const bigId = 'ffff000000000001';
  await fsp.mkdir(store.dir, { recursive: true });
  const bigPath = path.join(store.dir, `draft-${bigId}.json`);
  // 33MB 的坏 JSON：内容不重要，只需要越过 32MB 闸门（真实场景：v1 正文内嵌 JSON 的元数据）。
  await fsp.writeFile(bigPath, Buffer.alloc(33 * 1024 * 1024, 0x78));
  reads.length = 0;

  const info = await store.info();
  assert.equal(info.oversized, 1, 'scan 口径：>32MB 的元数据记 oversized');
  assert.equal(reads.includes(bigPath), false, 'scan 不读 >32MB 元数据（既有口径）');

  reads.length = 0;
  const read = await store.readDraft(bigId);
  assert.equal(read.code, 'DRAFT_UNREADABLE', '按 id 读 >32MB 元数据：直接判读不出来');
  assert.equal(reads.includes(bigPath), false, 'readDraft 不许把 >32MB 元数据 readFile 进内存');

  reads.length = 0;
  const kept = await store.markKeep(bigId);
  assert.equal(kept.code, 'DRAFT_UNREADABLE', 'markKeep 也要走同一道闸');
  assert.equal(kept.kept, 0);
  assert.equal(reads.includes(bigPath), false, 'markKeep 不许整份读出再重写');

  reads.length = 0;
  assert.equal(await store.draftOwner(bigId), null, '归属查询同样不读超限文件');
  assert.equal(reads.includes(bigPath), false);
  assert.equal((await fsp.stat(bigPath)).size, 33 * 1024 * 1024, '超限文件一个字节都不动');
});

// A2-CRASH-01（2026-11-26 审计）：1MB 元数据闸门把 v1「正文内嵌 JSON」大草稿判成非草稿 ——
// 升级前（≤2.0.0）的大草稿会既列不出来、又在 7 天后被 prune 静默删掉。现在元数据闸门与正文同
// 一条线（32MB）：v1 大草稿照常列出 / 读回；>32MB 的记 oversized 并在 info() 上报（不读进内存）。
test('A2-CRASH-01：v1 正文内嵌 JSON 的大草稿（>1MB）照常列出/读回，>32MB 记 oversized', async () => {
  const root = await newRoot();
  const store = storeAt(root);
  const legacyId = 'dddd000000000001';
  const bigText = '字'.repeat(400000); // JSON 体积约 1.2MB（> 旧 1MB 闸门）
  await fsp.mkdir(store.dir, { recursive: true });
  const legacyPath = path.join(store.dir, `draft-${legacyId}.json`);
  await fsp.writeFile(
    legacyPath,
    JSON.stringify({
      version: 1,
      draftId: legacyId,
      bookPath: BOOK,
      chapterId: 'ch_big_legacy',
      chapterTitle: '旧大草稿',
      at: '2026-11-17T20:00:00.000Z',
      text: bigText
    })
  );
  const size = (await fsp.stat(legacyPath)).size;
  assert.ok(size > 1024 * 1024, `用例前提：v1 草稿元数据要超过旧的 1MB 闸门（实际 ${size}）`);

  const list = await store.listDrafts();
  assert.equal(list.length, 1, 'v1 大草稿必须出现在恢复列表里（不许被 1MB 闸门挡掉）');
  assert.equal(list[0].draftId, legacyId);
  assert.equal(list[0].chars, 400000);
  const full = await store.readDraft(legacyId);
  assert.equal(full.ok, true);
  assert.equal(full.draft.text.length, 400000);
  const info = await store.info();
  assert.equal(info.count, 1);
  assert.equal(info.oversized, 0);

  // >32MB 的元数据不读进内存：跳过 + info().oversized 计数（不静默）
  const oversizedId = 'dddd000000000002';
  const oversizedPath = path.join(store.dir, `draft-${oversizedId}.json`);
  await fsp.writeFile(oversizedPath, '{}');
  await fsp.truncate(oversizedPath, 32 * 1024 * 1024 + 1);
  const list2 = await store.listDrafts();
  assert.equal(list2.length, 1, '>32MB 的文件不解析，也不影响其它草稿');
  const info2 = await store.info();
  assert.equal(info2.oversized, 1, '超限文件必须在 info() 上报（不静默）');
});

test('V221-LIMIT-01：草稿字数和保存 / 状态栏同口径（UTF-16 码元、去空白）', async () => {
  const root = await newRoot();
  const store = storeAt(root);
  const text = '第一段\n\n第二段  第三段😀'; // 含换行 / 空格 / 代理对
  const expected = require('../core/chapters').countChars(text);
  assert.equal(expected, 11, '用例前提：码元去空白 = 11（9 个汉字 + 😀 算 2）');
  const written = await store.writeDraft(draft({ text }));
  assert.equal(written.ok, true);
  assert.equal(written.chars, expected, 'writeDraft 回包与状态栏同口径');
  const meta = JSON.parse(await fsp.readFile(path.join(store.dir, `draft-${written.draftId}.json`), 'utf8'));
  assert.equal(meta.chars, expected, '元数据里的字数同口径');
  assert.equal((await store.listDrafts())[0].chars, expected);
  assert.equal((await store.info()).chars, expected);
  assert.equal((await store.readDraft(written.draftId)).draft.chars, expected);
});

test('V221-CRASH-03：元数据写失败且没有旧元数据 → 孤儿正文被删掉（stat ENOENT 不再是死代码）', async () => {
  const root = await newRoot();
  // 只让「元数据（.json）rename」失败，正文 rename 照常成功 —— 复现「正文已落地、元数据没写成」
  const io = {
    ...failingFs(),
    rename: (from, to) =>
      /\.json$/.test(String(to)) ? Promise.reject(fileErr('EPERM')) : fsp.rename(from, to)
  };
  const store = storeAt(root, { fs: io });
  const res = await store.writeDraft(draft({ text: '一份全新的草稿正文' }));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EPERM');
  const names = await fsp.readdir(store.dir).catch(() => []);
  assert.deepEqual(
    names.filter((name) => name.endsWith('.txt')),
    [],
    '没有旧元数据时，写失败的草稿正文必须删掉（旧实现在 stat reject 时把清理整个跳过了）'
  );
});

test('P2：无元数据的孤儿正文超过宽限期才回收；坏 JSON 的正文保留（坏文件一律不删）', async () => {
  const root = await newRoot();
  const store = storeAt(root);
  await store.writeDraft(draft({ chapterId: 'ch_keep', at: new Date().toISOString() }));
  const orphanPath = path.join(store.dir, 'draft-bbbbbbbbbbbbbbbb.txt');
  await fsp.writeFile(orphanPath, '没有元数据的孤儿正文');
  await fsp.writeFile(path.join(store.dir, 'draft-cccccccccccccccc.json'), '{bad');
  await fsp.writeFile(path.join(store.dir, 'draft-cccccccccccccccc.txt'), '坏元数据但正文还在');
  await store.beginSession();
  let names = await fsp.readdir(store.dir);
  // CRASH-01：刚写下的无元数据正文可能是另一窗口「正文已 rename、元数据还没写」的中间态，
  // 宽限期内绝不能当孤儿删掉。
  assert.equal(names.includes('draft-bbbbbbbbbbbbbbbb.txt'), true, '宽限期内的孤儿正文不许删');
  // 超过宽限期仍无人认领 → 回收
  const old = new Date(Date.now() - 60 * 60 * 1000);
  await fsp.utimes(orphanPath, old, old);
  await store.beginSession();
  names = await fsp.readdir(store.dir);
  assert.equal(names.includes('draft-bbbbbbbbbbbbbbbb.txt'), false, '超过宽限期的孤儿正文被回收');
  assert.equal(names.includes('draft-cccccccccccccccc.txt'), true, '坏 JSON 的正文保留（坏文件一律不删）');
  await store.endSession();
});

// CRASH-01：A 的正文 rename 与元数据 rename 之间，B 的 writeDraft（其 prune → sweepOrphanBodies）
// 不能把 A 的正文当孤儿删掉。旧实现在「没有同 id 元数据」这一支没有宽限期，恰好把正在写盘的
// 另一窗口正文吃掉——正文是未保存内容的唯一磁盘兜底，丢一次就找不回来。
test('CRASH-01：正文已 rename、元数据还没写时另一窗口写入，不把在写的正文当孤儿删掉', async () => {
  const root = await newRoot();
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let stalled = false;
  const fsA = {
    ...failingFs(),
    rename: async (from, to) => {
      if (!stalled && /draft-[a-f0-9]{16}\.json$/.test(String(to))) {
        stalled = true;
        await gate; // 停在「正文已 rename、元数据还没写」的中间态
      }
      return fsp.rename(from, to);
    }
  };
  const a = storeAt(root, { fs: fsA, pid: 1001, ownerToken: 'token-a' });
  const writingA = a.writeDraft(
    draft({ chapterId: 'ch_a', at: new Date().toISOString(), text: 'A 窗口的正文' }),
    { ownerToken: 'token-a' }
  );
  const deadline = Date.now() + 5000;
  while (!stalled && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(stalled, true, 'A 必须停在元数据 rename 之前');
  const namesBefore = await fsp.readdir(a.dir);
  const bodyOfA = namesBefore.find((name) => /^draft-[a-f0-9]{16}\.txt$/.test(name));
  assert.ok(bodyOfA, 'A 的正文已经 rename 到位、元数据还没写');

  // B（另一个窗口）此时写草稿：writeDraft 末尾的 prune 会扫到 A 的孤儿正文
  const b = storeAt(root, { pid: 2002, ownerToken: 'token-b' });
  const wroteB = await b.writeDraft(
    draft({ chapterId: 'ch_b', at: new Date().toISOString(), text: 'B 窗口的正文' }),
    { ownerToken: 'token-b' }
  );
  assert.equal(wroteB.ok, true);
  assert.equal(
    (await fsp.readdir(b.dir)).includes(bodyOfA),
    true,
    '宽限期内 A 的正文不许被当孤儿删掉'
  );

  release();
  const resultA = await writingA;
  assert.equal(resultA.ok, true, 'A 的元数据写完后 writeDraft 仍成功');
  const read = await b.readDraft(resultA.draftId);
  assert.equal(read.ok, true, 'A 写完后草稿仍可读');
  assert.equal(read.draft.text, 'A 窗口的正文');
  await b.endSession();
  await a.endSession();
});

// CRASH-04（2026-11-25 审计·低）：writeDraft 是「正文 rename → 元数据 rename」两次原子写，两步
// 之间没有任何互斥。删除方（discard / prune / endSession / removeAll）在这个窗口里插入时，看到的
// 只是「元数据还没写」的中间态：元数据文件不存在、正文还没 rename 到位（或正好反过来：正文已落地、
// 元数据还在临时文件里）—— 于是这次删除什么都没删到，放行后写入把元数据和正文一起落地：
//   · 作者刚点了「丢弃」，草稿却「复活」，下次启动还会拿它提示恢复；
//   · 或者反过来留下「元数据在、正文已删」的幽灵位（readDraft 如实报 DRAFT_MISSING）。
// 修法：同一份草稿的写入 / 删除 / 保留标记排同一条 per-draft 队列（删除顺序仍是先元数据、后正文），
// 任何交错都只能收敛到「整份删」或「整份留」，不存在只有一半的中间态。
// 锚点用注入 fs 分别卡住两次 rename 的中间态，在 await 期间点「丢弃」。
test('CRASH-04：正文 / 元数据 rename 之间被丢弃，草稿只能整份删或整份留（不许复活、不许留孤儿元数据）', async () => {
  // 场景 A：writeDraft 卡在正文 rename（元数据还没写）。作者此刻丢弃 →
  //   修前：删除删了个空（正文还没 rename、元数据还不存在），放行后草稿整份复活。
  const rootA = await newRoot();
  let releaseA = () => {};
  const gateA = new Promise((resolve) => {
    releaseA = resolve;
  });
  let stalledA = false;
  const fsA = {
    ...failingFs(),
    rename: async (from, to) => {
      if (!stalledA && /draft-[a-f0-9]{16}\.txt$/.test(String(to))) {
        stalledA = true;
        await gateA; // 停在「正文还没 rename、元数据还没写」的中间态
      }
      return fsp.rename(from, to);
    }
  };
  // 夹具时钟固定在草稿 at 附近：prune 的 7 天过期判定用 store 自己的 clock()，
  // 不注入就会随真实日期漂移（2026-12-05 起 2026-11-26 的夹具已被判过期，写完整份草稿被 prune 删掉）。
  const storeA = storeAt(rootA, { fs: fsA, pid: 7001, ownerToken: 'token-c4', now: () => new Date('2026-11-26T09:05:00.000Z') });
  const writingA = storeA.writeDraft(
    draft({ chapterId: 'ch_c4a', at: '2026-11-26T09:00:00.000Z', text: '作者已经决定丢弃的正文' }),
    { ownerToken: 'token-c4' }
  );
  const deadlineA = Date.now() + 5000;
  while (!stalledA && Date.now() < deadlineA) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(stalledA, true, '前提：writeDraft 卡在正文 rename');
  // 作者选「丢弃」：删除排在这次写入之后（修前它是立刻跑、删了个空）
  const removingA = storeA.removeFor({ bookPath: BOOK, chapterId: 'ch_c4a' });
  releaseA();
  const [wroteA, removedA] = await Promise.all([writingA, removingA]);
  assert.equal(wroteA.ok, true, '写入本身成功（只是随后被删除）');
  assert.equal(removedA.removed, 1, '丢弃必须真的删掉这份草稿（修前：删除跑在落地之前，removed 0、草稿复活）');
  const leftA = (await fsp.readdir(storeA.dir)).filter((name) => /^draft-/.test(name));
  assert.deepEqual(leftA, [], '整份删：元数据与正文都不许留下');
  assert.deepEqual(await storeA.listDrafts(), [], '列表里不许再出现这份被丢弃的草稿');
  // 再写一次同一份草稿：队列排空后照常整份留（正文与元数据都在、可读回）
  const againA = await storeA.writeDraft(
    draft({ chapterId: 'ch_c4a', at: '2026-11-26T09:01:00.000Z', text: '丢弃之后重新写下的正文' }),
    { ownerToken: 'token-c4' }
  );
  assert.equal(againA.ok, true);
  assert.ok(fsSync.existsSync(path.join(storeA.dir, `draft-${againA.draftId}.json`)), '整份留：元数据在');
  assert.ok(fsSync.existsSync(path.join(storeA.dir, `draft-${againA.draftId}.txt`)), '整份留：正文在');
  const readA = await storeA.readDraft(againA.draftId);
  assert.equal(readA.ok, true);
  assert.equal(readA.draft.text, '丢弃之后重新写下的正文');
  await storeA.endSession();

  // 场景 B：writeDraft 卡在元数据 rename（正文已落地、元数据还没写）。作者此刻丢弃 →
  //   修前：删除把正文删掉、元数据 rename 放行后落地 → 留下一份指向已删正文的孤儿元数据。
  const rootB = await newRoot();
  let releaseB = () => {};
  const gateB = new Promise((resolve) => {
    releaseB = resolve;
  });
  let stalledB = false;
  const fsB = {
    ...failingFs(),
    rename: async (from, to) => {
      if (!stalledB && /draft-[a-f0-9]{16}\.json$/.test(String(to))) {
        stalledB = true;
        await gateB; // 停在「正文已 rename、元数据还没写」的中间态
      }
      return fsp.rename(from, to);
    }
  };
  // 同上：固定夹具时钟（否则 7 天过期判定会把刚写好的草稿当过期删掉）。
  const storeB = storeAt(rootB, { fs: fsB, pid: 7002, ownerToken: 'token-c4b', now: () => new Date('2026-11-26T09:05:00.000Z') });
  const writingB = storeB.writeDraft(
    draft({ chapterId: 'ch_c4b', at: '2026-11-26T09:00:00.000Z', text: '元数据落地前被丢弃的正文' }),
    { ownerToken: 'token-c4b' }
  );
  const deadlineB = Date.now() + 5000;
  while (!stalledB && Date.now() < deadlineB) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(stalledB, true, '前提：writeDraft 卡在元数据 rename（正文已落地）');
  const removingB = storeB.removeFor({ bookPath: BOOK, chapterId: 'ch_c4b' });
  releaseB();
  const [wroteB, removedB] = await Promise.all([writingB, removingB]);
  assert.equal(wroteB.ok, true);
  assert.equal(removedB.removed, 1, '丢弃必须排在写入之后整份删（修前：删掉正文、removed 0，元数据随后落地成孤儿）');
  const leftB = (await fsp.readdir(storeB.dir)).filter((name) => /^draft-/.test(name));
  assert.deepEqual(leftB, [], '不许留下孤儿元数据 / 无主正文');
  assert.equal(fsSync.existsSync(path.join(storeB.dir, `draft-${wroteB.draftId}.json`)), false);
  assert.deepEqual(await storeB.listDrafts(), [], '孤儿元数据不许出现在列表里（修前会显示一条读不出来的草稿）');
  await storeB.endSession();
});

// N-13（二次审查）：崩溃草稿的原子写必须「临时文件 → fsync → rename」。草稿是未保存正文的唯一
// 磁盘兜底，整机断电时少了 fsync 的窗口里 rename 可能先落、数据块没落盘（空文件 / 半截）。
test('N-13：writeDraft 的原子写在 rename 之前调用 fsync（正文与元数据各一次）', async () => {
  const root = await newRoot();
  const events = [];
  const fsSpy = {
    mkdir: (...args) => fsp.mkdir(...args),
    open: async (file, flags) => {
      const handle = await fsp.open(file, flags);
      return {
        writeFile: (...args) => handle.writeFile(...args),
        sync: async () => {
          events.push('sync');
          return handle.sync();
        },
        close: async () => handle.close()
      };
    },
    rename: async (...args) => {
      events.push('rename');
      return fsp.rename(...args);
    },
    readdir: (...args) => fsp.readdir(...args),
    readFile: (...args) => fsp.readFile(...args),
    stat: (...args) => fsp.stat(...args),
    unlink: (...args) => fsp.unlink(...args)
  };
  const store = storeAt(root, { fs: fsSpy, now: () => new Date('2026-11-17T21:00:00.000Z') });
  const result = await store.writeDraft(draft({ at: '2026-11-17T21:00:00.000Z' }));
  assert.equal(result.ok, true);
  assert.deepEqual(events, ['sync', 'rename', 'sync', 'rename'], '正文与元数据都必须 sync 后再 rename');
});

test('N-13：注入的 io 没有 open/sync 时退回旧 writeFile 路径（最小桩不被新接口卡死）', async () => {
  const root = await newRoot();
  const store = storeAt(root, { fs: failingFs({}), now: () => new Date('2026-11-17T21:00:00.000Z') });
  const result = await store.writeDraft(draft({ at: '2026-11-17T21:00:00.000Z' }));
  assert.equal(result.ok, true, '没有 open 的假 fs 仍能写草稿');
  assert.equal((await store.listDrafts()).length, 1);
});

// N-14（二次审查）：草稿自报的 at 只用于排序 / 展示，不能被当成「现在」：
//   · at 晚于 store 时钟 → 夹到时钟（不允许写入未来时间）；
//   · prune 的过期判定用 store 自己的 clock()，不用这份草稿的 at —— 否则一个未来时间戳就会把
//     别的窗口 / 上次运行留下的未过期草稿整批删掉（跨窗口的数据破坏面）。
test('N-14：未来的 at 被夹到当前时钟，不写进元数据', async () => {
  const root = await newRoot();
  const now = new Date('2026-11-17T21:00:00.000Z');
  const store = storeAt(root, { now: () => now });
  const result = await store.writeDraft(draft({ at: '2026-11-18T21:00:00.000Z' }));
  assert.equal(result.ok, true);
  const list = await store.listDrafts();
  assert.equal(list[0].at, now.toISOString(), '未来时间被夹到当前时钟');
});

test('N-14：写草稿触发的 prune 用 store 时钟，未来 at 不会删掉未过期的旧草稿', async () => {
  const root = await newRoot();
  const now = new Date('2026-11-17T21:00:00.000Z');
  const store = storeAt(root, { now: () => now });
  // 一天前写的草稿（远没到 7 天过期线）
  await store.writeDraft(draft({ chapterId: 'ch_yesterday', at: '2026-11-16T21:00:00.000Z' }));
  // 注入一个「+8 天」的未来 at：旧实现会拿它当 now，把一天前的草稿判成过期删掉
  const future = await store.writeDraft(draft({ chapterId: 'ch_future', at: '2026-11-25T21:00:00.000Z' }));
  assert.equal(future.ok, true);
  const ids = (await store.listDrafts()).map((item) => item.chapterId).sort();
  assert.deepEqual(ids, ['ch_future', 'ch_yesterday'], '未过期的旧草稿必须还在（prune 用 store 时钟）');
});

test('#11：v1 旁残留的正文与 writeAtomic 的 .tmp- 临时文件按宽限期回收', async () => {
  const root = await newRoot();
  const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60 * 1000).toISOString();
  const store = storeAt(root, {});
  const first = await store.writeDraft(
    draft({ chapterId: 'ch_011', at: at(30), text: 'v1 里的旧正文' })
  );
  assert.equal(first.ok, true);
  const metaPath = path.join(store.dir, `draft-${first.draftId}.json`);
  const bodyPath = path.join(store.dir, `draft-${first.draftId}.txt`);

  // 把它改写成 v1 形状（正文写在 JSON 的 text 里、没有 body 字段），并把两份文件的时间都拨老：
  // 这就是「升级时正文已 rename、元数据还没写就崩」留下的现场（下次启动 scan 才看得到）。
  const oldMeta = JSON.parse(fsSync.readFileSync(metaPath, 'utf8'));
  fsSync.writeFileSync(
    metaPath,
    JSON.stringify({
      version: 1,
      draftId: first.draftId,
      bookPath: oldMeta.bookPath,
      chapterId: 'ch_011',
      at: oldMeta.at,
      chars: 7,
      text: 'v1 里的旧正文'
    })
  );
  const old = new Date(Date.now() - 60 * 60 * 1000);
  fsSync.utimesSync(metaPath, old, old);
  fsSync.utimesSync(bodyPath, old, old);
  // writeAtomic 崩在 rename 前留下的临时文件（正式名正则认不出它）
  const tmpName = `.draft-${first.draftId}.json.tmp-999-1-abcd`;
  fsSync.writeFileSync(path.join(store.dir, tmpName), '{"half":');
  fsSync.utimesSync(path.join(store.dir, tmpName), old, old);

  // 下一次启动（scan 重读元数据）后 prune 才认出这是 v1 残留 → 连同 .tmp- 一起回收
  const next = storeAt(root, { pid: 33333 });
  assert.equal((await next.beginSession()).ok, true);
  const names = fsSync.readdirSync(store.dir);
  assert.equal(names.includes(`draft-${first.draftId}.txt`), false, 'v1 旁残留的正文要被回收');
  assert.equal(names.includes(tmpName), false, 'writeAtomic 的 .tmp- 残留要被回收');

  // 宽限期内不删：另一扇窗口的「正文已 rename、元数据还没写」只有几毫秒，绝不能当孤儿删掉
  const third = await next.writeDraft(draft({ chapterId: 'ch_013', at: at(10), text: '第三份' }));
  assert.equal(third.ok, true);
  const freshMetaPath = path.join(next.dir, `draft-${third.draftId}.json`);
  const freshMeta = JSON.parse(fsSync.readFileSync(freshMetaPath, 'utf8'));
  fsSync.writeFileSync(
    freshMetaPath,
    JSON.stringify({
      version: 1,
      draftId: third.draftId,
      bookPath: freshMeta.bookPath,
      chapterId: 'ch_013',
      at: freshMeta.at,
      text: '升级中'
    })
  );
  const thirdStore = storeAt(root, { pid: 44444 });
  assert.equal((await thirdStore.beginSession()).ok, true);
  assert.equal(
    fsSync.readdirSync(thirdStore.dir).includes(`draft-${third.draftId}.txt`),
    true,
    '宽限期内的正文不许删（正是另一窗口正在写的窗口期）'
  );
  assert.equal(
    fsSync.readdirSync(thirdStore.dir).includes(`draft-${third.draftId}.json`),
    true,
    '元数据还在（v1 兼容读仍要能恢复）'
  );
});

// A3-CRASH-01（第三轮审计·高）：作者在恢复提示里选「先留着，下次再恢复」= 明确要求保留这份草稿。
// CRASH-03 只让 endSession 认 keep，另外两个出口照样能把唯一副本清掉：
//   ① 同一章继续写作 → 30s 周期草稿 writeDraft 重写元数据（旧实现不带 keep）→ 正文被新内容覆盖；
//   ② 改几个字 Ctrl+S → noteSaved 按书 + 章走 removeFor → 直接 unlink。
// 现在两个出口都先读 keep：写入拒绝（回 DRAFT_KEPT，渲染层据此提示先处理保留草稿），删除拒绝
// （removed:0）。作者真的恢复这份草稿后（主进程 consumed 分支调 releaseKeep）草稿位才重新可写 ——
// 否则恢复后继续写作会永远写不进草稿位，崩溃时那段新正文只剩编辑区一份。
test('A3-CRASH-01：keep 草稿不被同章后续写入 / 保存回执覆盖或删除，恢复后才让位', async () => {
  const root = await newRoot();
  const store = storeAt(root, { pid: 6006, ownerToken: 'token-keep' });
  assert.equal((await store.beginSession()).ok, true);
  const written = await store.writeDraft(draft({ text: '崩溃前那一段唯一副本' }), { ownerToken: 'token-keep' });
  assert.equal(written.ok, true);
  assert.deepEqual(await store.markKeep(written.draftId), { ok: true, kept: 1 });

  // ① 继续写作：周期草稿要写同一章的新正文 —— 不许覆盖保留草稿。
  const blocked = await store.writeDraft(
    draft({ text: '关掉恢复提示后继续写的新正文' }),
    { ownerToken: 'token-keep' }
  );
  assert.equal(blocked.ok, false, '保留草稿占着这一章：写入必须拒绝，不许静默覆盖');
  assert.equal(blocked.code, 'DRAFT_KEPT');
  const stillThere = await store.readDraft(written.draftId);
  assert.equal(stillThere.ok, true);
  assert.equal(stillThere.draft.text, '崩溃前那一段唯一副本', '被保留的正文一个字节都不许变');

  // ② 保存回执（noteSaved → removeFor）：按「书 + 章」删同样要尊重 keep。
  assert.deepEqual(
    await store.removeFor({ bookPath: BOOK, chapterId: 'ch_001' }),
    { ok: true, removed: 0, kept: 1 },
    '保存别的修改不等于处理了保留草稿'
  );
  assert.equal((await store.readDraft(written.draftId)).ok, true);

  // ③ 下次启动（新进程 / 新令牌）：仍列出、仍读得回 ——「下次再恢复」的承诺成立。
  const next = storeAt(root, { pid: 7007, ownerToken: 'token-next' });
  const began = await next.beginSession();
  assert.equal(began.abnormal, true, '上次没走完退出流程（模拟崩溃）');
  assert.equal(began.drafts.some((entry) => entry.draftId === written.draftId), true, '下次启动仍提示这份保留草稿');
  const readBack = await next.readDraft(written.draftId);
  assert.equal(readBack.ok, true);
  assert.equal(readBack.draft.text, '崩溃前那一段唯一副本');

  // ④ 作者恢复这份草稿（consumed 分支 releaseKeep）后草稿位让位：新周期草稿 / 保存回执恢复正常。
  assert.deepEqual(await next.releaseKeep(written.draftId), { ok: true, released: 1 });
  assert.deepEqual(await next.releaseKeep(written.draftId), { ok: true, released: 0 }, '重复清标记是幂等空操作');
  const rewritten = await next.writeDraft(draft({ text: '恢复后又写的新正文' }), { ownerToken: 'token-next' });
  assert.equal(rewritten.ok, true, '恢复之后这一章重新有崩溃草稿兜底');
  assert.equal(rewritten.draftId, written.draftId, '仍是同一个草稿位（书 + 章）');
  assert.deepEqual(
    await next.removeFor({ bookPath: BOOK, chapterId: 'ch_001' }),
    { ok: true, removed: 1 },
    '恢复后保存回执照常删'
  );
  assert.equal((await next.readDraft(written.draftId)).ok, false);
});

// A3-CRASH-02（第三轮审计·中）：渲染进程崩溃后，窗口 X / 崩溃对话框「关闭这个窗口」都会直接
// destroy 最后一扇窗 → will-quit → endSession。这不是「干净退出」：崩溃现场的未保存正文只有草稿
// 里那一份（编辑区已随渲染进程没了），按 ownerToken 删掉 = 下次启动不再提示、唯一副本消失。
// 主进程在 render-process-gone 后调 markUnclean()；endSession 见标记就保留本进程草稿与运行标记
// （下次启动据此判「上次没走完退出流程」），普通干净退出仍照旧清。
test('A3-CRASH-02：崩溃会话（unclean）退出不删本进程草稿；干净退出照旧清', async () => {
  const root = await newRoot();
  const store = storeAt(root, { pid: 8008, ownerToken: 'token-crash' });
  assert.equal((await store.beginSession()).ok, true);
  const crashed = await store.writeDraft(draft({ text: '崩溃现场唯一正文' }), { ownerToken: 'token-crash' });
  assert.equal(crashed.ok, true);

  // 渲染进程崩溃 → 主进程给仓库打「本次会话不干净」标记 → 从崩溃对话框关窗走到 will-quit。
  store.markUnclean();
  const closed = await store.endSession();
  assert.equal(closed.ok, true);
  assert.equal(closed.cleared, 0, 'unclean 会话的退出不许把崩溃现场当干净退出清掉');
  const keptRead = await store.readDraft(crashed.draftId);
  assert.equal(keptRead.ok, true);
  assert.equal(keptRead.draft.text, '崩溃现场唯一正文');
  assert.equal(
    fsSync.existsSync(path.join(store.dir, draftLib.SESSION_FILE_NAME)),
    true,
    '运行标记也留着：下次启动据此判上次没走完退出流程'
  );

  // 下次启动：草稿仍在列表里，作者还能选恢复。
  const next = storeAt(root, { pid: 9009, ownerToken: 'token-next' });
  const began = await next.beginSession();
  assert.equal(began.abnormal, true, '崩溃后的退出不算干净退出');
  assert.equal(began.drafts.some((entry) => entry.draftId === crashed.draftId), true);
  const readBack = await next.readDraft(crashed.draftId);
  assert.equal(readBack.ok, true);
  assert.equal(readBack.draft.text, '崩溃现场唯一正文');
  await next.endSession();

  // 对照：没崩溃过的普通干净退出仍按旧口径清本进程草稿。
  const cleanRoot = await newRoot();
  const clean = storeAt(cleanRoot, { pid: 1010, ownerToken: 'token-clean' });
  await clean.beginSession();
  const normal = await clean.writeDraft(draft({ chapterId: 'ch_clean', text: '正常写' }), { ownerToken: 'token-clean' });
  const normalClosed = await clean.endSession();
  assert.equal(normalClosed.cleared, 1, '没崩溃过：干净退出照旧清本进程草稿');
  assert.equal((await clean.readDraft(normal.draftId)).ok, false);

  // 关掉崩溃草稿开关时走 forceClear：即使本次会话崩溃过，也要把草稿目录清干净（默认关 = 不留数据）。
  const forceRoot = await newRoot();
  const forced = storeAt(forceRoot, { pid: 1111, ownerToken: 'token-force' });
  await forced.beginSession();
  const forcedDraft = await forced.writeDraft(
    draft({ chapterId: 'ch_force', text: '关开关前写的' }),
    { ownerToken: 'token-force' }
  );
  forced.markUnclean();
  const purged = await forced.endSession({ forceClear: true });
  assert.equal(purged.ok, true);
  assert.equal(purged.cleared, 1, 'forceClear：关掉开关要清掉草稿');
  assert.equal((await forced.readDraft(forcedDraft.draftId)).ok, false);
});

// A4-CRASH-01（第四轮审计·中）：prune 是第三条清理通道，两条清理分支都不读 keep —— 作者选了
// 「先留着，下次再恢复」的那份唯一未保存正文，会在 8 天后启动时被当过期草稿静默 unlink，或在同一
// 会话继续写满 9 个不同章节后被 8 份轮转挤掉。这里钉死：保留草稿既不过期，也不被轮转挤掉。
test('A4-CRASH-01：keep 草稿不受 7 天过期约束，8 天后启动仍提示恢复', async () => {
  const root = await newRoot();
  const first = storeAt(root, {
    pid: 1212,
    ownerToken: 'token-keep',
    now: () => new Date('2026-11-17T21:00:00.000Z')
  });
  assert.equal((await first.beginSession()).ok, true);
  const kept = await first.writeDraft(draft({ text: '先留着、8 天后还要恢复的唯一副本' }), { ownerToken: 'token-keep' });
  assert.equal(kept.ok, true);
  assert.deepEqual(await first.markKeep(kept.draftId), { ok: true, kept: 1 });
  assert.equal((await first.endSession()).cleared, 0, '带保留标记的草稿干净退出不删');

  // 8 天后启动：beginSession → scan → prune 的过期分支以前只看 at，保留草稿被静默删掉。
  const later = storeAt(root, {
    pid: 1313,
    ownerToken: 'token-later',
    now: () => new Date('2026-11-25T21:00:00.000Z')
  });
  const began = await later.beginSession();
  assert.equal(began.ok, true);
  assert.equal(
    began.drafts.some((entry) => entry.draftId === kept.draftId),
    true,
    '保留草稿不过期：8 天后启动仍要提示恢复'
  );
  const readBack = await later.readDraft(kept.draftId);
  assert.equal(readBack.ok, true, '作者明确要留的那份正文不许被 prune 静默删掉');
  assert.equal(readBack.draft.text, '先留着、8 天后还要恢复的唯一副本');
  await later.endSession();
});

test('A4-CRASH-01：keep 草稿不被 8 份轮转挤掉，也不占普通草稿的轮转名额', async () => {
  const root = await newRoot();
  const store = storeAt(root, {
    pid: 1414,
    ownerToken: 'token-rot',
    now: () => new Date('2026-11-17T22:30:00.000Z')
  });
  assert.equal((await store.beginSession()).ok, true);
  const kept = await store.writeDraft(
    draft({ chapterId: 'ch_keep', chapterName: '保留章', text: '第 1 章那份保留草稿', at: '2026-11-17T21:00:00.000Z' }),
    { ownerToken: 'token-rot' }
  );
  assert.equal(kept.ok, true);
  assert.deepEqual(await store.markKeep(kept.draftId), { ok: true, kept: 1 });

  // 同一会话继续写 8 个不同章节：写路径每次末尾都 prune（只留最近 8 份）。
  for (let i = 1; i <= 8; i += 1) {
    const written = await store.writeDraft(
      draft({
        chapterId: `ch_${String(i).padStart(3, '0')}`,
        chapterName: `第 ${i} 章`,
        chapterIndex: i,
        text: `另一章的周期草稿 ${i}`,
        at: `2026-11-17T22:0${i}:00.000Z`
      }),
      { ownerToken: 'token-rot' }
    );
    assert.equal(written.ok, true);
  }

  const keptRead = await store.readDraft(kept.draftId);
  assert.equal(keptRead.ok, true, '保留草稿不许被轮转当最旧的一份挤掉');
  assert.equal(keptRead.draft.text, '第 1 章那份保留草稿');
  const list = await store.listDrafts();
  const normal = list.filter((entry) => entry.draftId !== kept.draftId);
  assert.equal(normal.length, 8, '8 份轮转名额只算普通草稿：保留草稿不把别的章草稿提前挤掉');
  assert.equal(list.some((entry) => entry.draftId === kept.draftId), true, '保留草稿仍在列表里');
});

// A4-CRASH-03（第四轮审计·低）：设置里关掉崩溃草稿 = 「不留数据」，但 forceClear 以前只跳过 unclean
// 闸，后续仍按 ownerToken / keep 过滤 —— 作者选过「先留着」的那份（可达 500 万字）和上次运行留下的
// 草稿会永久留在 crash-drafts：关掉后 crash:* 全 DISABLED、不再 prune，界面看不到也删不掉。
// 现在 forceClear 清目录里的每一份草稿（注释与 E2E 的承诺）。
test('A4-CRASH-03：forceClear 清掉全部草稿（含 keep / 上次运行留下的）', async () => {
  const root = await newRoot();
  const first = storeAt(root, { pid: 1501, ownerToken: 'token-old' });
  await first.beginSession();
  const oldDraft = await first.writeDraft(draft({ chapterId: 'ch_old', text: '上次运行留下的' }), {
    ownerToken: 'token-old'
  });
  await first.markKeep(oldDraft.draftId);

  const second = storeAt(root, { pid: 1602, ownerToken: 'token-new' });
  await second.beginSession();
  const ownDraft = await second.writeDraft(draft({ chapterId: 'ch_new', text: '本次运行的' }), {
    ownerToken: 'token-new'
  });
  assert.equal(ownDraft.ok, true);

  const purged = await second.endSession({ forceClear: true });
  assert.equal(purged.ok, true);
  assert.equal(purged.cleared, 2, 'keep 草稿与上次运行的草稿都要清掉（关开关 = 不留数据）');
  assert.equal(fsSync.existsSync(path.join(second.dir, draftLib.SESSION_FILE_NAME)), false, '运行标记也删');
  const left = await second.listDrafts();
  assert.deepEqual(left, [], '一份草稿都不许留在 crash-drafts');
  const files = fsSync.readdirSync(second.dir).filter((name) => name !== draftLib.SESSION_FILE_NAME);
  assert.deepEqual(files, [], '目录里不许再有任何草稿文件（元数据 / 正文 / 临时文件）');
});

// A4U-11（待确认→确认）：草稿临时文件以前用 'w'（截断）打开 —— 同名文件存在（或是指向别处的链接）
// 时会被静默清空 / 顺着链接写穿。改用 'wx'：预置同名文件 / 链接就直接失败（EEXIST），走既有
// { ok:false } 失败路径，一个字都不覆盖。
test('A4U-11：草稿临时文件用 wx 打开（预置同名文件 / 链接不覆盖，失败只回 ok:false）', async () => {
  const root = await newRoot();
  const flags = [];
  const seen = {
    ...failingFs(),
    open: async (file, flag) => {
      if (String(file).includes('.tmp-')) flags.push(flag);
      return fsp.open(file, flag);
    }
  };
  const store = storeAt(root, { fs: seen, pid: 7711, ownerToken: 'token-wx' });
  await store.beginSession();
  const saved = await store.writeDraft(draft({ text: '不覆盖别人' }), { ownerToken: 'token-wx' });
  assert.equal(saved.ok, true);
  assert.ok(flags.length >= 1, '写草稿要真的开临时文件');
  assert.ok(flags.every((flag) => flag === 'wx'), '临时文件必须用 wx（实际：' + JSON.stringify(flags) + '）');

  // 预置同名文件 / 链接：EEXIST 必须按失败返回，不覆盖、不抛
  const blocker = {
    ...failingFs(),
    open: async (file, flag) => {
      if (String(file).includes('.tmp-')) {
        const err = new Error('已存在');
        err.code = 'EEXIST';
        throw err;
      }
      return fsp.open(file, flag);
    }
  };
  const blocked = storeAt(root, { fs: blocker, pid: 7712, ownerToken: 'token-blocked' });
  await blocked.beginSession();
  const result = await blocked.writeDraft(draft({ text: '这次写不进去' }), { ownerToken: 'token-blocked' });
  assert.equal(result.ok, false, '临时文件撞名 / 撞链接要如实失败');
  assert.equal(result.code, 'EEXIST');
  const list = await blocked.listDrafts();
  assert.ok(!list.some((entry) => entry.body === '这次写不进去'), '失败时不许落半份草稿');
});
