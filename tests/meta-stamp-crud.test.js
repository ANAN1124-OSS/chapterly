// I2（三审·中）：书目单条 CRUD 的「读时拍身份、写前核对」。
//
// 背景：同一份 书目.json 的写通道，外部改动保护（expectedStamp 读时拍 size + mtimeMs、写前核对，
// 不一致拒 META_CHANGED）以前只有保存链与批量 / 整本类有；全部单条 CRUD（改名 / 建章 / 改章名 /
// 卷操作 / move 族 / 更新书籍信息 / 编号方式 / setLastOpenChapter / 删章 / 撤销删章…）不带 stamp，
// 只靠 withBookLock 串进程内写入 —— 同步盘 / 记事本在「读 meta → 写 meta」的间隙改了书目，会被
// 内存快照整份静默覆盖，旧版只剩 .bak 一代。
//
// 本文件钉两件事：
//   ① 行为：外部改动发生在间隙里 → 抛 META_CHANGED（或包着它的 batchFailure，如 DELETE_FAILED），
//     外部那一版逐字节保留、.bak 不轮换、建章 / 删章不留半成品；
//   ② 机器清单：单条 CRUD 一律走 writeBookMetaChecked（stampOfMeta → expectedStamp），
//     批量 / 整本类继续显式传 expectedStamp —— 新增单条写入口漏用就红。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

const storage = require('../core/storage');
const tmpCleanup = require('./tmp-cleanup');

const mkTmp = (prefix = 'cw-stamp-') => tmpCleanup.mkTmp(prefix);

const STORAGE_SOURCE = fsSync
  .readFileSync(path.join(__dirname, '..', 'core', 'storage.js'), 'utf8')
  .replace(/\r\n/g, '\n');

// 取一个顶层函数的函数体：从 `async function X(` / `function X(` 到下一个顶格 `}\n`。
function topLevelBody(name) {
  const start = STORAGE_SOURCE.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.notEqual(start, -1, `storage.js 找不到 ${name}`);
  const end = STORAGE_SOURCE.indexOf('\n}\n', start);
  return end < 0 ? STORAGE_SOURCE.slice(start) : STORAGE_SOURCE.slice(start, end);
}

async function makeBook(root) {
  return storage.createBook(root, '邮戳书');
}

const META_FILE = '书目.json';

// 在第 **2** 次 open(书目.json) 之前把文件替换成外部版本：
//   第 1 次是 readBookMeta（读时拍身份）；
//   第 2 次是 writeBookMeta 的写前核对 / 轮换读 —— 此刻文件已经是外部那一版，
//   与读时拍下的 stamp 不一致，正是 I2 要拦下的那个间隙。
async function withExternalMetaRewrite(metaPath, externalText, fn) {
  const realOpen = fs.open;
  let opens = 0;
  let rewritten = false;
  fs.open = async function patched(file, flags, ...rest) {
    if (path.resolve(String(file)) === path.resolve(metaPath)) {
      opens += 1;
      if (opens === 2 && !rewritten) {
        rewritten = true;
        const handle = await realOpen.call(fs, metaPath, 'w');
        try {
          await handle.writeFile(externalText, 'utf8');
        } finally {
          await handle.close();
        }
      }
    }
    return realOpen.call(fs, file, flags, ...rest);
  };
  try {
    return await fn();
  } finally {
    fs.open = realOpen;
  }
}

// 外部版本：合法 JSON（同步盘 / 记事本改过的那一版），标题带标记、体积明显不同。
function externalMetaText(meta) {
  return `${JSON.stringify({ ...meta, title: '外部改过的书名', externalMarker: 'x'.repeat(200) }, null, 2)}\n`;
}

const readRaw = (file) => fs.readFile(file, 'utf8');

// .bak 的现状（不存在 = null）：用来钉「拒绝时 .bak 不轮换」。
async function bakState(bookPath) {
  try {
    return await readRaw(path.join(bookPath, '书目.json.bak'));
  } catch {
    return null;
  }
}

