const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const storage = require('../core/storage');
const repair = require('../core/repair');
const { sleep } = require('../core/common');

const tmpCleanup = require('./tmp-cleanup');

// TB-02：临时目录统一经 tests/tmp-cleanup.js 的 mkTmp（mkdtemp + 登记回收）。
const mkTmp = (prefix = 'cw-repair-') => tmpCleanup.mkTmp(prefix);

test('从目录 txt 重建：按创建序号排序、名字回填、损坏 json 被保留', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '旧书');
  await fs.mkdir(bookPath);
  // 故意打乱文件，模拟目录顺序和章节顺序不同
  await fs.writeFile(path.join(bookPath, '003-夜雨.txt'), '夜雨正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '002-未命名.txt'), '', 'utf8');
  await fs.writeFile(path.join(bookPath, '书目.json'), '{ 坏掉了', 'utf8');

  const res = await repair.rebuildFromFiles(bookPath);
  assert.equal(res.count, 3);
  assert.deepEqual(res.meta.chapters.map((c) => c.file), ['001-起风.txt', '002-未命名.txt', '003-夜雨.txt']);
  assert.deepEqual(res.meta.chapters.map((c) => c.name), ['起风', '', '夜雨']);
  assert.equal(res.meta.fileSeq, 3);
  // 损坏的 json 被改名为 .corrupt-*，不是被删掉
  const files = await fs.readdir(bookPath);
  assert.ok(files.some((f) => f.startsWith('书目.json.corrupt-')), '损坏文件应被保留');
  // 重建后可以正常读取
  const meta = await storage.readBookMeta(bookPath);
  assert.equal(meta.chapters.length, 3);
  // 重建出来的书目也带当前格式版本；没有冲突副本时跳过数为 0
  assert.equal(meta.schemaVersion, 1);
  assert.equal(res.skippedConflicts, 0);
  assert.deepEqual(res.conflictCopies, []);
});

test('从目录重建：同步冲突副本不算章节，原样留在文件夹里', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '带冲突副本的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '002-夜雨.txt'), '夜雨正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '001-起风 (conflicted copy).txt'), '冲突副本里的旧稿', 'utf8');
  await fs.writeFile(path.join(bookPath, '书目-冲突副本.json'), '{"chapters":[]}', 'utf8');
  await fs.writeFile(path.join(bookPath, '书目.json'), '{ 坏掉了', 'utf8');

  const res = await repair.rebuildFromFiles(bookPath);
  assert.equal(res.count, 2);
  assert.deepEqual(res.meta.chapters.map((c) => c.file), ['001-起风.txt', '002-夜雨.txt']);
  // 只有 .txt 会参与「从目录重建」，所以只统计被跳过的 txt 冲突副本（书目副本本来就不算章节）
  assert.equal(res.skippedConflicts, 1);
  assert.deepEqual(res.conflictCopies, ['001-起风 (conflicted copy).txt']);
  // 冲突副本原样保留，没有被删掉或改名
  const files = await fs.readdir(bookPath);
  assert.ok(files.includes('001-起风 (conflicted copy).txt'));
  assert.ok(files.includes('书目-冲突副本.json'));
  assert.equal(await fs.readFile(path.join(bookPath, '001-起风 (conflicted copy).txt'), 'utf8'), '冲突副本里的旧稿');
});

test('从目录重建：点前缀 txt 不算章节，原样留在文件夹里（TC-2 / 五-M24）', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '带点前缀的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '002-夜雨.txt'), '夜雨正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '.notes.txt'), '作者的临时笔记', 'utf8');
  await fs.writeFile(path.join(bookPath, '._001-起风.txt'), Buffer.from([0x00, 0x05, 0x16, 0x07]));

  const res = await repair.rebuildFromFiles(bookPath);
  assert.equal(res.count, 2, '点前缀文件不是章节');
  assert.deepEqual(res.meta.chapters.map((c) => c.file), ['001-起风.txt', '002-夜雨.txt']);
  // 点前缀文件原样保留，不删不改（与 listTxtFilesDeep / copyAsBook 的排除口径一致）
  const files = await fs.readdir(bookPath);
  assert.ok(files.includes('.notes.txt'));
  assert.ok(files.includes('._001-起风.txt'));
});

