// 导入小说：把外部文件夹 / txt 文件变成书架里的一本书或多本书。
// 支持三种来源：
//   1) 现成的章回书（含合法 书目.json）→ 整本复制
//   2) 一本书的章节目录（txt 文件名形如 001-xxx.txt / 001.txt / 第一章 xxx.txt）→ 复制后重建书目
//   3) 一堆独立小说 txt（每个 txt 是一整本小说，来自同一个收藏夹文件夹）
//      → 每个 txt 导入成一本书
//        mode='chapters'（默认）：按原文的章节标题切开，章名和正文字符都保持原文，一字不改
//        （换行统一按书库口径落盘成 CRLF，见 T-10 注释）
//        mode='raw'：整本作为一章「全文」，UTF-8 源文件按字节原样复制
//        mode='split'（旧版自动分章，保留兼容）：按标题行拆分并重新编号
// 只复制、不移动源文件；文件夹重名自动加 -2/-3。
const fs = require('node:fs/promises');
const path = require('node:path');
const chapterFilename = require('./chapter-filename');
const chaptersLib = require('./chapters');
const storage = require('./storage');
const repair = require('./repair');
const conflictLib = require('./conflict');
const {
  decodeBufferWithEncoding,
  detectBomlessUtf16,
  splitChapters,
  splitChaptersRaw,
  splitLongUntitled,
  LONG_UNTITLED_THRESHOLD
} = require('./txt');
const { normalizeText, formatByteSize, formatCount, newBookId, mapLimit } = require('./common');
// M2（三审）：导入的体量上限统一从 core/limits.js 取（与保存 / 载入 / 书目章数同源）。
const limits = require('./limits');
const pathUtils = require('./path-utils');
const errorText = require('./error-text');
const closeGuard = require('./close-guard');

// 审计修复 #13（E9）：章节目录的「文件名像章节」判定不再手抄词表 —— 形态（纯数字名 /
// 序号+分隔符 / heading import 标题词表）收进 core/chapter-filename.js 一份，
// 「导入判定」与「从目录重建」共用（WP8 / X-N3：重建侧以前只认 NNN- 一种，章序会错位）。

