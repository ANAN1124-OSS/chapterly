// 审计修复 #24（R2）的 IPC 入口回归：EPUB / DOCX 两个导出频道共用同一套 exportStructured
// （保存对话框 → 读正文 → 简繁转换 → 构建 → 原子写盘 → 记目录 → 回形状）。
//
// 装配真实的 ipc/export.js 与真实 core/epub.js / core/docx.js，只把 Electron / 窗口 / 配置
// 这些宿主换成最小桩（不启动 Electron）。钉住两件事：
//   1. 两个频道仍然只差「对话框文案 / 默认文件名 / build 函数」，返回形状逐字段一致；
//   2. 「保存对话框确认之后才读正文」这条时序对两个格式都成立（取消时一次正文都不读）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const exportIpc = require('../ipc/export');
const pathUtils = require('../core/path-utils');
const storage = require('../core/storage');
const exporter = require('../core/exporter');
const chaptersLib = require('../core/chapters');
const epubLib = require('../core/epub');
const docxLib = require('../core/docx');
const s2tLib = require('../core/s2t');
const ipcLimits = require('../core/ipc-limits');
const atomic = require('../core/atomic');
const tmpCleanup = require('./tmp-cleanup');

// TB-02：临时目录统一经 tests/tmp-cleanup.js 的 mkTmp（mkdtemp + 登记回收）。
const mkTmp = (prefix = 'cw-export-shared-') => tmpCleanup.mkTmp(prefix);

function makeHost({ targetPath, canceled = false, readHook = null, docxLib: docxLibOverride = null, epubLib: epubLibOverride = null, booksRoot = '', config = {}, fsOverride = null, hangsOnRead = false, exportDeadlineMs = 0 } = {}) {
  const channels = new Map();
  const calls = { dialogs: [], exportDirs: [], reads: 0 };
  const host = {
    handle: (name, fn) => { channels.set(name, fn); },
    handleBook: (name, fn) => { channels.set(name, fn); },
    storage: {
      // N-16：落点拒绝用 storage.StorageError（与生产同一类），最小桩也要给。
      StorageError: storage.StorageError,
      readBookMeta: (bookPath) => storage.readBookMeta(bookPath),
      loadChapterText: async (bookPath, file) => {
        calls.reads += 1;
        // A3-EXPORT-02：模拟网络盘挂起 —— 永不 resolve 的读盘
        if (hangsOnRead) return new Promise(() => {});
        if (readHook) await readHook(bookPath, file);
        return storage.loadChapterText(bookPath, file);
      },
      // 五-M33（IE-02）：只读长流程在途租约（真实实现，行为用例要用它拦删除）
      beginReadLease: (bookPath) => storage.beginReadLease(bookPath)
    },
    exporter,
    chaptersLib,
    epubLib: epubLibOverride || epubLib,
    docxLib: docxLibOverride || docxLib,
    s2tLib,    ipcLimits,
    mapLimit: async (items, _limit, fn) => Promise.all(items.map(fn)),
    CHAPTER_READ_CONCURRENCY: 4,
    CHAPTER_BATCH_SIZE: 16,
    path,
    pathUtils,
    app: { getPath: () => path.join(os.tmpdir(), 'cw-documents') },
    fs: fsOverride || fs,
    fsSync: require('node:fs'),
    getConfig: async () => ({ exportConversion: '', lastExportDir: '', booksRoot, ...config }),
    getClipboard: () => ({ writeText: async () => {} }),
    showSaveDialog: async (options) => {
      calls.dialogs.push(options);
      if (canceled) return { canceled: true, filePath: undefined };
      return { canceled: false, filePath: targetPath };
    },
    rememberExportDir: async (dir) => { calls.exportDirs.push(dir); },
    atomicWriteFile: atomic.atomicWriteFile,
    atomicWriteFileStream: atomic.atomicWriteFileStream,
    // A3-EXPORT-02：只给单测注入小截止值（生产不传，默认 30 秒）
    exportReadDeadlineMs: exportDeadlineMs
  };
  exportIpc.register(host);
  return { channels, calls };
}