test('从目录重建：只有冲突副本时给出可读错误，不产生书目', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '只有副本');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风 (conflicted copy).txt'), '旧稿', 'utf8');
  await assert.rejects(
    () => repair.rebuildFromFiles(bookPath),
    (err) => err.code === 'NO_FILES' && /同步冲突副本/.test(err.message)
  );
  assert.equal(await fs.access(path.join(bookPath, '书目.json')).then(() => true, () => false), false);
});

test('无 txt 时重建出 0 章书（不产生章节记录，书目可读）', async () => {
  // 2026-11-25 作者要求：新书 / 删空的书是 0 章合法状态，从目录重建也允许 0 章。
  const root = await mkTmp();
  const bookPath = path.join(root, '空目录');
  await fs.mkdir(bookPath);
  const res = await repair.rebuildFromFiles(bookPath);
  assert.equal(res.count, 0);
  const meta = await storage.readBookMeta(bookPath);
  assert.deepEqual(meta.chapters, []);
  assert.equal(meta.lastOpenChapterId, null);
  assert.equal(await fs.access(bookPath).then(() => true, () => false), true);
});

// REPAIR-01（2026-11-26 审计）：书文件夹被外部删掉（同步盘移走 / 资源管理器删除 / 挂载点掉线）后
// 「从目录重建」必须如实失败。旧实现：listTxtFiles 把 ENOENT 吞成「0 章」（0 章是 2026-11-25 起的
// 合法状态），换书目的写盘又默认 ensureDir —— 结果是 mkdir 把整个书文件夹重建出来、写一份只有
// 书目.json 的影子书，界面还报「已重建书目：0 章」。作者以为修好了，实际正文早已跟着目录一起不在了。
test('REPAIR-01：书文件夹已被外部删掉时拒绝重建，不凭空造影子书', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '被外部删掉的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '书目.json'), '{ 坏掉的书目', 'utf8');
  await fs.rm(bookPath, { recursive: true, force: true });

  await assert.rejects(
    () => repair.rebuildFromFiles(bookPath),
    (err) => {
      assert.ok(err instanceof storage.StorageError, '要给作者看得懂的 StorageError，不是裸 ENOENT');
      assert.equal(err.code, 'BOOK_DIR_MISSING');
      assert.match(err.message, /文件夹已经不在了/);
      return true;
    },
    '书文件夹已经不在时不许报「重建成功」'
  );
  // 一个字节都不写：目录不许被 mkdir 回来（否则书架会多出一本 0 章的影子书，正文却还在别处）
  assert.equal(
    await fs.access(bookPath).then(() => true, () => false),
    false,
    '书文件夹不许被重建出来'
  );
});

test('从 .bak 恢复：坏掉的书目换成上一版，坏文件被保留', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await storage.createBook(root, '恢复测试');
  // 制造一个 .bak：先改名一次（写入时自动生成 bak = 旧版）
  await storage.renameBook(bookPath, '恢复测试-第二版');
  // 现在把主文件写坏
  await fs.writeFile(path.join(bookPath, '书目.json'), '彻底坏掉', 'utf8');
  const res = await repair.restoreFromBak(bookPath);
  assert.equal(res.meta.title, '恢复测试');
  const files = await fs.readdir(bookPath);
  assert.ok(files.some((f) => f.startsWith('书目.json.corrupt-')));
  const meta = await storage.readBookMeta(bookPath);
  assert.equal(meta.title, '恢复测试');
});

test('没有 .bak 时给出可读错误', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await storage.createBook(root, '无备份');
  await assert.rejects(() => repair.restoreFromBak(bookPath), (err) => err.code === 'NO_BAK');
});

