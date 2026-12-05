// 错误文案脱敏（v0.9 C-4，安全审计 C5）：
// 主进程回给界面 / 写进本机日志的错误文案不许带本机绝对路径（用户名、书架上级目录、
// 章节文件所在书的完整位置），常见文件系统错误码要换成中文，控制字符与超长文本要收掉。
// 这里把 core/error-text.js 的规则逐条钉住，并用静态闸门防止以后又写出 `${err.message}` 直通界面。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const errorText = require('../core/error-text');
const logsModule = require('../core/logs');

const { redactPaths, maskPath, cleanText, cleanCode, fsErrorDetail, describeForUi, FS_CODE_TEXT, sanitizeFailureReport } = errorText;
const ROOT = path.join(__dirname, '..');

// 一份真实形状的 Node 文件系统错误（message 里带完整路径，和实测一致）
function fsError(code, text, filePath) {
  return Object.assign(new Error(`${code}: ${text}, open '${filePath}'`), { code });
}

test('错误脱敏：Windows 盘符路径只留最后一节（反斜杠 / 正斜杠都认）', () => {
  assert.equal(
    redactPaths("ENOENT: no such file or directory, open 'D:\\我的小说\\斗罗\\0001-第1章.txt'"),
    "ENOENT: no such file or directory, open '…\\0001-第1章.txt'"
  );
  assert.equal(
    redactPaths("EPERM: operation not permitted, open 'C:/Users/uid72/AppData/Roaming/x.txt'"),
    "EPERM: operation not permitted, open '…/x.txt'"
  );
  // 只剩盘符根：仍然收成一个省略号，不把盘符放出去
  assert.equal(redactPaths('C:\\'), '…');
  assert.equal(redactPaths("'c:\\Users'"), "'…\\Users'");
});

test('错误脱敏：UNC / 设备前缀 / file:// / POSIX 绝对路径都收掉，相对路径与 URL 不动', () => {
  assert.equal(redactPaths("scandir '\\\\?\\C:\\Users\\uid72\\Desktop\\书'"), "scandir '…\\书'");
  assert.equal(redactPaths('UNC \\\\server\\share\\folder\\a.txt 后面还有字'), 'UNC …\\a.txt 后面还有字');
  assert.equal(
    redactPaths('file:///C:/Users/uid72/AppData/Roaming/logs/chapter-writer-2026-11-01.log'),
    '…/chapter-writer-2026-11-01.log'
  );
  assert.equal(redactPaths('POSIX /home/user/novel/ch1.txt 结尾'), 'POSIX …/ch1.txt 结尾');
  // 相对路径、单个斜杠、网址、中文分隔都不动
  assert.equal(redactPaths('相对路径 0001-第1章.txt 与 sub\\x.txt 不动'), '相对路径 0001-第1章.txt 与 sub\\x.txt 不动');
  assert.equal(redactPaths('a/b 不动；UTF-8 / UTF-16 / GBK 不动'), 'a/b 不动；UTF-8 / UTF-16 / GBK 不动');
  const url = 'https://github.com/ANAN1124-OSS/chapterly/releases';
  assert.equal(redactPaths(`打不开下载页 ${url}`), `打不开下载页 ${url}`);
});

test('错误脱敏：一句话里有多条路径时每一条都收；行号后缀保留', () => {
  const text = "D:\\书\\a.txt 与 C:\\Temp\\b.txt 都失败了";
  assert.equal(redactPaths(text), '…\\a.txt 与 …\\b.txt 都失败了');
  assert.equal(
    redactPaths('章节文件不可写：D:\\书\\001-第1章.txt（只读）'),
    '章节文件不可写：…\\001-第1章.txt（只读）'
  );
  // 栈行：保留最后一节，行号列号原样跟在后面（日志里仍看得出是哪一行出的错）
  assert.equal(redactPaths('at foo (D:\\code\\chapter-writer\\core\\storage.js:395:11)'), 'at foo (…\\storage.js:395:11)');
  assert.equal(
    redactPaths('at foo (D:\\code\\chapter-writer\\core\\storage.js:395:11)', { keep: 2 }),
    'at foo (…\\core\\storage.js:395:11)'
  );
});