async function makeBook(root) {
  const { path: bookPath } = await storage.createBook(root, '共享导出');
  const meta = await storage.readBookMeta(bookPath);
  await storage.saveChapterText(bookPath, meta.chapters[0].file, '第一段正文。\n第二段：还带一点标点，');
  return bookPath;
}

test('#24 R2：book:export-epub / book:export-docx 共用 exportStructured，返回形状逐字段一致', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  const epubPath = path.join(dir, '共享.epub');
  const docxPath = path.join(dir, '共享.docx');

  const epubHost = makeHost({ targetPath: epubPath });
  const epub = await epubHost.channels.get('book:export-epub')(bookPath, null, null);
  const docxHost = makeHost({ targetPath: docxPath });
  const docx = await docxHost.channels.get('book:export-docx')(bookPath, null, null);

  for (const [label, result, target, dialogTitle, extension, host] of [
    ['EPUB', epub, epubPath, '导出 EPUB', 'epub', epubHost],
    ['DOCX', docx, docxPath, '导出 DOCX', 'docx', docxHost]
  ]) {
    assert.equal(result.canceled, false, `${label}：导出成功`);
    assert.equal(result.filePath, target);
    assert.equal(result.chapterCount, 1, `${label}：章数来自范围计划`);
    assert.equal(result.chars, chaptersLib.countChars('第一段正文。\n第二段：还带一点标点，'));
    assert.equal(result.includedUnsaved, false);
    assert.equal(result.conversion, '');
    assert.equal(result.rangeLabel, '全书');
    assert.ok(result.bytes > 0, `${label}：bytes 要如实回传`);
    const bytes = await fs.readFile(target);
    assert.equal(bytes.slice(0, 2).toString('latin1'), 'PK', `${label}：产物是 zip 包`);
    assert.equal(bytes.length, result.bytes, `${label}：bytes 与实际写盘一致`);
    // 默认文件名来自各自的纯函数（共享内核只负责把 defaultName 塞进对话框）
    assert.equal(
      path.basename(host.calls.dialogs[0].defaultPath),
      `共享导出.${extension}`,
      `${label}：默认文件名按格式命名规则`
    );
    assert.equal(host.calls.dialogs[0].title, dialogTitle, `${label}：对话框标题按格式`);
    assert.deepEqual(host.calls.exportDirs, [dir], `${label}：记住导出目录`);
  }
  // 两个格式的返回键集合完全一致（#24 R2：形状差异只来自 built，不来自两套流程）
  assert.deepEqual(Object.keys(epub).sort(), Object.keys(docx).sort());
});

// A2-EPUB-01（低）：EPUB 的 dc:language 以前恒为 zh-CN —— core/epub 认 language 入参，但导出层两个
// 入口都不传（简体→繁体档导出后正文是繁体、元数据仍写 zh-CN）。现在共享内核按转换档位传：
// s2t → zh-TW，其余 → zh-CN。
test('A2-EPUB-01：导出层按转换档位把 language 传给 EPUB 构建（s2t → zh-TW）', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  const capture = (seen) => ({
    ...epubLib,
    streamEpub: async (input, write) => {
      seen.push(input.language);
      return epubLib.streamEpub(input, write);
    }
  });
  const plainSeen = [];
  const plainHost = makeHost({ targetPath: path.join(dir, '简体.epub'), epubLib: capture(plainSeen) });
  await plainHost.channels.get('book:export-epub')(bookPath, null, null);
  assert.deepEqual(plainSeen, ['zh-CN'], '不转换时语言标记 zh-CN');

  const s2tSeen = [];
  const s2tHost = makeHost({
    targetPath: path.join(dir, '繁体.epub'),
    config: { exportConversion: 's2t' },
    epubLib: capture(s2tSeen)
  });
  await s2tHost.channels.get('book:export-epub')(bookPath, null, null);
  assert.deepEqual(s2tSeen, ['zh-TW'], '简体→繁体档要写 zh-TW（与正文语言一致）');
});