// 在间隙里改外部版本时要认真实错误；返回 { outcome, error }。
async function runWithExternalChange(bookPath, externalText, run) {
  const metaPath = path.join(bookPath, META_FILE);
  let outcome = null;
  let error = null;
  await withExternalMetaRewrite(metaPath, externalText, async () => {
    try {
      outcome = await run();
    } catch (err) {
      error = err;
    }
  });
  return { outcome, error, externalText };
}

test('I2：renameBook 在读写间隙被外部改过 → META_CHANGED，外部版本逐字节保留、.bak 不轮换', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const bakBefore = await bakState(bookPath);

  const { error, externalText } = await runWithExternalChange(bookPath, externalMetaText(meta), () =>
    storage.renameBook(bookPath, '改名后的书')
  );
  assert.ok(error, '必须拒绝这次改名');
  assert.equal(error.code, 'META_CHANGED');
  assert.match(error.message, /被应用外的程序改过/);
  assert.equal(error.message.includes(root), false, '错误文案不带本机完整路径');
  assert.equal(await readRaw(path.join(bookPath, META_FILE)), externalText, '外部那一版逐字节保留');
  assert.equal(await bakState(bookPath), bakBefore, '.bak 不许轮换（拒绝必须早于备份）');
});

test('I2：建章在间隙被外部改过 → META_CHANGED，新章节文件不留在书里', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const before = (await fs.readdir(bookPath)).sort();
  const bakBefore = await bakState(bookPath);

  const { error, externalText } = await runWithExternalChange(bookPath, externalMetaText(meta), () =>
    storage.createChapterWithText(bookPath, { insertIndex: 1, name: '新章', text: '正文' })
  );
  assert.ok(error);
  assert.equal(error.code, 'META_CHANGED');
  assert.deepEqual((await fs.readdir(bookPath)).sort(), before, '建章失败：不留新章节文件');
  assert.equal(await readRaw(path.join(bookPath, META_FILE)), externalText, '外部版本保留');
  assert.equal(await bakState(bookPath), bakBefore, '.bak 不许轮换');
});

test('I2：改章名 / 章节状态备注 / 书籍信息 / 编号方式 / setLastOpenChapter 都带写前核对', async () => {
  const root = await mkTmp();
  const items = [
    {
      name: 'renameChapter',
      make: async (bookPath) => storage.readBookMeta(bookPath),
      run: (bookPath, meta) => storage.renameChapter(bookPath, meta.chapters[0].id, '新章名'),
      expect: (result) => assert.equal(result.ok, true)
    },
    {
      name: 'updateChapterMeta',
      make: async (bookPath) => storage.readBookMeta(bookPath),
      run: (bookPath, meta) => storage.updateChapterMeta(bookPath, meta.chapters[0].id, { status: 'done', note: '备注' })
    },
    {
      name: 'updateBookInfo',
      make: async (bookPath) => storage.readBookMeta(bookPath),
      run: (bookPath) => storage.updateBookInfo(bookPath, { author: '作者' })
    },
    {
      name: 'setChapterNumbering',
      make: async (bookPath) => storage.readBookMeta(bookPath),
      run: (bookPath) => storage.setChapterNumbering(bookPath, 'volume')
    },
    {
      name: 'setLastOpenChapter',
      // setLastOpenChapter 只在「目标章与当前记录不同」时才写盘：先建第二章，再切过去。
      make: async (bookPath) => {
        await storage.createChapter(bookPath, 1, '第二章');
        return storage.readBookMeta(bookPath);
      },
      run: (bookPath, meta) => storage.setLastOpenChapter(bookPath, meta.chapters[1].id)
    }
  ];
  for (const item of items) {
    const { path: bookPath } = await makeBook(root);
    const meta = await item.make(bookPath);
    const bakBefore = await bakState(bookPath);
    const { outcome, error, externalText } = await runWithExternalChange(bookPath, externalMetaText(meta), () =>
      item.run(bookPath, meta)
    );
    if (item.name === 'setLastOpenChapter') {
      // 它本来就是「尽力而为」的切章记忆：错误被吞成 { ok:false, code }，但绝不能假装成功。
      assert.equal(error, null);
      assert.equal(outcome.ok, false, 'setLastOpenChapter 不许假装成功');
      assert.equal(outcome.code, 'META_CHANGED');
    } else {
      assert.ok(error, `${item.name} 必须拒绝这次写入`);
      assert.equal(error.code, 'META_CHANGED', `${item.name}: ${error.message}`);
    }
    assert.equal(await readRaw(path.join(bookPath, META_FILE)), externalText, `${item.name}：外部版本保留`);
    assert.equal(await bakState(bookPath), bakBefore, `${item.name}：.bak 不许轮换`);
  }
});