// CSTO-B-02（第五轮审计）：.bak 存在、只是被杀软 / 同步盘短暂占用（EBUSY / EACCES）时，
// 旧实现一律报 NO_BAK「没有找到」——作者会以为没备份、改走「从目录重建」而丢掉书目元数据。
// 只有 ENOENT 才是 NO_BAK；其余 IO 失败单独报 BAK_READ_FAILED。
test('CSTO-B-02：.bak 存在但读不了 → BAK_READ_FAILED，不误报「没有找到」', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await storage.createBook(root, '读不了的备份');
  await storage.renameBook(bookPath, '读不了的备份-第二版'); // 结构性写盘生成 .bak
  const bakPath = path.join(bookPath, '书目.json.bak');
  await fs.access(bakPath); // 用例前提：备份确实在
  const realOpen = fs.open;
  // STORAGE-01 起 .bak 走「同句柄读」（open → fstat → 同一句柄 readFile），注入点随实现挪到 open：
  // 模拟的还是同一件事 —— 备份文件在、只是被杀软 / 同步盘占着，打开就 EBUSY。
  fs.open = async (target, ...rest) => {
    if (String(target) === bakPath) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${target}'`), { code: 'EBUSY' });
    }
    return realOpen(target, ...rest);
  };
  let failed = null;
  try {
    failed = await repair.restoreFromBak(bookPath).then(() => null, (err) => err);
  } finally {
    fs.open = realOpen;
  }
  assert.ok(failed, '读不了 .bak 必须明确报错');
  assert.equal(failed.code, 'BAK_READ_FAILED', '不许冒充 NO_BAK');
  assert.match(failed.message, /暂时无法读取/);
  assert.match(failed.message, /关闭占用/);
  assert.equal(failed.message.includes(bookPath), false, '错误文案不带本机完整路径');
});

// V104（v1.8.0 WP-19）：.bak 也是「整份读进内存 → JSON.parse」的小文件，与 readBookMeta 同一条
// 独立上限（32 MB）。坏同步盘把 .bak 换成超大文件时以前会整份读进主进程；现在 stat 先拒绝。
test('从 .bak 恢复：.bak 超限 → BAK_TOO_LARGE，不读内容、坏书目与 .bak 一个字节不动', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await storage.createBook(root, '超大备份');
  await storage.renameBook(bookPath, '超大备份-第二版'); // 写入时自动生成 .bak（上一版）
  await fs.writeFile(path.join(bookPath, '书目.json'), '彻底坏掉', 'utf8');
  const bakPath = path.join(bookPath, '书目.json.bak');
  const corruptBefore = await fs.readFile(path.join(bookPath, '书目.json'), 'utf8');
  // 稀疏文件：只把长度改到独立上限 +1，不真写 32 MB
  await fs.truncate(bakPath, storage.MAX_META_READ_BYTES + 1);

  const realReadFile = fs.readFile;
  let bakReads = 0;
  fs.readFile = async (...args) => {
    if (String(args[0]) === bakPath) {
      bakReads += 1;
      throw new Error('超限 .bak 不许走进 readFile');
    }
    return realReadFile(...args);
  };
  let failed = null;
  try {
    failed = await repair.restoreFromBak(bookPath).then(() => null, (err) => err);
  } finally {
    fs.readFile = realReadFile;
  }

  assert.ok(failed, '超限 .bak 必须明确报错');
  assert.equal(failed.code, 'BAK_TOO_LARGE');
  assert.match(failed.message, /超过单文件读取上限 32 MB/);
  assert.match(failed.message, /没有读进内存/);
  assert.equal(failed.message.includes(bookPath), false, '错误文案不能带本机完整路径');
  assert.equal(bakReads, 0, '超限 .bak 一次都不许 readFile（不许进内存）');
  // 一个字节都不写：坏书目还在原位（没被归档），也没有临时文件
  assert.equal(await fs.readFile(path.join(bookPath, '书目.json'), 'utf8'), corruptBefore);
  const names = await fs.readdir(bookPath);
  assert.equal(names.some((name) => name.startsWith(storage.CORRUPT_PREFIX)), false);
  assert.equal(names.some((name) => name.startsWith('.repair-meta')), false);
  await fs.truncate(bakPath, 0).catch(() => {});
});