test('错误脱敏：keep 参数（保留最后几节）与坏输入兜底', () => {
  const text = 'D:\\我的小说\\斗罗\\0001-第1章.txt';
  assert.equal(redactPaths(text), '…\\0001-第1章.txt');
  assert.equal(redactPaths(text, { keep: 2 }), '…\\斗罗\\0001-第1章.txt');
  assert.equal(redactPaths(text, { keep: 0 }), '…\\0001-第1章.txt');
  assert.equal(redactPaths(text, { keep: -3 }), '…\\0001-第1章.txt');
  // keep 最多认 3 节（再大也不会有意义），盘符根不算一节
  assert.equal(redactPaths(text, { keep: 999 }), '…\\我的小说\\斗罗\\0001-第1章.txt');
  // 坏参数不抛错，按默认（最后一节）处理
  for (const bad of [null, undefined, {}, [], { keep: 'x' }, { keep: NaN }, { keep: -3 }]) {
    assert.equal(redactPaths(text, bad), '…\\0001-第1章.txt');
  }
  assert.equal(redactPaths(null), '');
  assert.equal(redactPaths(undefined), '');
  assert.equal(redactPaths(42), '42');
  assert.equal(redactPaths({ toString() { return 'D:\\x\\y.txt'; } }), '…\\y.txt');
  assert.equal(maskPath('D:\\a\\b\\c.txt'), '…\\c.txt');
  assert.equal(maskPath('/home/u/c.txt'), '…/c.txt');
  assert.equal(maskPath(''), '…');
});

test('错误脱敏：控制字符 / 换行 / 超长文本收成一屏能看的单行', () => {
  assert.equal(cleanText('a\u0000b\u0007c'), 'abc');
  assert.equal(cleanText('第一行\r\n第二行\t带制表符'), '第一行 第二行 带制表符');
  assert.equal(cleanText('   '), '');
  assert.equal(cleanText(null), '');
  const long = '错'.repeat(400);
  const clipped = cleanText(long);
  assert.ok(clipped.length > errorText.MAX_MESSAGE_CHARS);
  assert.ok(clipped.startsWith('错'.repeat(errorText.MAX_MESSAGE_CHARS)));
  assert.match(clipped, /…\[已截断 100 字\]$/);
  // 自定义上限也认（≤ 0 / 非数字回落默认）
  assert.equal(cleanText('abcdef', 3), 'abc…[已截断 3 字]');
  assert.equal(cleanText('abcdef', 0).length, 6);
});

test('错误脱敏：常见文件系统错误码换成中文，路径只留最后一节', () => {
  const enoent = describeForUi(fsError('ENOENT', 'no such file or directory', 'D:\\我的小说\\斗罗\\0001-第1章.txt'));
  assert.equal(enoent.code, 'ENOENT');
  assert.equal(enoent.message, '找不到文件或目录：…\\0001-第1章.txt');
  assert.equal(enoent.message.includes('D:\\'), false);
  assert.equal(enoent.message.includes('我的小说'), false);

  const eperm = describeForUi(fsError('EPERM', 'operation not permitted', 'C:\\Users\\uid72\\AppData\\书\\001.txt'));
  assert.equal(eperm.code, 'EPERM');
  assert.match(eperm.message, /^操作被系统拒绝/);
  assert.match(eperm.message, /…\\001\.txt$/);
  assert.equal(eperm.message.includes('uid72'), false);

  // 没有 code 只有 `ENOENT: …` 形状的 message 也能认出错误码
  const inferred = describeForUi(new Error("ENOENT: no such file or directory, scandir 'D:\\我的小说'"));
  assert.equal(inferred.code, 'ENOENT');
  assert.equal(inferred.message, '找不到文件或目录：…\\我的小说');
  // 表里的每个码都能给出一句中文（不留英文原文）
  for (const [code, text] of Object.entries(FS_CODE_TEXT)) {
    const described = describeForUi(Object.assign(new Error(`${code}: boom, write`), { code }));
    assert.equal(described.code, code);
    assert.equal(described.message, text);
  }
  // 审计修复 #48（E23）：以前缺的几个常见码（英文原文会直接顶到 toast）
  for (const code of ['ENOTEMPTY', 'EXDEV', 'EIO', 'ENOMEM', 'EAGAIN']) {
    const described = describeForUi(Object.assign(new Error(`${code}: boom, write`), { code }));
    assert.equal(described.message, FS_CODE_TEXT[code]);
    assert.equal(/[A-Z]{2,}:/.test(described.message), false);
  }
});

