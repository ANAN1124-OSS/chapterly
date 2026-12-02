const test = require('node:test');
const assert = require('node:assert/strict');
const { formatText, sanitizeOptions, DEFAULT_OPTIONS, convertPunct, removeCjkSpaces } = require('../core/format');

const F = (text, options) => formatText(text, options).text;

test('整理：默认规则（缩进两格 + 段间空一行）', () => {
  assert.equal(F('他走进屋。\n\n外面下着雨。'), '　　他走进屋。\n\n　　外面下着雨。');
  assert.equal(F('第一段\n第二段'), '　　第一段\n\n　　第二段');
});

test('整理：空行模式 keep 保持原有空行数、none 不空行', () => {
  assert.equal(F('第一段\n\n\n第二段', { blankLines: 'keep' }), '　　第一段\n\n\n　　第二段');
  assert.equal(F('第一段\n\n第二段', { blankLines: 'keep' }), '　　第一段\n\n　　第二段');
  assert.equal(F('第一段\n\n第二段', { blankLines: 'none' }), '　　第一段\n　　第二段');
});

test('整理：删除行尾空白，上一份/下一份空行不受影响', () => {
  assert.equal(F('　　第一段   \n\n　　第二段\t\n'), '　　第一段\n\n　　第二段\n');
});

test('整理：已有全角缩进不会重复叠加（幂等）', () => {
  const input = '　　第一段\n\n　　第二段\n';
  const once = formatText(input);
  assert.equal(once.text, input);
  assert.equal(once.changed, false);
  assert.equal(once.stats.indentFixed, 0);
  const twice = formatText(once.text);
  assert.equal(twice.text, once.text);
  assert.equal(twice.changed, false);
});

test('整理：半角标点只在中文旁边转全角', () => {
  assert.equal(F('他说,"你好."', { indent: false, blankLines: 'keep' }), '他说，"你好。"');
  assert.equal(F('什么?!', { indent: false, blankLines: 'keep' }), '什么？！');
  // 数字、时间、网址、英文缩写里的半角标点一律不动
  const numeric = '圆周率3.14，时间12:30，网址www.a.com，版本A.';
  assert.equal(F(numeric, { indent: false, blankLines: 'keep' }), numeric);
});

test('整理：中英之间的空格默认保留，开启规则后才删中文之间的空格', () => {
  const spaced = '他 说 话';
  assert.equal(F(spaced, { indent: false, blankLines: 'keep' }), spaced);
  assert.equal(
    F(spaced, { indent: false, blankLines: 'keep', removeCjkSpaces: true }),
    '他说话'
  );
  // 缩进用的全角空格不能被当成「中文之间的空格」删掉
  assert.equal(
    F('　　他 说 话', { blankLines: 'keep', removeCjkSpaces: true }),
    '　　他说话'
  );
});

test('整理：正文内部空格不被 trim（除非显式开启删除中文空格）', () => {
  assert.equal(
    F('张三  李四', { indent: false, blankLines: 'keep' }),
    '张三  李四'
  );
});

test('整理：开头/结尾的空行被清掉，结尾换行按原文保留', () => {
  assert.equal(F('\n\n第一段\n\n\n'), '　　第一段\n');
  assert.equal(F('第一段'), '　　第一段');
  assert.equal(F('第一段\n'), '　　第一段\n');
});

test('整理：CRLF / CR 输入统一成 LF', () => {
  assert.equal(F('第一段\r\n\r\n第二段\r\n'), '　　第一段\n\n　　第二段\n');
  assert.equal(F('第一段\r第二段\r'), '　　第一段\n\n　　第二段\n');
});

test('整理：空文本与纯空白文本', () => {
  const empty = formatText('');
  assert.equal(empty.text, '');
  assert.equal(empty.changed, false);
  assert.equal(empty.stats.paragraphs, 0);

  const blanks = formatText('   \n\n\t\n');
  assert.equal(blanks.text, '');
  assert.equal(blanks.changed, true);
});