// ---------- 修复失败语义（1.6.0 A3 / 审计 E-07） ----------
// 修书目必须「先写新书目 → 再归档旧文件」。反过来做（旧代码）一旦写盘失败（ENOSPC / EPERM），
// 坏书目已经被改名挪走，书在书架上看不见了，只能靠用户自己翻 _trash 找回来。
test('修复重建：新书目写不进去时，坏书目一个字节不动（不先归档）', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '修不动的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '书目.json'), '{ 坏掉的书目', 'utf8');
  const before = await fs.readFile(path.join(bookPath, '书目.json'), 'utf8');

  await assert.rejects(
    repair.rebuildFromFiles(bookPath, {
      writeJson: async () => {
        const err = new Error('磁盘满了');
        err.code = 'ENOSPC';
        throw err;
      }
    }),
    (err) => err.code === 'ENOSPC',
    '写不进去时要把错误原样抛出来（调用方据此给中文提示）'
  );
  const names = await fs.readdir(bookPath);
  assert.ok(!names.some((name) => name.startsWith(storage.CORRUPT_PREFIX)), '新书目没写成之前不许归档旧文件');
  assert.ok(!names.some((name) => name.startsWith('.repair-meta')), '失败时不许留临时文件');
  assert.equal(await fs.readFile(path.join(bookPath, '书目.json'), 'utf8'), before, '坏书目原样留着才能再修一次');

  // 障碍消失后再修一次就能成（幂等）
  const fixed = await repair.rebuildFromFiles(bookPath);
  assert.equal(fixed.count, 1);
  assert.ok(fixed.archived && fixed.archived.includes(storage.CORRUPT_PREFIX), '成功后才归档坏书目');
});

test('修复重建：归档后改名失败，要把坏书目改回原名（失败可回退）', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '改不回去的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '书目.json'), '{ 坏', 'utf8');
  const metaPath = path.join(bookPath, '书目.json');

  await assert.rejects(
    repair.rebuildFromFiles(bookPath, {
      rename: async (from, to) => {
        // 只让正向 temp → 书目 失败（模拟改名被拒）；回退（归档 → 原名）走真实 rename，
        // 验「坏书目回到原名」这条安全属性。WP8 / X-N5 起回退也走同一注入点与重试，
        // 若这里连回退也挡掉，验的就会变成另一条路径（回退失败日志见下方 V78 用例）。
        if (to === metaPath && path.basename(from).startsWith('.repair-meta')) {
          const err = new Error('操作被系统拒绝');
          err.code = 'EPERM';
          throw err;
        }
        return fs.rename(from, to);
      }
    }),
    (err) => err.code === 'EPERM'
  );
  const names = await fs.readdir(bookPath);
  assert.ok(names.includes('书目.json'), '失败后坏书目要回到原名（书仍然看得见）');
  assert.ok(!names.some((name) => name.startsWith('.repair-meta')), '临时文件要清掉');
  assert.equal(await fs.readFile(metaPath, 'utf8'), '{ 坏');
});

test('从 .bak 恢复：同样先写新书目再归档，写失败时主文件与 .bak 都不动', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '备份恢复失败书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '书目.json'), '{ 坏', 'utf8');
  const bak = {
    version: 1,
    schemaVersion: 1,
    id: 'b_bak',
    title: '备份恢复失败书',
    chapters: [{ id: 'ch_001', file: '001-起风.txt', name: '起风' }]
  };
  await fs.writeFile(path.join(bookPath, '书目.json.bak'), JSON.stringify(bak), 'utf8');
  const bakBefore = await fs.readFile(path.join(bookPath, '书目.json.bak'), 'utf8');

  await assert.rejects(
    repair.restoreFromBak(bookPath, {
      writeJson: async () => {
        const err = new Error('磁盘满了');
        err.code = 'ENOSPC';
        throw err;
      }
    }),
    (err) => err.code === 'ENOSPC'
  );
  const names = await fs.readdir(bookPath);
  assert.ok(!names.some((name) => name.startsWith(storage.CORRUPT_PREFIX)), '写失败时坏文件不许先被归档');
  assert.equal(await fs.readFile(path.join(bookPath, '书目.json'), 'utf8'), '{ 坏');
  assert.equal(await fs.readFile(path.join(bookPath, '书目.json.bak'), 'utf8'), bakBefore, '.bak 一个字节不动');
});