test('错误脱敏：自定义错误码与中文原文照旧（自研 StorageError 的提示不能被改写）', () => {
  const cases = [
    ['CHAPTER_MISSING', '章节文件不存在：0001-第1章.txt'],
    ['ROOT_UNREADABLE', '书架目录无法读取：找不到文件或目录：…\\我的小说'],
    ['FILE_TOO_LARGE', '《超大书.txt》有 128.0 MB，超过单本导入上限 128 MB，已跳过'],
    ['NOT_TEXT', '《二进制书.txt》不像是纯文本（检测到二进制内容），已跳过']
  ];
  for (const [code, message] of cases) {
    const described = describeForUi(Object.assign(new Error(message), { code }));
    assert.equal(described.code, code);
    assert.equal(described.message, message);
  }
  // 自定义错误码里万一藏了路径，照样收掉（防手滑把路径拼进提示）
  const described = describeForUi(
    Object.assign(new Error('打开失败：D:\\我的小说\\斗罗'), { code: 'OPEN_FAILED' })
  );
  assert.equal(described.message, '打开失败：…\\斗罗');
});

test('错误脱敏：坏错误对象 / 非错误值都给出可显示的结果，不抛错', () => {
  assert.deepEqual(describeForUi(null), { code: 'ERROR', message: '未知错误' });
  assert.deepEqual(describeForUi(undefined), { code: 'ERROR', message: '未知错误' });
  assert.deepEqual(describeForUi(''), { code: 'ERROR', message: '未知错误' });
  assert.deepEqual(describeForUi('纯字符串原因'), { code: 'ERROR', message: '纯字符串原因' });
  assert.deepEqual(describeForUi({ code: 5, message: '数字码' }), { code: '5', message: '数字码' });
  // code 不合白名单 → ERROR（不把奇怪字符带进界面 / 日志）
  assert.equal(describeForUi({ code: 'CODE WITH SPACE', message: 'x' }).code, 'ERROR');
  assert.equal(describeForUi({ code: '<script>', message: 'x' }).code, 'ERROR');
  assert.equal(cleanCode('A'.repeat(80)).length, 40);
  assert.equal(cleanCode('  '), '');
  // 读 message 抛错的奇怪对象：不崩
  const evil = { code: 'X', get message() { throw new Error('nope'); } };
  assert.deepEqual(describeForUi(evil), { code: 'X', message: '[无法读取的错误信息]' });
});

test('错误脱敏：fsErrorDetail 只认带分隔符的路径（普通引号内容不误判）', () => {
  assert.equal(fsErrorDetail("ENOENT: no such file or directory, open 'D:\\书\\a.txt'"), '…\\a.txt');
  assert.equal(fsErrorDetail("ENOENT: no such file or directory, open 'a.txt'"), '');
  assert.equal(fsErrorDetail("ENOENT: boom, open '章节文件'"), '');
  assert.equal(fsErrorDetail('，第 3 章'), '');
  assert.equal(fsErrorDetail(''), '');
  assert.equal(fsErrorDetail(null), '');
});