test('#24 R2：取消导出时两个格式都不读正文、不写盘（共享内核的时序）', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  for (const channel of ['book:export-epub', 'book:export-docx']) {
    const { channels, calls } = makeHost({ targetPath: path.join(dir, `不该出现.${channel.endsWith('epub') ? 'epub' : 'docx'}`), canceled: true });
    const result = await channels.get(channel)(bookPath, null, null);
    assert.deepEqual(result, { canceled: true }, `${channel}：取消回同一形状`);
    assert.equal(calls.reads, 0, `${channel}：对话框取消后不许读正文`);
    assert.deepEqual(calls.exportDirs, [], `${channel}：取消不记导出目录`);
  }
  assert.deepEqual(await fs.readdir(dir), ['书库'], '取消没有写出任何文件');
});

test('#24 R2：默认文件名在对话框之前算好（EPUB / DOCX 各自复用 TXT 的范围命名）', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  const host = makeHost({ targetPath: path.join(dir, '不该出现.epub') });
  // 用不存在的范围提前结束：只要证明默认名是按格式纯函数算的、和 range 无关地传进对话框
  const meta = await storage.readBookMeta(bookPath);
  const range = { mode: 'range', from: 1, to: 1 };
  assert.equal(
    epubLib.epubFileName(meta, range),
    '共享导出-第1章.epub',
    'EPUB 默认名规则'
  );
  assert.equal(docxLib.docxFileName(meta, range), '共享导出-第1章.docx', 'DOCX 默认名规则');
  await host.channels.get('book:export-epub')(bookPath, null, range);
  assert.equal(
    path.basename(host.calls.dialogs[0].defaultPath),
    '共享导出-第1章.epub',
    '共享内核把 defaultName 传给对话框（不是写死书名）'
  );
});
// N-16（二次审查）：导出落点不许落在书库 / 本书目录里 —— 保存对话框可以一路导航到书文件夹并选中
// 章节 txt，Windows 一次「替换」确认就会让整本导出内容覆盖那一章正文（章节没有自动备份）。
test('N-16：导出落点落在书库内 / 等于章节 txt → 软错误拒绝且不读正文、不写盘', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const chapterPath = path.join(bookPath, meta.chapters[0].file);
  const beforeChapter = await fs.readFile(chapterPath);
  const beforeDir = (await fs.readdir(bookPath)).sort();

  const cases = [
    ['book:export', chapterPath], // 落点就是当前章节文件
    ['book:export-epub', path.join(root, '导出.epub')], // 落在书库根下、但不在本书目录
    ['book:export-docx', path.join(bookPath, '导出.docx')] // 落在本书目录里
  ];
  for (const [channel, target] of cases) {
    const { channels, calls } = makeHost({ targetPath: target, booksRoot: root });
    await assert.rejects(
      () => channels.get(channel)(bookPath, null, null),
      (err) => err && err.code === 'EXPORT_TARGET_IN_LIBRARY' && /书库/.test(err.message),
      `${channel}：书库内落点必须拒绝`
    );
    assert.equal(calls.reads, 0, `${channel}：拒绝发生在读正文之前`);
    assert.deepEqual(calls.exportDirs, [], `${channel}：拒绝不记导出目录`);
  }
  assert.deepEqual(await fs.readFile(chapterPath), beforeChapter, '章节正文一个字节不动');
  assert.deepEqual((await fs.readdir(bookPath)).sort(), beforeDir, '书库里面没有多出导出产物');

  // 书库外的正常落点不受影响（闸门不能把合法导出也拦住）
  const outside = path.join(dir, '书库外.txt');
  const okHost = makeHost({ targetPath: outside, booksRoot: root });
  const ok = await okHost.channels.get('book:export')(bookPath, null, null);
  assert.equal(ok.canceled, false, '书库外落点照常导出');
  assert.equal(ok.filePath, outside);
});