// ---------- D5（1.7.2）：repair 三补的锚点（V78 / V79 / V80） ----------
// 三条都是「失败时才看得见」的路径：改名重试、回退失败的日志、同秒归档重名。
// 先写锚点再改 core/repair.js，四条都必须先红。

test('修复重建：temp → meta 改名遇到 EPERM 按 renameWithRetry 重试，第 3 次成功（V78）', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '改名要重试的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '书目.json'), '{ 坏', 'utf8');
  const metaPath = path.join(bookPath, '书目.json');

  const attempts = [];
  let res = null;
  let thrown = null;
  try {
    res = await repair.rebuildFromFiles(bookPath, {
      rename: async (from, to) => {
        attempts.push(to);
        // 前两次模拟「杀毒 / 同步盘短暂占着文件」（EPERM），第三次真的改名
        if (attempts.length < 3) {
          const err = new Error('操作被系统拒绝');
          err.code = 'EPERM';
          throw err;
        }
        return fs.rename(from, to);
      }
    });
  } catch (err) {
    thrown = err;
  }

  assert.equal(thrown, null, `EPERM 只该重试、不许把修复直接判失败：${thrown && thrown.message}`);
  assert.equal(attempts.length, 3, 'temp → 书目.json 要走 atomic.renameWithRetry（3 次尝试）');
  assert.ok(attempts.every((to) => to === metaPath), '重试的必须是 temp → 书目.json 这一步');
  assert.equal(res.count, 1);
  assert.ok(res.archived && res.archived.includes(storage.CORRUPT_PREFIX), '前两步归档的坏书目仍在');
  const meta = await storage.readBookMeta(bookPath);
  assert.equal(meta.chapters.length, 1, '重试成功后书目真的换成了新的');
});

test('RECOV-01：复制式归档下正向改名失败也绝不让书消失（不需要回退改名 / 回退日志）', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '改不回原名的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  const metaPath = path.join(bookPath, '书目.json');
  await fs.writeFile(metaPath, '{ 坏', 'utf8');

  const logged = [];
  const existedDuringRename = [];
  let thrown = null;
  try {
    await repair.rebuildFromFiles(bookPath, {
      logError: (...args) => logged.push(args),
      rename: async (from, to) => {
        if (to === metaPath) {
          // 复制式归档：改名这一步失败时旧书目必须仍在原位（旧实现此时已把它改名挪走）
          existedDuringRename.push(await fs.access(metaPath).then(() => true, () => false));
          const err = new Error('操作被系统拒绝');
          err.code = 'EPERM';
          throw err;
        }
        return fs.rename(from, to);
      }
    });
  } catch (err) {
    thrown = err;
  }

  assert.equal(thrown && thrown.code, 'EPERM', '原始错误照旧抛给调用方（界面提示不变）');
  assert.ok(existedDuringRename.length >= 1, '至少尝试过一次 temp → 书目');
  assert.ok(existedDuringRename.every(Boolean), '改名失败时 书目.json 一直在原位（书不会从书架消失）');
  assert.equal(logged.length, 0, '不再有「回退改名」，也就没有回退失败日志');
  assert.equal(await fs.readFile(metaPath, 'utf8'), '{ 坏', '坏书目原样留着，还能再修一次');
  const names = await fs.readdir(bookPath);
  assert.equal(names.some((name) => name.startsWith(storage.CORRUPT_PREFIX)), false, '失败时归档副本要删掉');
  assert.equal(names.some((name) => name.startsWith('.repair-meta')), false, '临时文件要清掉');
});