test('I2：卷三操作（建 / 改名 / 删 / 排序）在间隙被外部改过都拒绝', async () => {
  const root = await mkTmp();
  const items = [
    { name: 'createVolume', run: (bookPath) => storage.createVolume(bookPath, '新卷') },
    { name: 'renameVolume', run: (bookPath, ids) => storage.renameVolume(bookPath, ids.volumeId, '卷改名') },
    { name: 'deleteVolume', run: (bookPath, ids) => storage.deleteVolume(bookPath, ids.volumeId) },
    { name: 'moveVolume', run: (bookPath, ids) => storage.moveVolume(bookPath, ids.volumeId, 0) }
  ];
  for (const item of items) {
    const { path: bookPath } = await makeBook(root);
    // 先建两卷（建卷本身也会写书目，所以放在补丁之外），再在间隙里改外部版本。
    await storage.createVolume(bookPath, '第一卷');
    const second = await storage.createVolume(bookPath, '第二卷');
    const meta = await storage.readBookMeta(bookPath);
    const ids = { volumeId: second.volume.id };
    const bakBefore = await bakState(bookPath);
    const { error, externalText } = await runWithExternalChange(bookPath, externalMetaText(meta), () =>
      item.run(bookPath, ids)
    );
    assert.ok(error, `${item.name} 必须拒绝`);
    assert.equal(error.code, 'META_CHANGED', `${item.name}: ${error.message}`);
    assert.equal(await readRaw(path.join(bookPath, META_FILE)), externalText, `${item.name}：外部版本保留`);
    assert.equal(await bakState(bookPath), bakBefore, `${item.name}：.bak 不许轮换`);
  }
});

test('I2：move 族（拖拽排序 / 跨卷移动 / 移到指定章之前）都带写前核对', async () => {
  const root = await mkTmp();
  const items = [
    { name: 'moveChapter', run: (bookPath, ctx) => storage.moveChapter(bookPath, ctx.firstId, 1) },
    { name: 'moveChapterToVolume', run: (bookPath, ctx) => storage.moveChapterToVolume(bookPath, ctx.firstId, null) },
    { name: 'moveChapterTo', run: (bookPath, ctx) => storage.moveChapterTo(bookPath, ctx.firstId, null, ctx.secondId) }
  ];
  for (const item of items) {
    const { path: bookPath } = await makeBook(root);
    await storage.createChapter(bookPath, 1, '第二章');
    const meta = await storage.readBookMeta(bookPath);
    const ctx = { firstId: meta.chapters[0].id, secondId: meta.chapters[1].id };
    const bakBefore = await bakState(bookPath);
    const { error, externalText } = await runWithExternalChange(bookPath, externalMetaText(meta), () =>
      item.run(bookPath, ctx)
    );
    assert.ok(error, `${item.name} 必须拒绝`);
    assert.equal(error.code, 'META_CHANGED', `${item.name}: ${error.message}`);
    assert.equal(await readRaw(path.join(bookPath, META_FILE)), externalText, `${item.name}：外部版本保留`);
    assert.equal(await bakState(bookPath), bakBefore, `${item.name}：.bak 不许轮换`);
  }
});