test('整理：统计数字（缩进 / 行尾空白 / 空行 / 标点）', () => {
  const res = formatText('他说,"你好."\n\n\n第二段  \n');
  assert.equal(res.text, '　　他说，"你好。"\n\n　　第二段\n');
  assert.equal(res.changed, true);
  assert.equal(res.stats.paragraphs, 2);
  assert.equal(res.stats.indentFixed, 2);
  assert.equal(res.stats.trailingTrimmed, 1);
  assert.equal(res.stats.blankCollapsed, 1);
  assert.equal(res.stats.punctFixed, 2);
});

test('整理：全部规则关闭时原样返回', () => {
  const input = '第一段\n\n\n第二段  ';
  const off = {
    indent: false,
    blankLines: 'keep',
    trimTrailing: false,
    normalizePunct: false,
    removeCjkSpaces: false,
    curlyQuotes: false,
    ellipsis: false
  };
  assert.equal(F(input, off), input);
});

test('整理：单段长正文、英文数字行也能加缩进', () => {
  assert.equal(F('3.14 is pi'), '　　3.14 is pi');
  assert.equal(F('Hello, world'), '　　Hello, world');
});

test('规则清洗：非法值回落到默认', () => {
  assert.deepEqual(sanitizeOptions(null), { ...DEFAULT_OPTIONS });
  assert.deepEqual(sanitizeOptions({ blankLines: 'weird', indent: 1 }), { ...DEFAULT_OPTIONS });
  assert.equal(sanitizeOptions({ blankLines: 'none' }).blankLines, 'none');
  assert.equal(sanitizeOptions({ trimTrailing: 0 }).trimTrailing, false);
  // 兼容旧配置里的布尔缩进
  assert.equal(sanitizeOptions({ indent: true }).indent, '2');
  assert.equal(sanitizeOptions({ indent: false }).indent, 'none');
  assert.equal(sanitizeOptions({ indent: '0' }).indent, '0');
  assert.equal(sanitizeOptions({ blankLines: 'singleIndent' }).blankLines, 'singleIndent');
  // 新增的引号 / 省略号开关默认关
  assert.equal(sanitizeOptions({}).curlyQuotes, false);
  assert.equal(sanitizeOptions({}).ellipsis, false);
  assert.equal(sanitizeOptions({ curlyQuotes: 1, ellipsis: 'yes' }).curlyQuotes, true);
  assert.equal(sanitizeOptions({ curlyQuotes: 1, ellipsis: 'yes' }).ellipsis, true);
});

test('智能排版：段首缩进可选「不处理 / 0 字符 / 2 字符」', () => {
  const indented = '　　第一段\n\n　　第二段';
  assert.equal(F(indented, { indent: 'none', blankLines: 'keep' }), indented);
  assert.equal(F(indented, { indent: '0', blankLines: 'keep' }), '第一段\n\n第二段');
  assert.equal(F('第一段\n\n第二段', { indent: '2' }), '　　第一段\n\n　　第二段');
  // 0 字符：连原来夹在中间的空格也要清掉
  assert.equal(F('  第一段', { indent: '0', blankLines: 'keep' }), '第一段');
  // 不处理：原有缩进原样保留
  assert.equal(F('  第一段', { indent: 'none', blankLines: 'keep' }), '  第一段');
});

test('智能排版：空行「含缩进」（粘贴到吃空行的平台也不塌）', () => {
  assert.equal(
    F('第一段\n\n第二段', { blankLines: 'singleIndent' }),
    '　　第一段\n　　\n　　第二段'
  );
  // 幂等：再整理一次不变
  const once = formatText('第一段\n\n第二段', { blankLines: 'singleIndent' });
  const twice = formatText(once.text, { blankLines: 'singleIndent' });
  assert.equal(twice.text, once.text);
  assert.equal(twice.changed, false);
  // 缩进 0 字符时没有缩进可带，退化成普通空行
  assert.equal(F('第一段\n\n第二段', { blankLines: 'singleIndent', indent: '0' }), '第一段\n\n第二段');
  assert.equal(F('第一段\n\n第二段', { blankLines: 'singleIndent', indent: 'none' }), '第一段\n\n第二段');
});