// C30（v1.8.0 WP-26）：判「在不在书架目录里」走 core/path-utils 的 normalizePath（resolve +
// 小写），与 core/storage.js 的 assertInside / assertBookPath 同一口径。旧实现逐字 startsWith：
// Windows 上大小写不同的同一目录会绕过「已经在书架里 / 不能导入上级」两道守卫。
function isInside(parent, child) {
  const p = pathUtils.normalizePath(parent);
  const c = pathUtils.normalizePath(child);
  if (!p || !c) return false;
  if (c === p) return true;
  // A3-IMPORT-03（第三轮审计·低）：父路径是盘符根时 normalizePath 会保留尾反斜杠（`d:\`），旧实现
  // 拼出 `d:\\` 前缀 —— `d:\书架` 不以它开头，盘根书架 / 盘根来源的两道导入守卫恒假（同一本书被
  // 重复导入；上级目录守卫也失守）。先去尾分隔符再拼：盘根 `d:\` → `d:` → 拼回 `d:\`，与普通父路径
  // 同一口径；POSIX 根 `/` 去尾后为空串，用分隔符兜底（`/book` 仍判在内）。
  const base = p.replace(/[\\/]+$/, '') || path.sep;
  return c.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

// V57（1.7.2 D3）：章节文件与超限文件都按「相对书目录的路径」比较 —— 用 basename 会把
// 同名不同目录的另一个文件一起判成丢失（子目录里的章被删掉 / 整源被误判成「全部超限」）。
// Windows 上大小写与正反斜杠都归一，其余平台保持逐字比较。
// V221-IMPORT-02（2026-11-26 复核）：闸门统计以前逐文件串行 stat（两形态 × 两趟，2 万章的书
// 要等 2 万次 RTT）；改成固定 8 路并发（保序），与 listTxtFilesDeep / copyAsTexts 同一量级。
const IMPORT_STAT_CONCURRENCY = 8;

function relativeKey(relativePath) {
  const normalized = path.normalize(String(relativePath || ''));
  return path.sep === '\\' ? normalized.toLowerCase() : normalized;
}

// V69（1.7.2 D3）：回给渲染层的来源只用最后一段（相对名），作者本机的绝对路径
// （盘符 / 用户目录）不出主进程。拿不到最后一段（盘符根等）时回省略号，绝不回退成绝对路径。
function relativeSourceLabel(sourceDir) {
  return path.basename(String(sourceDir || '')) || '…';
}

// A3-IMPORT-05（第三轮审计·低）：导入错误码的唯一分类表。以前「内层不要把跳过语义的码包成
// IMPORT_FAILED」的放行清单和「外层哪些码记 skipped」的码表各维护一份，A2-IMPORT-01 只更新了外层，
// 于是 RESERVED_NAME / INVALID_META 先被内层包成「复制失败：…」，外层按原码分类的分支永远不可达
//（命名被拒却提示复制失败；形态问题记成 failed 而不是 skipped）。
//   · skipped：这一份来源不能这样导入（体量 / 位置 / 形态 / 命名冲突以外的跳过语义），如实进 skipped；
//   · failed：真的要作者处理或重试（名字以 _ / . 开头要改名；内部异常包成 IMPORT_FAILED）；
//   · 不在表里的码 = 未知错误，内层包成 IMPORT_FAILED、外层记 failed。
const IMPORT_ERROR_CLASS = {
  FILE_TOO_LARGE: 'skipped',
  SOURCE_LINK: 'skipped',
  IMPORT_INVALID: 'skipped',
  INVALID_META: 'skipped',
  BAD_PATH: 'skipped',
  TEXT_TOO_LARGE: 'skipped',
  // A3-IMPORT-04：章节目录超过单本上限 —— 这一份来源不能这样导入，复制前就拒绝，归「跳过」。
  TOO_MANY_CHAPTERS: 'skipped',
  // A3-IMPORT-06：顶层只有冲突副本（真章节在子目录 / 没有可用章节）—— 按跳过记录，不报「复制失败」。
  NO_FILES: 'skipped',
  RESERVED_NAME: 'failed',
  IMPORT_FAILED: 'failed'
};

function classifyImportError(code) {
  const key = String(code == null ? '' : code);
  return Object.prototype.hasOwnProperty.call(IMPORT_ERROR_CLASS, key) ? IMPORT_ERROR_CLASS[key] : null;
}

async function isDirectory(p) {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

// EXPORT-01（2026-11-24 复核补审）：把「来源目录的真实路径」也纳入归属判定 —— 来源若是目录联接，
// 字面路径在书库外、真实路径却在书库里时，旧实现会把它当外部书再导入一份（与库里那本同内容，
// 白占空间、还可能同 id）。有界（2 秒）：网络盘 / 断开的盘上 realpath 可能长时间不返回，
// 到点按「解析不到」处理、保持原来的字面判定，绝不把正常导入卡死。失败返回 ''。
const REALPATH_PROBE_MS = 2000;
async function realpathBounded(target) {
  let timer = null;
  try {
    const probe = new Promise((resolve) => {
      timer = setTimeout(() => resolve(''), REALPATH_PROBE_MS);
      if (timer.unref) timer.unref();
    });
    const result = await Promise.race([fs.realpath(target).catch(() => ''), probe]);
    return typeof result === 'string' ? result : '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// V106（v1.8.0 WP-21）：导入文件夹撞名后缀的硬上限，与 core/chapters.js 的 MAX_NAME_SUFFIX 同口径。
// 以前是 `for (;;)` 线性探测：同名书极多时要做 O(n²) 次 stat，理论上不可终止（exists 永远为真）。
// 现在 `-2` … `-999` 用完仍撞名就抛 BAD_PATH（错误码与章节撞名一致，文案由 error-text 脱敏后给界面）。
const MAX_FOLDER_SUFFIX = 999;

// 目标文件夹名（安全名）的唯一实现：uniqueFolderName 用它做 base，导入暂存层也用它建「书目录」
// （repair.rebuildFromFiles 的 title 取 basename(bookPath)，暂存层目录名必须是书名，不能是 .import-…）。
// DATA-01：与 storage.createBook 同一口径拒 `_` / `.` 开头 —— 否则导入一本叫《_废稿》的现成书会
// 建出书架不列、删书闸门也当保留目录的书。这里抛 StorageError（中文说明），由 importFolders 记进
// failed；不静默改名，作者能看出是哪一本、为什么没导入。
function safeFolderName(desired) {
  const name = chaptersLib.safeName(desired) || '导入的书';
  if (name.startsWith('_') || name.startsWith('.')) {
    throw new storage.StorageError(
      'RESERVED_NAME',
      `《${String(desired == null ? '' : desired).trim()}》的书名 / 文件夹名以 _ 或 . 开头，` +
        '会生成书架保留 / 隐藏目录，导入后不会出现在书架上；请先改名成不以 _ 或 . 开头的名字再导入'
    );
  }
  return name;
}

// 「这次导入最终会叫什么」：现成书形态用书目标题（缺省来源文件夹名），其余形态用来源文件夹名。
// IPC 的跨窗口预检与真正的导入必须用同一份口径（见 importFolders 的 guardTarget）。
function desiredFolderName(sourceDir, analysis) {
  return analysis.kind === 'book' ? analysis.meta.title || path.basename(sourceDir) : path.basename(sourceDir);
}

// maxSuffix 可注入：单测不必真造 999 个文件夹，也能钉住「撞满上限就明确报错、绝不无限循环」。
async function uniqueFolderName(booksRoot, desired, { maxSuffix = MAX_FOLDER_SUFFIX } = {}) {
  const base = safeFolderName(desired);
  let candidate = base;
  if (!(await storage.exists(path.join(booksRoot, candidate)))) return candidate;
  for (let i = 2; i <= maxSuffix; i += 1) {
    candidate = `${base}-${i}`;
    if (!(await storage.exists(path.join(booksRoot, candidate)))) return candidate;
  }
  throw new storage.StorageError(
    'BAD_PATH',
    `同名书文件夹太多（已试到第 ${maxSuffix} 个后缀），请先把已有书名改短，或整理书架里的文件夹`
  );
}

// ---------- WP7（X-N2）：暂存 + 原子 rename 提交 ----------
// 审计 #22 的缺陷：book / chapter-folder 形态以前直接往正式书目录 fs.cp，失败还 fs.rm(正式目标)。
// 两个窗口并发导入同名来源时双方探测都空闲 → 同名内容互相合并（丢章），任一方失败还会删掉
// 另一方已复制进同一目录的内容。现在与 importNovelFile 统一：先写书架根下的隐藏暂存目录，
// 写完再 fs.rename 成正式目录；rename 是原子的，撞名（另一个窗口抢先提交）就换下一个后缀重试，
// 失败只清自己的暂存 —— 绝不触碰正式目录里别人的东西。
const STAGING_PREFIX = '.import-';
// 并发撞名重试上限：正常最多被抢 1–2 次；连续 8 次说明环境异常，明确报错让作者重试，绝不无限循环。
const MAX_COMMIT_ATTEMPTS = 8;
const MAX_STAGING_ATTEMPTS = 3;

// 建随机隐藏暂存根（书架扫描不看 . 开头的目录；崩溃残留由 cleanupStaleStaging 1 小时后回收）。
// 名字含 pid + 时间 + 随机数：撞名直接失败 / 重试，绝不复用别人的暂存目录。
async function createStagingRoot(booksRoot) {
  await fs.mkdir(booksRoot, { recursive: true });
  for (let attempt = 0; attempt < MAX_STAGING_ATTEMPTS; attempt += 1) {
    const name = `${STAGING_PREFIX}${process.pid}-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    const dir = path.join(booksRoot, name);
    try {
      await fs.mkdir(dir);
      return dir;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
    }
  }
  throw new storage.StorageError('IMPORT_FAILED', '导入暂存目录创建失败（同名目录反复被占用），请重试');
}

// 把写好的暂存目录一次性改名成正式书目录：
//   · 先用 uniqueFolderName 解析目标名（重名 → -2 / -3 …）；
//   · rename 失败但目标已存在 = 另一个窗口刚提交了同名书 → 重新探测下一个空闲后缀再试；
//   · 目标不存在 = 真错误（EPERM / ENOSPC …），原样上抛，不掩盖；
//   · 重试 maxAttempts 次仍撞名 → BAD_PATH（有界，不无限探测）。
// resolveFolder 只给单测注入（钉「重试用尽」）；产品路径一律走 uniqueFolderName。
async function commitStagedFolder(booksRoot, staging, desiredFolder, options = {}) {
  const maxAttempts =
    Number.isFinite(options.maxAttempts) && options.maxAttempts > 0
      ? Math.floor(options.maxAttempts)
      : MAX_COMMIT_ATTEMPTS;
  const resolveFolder = typeof options.resolveFolder === 'function' ? options.resolveFolder : null;
  const nextFolder = async (attempt) => {
    const folder = resolveFolder ? await resolveFolder(attempt) : await uniqueFolderName(booksRoot, desiredFolder);
    if (typeof folder !== 'string' || !folder) {
      throw new storage.StorageError('BAD_PATH', '导入目标文件夹名无效，没有提交');
    }
    return folder;
  };
  let folder = await nextFolder(1);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const target = path.join(booksRoot, folder);
    try {
      await fs.rename(staging, target);
      return { folder, path: target };
    } catch (err) {
      // Windows：rename 到已存在目录 → EPERM / EEXIST；POSIX：ENOTEMPTY。目标仍在才当撞名重试，
      // 目标不在（权限 / 盘错误）原样上抛 —— 不把「没写进去」伪装成「撞名」。
      if (!(await storage.exists(target))) throw err;
      if (attempt === maxAttempts) break;
      folder = await nextFolder(attempt + 1);
    }
  }
  throw new storage.StorageError(
    'BAD_PATH',
    `导入时同名书文件夹反复被占用（已重试 ${maxAttempts} 次），请稍后再试`
  );
}

// 文件名看起来像「一本书的章节文件」（001-xxx.txt / 第一章 xxx.txt / 001.txt），而不是一本完整小说。
// 形态判定收在 core/chapter-filename.js（与「从目录重建」共用同一份，见该文件头注释）。
function looksLikeChapterFile(fileName) {
  return chapterFilename.isChapterFileName(fileName);
}

async function analyzeSource(sourceDir) {
  const txtFiles = await storage.listTxtFiles(sourceDir).catch(() => []);
  // A4-IMPORT-01：链接清单对所有形态都算一次（以前只有现成书分支在复制前扫）。Dirent 过滤会把
  // 符号链接 / 目录联接当「既不是文件也不是目录」静默丢掉 —— 这里如实带上，由 importFolders 记 skipped。
  const links = await listSourceLinks(sourceDir).catch(() => []);
  // X-N6（WP18 / 五-M24）：同步盘冲突副本（`*conflicted*` / `*-冲突副本*`）既不是章节，
  // 也不是一本独立小说 —— 形态判定与 novels 导入清单都必须先剔掉，否则「一堆真章 + 一堆
  // 冲突副本」会被判成 novels、每个冲突副本各导成一本书（与 copyAsTexts / rebuildFromFiles
  // 的排除口径对齐）。点前缀文件已由 storage.listTxtFiles 统一排除（TC-2，同一根因）。
  const importable = txtFiles.filter((file) => !isCopyExcludedName(path.basename(file)));
  const excludedConflicts = txtFiles.filter((file) => isCopyExcludedName(path.basename(file)));
  try {
    const meta = await storage.readBookMeta(sourceDir);
    return { kind: 'book', meta, txtFiles, links };
  } catch {
    // A2-IMPORT-01（2026-11-26 审计）：章节目录形态只读顶层 txt（copyAsTexts / 闸门 / 重建都只认
    // 这份清单），按卷分文件夹的来源（`我的书/第一卷/001-起风.txt`）会被静默丢掉子目录里的章；
    // 整源只有子目录 txt 时还会报「既没有书目也没有 txt 文件」。这里补一份递归清单：子目录里的
    // txt 不参与导入，但必须如实进 skipped / 整源跳过时说明原因，绝不静默消失。
    const deepTxt = await listTxtFilesDeep(sourceDir).catch(() => []);
    const topLevel = new Set(txtFiles);
    const nestedTxt = deepTxt.filter((file) => !topLevel.has(file));
    // CIO-A-05（审计低批）：这里以前给每个返回值挂 `reason: err.message`，但全模块无人读取
    // （调用方各分支用固定文案），属只写不读的死数据 —— 删掉，返回形状与实际消费一致。
    // 读不到书目就是「不是现成书」，形态由下面的 txt 清单决定。
    if (!txtFiles.length) {
      if (nestedTxt.length) return { kind: 'nested-only', nestedTxt };
      return { kind: 'nothing', links };
    }
    // 只有冲突副本：沿用「整源复制后 rebuild 报 NO_FILES」的既有路径与「只有同步冲突副本」提示
    // A3-IMPORT-02：冲突副本清单跟着形态结果走 —— 章节目录分支要把它们逐条记进 skipped，不再静默漏导。
    if (!importable.length) return { kind: 'chapter-folder', txtFiles, nestedTxt, excludedConflicts, links };
    if (importable.length === 1) {
      // 只有一个可导入 txt：文件名像章节（001-xxx.txt）就当「一本书的章节目录」，
      // 否则当成一本完整的独立小说（例如「书名 - 作者.txt」）
      return looksLikeChapterFile(importable[0])
        ? { kind: 'chapter-folder', txtFiles, nestedTxt, excludedConflicts, links }
        : { kind: 'novels', files: importable, excludedConflicts, nestedTxt, links };
    }
    const chapterLike = importable.filter(looksLikeChapterFile).length;
    if (chapterLike >= Math.ceil(importable.length * 0.6)) {
      return { kind: 'chapter-folder', txtFiles, nestedTxt, excludedConflicts, links };
    }
    return { kind: 'novels', files: importable, excludedConflicts, nestedTxt, links };
  }
}

// V25（1.6.1 R2）：文件夹形态导入以前只做「原样复制」，绕过了单本 txt 的 128 MB 闸门，
// 129 MB 的畸形 txt 会被整个抄进书库。复制前逐 txt 取大小过闸门：超限的单个文件跳过、
// 记进结果，其余文件照常导入（不中断整次导入）。
// V57（1.7.2 D3）：清单由调用方给 —— 现成书形态传 listTxtFilesDeep() 的递归清单（fs.cp 递归复制），
// 章节目录形态仍只传顶层清单（copyAsTexts 也只复制顶层）。
async function collectOversizedTxt(sourceDir, txtFiles) {
  const files = Array.isArray(txtFiles) ? txtFiles : [];
  // V221-IMPORT-02：逐文件 stat 改固定 8 路并发（mapLimit 保序，结果数组顺序与串行逐项相同）。
  const entries = await mapLimit(files, IMPORT_STAT_CONCURRENCY, async (file) => {
    // 拿不到大小（符号链接断开等）不在这里拦，交给后面的复制 / 重建如实报错
    const stat = await fs.stat(path.join(sourceDir, file)).catch(() => null);
    if (!stat) return null;
    const problem = importSizeProblem(stat.size, path.basename(file, path.extname(file)));
    return problem ? { file, code: problem.code, message: problem.message } : null;
  });
  return entries.filter(Boolean);
}

// X-N6（WP18）：导入复制过滤与重建侧对齐 —— 同步盘冲突副本（`*conflicted*` / `*-冲突副本*`）
// 不是章节，重建侧（core/repair.js rebuildFromFiles）本来就不收；损坏书目归档
// （`书目.json.corrupt-*`）是历史垃圾。两者都不许抄进新书，否则新书里多出永远打不开的孤儿文件。
// `.bak` 是正常恢复副本，照旧保留；`_trash` / `.` 前缀不进新书 —— 顶层清单由
// storage.listTxtFiles 统一排除点前缀（TC-2，五-M24），递归清单 / 整目录复制
// （listTxtFilesDeep / copyAsBook）各自已有同一条规则。
// 五-M24（TC-6）：novels 形态以前整条绕过本函数，现在 analyzeSource 在形态判定之前就用
// 同一份清单过滤，被排除的冲突副本由 importFolders 记进 skipped（不静默导入、不静默消失）。
// 例外：源书目的 chapters[].file 真的引用了这种名字时（作者手动改过文件名），调用方传 keepFiles，
// 该文件照旧复制 —— 绝不让导入后的书目出现悬挂章节。
function isCopyExcludedName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (conflictLib.isConflictCopyName(name)) return true;
  return name.startsWith(storage.CORRUPT_PREFIX);
}

// V57（1.7.2 D3）：现成书形态是 fs.cp 递归整目录复制，子目录里的 .txt 也在复制范围内，
// 所以大小闸门必须递归看一遍（否则子目录里的 129 MB txt 绕过闸门被整个抄进书库）。
// 排除口径与 copyAsBook 的 filter 一致（`_trash` / `.` 前缀 / 冲突副本 / 损坏归档不进），只认 .txt（与
// storage.listTxtFiles 同一条规则），不跟符号链接目录（避免环形链接把扫描拖死）。
// 引用例外：keepFiles 是源书目 chapters[].file 的清单，被书目引用的「名字像冲突副本」的真章节
// 仍要进清单（X-N6 保护，见 isCopyExcludedName）。
// V116（v1.8.0 WP-29）：递归改「迭代队列 + 每批 6 个目录并发 readdir」——深目录树不再一层层
// 串行等盘；排除规则、连通性（读不出的子树直接跳过）与最终排序（zh-Hans-CN 升序）逐项不变。
const LIST_DIR_CONCURRENCY = 6;

async function listTxtFilesDeep(dir, prefix = '', keepFiles = null) {
  const found = [];
  const keep = Array.isArray(keepFiles) && keepFiles.length
    ? new Set(keepFiles.map((file) => path.resolve(dir, String(file))))
    : null;
  const queue = [{ dir, prefix: prefix || '' }];
  while (queue.length) {
    const batch = queue.splice(0, LIST_DIR_CONCURRENCY);
    const listings = await Promise.all(
      batch.map(async (item) => {
        let entries;
        try {
          entries = await fs.readdir(item.dir, { withFileTypes: true });
        } catch {
          return null;
        }
        const nextDirs = [];
        const files = [];
        for (const entry of entries) {
          if (entry.name === storage.TRASH_DIR || entry.name.startsWith('.')) continue;
          const full = path.join(item.dir, entry.name);
          if (isCopyExcludedName(entry.name) && !(keep && keep.has(path.resolve(full)))) continue;
          const rel = item.prefix ? path.join(item.prefix, entry.name) : entry.name;
          if (entry.isDirectory()) {
            nextDirs.push({ dir: full, prefix: rel });
          } else if (entry.isFile() && /\.txt$/i.test(entry.name)) {
            files.push(rel);
          }
        }
        return { nextDirs, files };
      })
    );
    for (const listing of listings) {
      if (!listing) continue;
      for (const file of listing.files) found.push(file);
      for (const next of listing.nextDirs) queue.push(next);
    }
  }
  return found.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}

// 审计修复 #56（S7）：导入不跟随符号链接（含 Windows 目录联接）。
// 现成书形态是 fs.cp 整目录复制：链接会被原样抄进书库 —— 链接指向的 txt 不经过 128 MB 闸门
// （listTxtFilesDeep 只认 isFile），之后读章又跟随链接读到书库外；链接目录还能把任意大目录带进来。
// 复制前扫一遍来源，有任何链接就整源跳过并说明原因（让作者换成真实文件 / 目录再导入）。
// 扫描只用于提示，最多记 MAX_SOURCE_LINKS 条，坏目录树不会把扫描拖死。
// 边界（审计残留修复 #R18 / #56-S7）：扫描 → fs.cp 是两趟，两趟之间新建的链接仍会被复制进去 ——
// 这是「先扫后复制」方案的固有 TOCTOU。来源是作者本机选的文件夹、导入又受 automation 闸门限制，
// 再扫一次只缩小窗口不能消除；想彻底关闭得改成逐条复制 + 复制时校验，代价与收益不成比例，
// 故这里只如实注明，不加第二趟扫描。
const MAX_SOURCE_LINKS = 100;

async function listSourceLinks(dir, prefix = '') {
  const links = [];
  const queue = [{ dir, prefix: prefix || '' }];
  while (queue.length && links.length < MAX_SOURCE_LINKS) {
    const item = queue.shift();
    let entries;
    try {
      entries = await fs.readdir(item.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === storage.TRASH_DIR || entry.name.startsWith('.')) continue;
      const rel = item.prefix ? path.join(item.prefix, entry.name) : entry.name;
      if (entry.isSymbolicLink()) {
        links.push(rel);
        if (links.length >= MAX_SOURCE_LINKS) break;
        continue;
      }
      if (entry.isDirectory()) queue.push({ dir: path.join(item.dir, entry.name), prefix: rel });
    }
  }
  return links;
}

// V45（1.7.2 D3）：导入结果的「跳过」只留一套表示 —— skipped 数组，每条
// { source(相对名), reason, code, tooLarge }。以前同一件事写三份（顶层 skipped[] /
// 结果上的 skippedFiles / 结果上的 skippedTooLarge 计数），三处各取一份才对得上。
// 没有超限文件时字段不出现：imported / kind / folder / path / title / chapters 语义不变。
function withSkippedEntries(result, oversized) {
  if (!oversized.length) return result;
  return {
    ...result,
    skipped: oversized.map((entry) => ({
      source: entry.file,
      reason: entry.message,
      code: entry.code,
      // 绝大多数「跳过」是体量超限；CIO-A-02 起「书目引用的章节在来源里缺失」也走同形记录，
      // 但它不是体量问题，显式给 tooLarge:false，界面/统计不把它算成超限文件。
      tooLarge: entry.tooLarge !== false
    }))
  };
}

async function copyAsBook(sourceDir, target, oversized, keepFiles = null) {
  const skip = new Set((oversized || []).map((entry) => path.resolve(sourceDir, entry.file)));
  const keep = Array.isArray(keepFiles) && keepFiles.length
    ? new Set(keepFiles.map((file) => path.resolve(sourceDir, String(file))))
    : null;
  const root = path.resolve(sourceDir);
  await fs.cp(sourceDir, target, {
    recursive: true,
    filter: (src) => {
      const resolved = path.resolve(src);
      // 源目录本身不做名字过滤：作者明确选了「我的书 (conflicted copy)」这种整本冲突副本
      // 文件夹来导入时，不能因为根目录名撞上识别规则就一个文件都不复制。
      if (resolved !== root) {
        const base = path.basename(src);
        if (base === storage.TRASH_DIR || base.startsWith('.')) return false;
        // X-N6：冲突副本 / 损坏归档不进新书；被源书目引用的同名真章节（keep）例外
        if (isCopyExcludedName(base) && !(keep && keep.has(resolved))) return false;
      }
      return !skip.has(resolved);
    }
  });
}

// P6（一轮·低）：章节目录形态逐文件复制。以前是 `for ... await fs.copyFile` 串行 —— 20,000 章目录
// 只有整源级进度，用户长时间只看「正在导入 1/1」，体感接近卡死。现在限并发复制（8 路），
// 并按文件回报进度（节流：每 100 个 / 最后一个才回调一次，别把 IPC 打爆）。
const COPY_FILE_CONCURRENCY = 8;
async function copyAsTexts(sourceDir, target, txtFiles, oversized, onFileProgress = null) {
  await fs.mkdir(target, { recursive: true });
  const skip = new Set((oversized || []).map((entry) => entry.file));
  // X-N6：章节目录形态没有书目可引用，冲突副本一律不进新书（与 rebuildFromFiles 同口径）
  const files = (txtFiles || []).filter((file) => !skip.has(file) && !isCopyExcludedName(path.basename(file)));
  const total = files.length;
  let done = 0;
  let next = 0;
  let failure = null;
  const report = () => {
    if (onFileProgress) onFileProgress({ done, total });
  };
  if (total && onFileProgress) report();
  async function copyWorker() {
    for (;;) {
      if (failure) return;
      const index = next;
      next += 1;
      if (index >= total) return;
      const file = files[index];
      try {
        await fs.copyFile(path.join(sourceDir, file), path.join(target, file));
      } catch (err) {
        if (!failure) failure = err;
        return;
      }
      done += 1;
      // 节流：每 100 个 / 全部完成时汇报一次（20,000 章不会产生 20,000 条 IPC 消息）
      if (onFileProgress && (done === total || done % 100 === 0)) report();
    }
  }
  const workers = Math.min(COPY_FILE_CONCURRENCY, total);
  await Promise.all(Array.from({ length: workers }, () => copyWorker()));
  if (failure) throw failure;
  if (total && onFileProgress && done === total) report();
}

// A3-IMPORT-01（第三轮审计·中）：章节目录形态以前只按 128 MB 字节闸门复制 —— 约 20 MB 的中文合卷
// txt（≈690 万字，远低于字节上限）会整本抄进书库当成一章：书能打开，但 chapter:save / 救稿出口永远
// 回 TEXT_TOO_LARGE，作者对这一章的编辑无法落盘（正是单本 txt 导入 P1 已经拦掉的产物）。
// 复制后按暂存副本复核**解码字数**：超过单章保存上限的删掉这一份、记 skipped(TEXT_TOO_LARGE)。
// 只读字节数 > 上限的文件：任何编码解码出的 UTF-16 码元数都不会超过字节数（UTF-8 中文 3 字节 /
// 1 码元、UTF-16 2 字节 / 1 码元、GBK 2 字节 / 1 码元），字节数本身不超限的文件不必整份读一遍。
async function removeOversizedChapterCopies(target, files) {
  const removed = [];
  // A4-IMPORT-03（第四轮审计·低）：2 万章复制后逐个 stat 串行会让 SMB / 机械盘多等 80–400 秒。
  // 与模块内其它清单一样按 IMPORT_STAT_CONCURRENCY 路并发 stat（保序），随后只对「字节数过闸」
  // 的少数候选逐份读盘数码 —— 候选可能是 128MB 级大章，读盘仍保持串行、不打内存峰值。
  const listed = Array.isArray(files) ? files : [];
  const stated = await mapLimit(listed, IMPORT_STAT_CONCURRENCY, async (file) => {
    const dest = path.join(target, file);
    const stat = await fs.stat(dest).catch(() => null);
    return { file, dest, stat };
  });
  for (const { file, dest, stat } of stated) {
    if (!stat || (typeof stat.isFile === 'function' && !stat.isFile())) continue;
    if (!(Number(stat.size) > MAX_IMPORT_CHAPTER_CHARS)) continue;
    let text;
    try {
      text = (await storage.loadChapterText(target, file)).text;
    } catch (err) {
      // CHAPTER_TOO_LARGE：连编辑器都载不进来（30M 码元上限），比保存上限更严重 —— 同样按超限跳过。
      if (err && err.code === 'CHAPTER_TOO_LARGE') {
        await fs.rm(dest, { force: true }).catch(() => {});
        removed.push({
          file,
          code: 'TEXT_TOO_LARGE',
          message: '这一章超过编辑器能打开的字数上限，没有导入；请在来源里拆成多章后再导入'
        });
      }
      // 其它读盘 / 编码错误：不删、也不猜（源文件原样保留，打开时按既有路径如实报错）。
      continue;
    }
    if (typeof text !== 'string' || !(text.length > MAX_IMPORT_CHAPTER_CHARS)) continue;
    await fs.rm(dest, { force: true }).catch(() => {});
    removed.push({
      file,
      code: 'TEXT_TOO_LARGE',
      message:
        `这一章有 ${formatCount(text.length)} 字，超过单章上限 ${formatCount(MAX_IMPORT_CHAPTER_CHARS)} 字，` +
        '没有导入；请在来源里拆成多章后再导入'
    });
  }
  return removed;
}

// 现成的书 / 一本书的章节目录
async function importBookFolder(booksRoot, sourceDir, analysis, options = {}) {
  const desiredFolder = desiredFolderName(sourceDir, analysis);

  // 审计修复 #56（S7）：整目录复制前先扫符号链接 / 目录联接；有链接就整源跳过（见 listSourceLinks）。
  // 审计残留修复 #R18：扫描与下面的 copyAsBook 是两趟，两趟之间新建的链接仍会被复制 —— 固有 TOCTOU，
  // 口径见 listSourceLinks 上方的边界说明。这些闸门是「跳过」语义：错误码原样上抛，由 importFolders
  // 记进 skipped（不包成 IMPORT_FAILED —— 否则界面文案会从「…已跳过」变成「复制失败：…」）。
  if (analysis.kind === 'book') {
    const links = await listSourceLinks(sourceDir);
    if (links.length) {
      const sample =
        links.slice(0, 3).join('、') + (links.length > 3 ? ` 等 ${links.length} 个` : '');
      throw new storage.StorageError(
        'SOURCE_LINK',
        `《${path.basename(sourceDir)}》里含符号链接 / 目录联接（${sample}），导入不跟随链接` +
          `（会绕过单本 ${formatImportSize(MAX_IMPORT_BYTES)} 上限、把书库外的内容带进来），已跳过；` +
          '请把链接换成真实文件 / 目录后重试'
      );
    }
  }
  // X-N6（WP18）：被复制过滤排除的冲突副本既不复制、也不进大小闸门（否则会被报成「超限跳过」）。
  // 现成书形态还要保护「源书目真的引用的同名章节」，keep 清单跟着 listTxtFilesDeep / copyAsBook 走。
  const keepFiles =
    analysis.kind === 'book' ? (analysis.meta.chapters || []).map((chapter) => chapter.file) : null;
  const copyFiles =
    analysis.kind === 'book'
      ? null
      : analysis.txtFiles.filter((file) => !isCopyExcludedName(path.basename(file)));
  // A3-IMPORT-04（第三轮审计·低）：章节目录的章数超过单本上限时，以前会先把 2 万个 txt 整目录复制进
  // 暂存、再由 rebuildFromFiles 的章数闸门抛 TOO_MANY_CHAPTERS（错误码还被包成「复制失败」）。这里
  // 复制前按同一上限预检：一个字节都不复制、不留暂存，按「跳过」上抛给 importFolders。
  if (analysis.kind !== 'book' && copyFiles.length > storage.MAX_META_CHAPTERS) {
    throw new storage.StorageError(
      'TOO_MANY_CHAPTERS',
      `《${path.basename(sourceDir)}》的顶层有 ${formatCount(copyFiles.length)} 个章节 txt，` +
        `超过单本上限 ${formatCount(storage.MAX_META_CHAPTERS)} 章，已跳过；请先删减或拆成多本后再导入`
    );
  }
  // V57：现成书整目录 fs.cp 递归复制 → 闸门看递归清单；章节目录形态只复制顶层 txt → 只看顶层
  const gateFiles =
    analysis.kind === 'book' ? await listTxtFilesDeep(sourceDir, '', keepFiles) : copyFiles;
  const oversized = await collectOversizedTxt(sourceDir, gateFiles);
  // V57：按相对路径（不是 basename）判「哪一章会丢」，同名的其它目录章不被连坐
  const oversizedKeys = new Set(oversized.map((entry) => relativeKey(entry.file)));
  const willLose =
    analysis.kind === 'book'
      ? analysis.meta.chapters.filter((chapter) => oversizedKeys.has(relativeKey(chapter.file))).length
      : oversized.length;
  const totalTxt = analysis.kind === 'book' ? analysis.meta.chapters.length : copyFiles.length;
  // X-N6：整源只有冲突副本（复制前就被过滤干净）时，别让后面的 rebuild 报成
  // 「没有找到章节 txt」—— 保留「只有同步冲突副本」这条可操作线索（与 rebuildFromFiles 同一句）。
  // A3-IMPORT-06（第三轮审计·低）：顶层只剩冲突副本时真章节可能在子目录里。以前只说「只有同步冲突
  // 副本」、整源还记成 failed，A2-IMPORT-01 承诺的子目录清单也不出现。现在如实带上子目录个数，
  // 并按「跳过」记录（分类表里 NO_FILES = skipped），作者知道该把章节挪到顶层而不是去查冲突副本。
  if (analysis.kind !== 'book' && analysis.txtFiles.length > 0 && copyFiles.length === 0) {
    const nested = (analysis.nestedTxt || []).length;
    throw new storage.StorageError(
      'NO_FILES',
      nested
        ? `这个文件夹的顶层只有同步冲突副本，可用的章节 txt 在子目录里（${formatCount(nested)} 个）；` +
          '章节目录导入只复制顶层，没有导入。请把章节文件移到文件夹顶层再试'
        : '这个文件夹里只有同步冲突副本，没有可用的章节 txt，无法重建'
    );
  }
  if (totalTxt > 0 && willLose >= totalTxt) {
    // 一个能导入的文件都不剩：当成这次来源失败（整批照常继续），不留一本空书
    throw new storage.StorageError(
      'FILE_TOO_LARGE',
      `《${path.basename(sourceDir)}》里的文件全部超过单本导入上限 ${formatImportSize(MAX_IMPORT_BYTES)}，已跳过`
    );
  }

  // 审计 WP7（X-N2）：复制 / 重建书目 / 超限章节裁剪全部在隐藏暂存目录里做，正式书目录只由
  // commitStagedFolder 的一次 rename 产生 —— 并发同名导入不会合并，失败也只清自己的暂存。
  let stagingRoot = null;
  try {
    stagingRoot = await createStagingRoot(booksRoot);
    // 暂存层的「书目录」名字 = 目标安全名：repair.rebuildFromFiles 的 title 取 basename，
    // 这样重建出来的书目标题就是书名，不是 .import-… 临时名。
    const staging = path.join(stagingRoot, safeFolderName(desiredFolder));

    if (analysis.kind === 'book') {
      await copyAsBook(sourceDir, staging, oversized, keepFiles);
      // 五-M25（TC-7）：fs.cp 同样是「先扫描后复制」两趟 —— 复制完按暂存副本的实际字节复核，
      // 间隙里被换大的章节删掉并剔出书目（否则书库多出永久打不开的章节文件）。
      const copiedOversized = await removeOversizedCopies(
        staging,
        await listTxtFilesDeep(staging, '', keepFiles)
      );
      const skippedEntries = oversized.concat(copiedOversized);
      let meta = await storage.readBookMeta(staging);
      // CIO-A-02 / CIO-A-01（第五轮审计）：「不复制排除目录」与「书目剔章」必须同一条口径。
      // 来源书目的 chapters[].file 可能指向 _trash/ 或点目录（copyAsBook 无条件过滤、keep 豁免
      // 不生效），也可能在复制窗口里消失；这些章节既不在 oversized 里、也不会被原逻辑剔掉，
      // 会变成新书里永远打不开的悬挂章节。这里按「暂存树里实际存在」逐章核对（keepFiles 用
      // 同一份相对路径清单，书名里的冲突副本名豁免在暂存树上同样生效），缺失一律剔出书目。
      const present = new Set(
        (await listTxtFilesDeep(staging, '', (analysis.meta.chapters || []).map((chapter) => chapter.file))).map(
          (file) => relativeKey(file)
        )
      );
      const dropped = new Set(skippedEntries.map((entry) => relativeKey(entry.file)));
      for (const chapter of meta.chapters) {
        const key = relativeKey(chapter.file);
        if (present.has(key) || dropped.has(key)) continue;
        dropped.add(key);
        skippedEntries.push({
          file: chapter.file,
          code: 'CHAPTER_MISSING',
          message: '这一章在来源里位于 _trash / 点目录（或复制期间消失），没有复制进新书，已从书目剔除',
          tooLarge: false
        });
      }
      if (dropped.size) {
        // 超限章节根本没复制进来 / 已被清理：书目只保留真实存在的章节，不留下打不开的悬挂章节
        const kept = meta.chapters.filter((chapter) => !dropped.has(relativeKey(chapter.file)));
        if (!kept.length && meta.chapters.length) {
          // CIO-A-01：预检之后所有章节都被剔光（复制期间被换大 / 全在排除目录）——不能落到
          // kept[0].id 的 TypeError；按「整源跳过」语义报 FILE_TOO_LARGE，与章节目录分支对称，
          // 由 importFolders 记进 skipped（不是 IMPORT_FAILED 的「复制失败」）。
          throw new storage.StorageError(
            'FILE_TOO_LARGE',
            `《${path.basename(sourceDir)}》里的章节都没能复制进新书（源文件缺失或超过上限），已跳过`
          );
        }
        if (kept.length !== meta.chapters.length) {
          const lastOpenChapterId = kept.some((c) => c.id === meta.lastOpenChapterId)
            ? meta.lastOpenChapterId
            : kept[0].id;
          meta = await storage.writeBookMeta(
            staging,
            { ...meta, chapters: kept, lastOpenChapterId },
            { structural: true }
          );
        }
      }
      // V221-IMPORT-01（2026-11-26 审计）：来源书目里的章节文件名若过不了读侧形态闸
      // （CON.txt / 子目录路径 / 非 .txt），复制进来的书会在书架上立刻显示损坏
      //（bookStats → assertChapterFile 抛 BAD_PATH，书卡 chapterCount:0），导入回执却报成功。
      // 与修复出口同一道闸：整源跳过并说明原因（不静默剔章，也不产出一本打不开的书）。
      try {
        for (const chapter of meta.chapters) storage.assertChapterFile(staging, chapter.file);
      } catch (err) {
        if (err instanceof storage.StorageError) {
          throw new storage.StorageError(
            'IMPORT_INVALID',
            `《${path.basename(sourceDir)}》的书目里有读侧会拒绝的章节文件名（${errorText.describeForUi(err).message}），` +
              '导入后会立刻显示为损坏，已跳过；请先在来源里修正章节文件名后再导入'
          );
        }
        throw err;
      }
      // IMPORT-01：现成书会把来源书目的 meta.id 原样带进副本。同一来源导入两次、或把书从书库
      // 复制出来再导入回去时，书库里就有两本同 id 的书：书级显示设置（config.bookDisplay）、
      // 查找书签、统计分桶、删除时按 id 的清理全部以 meta.id 为 key —— 删一本会把另一本的覆盖 /
      // 书签一起清掉，统计也合桶。发布前扫一次目标库：同 id 已在用就给副本换 newBookId() 并写回
      // 暂存书目；无冲突保持原 id（旧行为不变）。来源书目没有 id 的旧书维持现状，不凭空造 id。
      const takenId = typeof meta.id === 'string' ? meta.id.trim() : '';
      // A2-IMPORT-02（2026-11-26 审计）：判重与提交分两步是 read-then-act —— 两个窗口同时导入
      // 同一本书时，双方都可能在对方提交之前读到「id 空闲」，最终书库里出现两本同 id 的书。
      // meta.id 是书级显示覆盖 / 查找书签 / 统计分桶 / 删书清理的 key，同 id 会互相命中。
      // 现在「重新判重 → 换 id → 提交」在同一把书库级互斥里（跨窗口共用同一个主进程）：
      // 后到者一定看到先到者已提交的 id，再决定换不换。
      const committed = await storage.withBookLock(booksRoot, async () => {
        if (takenId && (await storage.listBookIds(booksRoot)).includes(takenId)) {
          meta = await storage.writeBookMeta(
            staging,
            { ...meta, id: newBookId() },
            { structural: true }
          );
        }
        return commitStagedFolder(booksRoot, staging, desiredFolder);
      });
      return withSkippedEntries(
        {
          imported: true,
          kind: 'book',
          folder: committed.folder,
          path: committed.path,
          title: meta.title,
          chapters: meta.chapters.length
        },
        skippedEntries
      );
    }

    await copyAsTexts(sourceDir, staging, copyFiles, oversized, options.onFileProgress);
    // 五-M25（TC-7）：fs.copyFile 之后按暂存副本的实际字节复核，间隙里被换大的文件删掉并记 skipped
    const copiedOversized = await removeOversizedCopies(staging, copyFiles);
    // A3-IMPORT-01：字节闸门拦不住「能打开、永远保存不了」的合卷章 —— 复制后按解码字数再复核一次。
    const copiedTooLong = await removeOversizedChapterCopies(staging, copyFiles);
    const skippedEntries = oversized.concat(copiedOversized, copiedTooLong);
    // A2-IMPORT-01：子目录里的 txt 不在顶层清单里，copyAsTexts 不复制也不回包 —— 逐条记进
    // skipped，回包与磁盘一致（作者能看到「哪几个文件因为位置被跳过」）。注意不能混进上面
    // 「全部被跳过」的判定：它们是「位置不对」，不是体量超限，也不参与顶层复制完整性。
    const nestedSkipped = (analysis.nestedTxt || []).map((file) => ({
      file,
      code: 'NESTED_TXT',
      message: '在子目录里：章节目录导入只复制顶层 txt，这个文件没有导入（源文件原样保留）',
      tooLarge: false
    }));
    // A3-IMPORT-02：章节目录里的同步冲突副本既不复制、也不参与重建（copyAsTexts 过滤），但必须进
    // skipped —— 以前只有 novels 形态记了这份清单，章节目录形态静默漏导（回包看起来全导进来了）。
    const conflictSkipped = (analysis.excludedConflicts || []).map((file) => ({
      file,
      code: 'CONFLICT_COPY',
      message: '同步冲突副本不是章节，没有导入（源文件原样保留）',
      tooLarge: false
    }));
    if (copyFiles.length && skippedEntries.length >= copyFiles.length) {
      // 复制后复核发现一个能导入的文件都不剩：与「全部超限」同语义，整源跳过、不留空书。
      // A3-IMPORT-01：全是「字数超单章上限」时说成 TEXT_TOO_LARGE —— 作者才知道该拆卷；仍按
      // 128 MB 字节上限去查的提示在这个场景是错的（20 MB 的文件离 128 MB 很远）。
      const allTextTooLarge = skippedEntries.every((entry) => entry.code === 'TEXT_TOO_LARGE');
      const allByteTooLarge = skippedEntries.every((entry) => entry.code === 'FILE_TOO_LARGE');
      // A4-IMPORT-02：整源全跳过要分三态 —— 全字数 / 全字节 / 混合。以前只有前两态，混合原因
      // （一个字节超限、一个字数超限）被统一说成「全部超过 128MB」，作者会按错方向拆文件。
      if (allTextTooLarge) {
        throw new storage.StorageError(
          'TEXT_TOO_LARGE',
          `《${path.basename(sourceDir)}》里的章节都超过单章上限 ${formatCount(
            MAX_IMPORT_CHAPTER_CHARS
          )} 字，没有导入；请先在来源里拆成多章再试`
        );
      }
      throw new storage.StorageError(
        'FILE_TOO_LARGE',
        allByteTooLarge
          ? `《${path.basename(sourceDir)}》里的文件全部超过单本导入上限 ${formatImportSize(MAX_IMPORT_BYTES)}，已跳过`
          : `《${path.basename(sourceDir)}》里的文件全部被跳过：部分超过单本导入上限 ${formatImportSize(
              MAX_IMPORT_BYTES
            )}、部分超过单章上限 ${formatCount(MAX_IMPORT_CHAPTER_CHARS)} 字，没有导入；请先拆大文件或分卷后再试`
      );
    }
    const rebuilt = await repair.rebuildFromFiles(staging);
    const committed = await commitStagedFolder(booksRoot, staging, desiredFolder);
    let title = rebuilt.meta.title;
    if (title !== committed.folder) {
      // 撞名后缀变了（另一次并发导入抢先提交）：沿用「书目标题 = 实际文件夹名」的旧行为。
      // 书内容此时已经完整发布；标题同步失败只影响显示名，不把一次成功的导入报成失败。
      title = await storage
        .writeBookMeta(committed.path, { ...rebuilt.meta, title: committed.folder })
        .then(() => committed.folder)
        .catch(() => rebuilt.meta.title);
    }
    return withSkippedEntries(
      {
        imported: true,
        kind: 'chapter-folder',
        folder: committed.folder,
        path: committed.path,
        title,
        chapters: rebuilt.meta.chapters.length
      },
      skippedEntries.concat(nestedSkipped, conflictSkipped)
    );
  } catch (err) {
    // V50：「一个能导入的文件都不剩」是跳过，不是复制失败 —— 包成 IMPORT_FAILED 会把界面文案
    // 从「…已跳过」改成「复制失败：…」并把错误码一起丢掉。这里原样放行，由 importFolders 记进 skipped。
    // 审计修复 #56（S7）：含符号链接的来源同理（SOURCE_LINK 也是「跳过」），不是复制失败。
    // T-03（三审）：BAD_PATH 来自 commitStagedFolder 的同名重试耗尽 / uniqueFolderName 的路径闸门 ——
    // 那时复制早已完成、失败发生在原子提交段，包成「复制失败：」会误导排障方向。原码放行。
    // A3-IMPORT-05：放行清单不再手写 —— 已知码（无论归 skipped 还是 failed）都原样上抛，保留原始
    // 文案与错误码，分类交给外层查同一张表；只有未知码才包成 IMPORT_FAILED。
    if (classifyImportError(err && err.code)) throw err;
    throw new storage.StorageError('IMPORT_FAILED', `复制失败：${errorText.describeForUi(err).message}`);
  } finally {
    // 只清自己的暂存根：成功时里面已经空了（书目录被 rename 走），失败时连半成品一起清。
    // 绝不再 fs.rm(正式目标) —— 那个目录可能属于另一个窗口刚提交的同名书。
    if (stagingRoot) await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
  }
}

// 导入边界（v0.9 C-3，安全审计 C6）：单本 txt 是「整个读进内存 → 解码 → 切章」，
// 所以先按文件大小设一道闸门：1000 万字中文小说约 30 MB，128 MB 有三倍以上余量；
// 再大的文件大概率不是小说，读进来会把主进程内存打爆（渲染层只发个 IPC，崩的是主进程）。
// A3（v1.8.0 WP-31）：上限与体量文案收编到 core/common.js（MAX_TEXT_BYTES / formatByteSize），
// 与 core/storage.js 的章节读取上限同一条口径；M2（三审）起从 core/limits.js 转发（唯一事实源）。
const MAX_IMPORT_BYTES = limits.MAX_CHAPTER_READ_BYTES;

// 给人看的体量（只用于提示，保留 1 位小数直到 10 以上）：实现只有 core/common.js 的 formatByteSize 一份
const formatImportSize = formatByteSize;

// 大小闸门（纯逻辑）：超限回 { code, message }，没超回 null。
// 提示里只有文件名（不含目录），也不把整条本机路径带给界面 / 日志。
function importSizeProblem(bytes, baseName) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return null; // stat 拿不到（符号链接断开等）交给读盘报错
  if (size <= MAX_IMPORT_BYTES) return null;
  return {
    code: 'FILE_TOO_LARGE',
    message: `《${baseName}》有 ${formatImportSize(size)}，超过单本导入上限 ${formatImportSize(
      MAX_IMPORT_BYTES
    )}，已跳过`
  };
}

// 五-M25（TC-7）：尺寸闸门与读盘绑在同一个句柄上（审计 #45-S8 口径）—— 旧实现 stat 之后按路径
// readFile，间隙里文件被同步盘 / 外部进程换成大文件就绕过 128 MB 上限、整份读进主进程。
// 句柄打开后文件仍可能被追加，所以按实际读到的字节再复核一次（rename 换文件不影响已打开的句柄）。
async function readImportFile(filePath, baseName) {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const problem = importSizeProblem(stat.size, baseName);
    if (problem) throw new storage.StorageError(problem.code, problem.message);
    const buffer = await handle.readFile();
    const grown = importSizeProblem(buffer.length, baseName);
    if (grown) throw new storage.StorageError(grown.code, grown.message);
    return buffer;
  } finally {
    await handle.close().catch(() => {});
  }
}

// 五-M25（TC-7）：文件夹形态的闸门是「先 stat 后复制」两趟 —— 间隙里文件被换大时，
// fs.copyFile / fs.cp 已经把 >128 MB 的字节抄进了自己的暂存目录。复制后按暂存副本的实际字节
// 复核：超限的删掉这一份（源文件不动），返回与 collectOversizedTxt 同形的条目，交给调用方
// 记 skipped / 从书目里剔掉 —— 书库里绝不发布永久打不开的章节文件。
async function removeOversizedCopies(target, files) {
  const removed = [];
  // A4-IMPORT-03：与 removeOversizedChapterCopies 同一份并发口径 —— 先 8 路 stat（保序），
  // 再按顺序删超限副本；删除本身很快，不再占用并发额度。
  const listed = Array.isArray(files) ? files : [];
  const stated = await mapLimit(listed, IMPORT_STAT_CONCURRENCY, async (file) => {
    const dest = path.join(target, file);
    const stat = await fs.stat(dest).catch(() => null);
    return { file, dest, stat };
  });
  for (const { file, dest, stat } of stated) {
    if (!stat) continue;
    const problem = importSizeProblem(stat.size, path.basename(file, path.extname(file)));
    if (!problem) continue;
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
    removed.push({ file, code: problem.code, message: problem.message });
  }
  return removed;
}

function hasUtf16Bom(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return false;
  return (buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff);
}

// TC-5（五-L7）：UTF-32BE 的 BOM 是 00 00 FE FF —— 前两字节不是任何 UTF-16 BOM，旧实现直接
// 落到「含 0 字节」判成二进制（导入报 NOT_TEXT）。与 UTF-16 同口径：BOM 一旦认出就放过。
function hasUtf32Bom(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  return (
    (buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0xfe && buffer[3] === 0xff) ||
    (buffer[0] === 0xff && buffer[1] === 0xfe && buffer[2] === 0x00 && buffer[3] === 0x00)
  );
}

// 编码闸门（纯逻辑）：纯文本里不该有 NUL 字节。带 BOM 的 UTF-16 / UTF-32 本来就一半是 0，放过；
// 其它含 0x00 的一律当二进制 / 坏编码，不去解码，免得导进来一本乱码书。
function isProbablyBinary(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  if (hasUtf16Bom(buffer) || hasUtf32Bom(buffer)) return false;
  return buffer.includes(0);
}

// P1（三审）：导入切出来的每一章都必须是能保存的（chapter:save 的 500 万字上限）。旧实现把
// 128 MB 内的文件照原样写成单章，导出的书「能打开、Ctrl+S / 救稿全被拒」——比拒绝导入更糟。
// raw 模式不自动拆分：它对作者的承诺是「原样一章」，静默改名成「全文（1/2）」会改变书目结构；
// 这里在写盘前明确拒绝，并给出可操作的下一步（拆源文件 / 改用按原文章节导入）。
const MAX_IMPORT_CHAPTER_CHARS = limits.MAX_CHAPTER_SAVE_CHARS;

function oversizedImportError(baseName, label, length) {
  return new storage.StorageError(
    'TEXT_TOO_LARGE',
    `《${baseName}》的${label}有 ${formatCount(length)} 字，超过单章上限 ${formatCount(MAX_IMPORT_CHAPTER_CHARS)} 字，` +
      '没有导入；请先把源文件里这一部分拆小，或改用「按原文章节导入」再导入'
  );
}

// 纯判定：parts 里第一段超长正文（没有就 null）。pick = 正文所在字段（chapters 用 body、split 用 text）。
// maxChars 只给单测注入小上限用；生产调用不传，走 core/limits.js 的保存上限。
function firstOversizedPart(parts, { maxChars = MAX_IMPORT_CHAPTER_CHARS, pick = 'body' } = {}) {
  const list = Array.isArray(parts) ? parts : [];
  for (let i = 0; i < list.length; i += 1) {
    const text = list[i] && list[i][pick];
    if (typeof text === 'string' && text.length > maxChars) {
      return { index: i, length: text.length, title: String((list[i] && list[i].title) || '') };
    }
  }
  return null;
}

// 写盘前的两道闸门（P1 单章体量 + E1 章数）：超限一个章节文件都不写，暂存目录由 finally 清掉。
// 错误码分别是 TEXT_TOO_LARGE / META_TOO_MANY_CHAPTERS，文案由 core/error-text 原样交给界面。
function assertImportChapterLimits(baseName, parts, { pick = 'body' } = {}) {
  const oversized = firstOversizedPart(parts, { pick });
  if (oversized) {
    const label = oversized.title ? `「${oversized.title}」` : '开头的无标题部分';
    throw oversizedImportError(baseName, label, oversized.length);
  }
  // E1（三审）：切出来的章数也要在写盘前校验 —— 旧实现有多少标题写多少章，20,001 章的书目
  // 能写盘、读侧直接判损坏，导入回包还显示「已导入 N 章」。
  const tooMany = limits.chapterCountProblem(parts.length, {
    label: `《${baseName}》切出的章节`,
    tail: '没有导入；请先把这本书拆成几本再导入'
  });
  if (tooMany) throw new storage.StorageError(tooMany.code, tooMany.message);
}

// C1（一轮·低）：三种导入模式（chapters / split / raw）共用同一个章节记录构造器。
// 以前三处各拼一份同样的字段（id 补零 / file / name / chars / createdAt），新增章节字段时要改三处、
// 极易漂移。这里只负责「一条章节记录长什么样」，写盘与切分仍留在各自分支。
// C25（v1.8.0 WP-24）的字数口径也收在这里：写盘文件只有 body（标题行在 name 里，不重复计字），
// 所以 chars 只算正文 —— 与编辑区 / 状态栏 / 首次保存后 storage 的重算同一口径。
// 以前把标题行一起算进去，导入后书架字数系统性虚高、第一次保存又回落。
function importedChapterRecord({ seq, file, name, text, now }) {
  return {
    id: `ch_${chaptersLib.pad3(seq)}`,
    file,
    // #8（清单）：章名与其它「写进书目的显示名」入口同一条限长（core/storage.js 的建章 / 改名 /
    // 从目录重建都走 limits.limitChapterName）。以前这里照抄原文标题、不限长 —— 超长标题行会绕过
    // 2000 字上限直接进书目；pathological 源文件靠 32MB 书目写闸兜底，但那已经是「写不进去」而不是
    // 「按同一口径截短」。文件名另走 uniqueFileName 的 safeName（40 字），两层互不替代。
    name: limits.limitChapterName(name),
    chars: chaptersLib.countChars(text),
    createdAt: now
  };
}

// 一个完整小说 txt → 一本书。
// mode='chapters'（默认）：按原文标题行切章，章名照抄原文标题，正文原样保留（只切分、不改字）。
// mode='raw'：整本作为一章「全文」；UTF-8 源文件按字节原样复制。
// mode='split'：旧版自动分章（会重排编号），保留兼容。
async function importNovelFile(booksRoot, filePath, { mode = 'chapters' } = {}) {
  const baseName = path.basename(filePath, path.extname(filePath)).trim() || '未命名小说';
  // N2（二轮·低）：书名与建书 / 改名同源限长（唯一常量在 core/limits.js，按码元截断不切开代理对）。
  // 文件名本身可以任意长，但「进书目的显示名」必须与书籍信息字段同一口径；文件夹名另走
  // safeFolderName 的 40 字清洗（两层互不替代）。被截断时回包带 titleTruncated，导入汇总会说明。
  const bookTitle = limits.limitBookTitle(baseName);
  const titleTruncated = bookTitle !== baseName;
  // 五-M25（TC-7）：先看大小再读内容，但两件事必须落在同一个句柄上 —— 超大文件连 Buffer 都不分配，
  // 句柄打开后再被追加也按实际读到的字节复核（readImportFile）。
  const buffer = await readImportFile(filePath, baseName);
  // WP7（X-N1）：无 BOM 的 UTF-16（双字节均非 0 的纯中文，或只在新行 / ASCII 处有 0 字节）
  // 会被「含 0 字节」一刀切成二进制。先问无 BOM UTF-16 启发式，命中就放过；真正的二进制
  // （随机 0 字节 / 编码坏掉）仍按原口径拒绝（NOT_TEXT 文案不变）。
  if (!detectBomlessUtf16(buffer) && isProbablyBinary(buffer)) {
    throw new storage.StorageError(
      'NOT_TEXT',
      `《${baseName}》看起来不是纯文本文件（含 0 字节），已跳过`
    );
  }
  const decodedInfo = decodeBufferWithEncoding(buffer);
  const decoded = decodedInfo.text;
  if (!normalizeText(decoded).trim()) {
    throw new storage.StorageError('EMPTY_FILE', `《${baseName}》是空文件，跳过`);
  }
  // P1（三审）：整本一章写盘前先看这一章能不能保存。放在建暂存目录之前 —— 拒绝时磁盘上
  // 一个字节都不产生（连 .import- 临时目录都不用建）。
  if (mode === 'raw' && decoded.length > MAX_IMPORT_CHAPTER_CHARS) {
    throw oversizedImportError(baseName, '「全文」', decoded.length);
  }

  // 审计 WP7（X-N2）：与文件夹形态统一 —— 先写隐藏暂存根里的「书目录」，写完再由
  // commitStagedFolder 原子 rename；并发导入同一个 txt 时后到者自动拿 -2（不再白丢一次导入），
  // 失败也只清自己的暂存。书架目录本身允许首次导入时不存在（createStagingRoot 用 recursive 建）。
  // WP7 补漏（复核）：暂存根与暂存书目录都建在 try 里 —— createStagingRoot 成功、随后
  // mkdir(staging) 失败时 finally 仍会清掉刚建的暂存根，不留 .import- 残留。
  let stagingRoot = null;
  try {
    stagingRoot = await createStagingRoot(booksRoot);
    const staging = path.join(stagingRoot, safeFolderName(baseName));
    await fs.mkdir(staging);
    const now = new Date().toISOString();
    let chapterList = [];

    if (mode === 'chapters') {
      let parts = splitChaptersRaw(decoded);
      if (!parts.length) {
        throw new storage.StorageError('NO_CONTENT', `《${baseName}》没有可导入的正文`);
      }
      // b10：没有识别到任何章节标题、且整篇超过 6 万字的「无标题长文」→ 按段落自动切片；
      // 有标题的正常拆章完全不动（parts.length > 1 或首段有 title 时都不进来）。
      if (parts.length === 1 && !parts[0].title && parts[0].body.length > LONG_UNTITLED_THRESHOLD) {
        parts = splitLongUntitled(parts[0].body);
      }
      // P1 / E1（三审）：写第一个章节文件之前把「单章太长」「章数太多」一起拦下，
      // 不留半本写出去了又回滚的中间态。
      assertImportChapterLimits(baseName, parts, { pick: 'body' });
      const usedFiles = [];
      for (let i = 0; i < parts.length; i += 1) {
        const seq = i + 1;
        const title = parts[i].title || '';
        const file = chaptersLib.uniqueFileName(seq, title || '全文', usedFiles);
        // 正文按原文写入（不 trim、不改字符），只切分。
        // T-10（三审）：换行必须与书库其它写盘路径同口径 —— splitChaptersRaw 第一步 normalizeText 已经把
        // 源文件的 CRLF 归一成 LF，旧实现直接把 LF 写盘，于是「按原文章节导入」的书和 split 导入 /
        // 正常保存（都走 toDiskNewlines → CRLF）在同一书库里留下两种换行风格（外部 diff / 同步盘整章
        // 判为差异、老记事本显示成一行）。写盘前同样过 toDiskNewlines，字符内容仍然一个不改。
        await fs.writeFile(path.join(staging, file), chaptersLib.toDiskNewlines(parts[i].body), 'utf8');
        usedFiles.push(file);
        chapterList.push(
          importedChapterRecord({ seq, file, name: title, text: parts[i].body, now })
        );
      }
    } else if (mode === 'split') {
      const text = normalizeText(decoded).trim();
      let parts = splitChapters(text);
      if (!parts.length) {
        throw new storage.StorageError('NO_CONTENT', `《${baseName}》没有可导入的正文`);
      }
      // b10：自动分章模式下同样只在「没有任何标题 + 超过 6 万字」时兜底切片（标题正常的不动）
      if (
        parts.length === 1 &&
        (parts[0].title === '全文' || !parts[0].title) &&
        parts[0].text.length > LONG_UNTITLED_THRESHOLD
      ) {
        parts = splitLongUntitled(parts[0].text).map((part) => ({ title: part.title, text: part.body }));
      }
      // P1 / E1（三审）：split 分支同样在写盘前过单章体量 + 章数闸门。
      assertImportChapterLimits(baseName, parts, { pick: 'text' });
      const usedFiles = [];
      for (let i = 0; i < parts.length; i += 1) {
        const seq = i + 1;
        const file = chaptersLib.uniqueFileName(seq, parts[i].title || '', usedFiles);
        // 导入的是「源文件仍在的副本」，这里用普通写入换取速度；崩溃最多丢这次导入，可从源文件重来
        await fs.writeFile(path.join(staging, file), chaptersLib.toDiskNewlines(parts[i].text), 'utf8');
        usedFiles.push(file);
        chapterList.push(
          importedChapterRecord({ seq, file, name: parts[i].title || '', text: parts[i].text, now })
        );
      }
    } else {
      // 原封不动整本模式：整篇作为一章「全文」
      const file = chaptersLib.buildFileName(1, '全文');
      // 审计修复 #54（P10）：源文件本来就是 UTF-8（含 UTF-8 BOM）时按字节原样复制，连 BOM / 换行都不动。
      // 编码判定与上面的解码是同一趟（decodedInfo.encoding），不再整本 fatal 解码第二遍。
      // WP7（X-N1）：宽容 UTF-8（有坏字节 → U+FFFD）的解码结果不是合法 UTF-8，不能按字节照抄，
      // 必须写解码后的合法 UTF-8（否则下游按 UTF-8 读会再次出现替换符 / 乱码）。
      if (decodedInfo.encoding === 'utf-8' && !decodedInfo.replacements) {
        await fs.writeFile(path.join(staging, file), buffer);
      } else {
        // 非 UTF-8（如 GBK）必须转成 UTF-8 应用才能读；只转编码，文字内容不变
        await fs.writeFile(path.join(staging, file), decoded, 'utf8');
      }
      chapterList = [importedChapterRecord({ seq: 1, file, name: '全文', text: decoded, now })];
    }

    const meta = {
      version: 1,
      // CIO-A-04（审计低批）：纯毫秒时间戳跨窗口可能撞 id（两窗口同时导入且恰落在同一毫秒）。
      // 追加随机后缀，形状仍以 b_ 开头；已存在的旧 id 不受影响。
      // 复验残留（2026-11-22）：同形实现收成 common.newBookId 一份——storage.createBook 与
      // repair 重建也造新 id，三处同源防口径漂移，输出与旧实现逐字同形。
      id: newBookId(),
      // N2（二轮·低）：书名进书目之前已按 core/limits.js 的唯一限长截过（见函数开头的 bookTitle）。
      title: bookTitle,
      titleTemplate: chaptersLib.TITLE_TEMPLATE,
      fileSeq: chapterList.length,
      chapters: chapterList,
      lastOpenChapterId: chapterList[0].id,
      createdAt: now
    };
    // B2（审计 P2）：导入是结构性变更，显式声明（暂存目录里通常还没有上一版书目，
    // 读不到主文件就自然跳过备份；这里传 true 是为了「以后暂存流程若改成二次写盘」语义不丢）。
    await storage.writeBookMeta(staging, meta, { structural: true });
    // 审计 WP7（X-N2）：正式目录只由这一次原子 rename 产生（撞名自动换 -2 / -3）。
    const committed = await commitStagedFolder(booksRoot, staging, baseName);
    const result = {
      imported: true,
      kind: 'novel',
      mode,
      folder: committed.folder,
      path: committed.path,
      title: bookTitle,
      chapters: chapterList.length,
      // WP7（X-N1）：导入结果报告判定编码；有替换符时才多 replacements 字段（0 不出现，
      // 保持旧回包形状只多 encoding）。
      encoding: decodedInfo.encoding
    };
    // N2（二轮·低）：只有真的被截短才多这个字段（常见情况下回包形状与改前逐字一致），
    // 由导入汇总提示作者「书名超过上限，已自动截短」。
    if (titleTruncated) result.titleTruncated = true;
    if (decodedInfo.replacements) result.replacements = decodedInfo.replacements;
    // 五-H6（TC-1）：严格 GB18030 命中但反向校验判不清方向（坏字符占比与常用字占比都说明不了
    // 「就是 GBK」）时带 encodingSuspect，由导入界面提示作者核对正文；真 GBK 不再误报。
    if (decodedInfo.encodingSuspect) result.encodingSuspect = true;
    return result;
  } finally {
    // 只清自己的暂存根：成功时里面已空（书目录被 rename 走），失败时连半成品一起清。
    if (stagingRoot) await fs.rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
  }
}

// 清理上次导入崩溃留下的隐藏临时目录（只动自己前缀的，1 小时以前的）
// CIO-A-03（审计低批）：判残留不能只看暂存根自己的 mtime —— 根目录只有一个书子目录，创建后不再增删，
// 它的 mtime 停在创建时刻，而之后所有写入都发生在更深一层。长导入（大 txt / 慢盘）超过 1 小时后
// 会被另一个窗口当成残留整个删掉。这里改成取暂存树内最新的 mtime；名字里的 pid 若仍存活也直接跳过。
function stagingPidOf(name) {
  const match = /^\.import-(\d+)-/.exec(String(name == null ? '' : name));
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 进程存在但没权限发信号（同一台机器上的另一个用户）；ESRCH 才是真的没了。
    return Boolean(err && err.code === 'EPERM');
  }
}

async function latestMtimeMs(target) {
  // A2-IMPORT-03（2026-11-26 审计）：原实现逐层串行 stat，2 万文件的暂存树在慢盘 / 网络盘上
  // 会停在导入入口几十秒。改成按层 mapLimit(8) 并发：并发有界（每层最多 8 个在飞），
  // 口径不变 —— 仍然返回整棵树内最新的 mtime。
  let latest = 0;
  let level = [target];
  while (level.length) {
    const results = await mapLimit(level, MTIME_SCAN_CONCURRENCY, async (current) => {
      try {
        return { current, info: await fs.stat(current) };
      } catch {
        return null; // 抢不到就跳过：只影响这一个路径的判龄
      }
    });
    const next = [];
    for (const result of results) {
      if (!result) continue;
      const info = result.info;
      const mtime = Number(info.mtimeMs) || 0;
      if (mtime > latest) latest = mtime;
      if (typeof info.isDirectory === 'function' && !info.isDirectory()) continue;
      try {
        const entries = await fs.readdir(result.current, { withFileTypes: true });
        for (const entry of entries) next.push(path.join(result.current, entry.name));
      } catch { /* 读不出子树：只影响判龄，按已知 mtime 判 */ }
    }
    level = next;
  }
  return latest;
}

// E3（一轮·低）：判残留的两道时间闸门。以前只有「进程活着就永远跳过」一条 —— Windows 会复用 pid，
// 复用到旧 pid 时那个 `.import-*` 永远不会被清（长期占盘，每次导入还要递归 stat 判龄）。
// 现在 pid 判活**降级为辅助条件**：
//   ① 没有任何写入超过 1 小时 → 基本可以确定是上次崩溃留下的；
//   ② 若名字里的 pid 还活着，只把宽限从 1 小时延长到 24 小时（真的还在导入就会持续写盘，
//      mtime 一直在动；24 小时一个字都没写的暂存树不可能是活的导入）。
const STALE_STAGING_MS = 3600 * 1000;
const STALE_STAGING_PID_GRACE_MS = 24 * 3600 * 1000;
// A2-IMPORT-03：导入入口的暂存回收截止时间（到点照常进入分析，回收在后台跑完）。
const STAGING_SWEEP_DEADLINE_MS = 2000;
// A2-IMPORT-03：判龄扫描每层并发上限（与 listTxtFilesDeep 的盘面并发同量级）。
const MTIME_SCAN_CONCURRENCY = 8;

async function cleanupStaleStaging(booksRoot) {
  let entries = [];
  try {
    entries = await fs.readdir(booksRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('.import-')) continue;
    const full = path.join(booksRoot, entry.name);
    // A2-IMPORT-03：先 stat 暂存根自身做快速判活 —— 根目录最近一小时内被创建 / 改名过就是活的
    // 导入（判龄的「最新写入」一定不早于根自己的 mtime），连 readdir 都不必做。
    let rootMtime = 0;
    try {
      rootMtime = Number((await fs.stat(full)).mtimeMs) || 0;
    } catch { continue; }
    if (now - rootMtime <= STALE_STAGING_MS) continue;
    let activeAt = 0;
    try {
      activeAt = await latestMtimeMs(full);
    } catch { /* 抢不到就跳过：只影响这一个目录的判龄 */ continue; }
    const idleMs = now - activeAt;
    if (idleMs <= STALE_STAGING_MS) continue; // 最近一小时内还有写入：活的（或刚崩的那次还在收尾）
    if (pidAlive(stagingPidOf(entry.name)) && idleMs <= STALE_STAGING_PID_GRACE_MS) continue;
    try {
      await fs.rm(full, { recursive: true, force: true });
    } catch { /* 忽略 */ }
  }
}

function normalizeSources(sources) {
  return (sources || []).filter((s) => typeof s === 'string' && s.trim());
}

async function importFolders(booksRoot, sources, options = {}) {
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  // 审计 WP7（X-N2）：跨窗口预检钩子（ipc/book.js 传入）。它拿到的是 uniqueFolderName 解析出的
  // 「最终撞名目标名」而不是来源 basename —— 重名会自动变成 -2 / -3，预检查的必须是那个名字。
  const guardTarget = typeof options.guardTarget === 'function' ? options.guardTarget : null;
  const mode =
    options.mode === 'split' ? 'split' : options.mode === 'raw' ? 'raw' : 'chapters';
  const imported = [];
  const skipped = [];
  const failed = [];
  const root = path.resolve(booksRoot);
  await fs.mkdir(root, { recursive: true });
  // A2-IMPORT-03（2026-11-26 审计）：历史暂存回收是纯尽力而为的事，不能把导入入口压死 ——
  // 慢盘 / 网络盘上对 2 万文件的暂存树逐个 stat 会让界面停在「正在分析」20-100 秒。
  // 2 秒截止：到点照常进入分析，回收在后台继续跑完（只删 1 小时无写入的目录，不碰正在写的暂存）。
  await closeGuard.withDeadline(() => cleanupStaleStaging(root), { ms: STAGING_SWEEP_DEADLINE_MS });

  // 第一遍：分析来源并算总进度
  const plans = [];
  let total = 0;
  for (const source of normalizeSources(sources)) {
    const sourceDir = path.resolve(source);
    // V69：整源跳过的 source 也只回最后一段（相对名），不回本机绝对路径
    if (!(await isDirectory(sourceDir))) {
      skipped.push({ source: relativeSourceLabel(sourceDir), reason: '不是文件夹' });
      continue;
    }
    if (isInside(root, sourceDir)) {
      skipped.push({ source: relativeSourceLabel(sourceDir), reason: '已经在书架目录里了' });
      continue;
    }
    // EXPORT-01：来源是目录联接时，字面路径可能不在书库、真实路径却在 —— 按真实路径再判一次，
    // 已在库里的来源按同一条「已经在书架目录里了」跳过（不生成重复书）。
    const realSource = await realpathBounded(sourceDir);
    if (realSource) {
      const realRoot = await realpathBounded(root);
      if (realRoot && isInside(realRoot, realSource)) {
        skipped.push({ source: relativeSourceLabel(sourceDir), reason: '已经在书架目录里了' });
        continue;
      }
    }
    if (isInside(sourceDir, root)) {
      skipped.push({ source: relativeSourceLabel(sourceDir), reason: '不能导入包含书架目录的上级文件夹' });
      continue;
    }
    const analysis = await analyzeSource(sourceDir);
    if (analysis.kind === 'nested-only') {
      // A2-IMPORT-01：章节目录形态只导顶层；整源 txt 全在子目录里时明确跳过 ——
      // 既不产出一本 0 章的空书，也不再误报「没有 txt 文件」。
      skipped.push({
        source: relativeSourceLabel(sourceDir),
        reason: `txt 全部在子目录里（${analysis.nestedTxt.length} 个），章节目录导入只复制顶层，未导入；请把章节文件移到文件夹顶层再试`
      });
      continue;
    }
    const sourceLinks = analysis.links || [];
    if (analysis.kind === 'nothing') {
      skipped.push({
        source: relativeSourceLabel(sourceDir),
        reason: sourceLinks.length
          ? `只有指向外部的符号链接 / 目录联接（${sourceLinks.length} 个），导入不跟随链接（会绕过单本导入上限、把书库外内容带进来）；请换成真实文件 / 目录后重试`
          : '既没有可用的 书目.json，也没有 txt 文件'
      });
      continue;
    }
    // A4-IMPORT-01：非「现成书」形态同样扫到了链接 —— 逐条记进 skipped（不跟随、不静默丢弃）。
    // 现成书分支由 importBookFolder 整源拒绝（SOURCE_LINK），这里不重复记。
    if (analysis.kind !== 'book') {
      for (const link of sourceLinks) {
        skipped.push({
          source: link,
          reason:
            '符号链接 / 目录联接：导入不跟随链接（会绕过单本导入上限、把书库外的内容带进来），这一项没有导入',
          code: 'SOURCE_LINK',
          tooLarge: false
        });
      }
    }
    // A3-IMPORT-06 收尾（B0 的 A3-IMPORT-02 遗留）：这里以前对所有形态都记一遍冲突副本，而章节目录
    // 形态的 importBookFolder 回包也会逐条记 CONFLICT_COPY —— 同一个文件在 skipped 里出现两遍。
    // 章节目录的冲突清单归 importBookFolder（它才知道哪些文件真的被复制 / 跳过），这里只服务 novels。
    if (analysis.kind === 'novels') {
      // 五-M24（TC-6）：novels 形态被排除的同步冲突副本如实记进 skipped —— 不静默导入成
      // 一本重复书，也不静默消失（源文件原样保留）。形态判定只数「可导入」的文件。
      for (const file of analysis.excludedConflicts || []) {
        skipped.push({ source: file, reason: '同步冲突副本不是章节，已跳过（源文件原样保留）' });
      }
    }
    // A3-IMPORT-02：novels 形态里子目录的 txt 不会被逐个导入（每本只导顶层小说），以前既不导也不报。
    // 章节目录形态的同一份清单由 importBookFolder 逐条并进该书回包的 skipped，这里只补 novels。
    if (analysis.kind === 'novels') {
      for (const file of analysis.nestedTxt || []) {
        skipped.push({
          source: file,
          reason: '在子目录里：小说收藏夹导入只导顶层 txt，这个文件没有导入（源文件原样保留）',
          code: 'NESTED_TXT',
          tooLarge: false
        });
      }
    }
    const items = analysis.kind === 'novels' ? analysis.files.length : 1;
    plans.push({ source, sourceDir, analysis, items });
    total += items;
    // 文件夹形态（现成书 / 章节目录）在复制前就问一次最终目标名：预检拒绝（别的窗口正开着这本书）
    // 时整次导入在复制开始前中止，语义与旧实现「复制前拒绝」一致。解析撞满 999 之类不在这里拦，
    // 交给真正的导入阶段如实报（不因为预检把整批吞掉）。
    if (guardTarget && analysis.kind !== 'novels') {
      let folder = null;
      try {
        folder = await uniqueFolderName(root, desiredFolderName(sourceDir, analysis));
      } catch {
        folder = null;
      }
      if (folder) await guardTarget({ source, sourceDir, folder, path: path.join(root, folder) });
    }
  }
  if (onProgress) onProgress({ done: 0, total });

  let done = 0;
  const bump = (current) => {
    done += 1;
    if (onProgress) onProgress({ done, total, current });
  };

  for (const plan of plans) {
    if (plan.analysis.kind === 'novels') {
      for (const file of plan.analysis.files) {
        try {
          const result = await importNovelFile(root, path.join(plan.sourceDir, file), { mode });
          imported.push(result);
        } catch (err) {
          // V69：失败项同样只回相对名（以前是 path.join(plan.sourceDir, file) 的本机绝对路径）
          const message = errorText.describeForUi(err).message;
          const code = String((err && err.code) || '');
          // A4-IMPORT-02：novels 是第三个入口，以前漏了分类表 —— 128MB 超限（FILE_TOO_LARGE）本该
          // 是「跳过」却被记成「失败」：回包说失败、文案说已跳过，skippedTooLarge 也不计数。
          if (classifyImportError(code) === 'skipped') {
            skipped.push({
              source: file,
              reason: message,
              code,
              // 体量类（字节 / 字数）都算超限，与 withSkippedEntries 的默认口径一致
              tooLarge: code === 'FILE_TOO_LARGE' || code === 'TEXT_TOO_LARGE'
            });
          } else {
            failed.push({ source: file, message });
          }
        }
        bump(file);
      }
    } else {
      try {
        // P6：章节目录形态把「第几个文件」一起报给界面（节流后的 done/total），整源级进度语义不变。
        const onFileProgress = onProgress
          ? (files) => onProgress({ done, total, current: relativeSourceLabel(plan.sourceDir), files })
          : null;
        const result = await importBookFolder(root, plan.sourceDir, plan.analysis, { onFileProgress });
        // V45：单个文件的跳过记录与整源跳过同形（source 相对 / reason / code / tooLarge），
        // 一次摊进 skipped —— 不再从 skippedFiles / skippedTooLarge 两处各转一份。
        for (const entry of result.skipped || []) skipped.push(entry);
        imported.push(result);
      } catch (err) {
        const source = relativeSourceLabel(plan.sourceDir);
        const described = errorText.describeForUi(err);
        // A3-IMPORT-05：与 importBookFolder 内层放行清单共用同一张分类表（IMPORT_ERROR_CLASS）。
        // 以前这里是第二份手写码表，内层先包成 IMPORT_FAILED 的码（RESERVED_NAME / INVALID_META）
        // 到这里永远走 else，按原码分类的分支不可达。
        if (classifyImportError(err && err.code) === 'skipped') {
          // V50：「一个能导入的文件都不剩」是跳过，不是复制失败 —— 错误码保留、文案留在「已跳过」，
          // 界面汇总显示「跳过 N 个（…）」而不是红色「N 个失败（复制失败：…）」。
          // 审计修复 #56（S7）：含符号链接的来源也按「跳过」记录（tooLarge 只给体量超限的 txt）。
          // 2026-11-26：来源书目 / 章节文件名过不了读侧形态闸（IMPORT_INVALID / INVALID_META）同样
          // 是「这份来源不能这样导入」，不是复制环节失败 —— 归 skipped 并给出可照做的原因。
          skipped.push({
            source,
            reason: described.message,
            code: err.code,
            // A3-IMPORT-01：TEXT_TOO_LARGE（整源都超单章字数上限）同样算体量超限。
            tooLarge: err.code === 'FILE_TOO_LARGE' || err.code === 'TEXT_TOO_LARGE'
          });
        } else {
          failed.push({ source, message: described.message });
        }
      }
      bump(path.basename(plan.sourceDir));
    }
  }

  // V45：顶层 skippedTooLarge 计数从唯一的那套表示（skipped[].tooLarge）派生，语义与改前相同：
  // 有超限跳过时才出现这个字段（渲染层读的是 skipped，这里是主进程既有回包契约）。
  const skippedTooLarge = skipped.filter((entry) => entry.tooLarge).length;
  return skippedTooLarge
    ? { imported, skipped, failed, skippedTooLarge }
    : { imported, skipped, failed };
}

module.exports = {
  importFolders,
  importNovelFile,
  MAX_IMPORT_BYTES,
  // A3-IMPORT-05：导入错误码分类表（skipped / failed）的唯一出口 —— 内外层共用，单测直接钉。
  classifyImportError,
  // V106（WP-21）：导入文件夹撞名后缀上限 + 探测入口（单测注入小上限验证「撞满就报错」）
  MAX_FOLDER_SUFFIX,
  uniqueFolderName,
  // 审计 WP7（X-N2）：暂存 + 原子提交（导出给单测钉「撞名换后缀 / 重试有界 / 失败只清自己暂存」；
  // 生产调用点只有 importBookFolder / importNovelFile 两处）。MAX_COMMIT_ATTEMPTS / desiredFolderName
  // 只在本模块内用，不导出（sweep-unused 闸门：没人引用的导出不许留）。
  STAGING_PREFIX,
  safeFolderName,
  createStagingRoot,
  commitStagedFolder,
  // IO-02（低）：启动时也要对书架根跑一次同一套残留回收（判龄 / pid 规则不变），所以导出给 main.js；
  // 生产调用点仍只有 importFolders 与启动链这一处。
  cleanupStaleStaging,
  // C30（v1.8.0 WP-26）：目录包含判定（大小写归一）导出给单测钉口径
  isInside,
  formatImportSize,
  // P1（三审）：单章体量判定（纯函数）导出给单测钉「正好上限放行 / 多一个字拒绝」的边界；
  // 生产调用点只有 importNovelFile 的 assertImportChapterLimits 一处。
  firstOversizedPart,
  // V116（v1.8.0 WP-29）：递归清单导出给单测，钉住「并发 readdir + 排序 / 排除口径不变」。
  // 生产调用点仍只有 importNovelFile 一处（见上）。
  listTxtFilesDeep,
  // 审计修复 #56（S7）：符号链接扫描导出给单测钉「_trash / 点开头目录不进、相对路径排序」口径。
  listSourceLinks,
  importSizeProblem,
  isProbablyBinary,
  hasUtf16Bom,
  // A4-IMPORT-03：两趟复制后超限复核导出给单测钉「8 路并发、保序、不删正常文件」；
  // 生产调用点仍只有 importBookFolder / importFolders 各一处。
  removeOversizedCopies,
  removeOversizedChapterCopies,
  // 审计修复 #13（E9）：来源形态判定词表已并入 core/chapter-filename.js（与「从目录重建」共用），
  // 导出这个判定给单测钉住「章节目录 / 独立小说」的分界（生产调用点仍只有 analyzeSource 一处）。
  looksLikeChapterFile
};