test('I2：删章在间隙被外部改过 → 章节文件回滚 + DELETE_FAILED 说明，外部版本保留', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const target = meta.chapters[0];
  const bakBefore = await bakState(bookPath);

  const { error, externalText } = await runWithExternalChange(bookPath, externalMetaText(meta), () =>
    storage.deleteChapter(bookPath, target.id)
  );
  assert.ok(error);
  assert.equal(error.code, 'DELETE_FAILED');
  assert.match(error.message, /被应用外的程序改过/);
  assert.match(error.message, /已经放回原处|现在在/);
  assert.equal(await readRaw(path.join(bookPath, META_FILE)), externalText, '外部版本保留');
  assert.equal(await storage.exists(path.join(bookPath, target.file)), true, '章节文件必须回滚回书里');
  assert.equal(await bakState(bookPath), bakBefore, '.bak 不许轮换');
});

test('I2：撤销删章在间隙被外部改过 → 文件回滚 + RESTORE_FAILED，外部版本保留', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const target = meta.chapters[0];
  const deleted = await storage.deleteChapter(bookPath, target.id);
  const afterDelete = await storage.readBookMeta(bookPath);
  const bakBefore = await bakState(bookPath);

  const { error, externalText } = await runWithExternalChange(bookPath, externalMetaText(afterDelete), () =>
    storage.restoreDeletedChapterFromTrash(bookPath, {
      chapter: { id: target.id, file: target.file, name: target.name },
      trashName: path.basename(deleted.trashPath),
      index: 0
    })
  );
  assert.ok(error, '必须拒绝这次撤销');
  assert.ok(['RESTORE_FAILED', 'META_CHANGED'].includes(error.code), `错误码：${error.code}`);
  assert.match(error.message, /被应用外的程序改过/);
  assert.equal(await readRaw(path.join(bookPath, META_FILE)), externalText, '外部版本保留');
  assert.equal(await storage.exists(path.join(bookPath, target.file)), false, '回滚后书里没有这一章（仍在 _trash）');
  assert.equal(await bakState(bookPath), bakBefore, '.bak 不许轮换');
});

// A3-STORAGE-04（第三轮审计·低）：expectedStamp 以前只有 size + mtimeMs —— 同尺寸 + 同时间戳刻度的
// 外部改写（还原 mtime 的工具 / NTFS 约 15.6ms 刻度 / 同步盘保留时间戳）完全看不出来，内存快照会把
// 外部那一版整份静默覆盖（正文不丢，但章节表 / 分卷 / 书籍信息的改动没了）。现在读时顺手算首尾采样
// 指纹（与 core/chapter-fingerprint 同一口径），写前在同一个句柄上比对。
test('A3-STORAGE-04：同尺寸同 mtime 的外部改写也会被 META_CHANGED 拦下', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await makeBook(root);
  const metaPath = path.join(bookPath, META_FILE);
  const original = await readRaw(metaPath);
  assert.ok(original.includes('邮戳书'), '前置：书目里带着书名');
  const t1 = original.replace('邮戳书', '邮戳言');
  const t2 = original.replace('邮戳书', '邮戳星');
  assert.equal(Buffer.byteLength(t1), Buffer.byteLength(t2), '用例前提：两份外部版本字节数完全相同');
  // 定格到整秒，绕开 NTFS 亚毫秒刻度：读时与写前看到的 mtimeMs 完全一样。
  const stampDate = new Date(Math.floor((await fs.stat(metaPath)).mtimeMs / 1000) * 1000);
  await fs.writeFile(metaPath, t1, 'utf8');
  await fs.utimes(metaPath, stampDate, stampDate);

  const snap = await storage.readBookMeta(bookPath); // 读时拍身份（指纹 = t1）
  const stamp = storage.stampOfMeta(snap);
  assert.ok(stamp && stamp.fingerprint, '读侧身份必须带内容指纹（否则同 size + 同 mtime 只看 surface）');
  const before = await fs.stat(metaPath);

  // 间隙里外部等长改写，并把 mtime 还原成同一刻度
  await fs.writeFile(metaPath, t2, 'utf8');
  await fs.utimes(metaPath, stampDate, stampDate);
  const after = await fs.stat(metaPath);
  assert.equal(after.size, before.size, '用例前提：字节数不变');
  assert.equal(after.mtimeMs, before.mtimeMs, '用例前提：mtime 同一刻度（旧口径完全看不出来）');

  // ① 单条 CRUD / 保存链口径（不轮换 .bak）
  await assert.rejects(
    () => storage.writeBookMeta(bookPath, { ...snap, title: '墨迹' }, { expectedStamp: stamp }),
    (err) => err.code === 'META_CHANGED',
    '同尺寸同 mtime 的外部改写也必须拒绝回写'
  );
  assert.equal(await readRaw(metaPath), t2, '外部那一版逐字节保留（没有被静默覆盖）');

  // ② 轮换 .bak 的保存分支同样要比指纹
  await assert.rejects(
    () => storage.writeBookMeta(bookPath, { ...snap, title: '墨迹' }, { expectedStamp: stamp, rotateBak: true }),
    (err) => err.code === 'META_CHANGED',
    '轮换分支也要拦'
  );

  // ③ 没有外部改写时同一份快照照常写盘（指纹比对不许误拦）
  const clean = await storage.readBookMeta(bookPath);
  await storage.writeBookMeta(bookPath, { ...clean, title: '墨迹' }, { expectedStamp: storage.stampOfMeta(clean) });
  assert.equal((await storage.readBookMeta(bookPath)).title, '墨迹');
});