test('标点扩展：直引号默认不动，开启后只在中文语境转弯引号', () => {
  const input = '他说,"你好."';
  // 默认关：引号原样
  assert.equal(F(input, { indent: false, blankLines: 'keep' }), '他说，"你好。"');
  const on = { indent: false, blankLines: 'keep', curlyQuotes: true };
  assert.equal(F(input, on), '他说，“你好。”');
  // 已经转好的不再变（幂等）
  const once = formatText(input, on);
  const twice = formatText(once.text, on);
  assert.equal(twice.text, once.text);
  assert.equal(twice.changed, false);
  // 统计
  assert.equal(formatText(input, on).stats.quotesFixed, 2);
});

test('标点扩展：英文撇号、英文引语、数字里的直引号不动', () => {
  const on = { indent: false, blankLines: 'keep', curlyQuotes: true };
  assert.equal(F("don't stop", on), "don't stop");
  assert.equal(F('He said "hi"', on), 'He said "hi"');
  assert.equal(F("他说 3'5 寸", on), "他说 3'5 寸");
  // 中文句子里的英文名引号也保持原样（避免把 Jack 的引号改坏）
  assert.equal(F('他叫"Jack"。', on), '他叫"Jack"。');
  // 单引号在中文语境里也能转
  assert.equal(F("她说,'别走.'", on), "她说，‘别走。’");
});

test('标点扩展：省略号默认不动，开启后三个点以上转中文省略号（幂等）', () => {
  const input = '他说..."等等..."';
  // 默认关：省略号仍是三个点（标点规则也不会动它）
  assert.equal(F(input, { indent: false, blankLines: 'keep' }), input);
  const on = { indent: false, blankLines: 'keep', ellipsis: true };
  assert.equal(F(input, on), '他说……"等等……"');
  // 六个点也合成一个中文省略号
  assert.equal(F('他走了......', on), '他走了……');
  // 数字/网址里的点不动
  assert.equal(F('圆周率3.14，网址www.a.com', on), '圆周率3.14，网址www.a.com');
  // 幂等
  const once = formatText(input, on);
  const twice = formatText(once.text, on);
  assert.equal(twice.text, once.text);
  assert.equal(twice.changed, false);
  // 统计
  assert.equal(formatText(input, on).stats.ellipsisFixed, 2);
});

test('标点扩展：引号 + 省略号 + 全角标点同时开启', () => {
  const res = formatText('他说,"你好..."\n\n第二段', {
    indent: false,
    blankLines: 'keep',
    normalizePunct: true,
    curlyQuotes: true,
    ellipsis: true
  });
  assert.equal(res.text, '他说，“你好……”\n\n第二段');
  assert.equal(res.stats.punctFixed, 1);
  assert.equal(res.stats.quotesFixed, 2);
  assert.equal(res.stats.ellipsisFixed, 1);
});

test('校对用：convertPunct 可选回调只报告位置，不改变转换结果', () => {
  const line = '价格3.14元,时间12:30,他说"好"。';
  const reported = [];
  const withCallback = convertPunct(line, (index, from, to) => reported.push({ index, from, to }));
  const without = convertPunct(line);
  assert.deepEqual(withCallback, without);
  assert.equal(reported.length, without.count);
  assert.deepEqual(reported, [
    { index: 7, from: ',', to: '，' },
    { index: 15, from: ',', to: '，' }
  ]);
  // 回调拿到的是「原串里的位置」，可以直接用来在编辑区选中
  for (const item of reported) assert.equal(line[item.index], item.from);
});

test('校对用：回调不会改变清理规则（数字 / 网址 / 英文里的标点仍不报）', () => {
  const line = '版本 3.14，时间 12:30，网址 www.a.com，缩写 A. 然后结束。';
  let count = 0;
  const res = convertPunct(line, () => {
    count += 1;
  });
  assert.equal(count, 0);
  assert.equal(res.count, 0);
  assert.equal(res.text, line);
});