// A3-EXPORT-01（第三轮审计·中）：realpath 只解目录联接 / 符号链接，不归并「映射盘 / UNC / \\localhost\D$」
// 这类共享别名 —— 字符串与真实路径两层都可能判不出落点在书库内：保存对话框经别名选中已有章节 txt 并
// 确认替换，整本导出内容就把章节正文静默覆盖（章节没有自动备份）。补一层文件身份（dev/ino）判定：
// 从落点最深已存在祖先逐级上溯，任一级与书库根同一文件身份就拒绝。这里注入「别名目录 stat 回报书库
// 根的 dev/ino」模拟 realpath 认不出的别名。
test('A3-EXPORT-01：共享别名（realpath 认不出）经文件身份识别出书库落点 → 三个导出都拒绝且不写盘', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const chapterPath = path.join(bookPath, meta.chapters[0].file);
  const beforeChapter = await fs.readFile(chapterPath);

  // 别名落点：盘上是一个库外目录，但它的文件身份就是书库根（同形于 Windows 上映射盘 / UNC 指向同一共享）。
  const aliasDir = path.join(dir, '别名落点');
  await fs.mkdir(aliasDir, { recursive: true });
  // A3-EXPORT-01：文件身份判定读 { bigint: true } 的 stat（64 位 ino 不丢精度），桩也照同一口径回。
  const rootStat = await fs.stat(root, { bigint: true });
  const aliasingFs = {
    ...fs,
    stat: async (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(aliasDir)) {
        return {
          dev: rootStat.dev,
          ino: rootStat.ino,
          isDirectory: () => true,
          isFile: () => false,
          size: 0,
          mtimeMs: 0
        };
      }
      return fs.stat(target, ...rest);
    }
  };

  for (const [channel, target] of [
    ['book:export', path.join(aliasDir, '导出.txt')],
    ['book:export-epub', path.join(aliasDir, '导出.epub')],
    ['book:export-docx', path.join(aliasDir, '导出.docx')]
  ]) {
    const { channels, calls } = makeHost({ targetPath: target, booksRoot: root, fsOverride: aliasingFs });
    await assert.rejects(
      () => channels.get(channel)(bookPath, null, null),
      (err) => err && err.code === 'EXPORT_TARGET_IN_LIBRARY' && /书库/.test(err.message),
      `${channel}：共享别名落点必须拒绝`
    );
    assert.equal(calls.reads, 0, `${channel}：拒绝发生在读正文之前`);
    assert.deepEqual(calls.exportDirs, [], `${channel}：拒绝不记导出目录`);
  }
  assert.deepEqual(await fs.readFile(chapterPath), beforeChapter, '章节正文一个字节不动');
  assert.deepEqual(await fs.readdir(aliasDir), [], '别名落点目录里不许写出导出产物');
});

// A3-EXPORT-01 回归（2026-11-30 收尾复核）：Windows 的 NTFS 文件 ID 是 64 位，fs.stat 默认把
// ino 装进 double —— 大于 2^53 的 ID 会被四舍五入，两个不同目录可能得到同一个 Number(ino)。
// 身份闸若按 Number 比较，就会把书库外的合法落点误判成书库（全量并发跑单测时约每 4 轮复现一次，
// 表现为 N-16 / A3-EXPORT-02 等用例随机红）。修法：身份判定改读 { bigint: true } 的 stat。
test('A3-EXPORT-01 回归：64 位 ino 的 double 精度碰撞不得把书库外落点误判成书库', async (t) => {
  const base = await mkTmp('cw-export-ino-');
  let collision = null;
  const byPlainIno = new Map();
  for (let i = 0; i < 600 && !collision; i += 1) {
    const dir = path.join(base, `d${i}`);
    await fs.mkdir(dir);
    const plain = await fs.stat(dir);
    const big = await fs.stat(dir, { bigint: true });
    const key = String(plain.ino);
    const prev = byPlainIno.get(key);
    if (prev && prev.ino !== big.ino) collision = { outside: prev.dir, library: dir };
    else byPlainIno.set(key, { dir, ino: big.ino });
  }
  if (!collision) {
    t.skip('本机文件系统没有出现 64 位 ino 的 double 精度碰撞，跳过');
    return;
  }
  const bookPath = await makeBook(collision.library);
  const target = path.join(collision.outside, '合法导出.txt');
  const { channels } = makeHost({ targetPath: target, booksRoot: collision.library });
  const result = await channels.get('book:export')(bookPath, null, null);
  assert.equal(result.canceled, false, '书库外落点必须照常导出（不许被精度碰撞误拒）');
  assert.equal(result.filePath, target);
  assert.ok((await fs.stat(target)).size > 0, '导出产物真的写出来了');
});