test('修复重建：同一秒内两次归档不重名，两份坏书目都留着（V79）', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '同秒两次修复');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  const metaPath = path.join(bookPath, '书目.json');

  // 等到刚跨秒再开跑：两次重建都在同一秒里完成，旧实现（秒精度）会撞名
  await sleep(1000 - (Date.now() % 1000) + 10);
  await fs.writeFile(metaPath, '{ 第一次坏', 'utf8');
  const first = await repair.rebuildFromFiles(bookPath);
  await fs.writeFile(metaPath, '{ 第二次坏', 'utf8');
  const second = await repair.rebuildFromFiles(bookPath);

  assert.notEqual(first.archived, second.archived, '同一秒两次归档必须换一个名字（归档名要带毫秒）');
  const archives = (await fs.readdir(bookPath)).filter((name) => name.startsWith(storage.CORRUPT_PREFIX));
  assert.equal(archives.length, 2, '两份坏书目都要留在文件夹里，第二次不许覆盖第一次');
  const meta = await storage.readBookMeta(bookPath);
  assert.equal(meta.chapters.length, 1, '两次重建后书目仍是合法 JSON');
});

test('从目录重建：章节数超过单本上限时明确拒绝，一个字节不写，原书目照常可读（TC-3 / 五-L5）', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '超多章的书');
  await fs.mkdir(bookPath);
  const total = storage.MAX_META_CHAPTERS;
  // 正好达上限：放行（闸门必须是「超过」才拒，不能把 20000 章的正常书判死）
  for (let base = 0; base < total; base += 2000) {
    const jobs = [];
    for (let i = base; i < Math.min(base + 2000, total); i += 1) {
      jobs.push(fs.writeFile(path.join(bookPath, `${String(i + 1).padStart(5, '0')}-章.txt`), '正文', 'utf8'));
    }
    await Promise.all(jobs);
  }
  const atLimit = await repair.rebuildFromFiles(bookPath);
  assert.equal(atLimit.count, total, '正好上限放行');
  const metaPath = path.join(bookPath, storage.BOOK_FILE);
  const before = await fs.readFile(metaPath, 'utf8');

  // 多一个 txt：重建必须拒绝，且不许写出「下次读取即判损坏」的书目（不能报成功）
  await fs.writeFile(path.join(bookPath, `${String(total + 1).padStart(5, '0')}-多出来的一章.txt`), '正文', 'utf8');
  await assert.rejects(
    () => repair.rebuildFromFiles(bookPath),
    (err) =>
      err.code === 'TOO_MANY_CHAPTERS' &&
      err.message.includes(`上限 ${storage.MAX_META_CHAPTERS}`) &&
      err.message.includes(`${storage.MAX_META_CHAPTERS + 1}`)
  );
  // 拒绝发生在换书目之前：原书目一个字节没动、也没有残留临时文件
  assert.equal(await fs.readFile(metaPath, 'utf8'), before, '超限重建不许动原书目');
  const files = await fs.readdir(bookPath);
  assert.equal(files.includes('.repair-meta.json'), false, '超限重建不许留下临时书目');
  assert.equal(files.some((f) => f.startsWith(storage.CORRUPT_PREFIX)), false, '超限重建不归档原书目');
  const meta = await storage.readBookMeta(bookPath);
  assert.equal(meta.chapters.length, total, '原书目照常可读（仍在上限内）');
});

test('从目录重建：超大序号夹到 9999，fileSeq 不许放大成超长路径（V80）', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '超大序号的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风正文', 'utf8');
  await fs.writeFile(path.join(bookPath, '999999999999-巨大序号.txt'), '巨大序号正文', 'utf8');

  const res = await repair.rebuildFromFiles(bookPath);
  assert.equal(res.count, 2);
  assert.equal(res.meta.fileSeq, 9999, '重建出的 fileSeq 要夹在 9999，下一章文件名才不会超长');
  assert.ok(res.meta.chapters.some((c) => c.file === '999999999999-巨大序号.txt'), '超限号的原文件照旧列进书目（不删不改名）');
  const meta = await storage.readBookMeta(bookPath);
  assert.equal(meta.fileSeq, 9999, '写盘后的书目里也是 9999');
});