// 审计修复 #51（E16）：闭引号后的半角句点要转全角（旧规则只认 prev∈汉字/FULL_PUNCT，永久漏转，
// 二次整理也不会变）。只收中文收引号，直引号（英文 "hi".）仍不转。
test('E16/#51：闭引号后紧挨的半角句点转全角（二次整理稳定）', () => {
  assert.equal(convertPunct('他说：“你好”.').text, '他说：“你好”。');
  assert.equal(convertPunct('他说：‘你好’.').text, '他说：‘你好’。');
  assert.equal(convertPunct('他说：「你好」.').text, '他说：「你好」。');
  assert.equal(convertPunct('他说：『你好』.').text, '他说：『你好』。');
  assert.equal(convertPunct('He said "hi".').text, 'He said "hi".', '英文直引号后面不转');
  assert.equal(convertPunct('版本 A. Ready').count, 0, '英文缩写里的句点不受影响（两侧都不是中文）');

  const once = formatText('他说：“你好”.通', { indent: 'none', blankLines: 'keep' });
  assert.equal(once.text, '他说：“你好”。通');
  const twice = formatText(once.text, { indent: 'none', blankLines: 'keep' });
  assert.equal(twice.text, once.text);
  assert.equal(twice.changed, false, '第二次整理不再有变化');
});

// CIO-B01（第五轮审计）：E16 只把「闭引号 + 句点」补进规则，! ? , ; : 五种仍只看汉字 / 全角标点，
// 于是「他说：“你好”！ 」的感叹号永远漏转。六种标点在闭引号语境必须同一口径。
test('CIO-B01：闭引号后的 ! ? , ; : 与句点同口径转全角（行首闭引号也覆盖）', () => {
  assert.equal(convertPunct('他说：“你好”!').text, '他说：“你好”！');
  assert.equal(convertPunct('“完了”?').text, '“完了”？');
  assert.equal(convertPunct('“完了”,他走了').text, '“完了”，他走了');
  assert.equal(convertPunct('“慢着”;他停下').text, '“慢着”；他停下');
  assert.equal(convertPunct('“记住”:别回头').text, '“记住”：别回头');
  // 下一侧是闭引号（引文收尾紧贴在标点之后、标点位于行首的碎片）也认
  assert.equal(convertPunct('?”').text, '？”');
  // 直引号 / 英文仍是半角（CLOSE_QUOTE 只收中文收引号，英文 He said "hi"! 不许转）
  assert.equal(convertPunct('He said "hi"!').text, 'He said "hi"!');
  // 二次整理稳定：转过的全角标点不再变
  const once = convertPunct('他说：“你好”!').text;
  assert.deepEqual(convertPunct(once), { text: once, count: 0 });
});

// C42（v1.8.0 WP-26）：汉字范围必须含 CJK 扩展 B（U+20000+，如「𠮷」）。这些字在 JS 里是
// 代理对：旧正则只认 BMP，生僻字人名旁边的半角标点不转、中文之间空格也不删。
test('C42/WP-26：扩展 B 汉字（代理对）参与标点 / 空格判定，BMP 行为不变', () => {
  const JI = '\u{20BB7}';
  assert.equal(convertPunct(`${JI},`).text, `${JI}，`);
  assert.equal(convertPunct(`A,${JI}`).text, `A，${JI}`);
  assert.equal(convertPunct(`${JI}.`).text, `${JI}。`);
  assert.equal(convertPunct(`${JI} `).count, 0, '扩展 B 汉字后面没有标点，不转换');
  // BMP 原有口径逐字不变：英文 / 数字旁边的半角标点不转
  assert.equal(convertPunct('A, B').text, 'A, B');
  assert.equal(convertPunct('中文,English').text, '中文，English');
  // 删中文之间空格：扩展 B 也算中文；右边不是汉字不删
  assert.equal(removeCjkSpaces(`${JI} ${JI}`).text, `${JI}${JI}`);
  assert.equal(removeCjkSpaces(`${JI}  A`).text, `${JI}  A`);
});