// A4-STORAGE-01（第四轮审计·中）：读侧身份指纹用「带 encoding:'utf8' 读出来的字符串」重新编码，
// 写侧轮换分支用磁盘原始字节 —— 合法 UTF-8 下两份字节相等，非 UTF-8（ANSI/GBK 书目，非法字节落在
// JSON 字符串里，JSON.parse 仍成功）就永远不等：结构性保存（增删改章，每次必轮换 .bak）永久
// META_CHANGED，提示「再按一次保存」也永远无效。这里用等长的非法 UTF-8 字节替换书名，钉住
// 「结构保存照常成功」；size / mtime 不变，排除「本来就会被 size 拦下」的干扰。
test('A4-STORAGE-01：非 UTF-8 书目（字符串内非法字节）也能通过读时身份写回，不再永久 META_CHANGED', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await makeBook(root);
  const metaPath = path.join(bookPath, META_FILE);
  const original = await fs.readFile(metaPath);
  const titleBytes = Buffer.from('邮戳书', 'utf8');
  const at = original.indexOf(titleBytes);
  assert.ok(at > 0, '前置：书目里带着书名（按 UTF-8 找到那段字节）');
  const broken = Buffer.from(original);
  for (let i = 0; i < titleBytes.length; i += 1) broken[at + i] = 0xff; // 0xFF 不是任何合法 UTF-8 序列的首字节
  assert.equal(broken.length, original.length, '用例前提：字节数不变（排除 size 变化导致的必然拒绝）');
  await fs.writeFile(metaPath, broken);
  const stampDate = new Date(Math.floor((await fs.stat(metaPath)).mtimeMs / 1000) * 1000);
  await fs.utimes(metaPath, stampDate, stampDate);

  // 读侧照常解析（U+FFFD 替换非法字节；JSON 结构没坏）。
  const snap = await storage.readBookMeta(bookPath);
  const stamp = storage.stampOfMeta(snap);
  assert.ok(stamp && stamp.fingerprint, '读侧身份必须带内容指纹');

  // 结构性保存（建章，必走 .bak 轮换分支）：旧实现下读写两侧指纹口径不同 → 永久 META_CHANGED。
  const created = await storage.createChapter(bookPath, 1, '第二章');
  assert.equal(created.chapter.name, '第二章');
  const after = await storage.readBookMeta(bookPath);
  assert.equal(after.chapters.length, 2, '非 UTF-8 书目也要能正常建章（不再永久 META_CHANGED）');
  assert.equal(after.chapters[1].name, '第二章');
  assert.equal(
    await storage.exists(path.join(bookPath, created.chapter.file)),
    true,
    '章节文件与新书目都要真的落盘'
  );

  // 回归：同一份非 UTF-8 书目上的普通（不轮换）写盘也不许误拦 —— 读写两侧必须同一口径。
  const fresh = await storage.readBookMeta(bookPath);
  await storage.writeBookMeta(bookPath, { ...fresh, title: '外部改过的书名' }, { expectedStamp: storage.stampOfMeta(fresh) });
  assert.equal((await storage.readBookMeta(bookPath)).title, '外部改过的书名');
});