test('错误脱敏：渲染层失败上报只收 kind / code / message 三个短字符串，路径与超长文本都收掉', () => {
  const KINDS = new Set(['unhandledrejection', 'ui-chain']);
  // 正常形状：路径只留最后一节，kind / code 原样过白名单
  assert.deepEqual(
    sanitizeFailureReport(
      {
        kind: 'ui-chain',
        code: 'ENOENT',
        message: "ENOENT: no such file or directory, open 'D:\\我的小说\\斗罗\\0001-第1章.txt'"
      },
      KINDS
    ),
    { kind: 'ui-chain', code: 'ENOENT', message: "ENOENT: no such file or directory, open '…\\0001-第1章.txt'" }
  );
  // kind 不在白名单 / 大小写不符 / 空 → null（日志里只许出现约定好的 few 种 kind）
  assert.equal(sanitizeFailureReport({ kind: 'boom', code: 'X', message: 'x' }, KINDS), null);
  assert.equal(sanitizeFailureReport({ kind: 'UNHANDLEDREJECTION', code: 'X', message: 'x' }, KINDS), null);
  assert.equal(sanitizeFailureReport({ kind: '', code: 'X', message: 'x' }, KINDS), null);
  // 形状不合法 → null（不抛错：上报失败不该反过来干扰渲染层）
  for (const bad of [null, undefined, 'text', 42, [], [1, 2]]) {
    assert.equal(sanitizeFailureReport(bad, KINDS), null);
  }
  // 白名单本身不合法 → 一律 null（宁可不记，也不放任意 kind 进日志）
  assert.equal(sanitizeFailureReport({ kind: 'ui-chain', code: 'X', message: 'x' }, null), null);
  assert.equal(sanitizeFailureReport({ kind: 'ui-chain', code: 'X', message: 'x' }, []), null);
  // code / message 都不合法时没有可记的东西 → null；只有一个可记就照记
  assert.equal(sanitizeFailureReport({ kind: 'ui-chain', code: 'CODE WITH SPACE', message: '' }, KINDS), null);
  assert.deepEqual(sanitizeFailureReport({ kind: 'ui-chain', code: '', message: '窗口正在销毁' }, KINDS), {
    kind: 'ui-chain',
    code: '',
    message: '窗口正在销毁'
  });
  // code 走字符白名单（与 describeForUi 同口径）、message 收控制字符与超长
  const long = sanitizeFailureReport({ kind: 'ui-chain', code: 'A'.repeat(80), message: `前\u0000后 ${'字'.repeat(400)}` }, KINDS);
  assert.equal(long.code.length, 40);
  assert.equal(long.message.includes('\u0000'), false);
  assert.ok(long.message.length <= 320, '按 cleanText 的上限截断');
  // 数字 code 会被 safeString 收成字符串（与 describeForUi 同口径），字符不合法才丢
  assert.deepEqual(sanitizeFailureReport({ kind: 'ui-chain', code: 5, message: '' }, KINDS), {
    kind: 'ui-chain',
    code: '5',
    message: ''
  });
});

test('错误脱敏静态闸门：main.js 的 IPC 失败出口走 error-text，全部 core 不许把 err.message 直接拼给界面', () => {
  const mainText = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const failBody = mainText.slice(mainText.indexOf('function fail(err, channel)'));
  // A3-STORAGE-05：fail() 里多了一个「透传 META_MISSING 的 mtime」白名单分支，长度超过旧的 1200 兜底；
  // 且 main.js 是 CRLF，`'\n}\n'` 在 CRLF 文件里永远找不到（旧写法一直落到 1200 兜底才没暴露）。
  // 这里按「行首的右花括号」收尾，两种行尾都成立。
  const failEnd = failBody.search(/\r?\n\}/);
  const body = failBody.slice(0, failEnd === -1 ? 1200 : failEnd);
  // 回给渲染层的 code / message 必须来自 errorText.describeForUi（原始 err.message 只许进日志）
  assert.match(body, /errorText\.describeForUi\(err\)/);
  assert.match(body, /return \{ ok: false, code: described\.code, message: described\.message \};/);
  assert.equal(body.includes('err.message'), false);

  // 回归闸门：core 里再出现 `${err.message}` 这种直通字符串就红（本轮修掉的几处都是这个形状）
  const risky = /`[^`]*\$\{(?:err|e|error)\.message\}[^`]*`/;
  const offenders = [];
  for (const name of fs.readdirSync(path.join(ROOT, 'core'))) {
    if (!name.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(ROOT, 'core', name), 'utf8');
    if (risky.test(text)) offenders.push(name);
  }
  assert.deepEqual(offenders, []);

  // 日志侧：message / stack 都必须过红actPaths（正文遮罩之外再收一层路径）
  const logsText = fs.readFileSync(path.join(ROOT, 'core', 'logs.js'), 'utf8');
  assert.match(logsText, /errorText\.redactPaths\(text\)/);
  assert.match(logsText, /errorText\.redactPaths\(maskLongCjk\(line\), \{ keep: 2 \}\)/);
});