// 1.6.0 A5 / P-07：convertPunct 原来是逐字 `out += ch` 造串（长段落里是 O(n²) 的中间字符串），
// 改成数组 push + join。行为必须逐字等价：这里把 1.5.0 的旧算法原样抄一份当参照实现，
// 用大语料（含省略号连排 / 小数 / 时间 / 网址 / 英文缩写 / 中文标点 / 代理对）做差分对账。
// 审计修复 #51（E16）：上面那条句点规则本身改了 —— 闭引号（” ’ 」 』）后面的半角句点也转全角。
// 审计 TEXT-02（TEXT-02）：句点与另外五种半角标点改成同一套邻居判定（中文标点 / 闭引号 / 下一侧汉字），
// 参照实现同步新规则，差分仍用来证明「数组拼接重构」与参照实现逐字一致（不再代表 1.5.0 的旧口径）。
const REF_PUNCT_MAP = { ',': '，', '.': '。', ';': '；', ':': '：', '!': '！', '?': '？' };
const REF_HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const REF_FULL_PUNCT = new Set(['，', '。', '；', '：', '！', '？']);
const REF_CLOSE_QUOTE = new Set(['”', '’', '」', '』']);
// TEXT-02：参照实现同步「六种标点共用中文标点邻居 / 下一侧汉字」的新规则。
const REF_CJK_PUNCT = new Set([
  ...REF_FULL_PUNCT,
  ...REF_CLOSE_QUOTE,
  '、', '…', '—', '～',
  '（', '）', '《', '》', '〈', '〉', '【', '】',
  '「', '」', '『', '』', '“', '”', '‘', '’'
]);
const REF_PUNCT_ALPHABET = [
  '中', '文', '字', '号', '，', '。', '！', '？', '；', '：', '、', '「', '」', '…', '—', '《', '》',
  ',', '.', ';', ':', '!', '?', ' ', '\n', 'A', 'z', '0', '9', '-', '"', '“', '”', '\u{1F600}'
];

function referenceConvertPunct(text, onConvert) {
  let count = 0;
  let out = '';
  const report = typeof onConvert === 'function' ? onConvert : null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const full = REF_PUNCT_MAP[ch];
    if (!full) {
      out += ch;
      continue;
    }
    const prev = out ? out[out.length - 1] : '';
    const next = text[i + 1] || '';
    if (ch === '.' && (text[i - 1] === '.' || text[i + 1] === '.')) {
      out += ch;
      continue;
    }
    // TEXT-02：六种标点共用同一套「中文语境」邻居判定（参照实现同步，与 core/format.js 一致）。
    const nearHan =
      REF_HAN_RE.test(prev) ||
      REF_HAN_RE.test(next) ||
      REF_CJK_PUNCT.has(prev) ||
      REF_CJK_PUNCT.has(next);
    if (!nearHan) {
      out += ch;
      continue;
    }
    out += full;
    count += 1;
    if (report) report(i, ch, full);
  }
  return { text: out, count };
}

// 固定种子的伪随机混合语料（不用 Math.random：失败可复现）
function mixedCorpus(seed, length) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const chunks = [];
  let produced = 0;
  while (produced < length) {
    const item = REF_PUNCT_ALPHABET[Math.floor(next() * REF_PUNCT_ALPHABET.length)];
    chunks.push(item);
    produced += item.length;
  }
  return chunks.join('');
}

test('P-07：convertPunct 改数组拼接后与原判定逐字等价（大语料差分）', () => {
  const samples = [
    '',
    '他说,好。',
    '什么?!',
    '价格3.14元,时间12:30,他说"好"。',
    '版本 3.14，时间 12:30，网址 www.a.com，缩写 A.开头。',
    '他说...\n\n...等等',
    '「？！？」',
    '？？？！！！',
    '3.14.15 和 A.B.C 和 www.a.com?x=1',
    '中文,English mixed. OK?',
    mixedCorpus(20261111, 50000),
    mixedCorpus(987654321, 200000)
  ];
  for (const sample of samples) {
    const reported = [];
    const actual = convertPunct(sample, (index, from, to) => reported.push([index, from, to]));
    const expectedReported = [];
    const expected = referenceConvertPunct(sample, (index, from, to) => expectedReported.push([index, from, to]));
    assert.deepEqual(actual, expected, `文本长度 ${sample.length} 的转换结果要逐字相同`);
    assert.deepEqual(reported, expectedReported, '回调的位置 / 原字符 / 全角字符逐项一致');
  }
});

test('P-07 结构闸门：convertPunct 用数组 push + join，不再逐字 out += 造中间串', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'core', 'format.js'), 'utf8');
  const start = source.indexOf('function convertPunct(');
  assert.ok(start > 0, 'core/format.js 里找不到 convertPunct');
  const end = source.indexOf('\n}', start);
  assert.ok(end > start, 'convertPunct 的函数体没有按预期结束');
  const body = source.slice(start, end);
  assert.equal(/out\s*\+=\s*ch/.test(body), false, 'convertPunct 不许再逐字 out += 造串（长段落是 O(n²) 中间串）');
  assert.equal(/out\s*=\s*out\s*\+/.test(body), false, 'convertPunct 不许用 out = out + … 拼串');
  assert.ok(body.includes('.join('), 'convertPunct 应该最后把数组 join 成一个字符串');
});