// A3-EXPORT-02（第三轮审计·中）：三导出 / 整本复制的逐章读盘以前没有截止 —— 映射网络盘 / 休眠 USB
// 在导出途中断开、SMB 读挂起时 await 永不结束、finally 不执行，只读租约常驻：界面永久停在
// 「正在导出…」，同书删除一直 READ_LEASE_BUSY，只能重启。现在每章读盘套有界等待
// （host.exportReadDeadlineMs 给单测注入 30ms），超时抛 EXPORT_READ_TIMEOUT，租约照常释放。
const LOOP_GUARD = Symbol('export-loop-guard');
async function waitWithLoopGuard(promise, timeoutMs = 5000) {
  let timer = null;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve(LOOP_GUARD), timeoutMs);
  });
  try {
    const result = await Promise.race([promise, guard]);
    assert.notEqual(result, LOOP_GUARD, `导出必须在 ${timeoutMs}ms 内自己结束（不许永远挂住）`);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('A3-EXPORT-02：章节读盘挂起时导出有界失败、租约释放（三导出 + 整本复制）', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  for (const channel of ['book:export', 'book:export-epub', 'book:export-docx', 'book:copy']) {
    const target = path.join(dir, `${channel.replace(':', '-')}.out`);
    const { channels, calls } = makeHost({
      targetPath: target,
      booksRoot: root,
      hangsOnRead: true,
      exportDeadlineMs: 30
    });
    await assert.rejects(
      () => waitWithLoopGuard(channels.get(channel)(bookPath, null, null), 5000),
      (err) => err && err.code === 'EXPORT_READ_TIMEOUT' && /超时/.test(err.message),
      `${channel}：读盘挂起必须有界失败`
    );
    assert.equal(calls.reads, 1, `${channel}：只尝试读取挂起的那一章`);
    // 租约已释放：同书删除不再被 READ_LEASE_BUSY 拦下（否则删书一直忙到重启）
    assert.doesNotThrow(
      () => storage.assertBookNotBusy(bookPath, 'win-any', 'delete'),
      `${channel}：超时后只读租约必须释放`
    );
    if (channel !== 'book:copy') {
      await assert.rejects(() => fs.stat(target), /ENOENT/, `${channel}：超时不许留下导出产物`);
    }
  }
});

// 五-M33（IE-02）：导出 / 整本复制是只读长流程 —— 不拿书写锁（会阻塞同书正常保存），但同窗口
// 「回书架 → 删同书」在逐章读盘期间能把源文件夹整个搬进回收站，导出中途撞 CHAPTER_MISSING。
// 现在主进程按 bookPath 登记在途租约：book:delete 的闸门据此拒绝（保存 / 整理等写操作照常），
// 导出成功或失败都在 finally 释放，删除不再依赖「作者不会在导出时删书」。
test('五-M33（IE-02）：导出在途时同一本书的删除被租约拦下，导出结束立即释放', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  let blocked = null;
  const { channels } = makeHost({
    targetPath: path.join(dir, '租约.epub'),
    readHook: () => {
      if (blocked) return;
      try {
        storage.assertBookNotBusy(bookPath, 'win-any', 'delete');
      } catch (err) {
        blocked = err;
      }
    }
  });

  const res = await channels.get('book:export-epub')(bookPath);
  assert.equal(res.canceled, false);
  assert.ok(blocked, '导出读正文期间删除必须被拦下（而不是让导出打到一半 CHAPTER_MISSING）');
  assert.equal(blocked.code, 'READ_LEASE_BUSY');
  assert.match(blocked.message, /正在被只读长流程使用/);
  assert.equal(storage.isBookReadLeased(bookPath), false, '导出结束（成功 / 失败）租约都要释放');
  // 结束之后正常删除闸门不再被拦
  assert.doesNotThrow(() => storage.assertBookNotBusy(bookPath, 'win-any', 'delete'));
});

test('五-M33 静态闸门：TXT / EPUB+DOCX / 整本复制三条长读取流程都登记并释放租约', () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'ipc', 'export.js'), 'utf8');
  assert.ok(
    (src.match(/beginReadLease\(bookPath\)/g) || []).length >= 3,
    'TXT 导出 / exportStructured / book:copy 都要登记在途租约'
  );
  assert.ok(
    (src.match(/releaseLease\(\)/g) || []).length >= 3,
    '每条租约都要有释放点（finally）'
  );
  assert.match(
    src,
    /handleBook\('book:copy'[\s\S]{0,900}beginReadLease\(bookPath\)/,
    '整本复制（collectExportTexts 逐章读）也要登记'
  );
});