test('错误脱敏静态闸门：notifyInternalError 的控制台输出走 describeForUi（B2 / S5）', () => {
  const mainText = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const start = mainText.indexOf('function notifyInternalError(kind, err) {');
  assert.notEqual(start, -1, 'main.js 里仍要有 notifyInternalError');
  const rest = mainText.slice(start);
  const end = rest.indexOf('// B1（审计 E2 / E6）');
  assert.notEqual(end, -1, '找不到 notifyInternalError 的结束锚点');
  const body = rest.slice(0, end);

  // 终端那行必须用 error-text 的脱敏文案（与 fail() 同一口径）：fs 错误的 message 里带完整绝对路径，
  // 直接打 described.message 等于把用户名 / 书库位置丢进控制台与日志采集。
  assert.match(body, /const shown = errorText\.describeForUi\(err\);/, '控制台文案必须先过 describeForUi');
  const consoleAt = body.indexOf('console.error(');
  assert.notEqual(consoleAt, -1, '控制台留痕入口不能消失（终端里仍要能看出出了哪种错）');
  const consoleLine = body.slice(consoleAt, body.indexOf(');', consoleAt) + 2);
  assert.match(consoleLine, /shown\.message/, 'console.error 必须打 describeForUi 的 message');
  assert.equal(
    consoleLine.includes('described.message'),
    false,
    '不许把 logsLib.describeError 的原始 message 打到控制台（fs 错误会带完整绝对路径）'
  );
  // 日志侧 / 界面广播口径不许跟着改：logError 仍收原始错误（core/logs.js 自己遮罩），
  // 广播仍只用 INTERNAL_ERROR_TEXT 的固定文案（细节只进日志）。
  assert.match(body, /logError\(kind, err\)/, '日志侧仍走原始错误，由 core/logs.js 脱敏');
  assert.match(body, /message: INTERNAL_ERROR_TEXT\[kind\]/, '界面广播仍是固定文案，不回传错误细节');
  // E5（一轮·低）：界面广播按 kind 节流 —— 判定在 core/logs.js 的纯函数（tests/logs.test.js 有行为用例），
  // 这里只钉「main.js 真的接线了、且被压掉时不再 broadcast」。日志侧不受影响（上面两行）。
  assert.match(body, /logsLib\.internalErrorBudget\(/, 'main.js 要用 core/logs.js 的节流判定');
  assert.match(body, /if \(!budget\.allowed\) return;/, '被节流掉的错误不再广播');
  const budgetAt = body.indexOf('internalErrorBudget(');
  const broadcastAt = body.indexOf("broadcast('app:internal-error'");
  assert.ok(budgetAt > 0 && broadcastAt > budgetAt, '先判节流再广播（顺序反了等于没节流）');
});

// E5（一轮·低）的渲染层那一半：同一个 kind|code 在本窗口重出时不再刷 toast（第二道幂等）。
// 主进程节流按时间窗（30 秒），这里按「本窗口见过没有」——两次报错隔着窗口但同一个错，也只提示一次。
test('错误脱敏静态闸门：渲染层对同一内部错误只提示一次（E5 第二道幂等）', () => {
  // M1 第十三刀（第 16 轮，断言跟错）：内部错误订阅整段搬进 renderer/notify-events-ui.js
  // （行为锚点 tests/notify-events-ui.test.js），幂等键与「先判幂等再 toast」的口径不变。
  const notifyText = fs.readFileSync(path.join(ROOT, 'renderer', 'notify-events-ui.js'), 'utf8');
  const start = notifyText.indexOf('api.onInternalError(');
  assert.notEqual(start, -1, 'renderer/notify-events-ui.js 必须有 api.onInternalError 订阅');
  const body = notifyText.slice(start, notifyText.indexOf('});', start) + 3);
  // 幂等键是 kind + code（不含 message / 时间戳：同一个错误每次的时间戳都不一样）
  assert.match(body, /info\.kind\}?\|?\$\{info\.code\}|\$\{info\.kind\}\|\$\{info\.code\}/, '幂等键要用 kind|code');
  assert.match(body, /state\.internalErrorKey/, '幂等键要存在 state 上（本窗口内有效）');
  assert.match(body, /return;/, '已提示过的同一个错误要早退，不再 toast');
  const guardAt = body.indexOf('state.internalErrorKey');
  const toastAt = body.indexOf('toast(');
  assert.ok(guardAt > 0 && toastAt > guardAt, '先判幂等再 toast（顺序反了等于没做）');
  // 状态栏 / 其它 UI 仍要拿到最近一次内部错误的信息（细节不丢，只是不重复弹）
  assert.match(body, /state\.lastInternalError = info \|\| null;/, '仍要记录最近一次内部错误');
});