// RECOV-01（B 面）：旧版本「先归档旧书目 → 再改名新书目」在两步之间崩溃过的现场 ——
// 书目.json 缺失、.repair-meta.json 完整。读侧对账把新书目写回原名，书重新出现在书架，
// 不需要作者手工改名；坏临时文件不硬救（照旧 NO_BOOK，绝不写半个书目）。
test('RECOV-01：旧崩溃现场（.repair-meta.json 还在、书目.json 缺失）打开后书仍在书架', async () => {
  const root = await mkTmp();
  const bookPath = path.join(root, '崩溃后的书');
  await fs.mkdir(bookPath);
  await fs.writeFile(path.join(bookPath, '001-起风.txt'), '起风的正文', 'utf8');
  const recoveredMeta = {
    version: 1,
    schemaVersion: 1,
    id: 'b_recovered_01',
    title: '崩溃后的书',
    titleTemplate: '第{num}章：{name}',
    fileSeq: 1,
    chapters: [{ id: 'ch_001', file: '001-起风.txt', name: '起风', createdAt: new Date().toISOString() }],
    lastOpenChapterId: 'ch_001',
    createdAt: new Date().toISOString()
  };
  await fs.writeFile(path.join(bookPath, '.repair-meta.json'), JSON.stringify(recoveredMeta), 'utf8');
  assert.equal(await storage.exists(path.join(bookPath, '书目.json')), false, '前置：主书目确实缺失');

  const books = await storage.listBooks(root);
  const found = books.find((book) => book.folder === '崩溃后的书');
  assert.ok(found && found.status === 'ok', '对账写回后书要回到书架（旧实现：文件夹在、书看不见）');
  assert.equal(found.id, 'b_recovered_01');
  assert.equal(found.title, '崩溃后的书');
  assert.equal(await storage.exists(path.join(bookPath, '.repair-meta.json')), false, '写回后临时文件清掉');
  const meta = await storage.readBookMeta(bookPath);
  assert.equal(meta.chapters.length, 1);
  assert.equal((await storage.loadChapterText(bookPath, '001-起风.txt')).text, '起风的正文');

  // 坏临时文件不硬救：不抛新错误、也不写出半个书目
  const broken = path.join(root, '坏临时文件书');
  await fs.mkdir(broken);
  await fs.writeFile(path.join(broken, '.repair-meta.json'), '{ 不是合法 JSON', 'utf8');
  await assert.rejects(() => storage.readBookMeta(broken), (err) => err.code === 'NO_BOOK');
  assert.equal(await storage.exists(path.join(broken, '书目.json')), false, '坏临时文件不许被当成书目写出去');
});