// A3-STORAGE-05（第三轮审计·低）：写前核对里「书目被删 / 移走」与「书目被改过」共用 META_CHANGED，
// 但两者的恢复路径完全不同：被改过 → 重读最新书目即可；被删掉 → 再按一次保存会撞 NO_BOOK（读侧
// 根本没有书目可读），必须先用书架上的修复入口从 .bak 恢复 / 按目录重建。缺失单独回 META_MISSING，
// 文案指向修复入口，也不许重建影子书目。
test('A3-STORAGE-05：书目被外部删掉时回 META_MISSING（独立码 + 指向修复入口的文案）', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const stamp = storage.stampOfMeta(meta);
  await fs.rm(path.join(bookPath, META_FILE));
  const err = await storage
    .writeBookMeta(bookPath, { ...meta, title: '改名' }, { expectedStamp: stamp })
    .then(() => null, (e) => e);
  assert.ok(err, '书目不在时必须拒绝写盘');
  assert.equal(err.code, 'META_MISSING', '「被删掉」要有独立错误码，不能混进 META_CHANGED');
  assert.match(err.message, /修复/, '文案要指向书架上的修复入口');
  assert.match(err.message, /\.bak/, '要点明可以从 .bak 恢复');
  assert.equal(/再按一次保存/.test(err.message), false, '缺失场景不许再让人「再按一次保存」（第二次会撞 NO_BOOK）');
  assert.equal(await storage.exists(path.join(bookPath, META_FILE)), false, '拒绝时不许重建影子书目');
  assert.equal(await storage.exists(bookPath), true, '书文件夹在：拒绝时也不许删它');
});

// 机器清单（T7 方向）：单条 CRUD 的写盘只许走 writeBookMetaChecked（stampOfMeta → expectedStamp）；
// 批量 / 整本类继续在自己的长流程里显式传 expectedStamp。新增单条写入口漏用就红。
test('I2 机器清单：单条 CRUD 一律走 writeBookMetaChecked，批量类显式传 expectedStamp', () => {
  const CRUD = [
    'createChapterWithText',
    'createVolume',
    'renameVolume',
    'deleteVolume',
    'moveChapterToVolume',
    'moveChapterTo',
    'moveVolume',
    'renameChapter',
    'updateChapterMeta',
    'updateBookInfo',
    'setChapterNumbering',
    'deleteChapter',
    'restoreDeletedChapterFromTrash',
    'moveChapter',
    'renameBook',
    'setLastOpenChapter',
    'persistCharsAfterFailure'
  ];
  for (const name of CRUD) {
    const body = topLevelBody(name);
    assert.ok(body.includes('writeBookMetaChecked(bookPath'), `${name} 必须走 writeBookMetaChecked（读时拍身份、写前核对）`);
    assert.equal(/await writeBookMeta\(bookPath/.test(body), false, `${name} 不许再直接 writeBookMeta（会绕过写前核对）`);
  }
  // 批量 / 整本类：各自的长流程里显式把 stamp 传下去（入口不同、语义相同）
  for (const name of [
    'replaceInBook',
    'formatBook',
    'restoreReplaceBackup',
    'restoreHistoryFile',
    'restoreHistoryGroup'
  ]) {
    const body = topLevelBody(name);
    assert.ok(body.includes('expectedStamp: stampOfMeta(meta)'), `${name} 必须显式传 expectedStamp`);
  }
  // helper 只有一份实现：显式 stamp 优先，缺省回落到 meta 自己身上的身份
  const helper = topLevelBody('writeBookMetaChecked');
  assert.match(helper, /expectedStamp: stamp \|\| stampOfMeta\(meta\)/, 'helper 是唯一接线点');
});