test('错误脱敏：含空格的本机路径整条收掉（S-01 / 1.6.0 H4）', () => {  // 旧口径 `[A-Za-z]:[\\/][^\s'"<>|*?]*` 遇到空格就断：只遮住 `C:\Users\Zhang`，
  // 后面的 `San\Documents\我的小说\书\001-第 1 章.txt` 原样漏出去（用户名 / 书名全暴露）。
  const listed = "ENOENT: no such file or directory, open 'C:\\Users\\Zhang San\\Documents\\我的小说\\书\\001-第 1 章.txt'";
  const masked = redactPaths(listed);
  for (const leak of ['Zhang', 'San', 'Documents', '我的小说', 'Users']) {
    assert.equal(masked.includes(leak), false, `含空格路径不该漏出「${leak}」：${masked}`);
  }
  assert.equal(masked, "ENOENT: no such file or directory, open '…\\001-第 1 章.txt'");

  // 路径后面还有正文 / 一句话里两条含空格路径：路径收掉，正文与两条路径之间的字原样保留
  assert.equal(redactPaths('打不开 C:\\Users\\Zhang San\\Documents\\小说 这本书'), '打不开 …\\小说 这本书');
  assert.equal(redactPaths('C:\\Users\\Zhang San\\第 1 章.txt 打不开'), '…\\第 1 章.txt 打不开');
  assert.equal(
    redactPaths('C:\\Users\\Zhang San\\a.txt 与 D:\\我的 小说\\b.txt 都失败'),
    '…\\a.txt 与 …\\b.txt 都失败'
  );
  // keep 语义不变（保留最后两节），只是现在能跨空格
  assert.equal(redactPaths('C:\\Users\\Zhang San\\Documents\\书\\x.txt', { keep: 2 }), '…\\书\\x.txt');
  // 栈行照样保留行号列号
  assert.equal(
    redactPaths('at foo (C:\\Users\\Zhang San\\core\\storage.js:395:11)'),
    'at foo (…\\storage.js:395:11)'
  );
});

test('错误脱敏：UNC / 设备前缀 / POSIX 含空格也整条收掉（P-02 / 1.6.1 R6）', () => {
  // 三条旧正则遇到空格就断：只遮住前半段，用户名 / 书名 / 目录名原样漏进 toast 与日志。
  const unc = redactPaths('\\\\server\\My Share\\书\\001-第 1 章.txt');
  assert.equal(unc, '…\\001-第 1 章.txt');
  const device = redactPaths('\\\\?\\C:\\Users\\Zhang San\\Documents\\我的小说\\书\\001.txt');
  assert.equal(device, '…\\001.txt');
  const posix = redactPaths('/home/Zhang San/doc.txt');
  assert.equal(posix, '…/doc.txt');
  for (const leak of ['My Share', 'Zhang San', '我的小说', 'Documents', 'Users']) {
    for (const masked of [unc, device, posix]) {
      assert.equal(masked.includes(leak), false, '不该漏出「' + leak + '」：' + masked);
    }
  }
  // keep=2 只保留最后两节，同样要跨空格（日志的 stack 行用 keep:2）
  assert.equal(redactPaths('\\\\server\\My Share\\书\\001-第 1 章.txt', { keep: 2 }), '…\\书\\001-第 1 章.txt');
  // 路径后面的正文 / 另一条路径照旧保留，URL 与相对路径不动
  assert.equal(redactPaths('/home/Zhang San/doc.txt 打不开'), '…/doc.txt 打不开');
  assert.equal(redactPaths('\\\\?\\C:\\Users\\Zhang San\\a.txt 与 /home/u/b.txt 都失败'), '…\\a.txt 与 …/b.txt 都失败');
});