// TEXT-02（低）：句点以前只认 prev、中文标点邻居也只有 FULL_PUNCT 六个 ——
// 「他说…….」「他走了——.」「（完）.」既不转也不报，与另外五种半角标点（prev/next 任一
// 中文侧就转）口径不一致。这里钉六种标点共用同一套邻居判定：中文标点 / 闭引号 / 下一侧
// 是汉字都算；数字 / 时间 / 网址 / 英文缩写（两侧都不是中文）仍不动。
test('TEXT-02：省略号 / 破折号 / 全角括号后的半角句点转全角，六种标点同一套邻居判定', () => {
  assert.deepEqual(convertPunct('他说…….'), { text: '他说……。', count: 1 });
  assert.deepEqual(convertPunct('他走了——.'), { text: '他走了——。', count: 1 });
  assert.equal(convertPunct('（完）.').text, '（完）。');
  assert.equal(convertPunct('《序》.').text, '《序》。');
  assert.equal(convertPunct('“完了”）.').text, '“完了”）。');
  // 下一侧是中文也转（与另外五种同口径）
  assert.equal(convertPunct('OK.我们走吧').text, 'OK。我们走吧');
  assert.equal(convertPunct('.他说').text, '。他说');
  // 两侧都不是中文的仍不动
  assert.equal(convertPunct('3.14').count, 0);
  assert.equal(convertPunct('www.a.com').count, 0);
  assert.equal(convertPunct('Version A. Ready').count, 0);
  // 校对回调与转换共用同一份判定：省略号后的句点也要报出来
  const reported = [];
  convertPunct('他说…….', (index, from, to) => reported.push([index, from, to]));
  assert.deepEqual(reported, [[4, '.', '。']]);
});

// KNOWN-FORMAT（2026-11-26 复核）：keep 模式不重构段间空行，但文末连续空行仍会被「只留一个换行」
// 收掉；这一处以前不进 blankCollapsed，整理摘要报「0 处」与真实改动不符。
test('KNOWN-FORMAT：keep 模式文末多余空行计入 blankCollapsed', () => {
  const format = require('../core/format');
  const keep = format.formatText('第一段。\n\n\n第二段。\n\n\n', { indent: 'none', blankLines: 'keep' });
  assert.equal(keep.text, '第一段。\n\n\n第二段。\n');
  assert.equal(keep.stats.blankCollapsed, 2, '文末多余的 2 个空行要计入');
  const single = format.formatText('第一段。\n\n第二段。\n', { indent: 'none', blankLines: 'keep' });
  assert.equal(single.stats.blankCollapsed, 0, '正常收尾不虚报');
});

// A4-SEARCH-03（第四轮审计·低）：整理必须一次到位（幂等）。脚本顺序是「标点 → 弯引号」，但直引号
// 只在第二阶段才变弯：引号外侧的半角句读在第一遍看到的邻居是直引号（不是中文标点），第二遍才转 ——
// 同一份文本要两遍才稳定，第二遍还会再写盘 / 再生成备份。现在弯引号之后补一次标点转换，一轮到固定点。
test('A4-SEARCH-03：直引号 → 弯引号时整理一次即稳定（formatText 幂等）', () => {
  const options = { normalizePunct: true, curlyQuotes: true };
  const cases = [
    '他说"你好".',
    '"再见",他挥了挥手。',
    '""你好',
    '"第一段"说完,他走了.',
    '她问:"真的吗"?'
  ];
  for (const source of cases) {
    const once = formatText(source, options);
    const twice = formatText(once.text, options);
    assert.equal(twice.text, once.text, '第二遍不许再改：' + source);
    assert.equal(twice.changed, false, '第二遍 changed 必须是 false：' + source);
    assert.equal(once.text.includes('"'), false, '直引号要一次全转成弯引号：' + source);
  }
});