// TC-4（五-L6）：streamZip 在 document.xml「deflate 后不更小」时会第二次调用 chunks 工厂（store 兜底），
// readText 随工厂重跑一遍 —— 旧实现每跑一遍就 `chars +=` 一次，导出回包字数翻倍（XML 必可压缩，
// 几乎不可达，但 chars 副作用没有按幂等设计）。现在 chars 按章（index）只计一次。
// 这里用假 docxLib 精确模拟「工厂被调用两遍」：真实压缩兜底路径没法在单测里稳定制造。
test('五-L6（TC-4）：streamDocx 压缩兜底二次调用工厂，chars 仍按章只计一次（不翻倍）', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const body = '第一段正文。\n第二段：还带一点标点，';
  let factoryRuns = 0;
  const fakeDocx = {
    docxFileName: () => '兜底.docx',
    streamDocx: async (input, write) => {
      // 模拟文档 XML 的 chunks 工厂被 zip 兜底调用第二遍：同一章 readText 再执行一次
      for (let pass = 0; pass < 2; pass += 1) {
        for (const index of [0]) {
          await input.readText(index, meta.chapters[index]);
          factoryRuns += 1;
        }
      }
      await write(Buffer.from('PK-fake'));
      return { bytes: 7, chapterCount: 1, rangeMode: 'book', rangeLabel: '全书' };
    }
  };
  const { channels } = makeHost({ targetPath: path.join(dir, '兜底.docx'), docxLib: fakeDocx });
  const result = await channels.get('book:export-docx')(bookPath, null, null);
  assert.equal(result.canceled, false);
  assert.equal(factoryRuns, 2, '前提：工厂确实被调用了两遍');
  assert.equal(
    result.chars,
    chaptersLib.countChars(body),
    'chars 按章只计一次（旧实现二次调用再累加 → 翻倍）'
  );
  assert.equal(await fs.readFile(result.filePath, 'utf8'), 'PK-fake', '兜底包装照样写盘');
});

// EXPORT-01（2026-11-24 复核补审）：落点父目录是目录联接、真实路径在书库里 → 按真实路径拒绝。
// 字面判定（N-16）只看字符串，联接会把整本导出送进章节文件；拒绝发生在读正文 / 写盘之前。
test('EXPORT-01：落点经联接指进书库 → 按真实路径拒绝，章节字节不变；普通外部目录照常放行', async () => {
  const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
  const base = await mkTmp('cw-export-junction-');
  const realRoot = path.join(base, '真实书库');
  await fs.mkdir(realRoot, { recursive: true });
  const bookPath = await makeBook(realRoot);
  const meta = await storage.readBookMeta(bookPath);
  const chapterFile = meta.chapters[0].file;
  const chapterPath = path.join(bookPath, chapterFile);
  const before = await fs.readFile(chapterPath);
  const shelfLink = path.join(base, '书架联接');
  const dropLink = path.join(base, '导出落点联接');
  await fs.symlink(realRoot, shelfLink, LINK_TYPE);
  await fs.symlink(bookPath, dropLink, LINK_TYPE);
  // 字面路径：base/导出落点联接/001-…txt（不在 shelfLink 下）；真实路径：书里那一章
  const targetPath = path.join(dropLink, chapterFile);
  const host = makeHost({ targetPath, booksRoot: shelfLink });
  await assert.rejects(
    () => host.channels.get('book:export')(bookPath, null, null),
    (err) => err && err.code === 'EXPORT_TARGET_IN_LIBRARY' &&
      /真实路径/.test(err.message),
    '联接落点必须被真实路径复核拦下'
  );
  assert.equal(host.calls.reads, 0, '拒绝发生在读正文之前');
  assert.deepEqual(await fs.readFile(chapterPath), before, '章节正文一个字节都不许变');

  // 普通外部目录（真实路径也在库外）照常放行
  const outside = path.join(base, '普通外部');
  await fs.mkdir(outside, { recursive: true });
  const okHost = makeHost({ targetPath: path.join(outside, '导出.txt'), booksRoot: shelfLink });
  const result = await okHost.channels.get('book:export')(bookPath, null, null);
  assert.equal(result.canceled, false, '库外普通目录要照常导出');
  assert.equal((await fs.readFile(path.join(outside, '导出.txt'), 'utf8')).includes('第一段正文'), true);
  assert.deepEqual(await fs.readFile(chapterPath), before, '导出外部目录不影响章节');
});