test('错误脱敏：空格启发式不吞掉路径后面的普通正文', () => {
  // 空格只在下个词仍像路径的一段时才并进路径；「后面还有字」/「打不开」这类正文必须留着。
  assert.equal(redactPaths('D:\\书\\a.txt 后面还有字'), '…\\a.txt 后面还有字');
  assert.equal(redactPaths('D:\\书\\a.txt 打不开，请稍后再试'), '…\\a.txt 打不开，请稍后再试');
  // 括注 / 全角标点不会被并进路径
  assert.equal(redactPaths('章节文件不可写：D:\\书\\001-第1章.txt（只读）'), '章节文件不可写：…\\001-第1章.txt（只读）');
  // 相对路径 / URL / 「UTF-8 / UTF-16」这类不是本机绝对路径，仍然一个字节都不动
  assert.equal(redactPaths('相对路径 0001-第1章.txt 与 sub\\x.txt 不动'), '相对路径 0001-第1章.txt 与 sub\\x.txt 不动');
  const url = 'https://github.com/ANAN1124-OSS/chapterly/releases';
  assert.equal(redactPaths(`打不开下载页 ${url}`), `打不开下载页 ${url}`);
});

test('错误脱敏（审计 #23/S2）：路径末尾的纯 ASCII 词并入、丢掉回看深度上限', () => {
  // 旧实现要求「ASCII 词后面还得再有一段像路径的东西」才算同一段路径，于是
  // `C:\Users\Zhang San` 只遮到 `…\Users`，「Zhang San」原样漏在遮罩外面。
  const trailing = redactPaths('C:\\Users\\Zhang San');
  assert.equal(trailing, '…\\Zhang San', '末尾用户名要并进路径、按「最后一节」口径收掉');
  assert.equal(trailing.includes('Users'), false);
  // ≥4 个连续空格词：旧实现回看深度上限 3 直接断链（只遮到 …\Users）
  const deep = redactPaths('C:\\Users\\A B C D E F');
  assert.equal(deep, '…\\A B C D E F');
  assert.equal(deep.includes('Users'), false);
  // 路径后面跟中文正文：中文词不在「像路径」的集合里，照旧留在遮罩外
  assert.equal(redactPaths('打开 C:\\Users\\Zhang San 失败了'), '打开 …\\Zhang San 失败了');
  // 审计残留修复 #23（S2/S3）：路径最后一段已经带扩展名（文件名完整）时，后面的普通英文词是
  // 正文、不再并进最后一节（旧实现把 `…\a.txt failed to open` 整段当成一个文件名）。
  // 显示口径逐字不变（保留的最后一节还是「…\文件名 + 后面的正文」），但路径边界不再把正文算进去。
  assert.equal(redactPaths('D:\\a.txt is missing'), '…\\a.txt is missing');
  assert.equal(redactPaths('C:\\app\\renderer\\renderer.js:395:11 failed'), '…\\renderer.js:395:11 failed');
  // 文件名还没出现扩展名时保持原口径：用户名片段仍要遮掉（隐私优先）
  assert.equal(redactPaths('C:\\Users\\Zhang San\\Documents'), '…\\Documents');
  // 审计修复 #48（E23）：连接词（and）后面还有另一条绝对路径时，不许把两条路径吞成一条。
  assert.equal(
    redactPaths('C:\\Users\\Zhang San\\a.txt and D:\\我的 小说\\b.txt 都失败'),
    '…\\a.txt and …\\b.txt 都失败'
  );
  assert.equal(
    redactPaths('C:\\a\\x.txt or /home/u/y.txt 都失败'),
    '…\\x.txt or …/y.txt 都失败'
  );
});