// A2-REPAIR-02（低 / 中置信）：读路径的 RECOV-01 对账会在 readBookMeta 里直接写书目、不核身份：
// 写之前书目已经被另一路修复补回来时，旧临时文件会把刚完成的新结果静默替换掉；临时文件也没有
// 32 MB 闸门（被外部换成超大文件会整份读进主进程内存）。
test('A2-REPAIR-02：恢复写盘前书目已出现 → 放弃恢复并重读（旧残留不覆盖新结果）', async () => {
  const root = await mkTmp();
  const { path: bookPath } = await storage.createBook(root, '旧标题');
  const metaPath = path.join(bookPath, '书目.json');
  const tempPath = path.join(bookPath, '.repair-meta.json');
  const oldRaw = await fs.readFile(metaPath, 'utf8');
  await fs.writeFile(tempPath, oldRaw, 'utf8');
  await fs.rm(metaPath);
  // 「另一路修复刚好完成」：读路径在写回旧临时文件之前，书目重新出现（改标题的新版）
  const fresh = JSON.parse(oldRaw);
  fresh.title = '新标题';
  const realStat = fs.stat;
  let planted = false;
  fs.stat = async (target, ...rest) => {
    if (!planted && path.resolve(String(target)) === path.resolve(metaPath)) {
      planted = true;
      await fs.writeFile(metaPath, `${JSON.stringify(fresh, null, 2)}\n`, 'utf8');
      return realStat(metaPath, ...rest);
    }
    return realStat(target, ...rest);
  };
  try {
    const read = await storage.readBookMeta(bookPath);
    assert.equal(planted, true, '前提：恢复流程真的走到了「写前再看一眼书目」');
    assert.equal(read.title, '新标题', '不许拿旧临时文件覆盖已经出现的新书目');
  } finally {
    fs.stat = realStat;
  }
  assert.equal(await storage.exists(tempPath), true, '放弃恢复时旧临时文件保留（留给人工排查）');
});

test('A2-REPAIR-02：修复临时文件超过 32 MB 不整份读进内存（按 NO_BOOK 处理）', async () => {
  const root = await mkTmp();
  const { path: bookPath, meta } = await storage.createBook(root, '超大临时文件');
  const metaPath = path.join(bookPath, '书目.json');
  const tempPath = path.join(bookPath, '.repair-meta.json');
  // 形状合法但超限：旧实现会整份读 + parse 成功 → 把 33 MB 的书目写出去
  const pad = 'x'.repeat(33 * 1024 * 1024);
  await fs.writeFile(tempPath, JSON.stringify({ ...meta, pad }), 'utf8');
  await fs.rm(metaPath);
  await assert.rejects(() => storage.readBookMeta(bookPath), (err) => err.code === 'NO_BOOK');
  assert.equal(await storage.exists(metaPath), false, '超限临时文件不许被写成书目');
  assert.equal(await storage.exists(tempPath), true, '现场保留');
});

// A3-STORAGE-03（第三轮审计·低）：读侧的 RECOV-01 对账是第三个「修复出口」，只过
// validateRestorableMeta（重复文件名），不过 repair.js 那两道出口的章节文件形态闸 —— 旧版本 /
// 外部工具留下的 .repair-meta.json 里带 CON.txt / 子目录路径 / 非 .txt，会被直接写成正式书目，
// 那一条打开就 BAD_PATH，唯一出口只剩从目录重建。三处出口要共用同一条形态闸。
test('A3-STORAGE-03：中断恢复的临时书目带形态非法章节名时拒绝写回（NO_BOOK）', async () => {
  const root = await mkTmp();
  const cases = [
    ['保留名残留', 'CON.txt'],
    ['子目录残留', `第一卷${path.sep}001-起风.txt`],
    ['非 txt 残留', '001-起风.md']
  ];
  for (const [folder, badFile] of cases) {
    const bookPath = path.join(root, folder);
    await fs.mkdir(bookPath);
    const meta = {
      version: 1,
      schemaVersion: 1,
      id: `b_${folder}`,
      title: folder,
      titleTemplate: '第{num}章：{name}',
      fileSeq: 1,
      chapters: [{ id: 'ch_001', file: badFile, name: '起风', createdAt: new Date().toISOString() }],
      lastOpenChapterId: 'ch_001',
      createdAt: new Date().toISOString()
    };
    const tempPath = path.join(bookPath, '.repair-meta.json');
    await fs.writeFile(tempPath, JSON.stringify(meta), 'utf8');
    await assert.rejects(
      () => storage.readBookMeta(bookPath),
      (err) => err.code === 'NO_BOOK',
      `${badFile} 不许被中断恢复写成正式书目`
    );
    assert.equal(await storage.exists(path.join(bookPath, '书目.json')), false, '形态非法：一个书目字节都不写');
    assert.equal(await storage.exists(tempPath), true, '现场保留，交给人工 / 修复入口处理');
  }
});