// A3-EXPORT-03（2026-11-30 第三轮审计）：override 的 5M 正文闸以前在「范围解析之前」统一过 ——
// 老版 raw 导入 / 外部换入的 5M–30M 字章处于未保存状态时，导出任意范围（甚至另一卷）与整本复制
// 都会被 TEXT_TOO_LARGE 封死，而错误只说「正文太长」。现在先解析范围：override 章不在本次范围内
// 就整个忽略（includedUnsaved:false），只有真要用它拼正文时才过 5M 闸。
// A3-EXPORT-03（收尾轮 E2E 61f 抓出的边界）：范围判定按「章」而不是按「正文类型」——override 的
// chapterId 命中本次范围时，坏正文类型仍要按 BAD_TEXT 拒绝（IPC 边界的既有契约）；范围外的坏正文
// 整个忽略，不许把范围外那章的脏数据变成整次导出的错误。
test('A3-EXPORT-03：范围内 override 正文类型不对仍按 BAD_TEXT 拒绝，范围外的坏正文整个忽略', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  await storage.createChapterWithText(bookPath, { insertIndex: 1, name: '第二章', text: '第二章正文。' });
  const meta = await storage.readBookMeta(bookPath);
  const { channels } = makeHost({ targetPath: path.join(dir, '坏类型.txt') });
  await assert.rejects(
    () => channels.get('book:export-plan')(bookPath, { chapterId: meta.chapters[0].id, text: 123 }, null),
    (err) => err && err.code === 'BAD_TEXT',
    '范围内那章的 override 正文类型不对仍必须报 BAD_TEXT'
  );
  const plan = await channels.get('book:export-plan')(
    bookPath,
    { chapterId: meta.chapters[1].id, text: 123 },
    { mode: 'range', from: 1, to: 1 }
  );
  assert.equal(plan.chapterCount, 1);
  assert.equal(plan.includedUnsaved, false, '范围外那章的坏正文不该参与本次导出');
});

test('A3-EXPORT-03：override 章不在导出范围时不再被 5M 闸封死（includedUnsaved:false）', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  await storage.createChapterWithText(bookPath, { insertIndex: 1, name: '第二章', text: '第二章正文。' });
  const meta = await storage.readBookMeta(bookPath);
  const huge = '字'.repeat(6000000);
  const { channels } = makeHost({ targetPath: path.join(dir, '范围外.txt') });
  const range = { mode: 'range', from: 1, to: 1 };
  // 选第 1 章，override 是第 2 章的 600 万字未保存正文：范围外 → 不参与、也不报错
  const plan = await channels.get('book:export-plan')(bookPath, { chapterId: meta.chapters[1].id, text: huge }, range);
  assert.equal(plan.chapterCount, 1);
  assert.equal(plan.includedUnsaved, false, '范围外那章的未保存正文不该被算进来');
  // 整本导出的准备 / 复制选中章同样不再被范围外的大 override 封死
  const exported = await channels.get('book:export')(bookPath, { chapterId: meta.chapters[1].id, text: huge }, range);
  assert.equal(exported.canceled, false);
  assert.equal(exported.includedUnsaved, false, '导出照常完成，范围外 override 被忽略');
  assert.ok(exported.chars > 0, '范围内的正文照常导出（字数按磁盘正文计）');
  const copied = await channels.get('book:copy')(bookPath, { chapterId: meta.chapters[1].id, text: huge }, [0]);
  assert.equal(copied.chapterCount, 1);
  assert.equal(copied.includedUnsaved, false, '复制选中章同样忽略范围外 override');
  // 反向：override 就是范围内那一章 → 仍按 5M 闸拒绝（不许绕过正文上限）
  await assert.rejects(
    () => channels.get('book:export-plan')(bookPath, { chapterId: meta.chapters[0].id, text: huge }, range),
    (err) => err && err.code === 'TEXT_TOO_LARGE',
    '范围内的超大未保存正文仍必须报 TEXT_TOO_LARGE'
  );
});