test('错误脱敏（审计 #23/S2）：正斜杠 UNC 与 %5C / %2F / %3A 编码路径也收掉', () => {
  // 正斜杠 UNC `//server/share/…`：旧实现既不被 UNC（反斜杠）也不被 POSIX（至少两段 + 前导分隔符）认出来
  assert.equal(redactPaths('//server/share/folder/001-第1章.txt'), '…/001-第1章.txt');
  assert.equal(redactPaths('打不开 //server/share/folder 这本书'), '打不开 …/folder 这本书');
  // %3A 编码冒号 + %5C 编码分隔符：旧实现整条留在最后一节里（用户名照旧漏）
  assert.equal(redactPaths('C%3A%5CUsers%5CZhang%5CSan'), '…\\San');
  assert.equal(redactPaths('C:%5CUsers%5CZhang'), '…\\Zhang');
  // 普通盘符 + 中间夹杂编码分隔符
  assert.equal(redactPaths('C:\\Users%5CZhang%5CSan'), '…\\San');
  // 编码形态混进普通正文时也只留最后一节
  assert.equal(redactPaths('读取 C%3A%5CUsers%5CZhang%5C书%5C001.txt 失败'), '读取 …\\001.txt 失败');
});

test('错误脱敏（审计残留 #23/S2-S3）：URL 不被正斜杠 UNC 规则误遮；路径边界不吞后随英文词', () => {
  // 过度遮罩：`https://example.com/x` 的 `//` 是 URL 协议头，不是正斜杠 UNC。正常入口已经先按
  // URL 整段切出去保护，这里把审计点名的形态逐字钉住（含 keep 变体与日志侧同一入口）。
  for (const options of [undefined, { keep: 1 }, { keep: 2 }]) {
    assert.equal(redactPaths('https://example.com/x', options), 'https://example.com/x');
    assert.equal(redactPaths('打不开 https://example.com/x 这个页面', options), '打不开 https://example.com/x 这个页面');
  }
  assert.equal(logsModule.sanitizeMessage('下载 https://example.com/x 失败'), '下载 https://example.com/x 失败');

  // 静态闸门：①正斜杠 UNC 规则自己就排除 http(s)://（不只靠上游先切 URL）；
  // ②空格启发式要看「空格前那一段」是不是已经完整的文件名，是就不再并进后面的普通英文词。
  const src = fs.readFileSync(path.join(ROOT, 'core', 'error-text.js'), 'utf8');
  const uncAt = src.indexOf('function maskUncForwardPaths(');
  assert.ok(uncAt > 0, '找不到 maskUncForwardPaths');
  const uncBody = src.slice(uncAt, src.indexOf('function maskEncodedPaths(', uncAt));
  assert.match(uncBody, /before\.endsWith\('http:'\) \|\| before\.endsWith\('https:'\)/, 'UNC 规则要排除 http(s)://');
  assert.match(src, /const FILE_SEGMENT_RE = \/\\\.\[A-Za-z0-9\]\{1,8\}/, '要有「这一段已是完整文件名」的判据');
  assert.match(src, /function isPathContinuationToken\(token, previousSegment = ''\)/, '空格启发式要收前一段');
  const readEndAt = src.indexOf('function readPathEnd(');
  const readEndBody = src.slice(readEndAt, src.indexOf('// 把文本里所有盘符路径', readEndAt));
  assert.match(readEndBody, /const lastSegment = text\.slice\(from, end\)\.split\(\/\[\\\\\/\]\/\)\.pop\(\)/, 'readPathEnd 要传空格前那一段');
  assert.match(readEndBody, /isPathContinuationToken\(next\.token, lastSegment\)/);
});

test('错误脱敏：含空格路径走 describeForUi 也不漏用户名（S-01）', () => {
  const spaced = 'C:\\Users\\Zhang San\\Documents\\我的小说\\书\\001-第 1 章.txt';
  const eperm = describeForUi(fsError('EPERM', 'operation not permitted', spaced));
  assert.equal(eperm.code, 'EPERM');
  assert.equal(eperm.message.includes('Zhang San'), false, `界面文案漏了用户名：${eperm.message}`);
  assert.equal(eperm.message.includes('Documents'), false);
  assert.ok(eperm.message.endsWith('…\\001-第 1 章.txt'), `末段文件名要保留：${eperm.message}`);
  // 不是 Node 那套「x, open 'path'」形状的 message：走 redactPaths 兜底，同样不能漏
  const plain = describeForUi(Object.assign(new Error(`读取失败：${spaced}`), { code: 'READ_FAILED' }));
  assert.equal(plain.message.includes('Zhang San'), false, `兜底脱敏漏了用户名：${plain.message}`);
  assert.match(plain.message, /…\\001-第 1 章\.txt/);
});