// A4-IPC-01（第四轮审计·中）：chapter:copy-platform 的「按磁盘读本章」也是读盘出口 —— 网络盘挂起时
// 旧实现永久转圈（面板锁 + 只读租约常驻）。现在与三个导出共用同一份有界读盘。
test('A4-IPC-01：chapter:copy-platform 读盘挂起时有界失败（EXPORT_READ_TIMEOUT）', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  const meta = await storage.readBookMeta(bookPath);
  const chapter = meta.chapters[0];
  const host = makeHost({
    targetPath: path.join(dir, 'unused.txt'),
    booksRoot: root,
    hangsOnRead: true,
    exportDeadlineMs: 30
  });
  await assert.rejects(
    () => waitWithLoopGuard(host.channels.get('chapter:copy-platform')(bookPath, { chapterId: chapter.id }), 5000),
    (err) => err && err.code === 'EXPORT_READ_TIMEOUT' && /超时/.test(err.message),
    '复制本章：读盘挂起必须有界失败'
  );
});
// A4-EXPORT-01（第四轮审计·低）：override 的章身份上游用**原始** chapterId 算下标（能找到章），
// 但 sanitizeOverride 会按 200 字上限丢掉超长 id，下游导出/复制再按清洗后的身份重算 → -1，退回磁盘
// 旧正文 —— 预览说「含当前章未保存内容」，产物却是旧版。现在命中下标后用书目里那一章的真实身份回填。
test('A4-EXPORT-01：超长 chapter id 的未保存 override 仍能命中，产物与预览一致', async () => {
  const dir = await mkTmp();
  const root = path.join(dir, '书库');
  await fs.mkdir(root, { recursive: true });
  const bookPath = await makeBook(root);
  // 造一个 201 字的 chapter id（手工改 / 同步盘合并 / 第三方工具可能产生）
  const metaPath = path.join(bookPath, '书目.json');
  const raw = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  const longId = 'ch_' + 'i'.repeat(201);
  raw.chapters[0].id = longId;
  await fs.writeFile(metaPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');

  const override = { chapterId: longId, text: '编辑区里还没保存的新正文' };
  const target = path.join(dir, '超长id导出.txt');
  const host = makeHost({ targetPath: target, booksRoot: root });
  const plan = await host.channels.get('book:export-plan')(bookPath, override, null);
  assert.equal(plan.includedUnsaved, true, '预览要如实说「含当前章未保存内容」');

  const result = await host.channels.get('book:export')(bookPath, override, null);
  assert.equal(result.canceled, false);
  assert.equal(result.includedUnsaved, true, '产物回执与预览同一口径');
  const written = await fs.readFile(target, 'utf8');
  assert.ok(written.includes('编辑区里还没保存的新正文'), '产物必须含编辑区未保存正文（不许退回磁盘旧版）');

  // 复制本章同一条身份解析：修好后不许再报「找不到这一章」
  const copied = await host.channels.get('chapter:copy-platform')(bookPath, override);
  assert.equal(copied.empty, false, '超长 id 的复制本章也要命中');
  assert.equal(copied.includedUnsaved, true, '复制的是编辑区那一版');
  assert.ok(copied.chars > 0);
});

// A4U-02 接线闸门：EPUB 导出必须用**转换前**的书目身份做 identifier 种子 —— 否则无 meta.id 的书
// 简 / 繁两档会得到两个 dc:identifier（阅读器当成两本书）。
test('A4U-02 接线闸门：EPUB 导出把转换前 meta 的 id/title 作为 identitySeed 传下去', () => {
  const src = require('node:fs')
    .readFileSync(require('node:path').join(__dirname, '..', 'ipc', 'export.js'), 'utf8')
    .replace(/\r\n/g, '\n');
  const metaConvertAt = src.indexOf('const exportMeta = s2tLib.convertMeta(meta, conversion);');
  assert.ok(metaConvertAt > 0, '找不到简繁转换点');
  const seedAt = src.indexOf("identitySeed: String(meta.id || meta.title || '')");
  assert.ok(seedAt > metaConvertAt, 'identitySeed 要用原始 meta（不是 exportMeta）');
});
