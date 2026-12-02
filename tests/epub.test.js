const test = require('node:test');
const assert = require('node:assert/strict');
const epub = require('../core/epub');
const { entryNameProblem, crc32 } = require('../core/zip');
const { paragraphsFromText } = require('../core/xml');
const { readZip, crc32: checkCrc32, assertWellFormedXml } = require('../scripts/export-check');

const FIXED = '2026-10-31T12:00:00Z';

function metaOf(overrides = {}) {
  return {
    title: '测试书',
    id: 'b_test',
    titleTemplate: '第{num}章：{name}',
    chapters: [
      { id: 'c1', file: '001-起风.txt', name: '起风' },
      { id: 'c2', file: '002-夜雨.txt', name: '夜雨' }
    ],
    ...overrides
  };
}

// 一次构建出 zip 视图，省得每个用例重复解包
async function build(input = {}) {
  const res = await epub.buildEpub({
    meta: metaOf(),
    texts: ['风从海面吹来。', '雨下了一夜。'],
    modified: FIXED,
    ...input
  });
  const zip = readZip(res.buffer);
  const byName = new Map(zip.entries.map((entry) => [entry.name, entry]));
  return { res, buffer: res.buffer, zip, byName };
}

function textOf(byName, name) {
  const entry = byName.get(name);
  assert.ok(entry, `缺少条目 ${name}`);
  return entry.data.toString('utf8');
}

// T-11（三审）：nav.xhtml 里除了「目录」还有一段 landmarks（EPUB3 用来取代 <guide>，它自带一个
// <ol>）。数「目录层级」的断言一律只看 toc 那一段，别把 landmarks 的 ol 算进去。
function tocNavOf(nav) {
  const start = nav.indexOf('<nav epub:type="toc"');
  assert.ok(start >= 0, 'nav.xhtml 必须有 epub:type="toc" 的目录');
  const end = nav.indexOf('</nav>', start);
  assert.ok(end > start, '目录 nav 没有闭合');
  return nav.slice(start, end);
}

test('CRC32：和标准校验值一致（zip 写坏会在这里先暴露）', async () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(checkCrc32(Buffer.from('123456789')), 0xcbf43926);
});

test('ZIP：mimetype 是第一个条目、不压缩、没有扩展字段', async () => {
  const { buffer, zip } = await build();
  assert.equal(zip.entries[0].name, 'mimetype');
  assert.equal(zip.entries[0].method, 0);
  assert.equal(zip.entries[0].data.toString('utf8'), 'application/epub+zip');
  // 本地文件头：签名 / 标志位 / 压缩方式 / 扩展字段长度
  assert.equal(buffer.readUInt32LE(0), 0x04034b50);
  assert.equal(buffer.readUInt16LE(6), 0);
  assert.equal(buffer.readUInt16LE(8), 0);
  assert.equal(buffer.readUInt16LE(28), 0);
  // 所有条目都能正常解压且 CRC 对得上（readZip 内部已经逐条校验）
  assert.ok(zip.entries.length >= 7, `条目太少：${zip.names.join(', ')}`);
});

test('ZIP：所有条目路径都是 ASCII（避免老阅读器不认中文文件名）', async () => {
  const { zip } = await build();
  for (const entry of zip.entries) {
    assert.match(entry.name, /^[\x20-\x7e]+$/, `条目名不是 ASCII：${entry.name}`);
  }
});

test('EPUB 结构：container.xml 指向 OEBPS/content.opf', async () => {
  const { byName } = await build();
  const container = textOf(byName, 'META-INF/container.xml');
  assert.ok(container.includes('full-path="OEBPS/content.opf"'));
  assert.ok(container.includes('media-type="application/oebps-package+xml"'));
  assertWellFormedXml(container, 'container.xml');
});

test('OPF：书名 / 语言 / 唯一标识 / 修改时间都写对了', async () => {
  const { byName } = await build();
  const opf = textOf(byName, 'OEBPS/content.opf');
  assert.ok(opf.includes('<dc:title>测试书</dc:title>'));
  assert.ok(opf.includes('<dc:language>zh-CN</dc:language>'));
  assert.ok(opf.includes('<meta property="dcterms:modified">2026-10-31T12:00:00Z</meta>'));
  assert.match(opf, /<dc:identifier id="pub-id">urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}<\/dc:identifier>/);
});

// A2-EPUB-01（低）：dc:language 以前恒为 zh-CN —— language 入参有实现但没有调用方，简体→繁体档
// 导出后正文是繁体、元数据还写 zh-CN（阅读器按简体规则选字形 / 断行 / 朗读）。导出层现在按档位传。
test('A2-EPUB-01：dc:language 随 language 入参（繁体档 zh-TW），缺省仍 zh-CN', async () => {
  const zhTw = textOf((await build({ language: 'zh-TW' })).byName, 'OEBPS/content.opf');
  assert.ok(zhTw.includes('<dc:language>zh-TW</dc:language>'), '繁体档元数据要写 zh-TW');
  assert.equal(zhTw.includes('<dc:language>zh-CN</dc:language>'), false);
  const fallback = textOf((await build({ language: '  ' })).byName, 'OEBPS/content.opf');
  assert.ok(fallback.includes('<dc:language>zh-CN</dc:language>'), '空 / 坏值回落 zh-CN');
});

test('OPF：manifest 与 spine 一致（idref 都有 item、href 都有文件、id/href 不重复）', async () => {
  const { byName, zip } = await build();
  const opf = textOf(byName, 'OEBPS/content.opf');
  const ids = [...opf.matchAll(/<item id="([^"]+)"/g)].map((match) => match[1]);
  const hrefs = [...opf.matchAll(/<item [^>]*href="([^"]+)"/g)].map((match) => match[1]);
  const idrefs = [...opf.matchAll(/<itemref idref="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'manifest id 重复了');
  assert.equal(new Set(hrefs).size, hrefs.length, 'manifest href 重复了');
  assert.ok(opf.includes('properties="nav"'), 'nav.xhtml 必须带 properties="nav"');
  for (const idref of idrefs) assert.ok(ids.includes(idref), `spine 里的 ${idref} 不在 manifest 里`);
  for (const href of hrefs) assert.ok(byName.has(`OEBPS/${href}`), `manifest 里的 ${href} 没有对应文件`);
  // spine 第一项是封面，后面按书目顺序
  assert.equal(idrefs[0], 'cover');
  assert.ok(zip.names.includes('OEBPS/cover.xhtml'));
});

test('章节 XHTML：标题沿用 formatTitle，正文按段拆、CRLF 归一、空行丢弃', async () => {
  const { byName } = await build({ texts: ['\n第一段\r\n\r\n第二段。\r\n　\r\n第三段  \r\n', '乙'] });
  const html = textOf(byName, 'OEBPS/text/chapter-0001.xhtml');
  assert.ok(html.includes('<h1 class="chapter-title">第1章：起风</h1>'));
  assert.ok(html.includes('<p>第一段</p>\n  <p>第二段。</p>\n  <p>第三段</p>'));
  assert.ok(!html.includes('<p></p>'));
  assertWellFormedXml(html, 'chapter-0001');
});

test('段落切分：CRLF / CR / 纯空白行 / 首尾空白', async () => {
  assert.deepEqual(paragraphsFromText('\r\n第一段\r第二段\n\n  \n第三段  \n'), [
    '第一段',
    '第二段',
    '第三段'
  ]);
  assert.deepEqual(paragraphsFromText(''), []);
  assert.deepEqual(paragraphsFromText(null), []);
});

test('章名和正文里的 XML 特殊字符全部转义', async () => {
  const meta = metaOf({
    chapters: [{ id: 'c1', file: '001.txt', name: 'A&B <夜> "雨" \'风\'' }]
  });
  const { byName } = await build({ meta, texts: ['1 < 2 & 3 > 2'] });
  const html = textOf(byName, 'OEBPS/text/chapter-0001.xhtml');
  assert.ok(html.includes('A&amp;B &lt;夜&gt; &quot;雨&quot; &apos;风&apos;'), html);
  assert.ok(html.includes('<p>1 &lt; 2 &amp; 3 &gt; 2</p>'), html);
  assert.ok(!html.includes('1 < 2 & 3 >'), '正文没有转义');
  assertWellFormedXml(html, 'chapter-0001');
});

test('XML 非法控制字符被剔除（否则整本书在阅读器里打不开）', async () => {
  const { byName } = await build({ texts: ['正文\u0000有\u0007控制符\u000b'] });
  const html = textOf(byName, 'OEBPS/text/chapter-0001.xhtml');
  assert.ok(html.includes('<p>正文有控制符</p>'), JSON.stringify(html.slice(0, 200)));
  assertWellFormedXml(html, 'chapter-0001');
});

test('分卷：有名字的卷生成卷名页 + 二级目录，未分卷章节留在顶层', async () => {
  const meta = {
    title: '分卷书',
    id: 'b_volume',
    volumes: [{ id: 'v1', name: '上卷' }],
    chapters: [
      { id: 'c1', file: '001.txt', name: '楔子' },
      { id: 'c2', file: '002.txt', name: '上卷一', volumeId: 'v1' },
      { id: 'c3', file: '003.txt', name: '上卷二', volumeId: 'v1' }
    ]
  };
  const { byName } = await build({ meta, texts: ['甲', '乙', '丙'] });
  const cover = textOf(byName, 'OEBPS/text/volume-0001.xhtml');
  assert.ok(cover.includes('<h1 class="part-title">上卷</h1>'));
  assertWellFormedXml(cover, 'volume-0001');

  const nav = textOf(byName, 'OEBPS/nav.xhtml');
  // 「楔子」是不带号特殊标题，2026-11-10 起补「第N章：」；已带号标题仍原样
  assert.ok(textOf(byName, 'OEBPS/text/chapter-0001.xhtml').includes('<h1 class="chapter-title">第1章：楔子</h1>'));
  assert.match(nav, /<li><a href="text\/chapter-0001\.xhtml">第1章：楔子<\/a><\/li>/);
  assert.match(nav, /<a href="text\/volume-0001\.xhtml">上卷<\/a>/);
  assert.match(nav, /<li><a href="text\/chapter-0002\.xhtml">第2章：上卷一<\/a><\/li>/);
  // 卷名页在 spine 里排在该卷第一章前面
  const opf = textOf(byName, 'OEBPS/content.opf');
  const spine = [...opf.matchAll(/<itemref idref="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(spine, ['cover', 'ch1', 'vol1', 'ch2', 'ch3']);
  assert.equal((tocNavOf(nav).match(/<ol>/g) || []).length, 2, '分卷目录应该有二层 ol');
});

test('T-11：EPUB3-only —— 不再输出 toc.ncx，spine 无 toc 属性，也没有 <guide>', async () => {
  const meta = {
    title: '分卷书',
    volumes: [{ id: 'v1', name: '上卷' }],
    chapters: [
      { id: 'c1', file: '001.txt', name: '楔子' },
      { id: 'c2', file: '002.txt', name: '上卷一', volumeId: 'v1' }
    ]
  };
  const { zip, byName } = await build({ meta, texts: ['甲', '乙'] });
  // 弃用项全部消失：toc.ncx 文件 / manifest 里的 ncx 条目 / spine@toc / <guide>
  assert.equal(zip.names.includes('OEBPS/toc.ncx'), false, 'EPUB3 包内不再有 toc.ncx');
  const opf = textOf(byName, 'OEBPS/content.opf');
  assert.equal(opf.includes('toc.ncx'), false, 'manifest 里不再声明 ncx');
  assert.equal(opf.includes('<spine toc='), false, 'spine 不再带 EPUB2 的 toc 属性');
  assert.equal(opf.includes('<guide>'), false, 'EPUB3 不写 <guide>');
  // 目录层级仍由 nav.xhtml 承担（这条是老 NCX depth=2 用例的新落点）
  const nav = textOf(byName, 'OEBPS/nav.xhtml');
  assert.equal((tocNavOf(nav).match(/<ol>/g) || []).length, 2, '分卷 = 顶层 ol + 二级 ol');
  assertWellFormedXml(nav, 'nav.xhtml');
});

test('T-11：nav.xhtml 用 landmarks 取代 <guide>（封面 / 目录地标 + labels 跟着转）', async () => {
  const { byName } = await build();
  const nav = textOf(byName, 'OEBPS/nav.xhtml');
  assert.match(nav, /<nav epub:type="landmarks" id="landmarks" hidden="hidden">/);
  assert.match(nav, /<a epub:type="cover" href="cover\.xhtml">封面<\/a>/);
  assert.match(nav, /<a epub:type="toc" href="nav\.xhtml">目录<\/a>/);
  // 没有分卷的书：目录仍是一层（landmarks 的 ol 不算进目录层级）
  assert.equal((tocNavOf(nav).match(/<ol>/g) || []).length, 1);
});

test('封面页：纯文字封面带书名和章数 / 卷数', async () => {
  const { byName } = await build();
  const cover = textOf(byName, 'OEBPS/cover.xhtml');
  assert.ok(cover.includes('<h1 class="cover-title">测试书</h1>'));
  assert.ok(cover.includes('<p class="cover-meta">共 2 章</p>'));
  assertWellFormedXml(cover, 'cover');
});

test('封面页：有分卷时章数后面带上卷数', async () => {
  const meta = {
    title: '分卷书',
    volumes: [{ id: 'v1', name: '上卷' }],
    chapters: [{ id: 'c1', file: '001.txt', name: '上卷一', volumeId: 'v1' }]
  };
  const { byName } = await build({ meta, texts: ['甲'] });
  assert.ok(textOf(byName, 'OEBPS/cover.xhtml').includes('共 1 章 · 1 卷'));
});

test('没有章节的书：明确报错，不产出坏书', async () => {
  await assert.rejects(() => epub.buildEpub({ meta: { title: '空书', chapters: [] }, texts: [] }), /EMPTY_BOOK/);
  assert.throws(() => epub.epubFiles({ meta: { title: '空书' }, texts: [] }), /EMPTY_BOOK/);
});

test('默认文件名：书名.epub，非法字符清洗，空书名兜底', async () => {
  assert.equal(epub.epubFileName({ title: '我的:书/名?' }), '我的书名.epub');
  assert.equal(epub.epubFileName({ title: '   ' }), '未命名.epub');
  assert.equal(epub.epubFileName(null), '未命名.epub');
});

// ---------- 按卷 / 按范围导出（v0.8 P0 N8） ----------
function rangeMeta() {
  return {
    title: '范围书',
    id: 'b_range',
    titleTemplate: '第{num}章：{name}',
    volumes: [
      { id: 'v1', name: '上卷' },
      { id: 'v2', name: '下卷' }
    ],
    chapters: [
      { id: 'c1', file: '001.txt', name: '楔子' },
      { id: 'c2', file: '002.txt', name: '上卷一', volumeId: 'v1' },
      { id: 'c3', file: '003.txt', name: '上卷二', volumeId: 'v1' },
      { id: 'c4', file: '004.txt', name: '下卷三', volumeId: 'v2' },
      { id: 'c5', file: '005.txt', name: '下卷四', volumeId: 'v2' }
    ]
  };
}

function rangeTexts() {
  return ['楔子正文。', '上卷第一章正文。', '上卷第二章正文。', '下卷第一章正文。', '下卷第二章正文。'];
}

async function buildRange(range) {
  return build({ meta: rangeMeta(), texts: rangeTexts(), range });
}

test('EPUB 按卷导出：只打这一卷的章节，卷名页 / 目录 / spine 都只含这一卷', async () => {
  const { res, zip, byName } = await buildRange({ mode: 'volume', volumeId: 'v1' });
  assert.equal(res.chapterCount, 2);
  assert.equal(res.volumeCount, 1);
  assert.equal(res.rangeMode, 'volume');
  assert.equal(res.rangeLabel, '上卷');
  assert.deepEqual(zip.names.filter((name) => name.startsWith('OEBPS/text/')).sort(), [
    'OEBPS/text/chapter-0002.xhtml',
    'OEBPS/text/chapter-0003.xhtml',
    'OEBPS/text/volume-0001.xhtml'
  ]);
  const opf = textOf(byName, 'OEBPS/content.opf');
  const spine = [...opf.matchAll(/<itemref idref="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(spine, ['cover', 'vol1', 'ch2', 'ch3']);
  const nav = textOf(byName, 'OEBPS/nav.xhtml');
  assert.ok(nav.includes('<a href="text/volume-0001.xhtml">上卷</a>'));
  assert.ok(nav.includes('第2章：上卷一') && nav.includes('第3章：上卷二'));
  assert.ok(!nav.includes('楔子') && !nav.includes('下卷'), nav);
  assert.ok(textOf(byName, 'OEBPS/cover.xhtml').includes('上卷 · 共 2 章 · 1 卷'));
  // 章号 / 章名仍按全书顺序（不重新从第 1 章开始）
  assert.ok(
    textOf(byName, 'OEBPS/text/chapter-0003.xhtml').includes('<h1 class="chapter-title">第3章：上卷二</h1>')
  );
  assertWellFormedXml(textOf(byName, 'OEBPS/text/chapter-0003.xhtml'), 'chapter-0003');
});

test('EPUB 按章节范围导出：跨卷时两卷的卷名页都在，范围外的章一个都不进包', async () => {
  const { res, zip, byName } = await buildRange({ mode: 'range', from: 2, to: 4 });
  assert.equal(res.chapterCount, 3);
  assert.equal(res.volumeCount, 2);
  assert.equal(res.rangeLabel, '第2-4章');
  assert.deepEqual(zip.names.filter((name) => name.startsWith('OEBPS/text/')).sort(), [
    'OEBPS/text/chapter-0002.xhtml',
    'OEBPS/text/chapter-0003.xhtml',
    'OEBPS/text/chapter-0004.xhtml',
    'OEBPS/text/volume-0001.xhtml',
    'OEBPS/text/volume-0002.xhtml'
  ]);
  const opf = textOf(byName, 'OEBPS/content.opf');
  const spine = [...opf.matchAll(/<itemref idref="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(spine, ['cover', 'vol1', 'ch2', 'ch3', 'vol2', 'ch4']);
  const nav = textOf(byName, 'OEBPS/nav.xhtml');
  assert.equal((tocNavOf(nav).match(/<ol>/g) || []).length, 3, '两卷 = 两个二级 ol + 一个顶层 ol');
  assert.ok(nav.includes('上卷') && nav.includes('下卷'));
  assert.ok(!nav.includes('楔子') && !nav.includes('下卷四'), nav);
  const cover = textOf(byName, 'OEBPS/cover.xhtml');
  assert.ok(cover.includes('第2-4章 · 共 3 章 · 2 卷'), cover);
  // 正文只取选中章（texts 下标对齐，范围外传空串也不会混进来）
  assert.ok(textOf(byName, 'OEBPS/text/chapter-0002.xhtml').includes('上卷第一章正文。'));
  assert.ok(textOf(byName, 'OEBPS/text/chapter-0004.xhtml').includes('下卷第一章正文。'));
});

test('EPUB 按卷导出：未分卷（volumeId=null）只打未分卷章，不生成卷名页', async () => {
  const { res, zip, byName } = await buildRange({ mode: 'volume', volumeId: null });
  assert.equal(res.chapterCount, 1);
  assert.equal(res.volumeCount, 0);
  assert.equal(res.rangeLabel, '未分卷');
  assert.deepEqual(zip.names.filter((name) => name.startsWith('OEBPS/text/')), [
    'OEBPS/text/chapter-0001.xhtml'
  ]);
  const opf = textOf(byName, 'OEBPS/content.opf');
  const spine = [...opf.matchAll(/<itemref idref="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(spine, ['cover', 'ch1']);
  const nav = textOf(byName, 'OEBPS/nav.xhtml');
  assert.equal((tocNavOf(nav).match(/<ol>/g) || []).length, 1);
  assert.ok(nav.includes('第1章：楔子') && !nav.includes('上卷'));
  assert.ok(textOf(byName, 'OEBPS/cover.xhtml').includes('未分卷 · 共 1 章'));
});

test('EPUB 范围导出：没有章节的范围明确报错，不产出坏书（空书仍是 EMPTY_BOOK）', async () => {
  await assert.rejects(() => buildRange({ mode: 'range', from: 4, to: 2 }), /EMPTY_EXPORT_RANGE/);
  await assert.rejects(() => buildRange({ mode: 'volume', volumeId: 'nope' }), /EMPTY_EXPORT_RANGE/);
  await assert.rejects(
    () => epub.buildEpub({ meta: { title: '空书', chapters: [] }, texts: [], range: { mode: 'all' } }),
    /EMPTY_BOOK/
  );
});

test('EPUB 范围导出：只读，不改 meta；同样范围导出的 identifier 稳定，不同范围不同', async () => {
  const meta = rangeMeta();
  const before = JSON.stringify(meta);
  const volume = await epub.buildEpub({
    meta,
    texts: rangeTexts(),
    range: { mode: 'volume', volumeId: 'v1' },
    modified: FIXED
  });
  const range = await epub.buildEpub({
    meta,
    texts: rangeTexts(),
    range: { mode: 'range', from: 2, to: 3 },
    modified: FIXED
  });
  const again = await epub.buildEpub({
    meta,
    texts: rangeTexts(),
    range: { mode: 'volume', volumeId: 'v1' },
    modified: FIXED
  });
  const full = await epub.buildEpub({ meta, texts: rangeTexts(), modified: FIXED });
  assert.equal(JSON.stringify(meta), before, '范围解析 / 导出不能改 meta');
  assert.equal(volume.identifier, again.identifier, '同样的范围每次导出 identifier 要一样');
  assert.notEqual(volume.identifier, range.identifier);
  assert.notEqual(volume.identifier, full.identifier, '按卷导出不能和整本书共用一个 identifier');
  for (const id of [volume.identifier, range.identifier, full.identifier]) {
    assert.match(id, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

test('EPUB 全书导出：不传范围与 {mode:"all"} 字节完全一样（旧调用不受影响）', async () => {
  const meta = rangeMeta();
  const first = await epub.buildEpub({ meta, texts: rangeTexts(), modified: FIXED });
  const second = await epub.buildEpub({ meta, texts: rangeTexts(), modified: FIXED, range: { mode: 'all' } });
  assert.ok(first.buffer.equals(second.buffer), '全书导出的字节不该因为新增 range 参数而变化');
  assert.equal(first.identifier, second.identifier);
  assert.equal(first.rangeMode, 'all');
});

test('EPUB 默认文件名：按卷 / 按范围复用 TXT 的范围命名规则，只换后缀', async () => {
  const meta = rangeMeta();
  assert.equal(epub.epubFileName(meta), '范围书.epub');
  assert.equal(epub.epubFileName(meta, { mode: 'all' }), '范围书.epub');
  assert.equal(epub.epubFileName(meta, { mode: 'volume', volumeId: 'v1' }), '范围书-上卷.epub');
  assert.equal(epub.epubFileName(meta, { mode: 'volume', volumeId: null }), '范围书-未分卷.epub');
  assert.equal(epub.epubFileName(meta, { mode: 'range', from: 2, to: 4 }), '范围书-第2-4章.epub');
  assert.equal(epub.epubFileName(meta, { mode: 'range', from: 3, to: 3 }), '范围书-第3章.epub');
  assert.equal(epub.epubFileName({ title: 'a/b:c*?', chapters: [] }), 'abc.epub');
});

test('同样内容 + 同样时间：导出的字节完全一样（便于校验与回归）', async () => {
  const first = await epub.buildEpub({ meta: metaOf(), texts: ['甲', '乙'], modified: FIXED });
  const second = await epub.buildEpub({ meta: metaOf(), texts: ['甲', '乙'], modified: FIXED });
  assert.ok(first.buffer.equals(second.buffer), '同样的输入不该导出不同的字节');
});

test('正文数量少于章节：缺的章仍然生成一张只有标题的页面', async () => {
  const { byName } = await build({ texts: ['只有第一章'] });
  const second = textOf(byName, 'OEBPS/text/chapter-0002.xhtml');
  assert.ok(second.includes('<h1 class="chapter-title">第2章：夜雨</h1>'));
  assert.ok(!second.includes('<p>'));
});

test('章节指向不存在的卷：按未分卷平铺，不生成卷名页', async () => {
  const meta = {
    title: '坏卷书',
    volumes: [],
    chapters: [{ id: 'c1', file: '001.txt', name: '甲', volumeId: 'missing' }]
  };
  const { byName } = await build({ meta, texts: ['正文'] });
  assert.ok(!byName.has('OEBPS/text/volume-0001.xhtml'));
  const nav = textOf(byName, 'OEBPS/nav.xhtml');
  assert.equal((tocNavOf(nav).match(/<ol>/g) || []).length, 1);
  assert.ok(nav.includes('第1章：甲'));
});

test('导进来的原文标题（第1章 关于本作品）原样当章名，不叠加「第N章：」', async () => {
  const meta = { title: '原文书', chapters: [{ id: 'c1', file: '001.txt', name: '第1章 关于本作品' }] };
  const { byName } = await build({ meta, texts: ['正文'] });
  assert.ok(textOf(byName, 'OEBPS/text/chapter-0001.xhtml').includes('<h1 class="chapter-title">第1章 关于本作品</h1>'));
});

// V72：U+FFFE / U+FFFF 是 XML 1.0 非字符（Char 上限 U+FFFD），epubcheck 与严格解析器
// 会因此整份拒收，导出产物里必须一个都不剩。
test('EPUB 正文含 U+FFFE 导出后产物里没有该字符（V72）', async () => {
  const { zip, byName } = await build({ texts: ['甲\uFFFE乙\uFFFF丙', '乙'] });
  const html = textOf(byName, 'OEBPS/text/chapter-0001.xhtml');
  assert.equal(/[\uFFFE\uFFFF]/.test(html), false, 'chapter-0001.xhtml 里还有 U+FFFE / U+FFFF');
  assert.ok(html.includes('<p>甲乙丙</p>'), html.slice(0, 400));
  for (const entry of zip.entries) {
    if (!/\.(xhtml|opf|xml)$/.test(entry.name)) continue;
    const text = entry.data.toString('utf8');
    assert.equal(/[\uFFFE\uFFFF]/.test(text), false, `${entry.name} 里还有 U+FFFE / U+FFFF`);
    assertWellFormedXml(text, entry.name);
  }
});

test('所有 XML 文件都通过合法性检查（含特殊字符的正文）', async () => {
  const { zip } = await build({ texts: ['第一段 & 第二段。\n\n「引号」<尖括号> "双引号"', '乙'] });
  let checked = 0;
  for (const entry of zip.entries) {
    if (!/\.(xhtml|opf|xml)$/.test(entry.name)) continue;
    assertWellFormedXml(entry.data.toString('utf8'), entry.name);
    checked += 1;
  }
  // T-11：EPUB3-only 之后包里 XML = container.xml + content.opf + nav.xhtml + cover.xhtml +
  // 两张章页（toc.ncx 已移除），所以下限是 6。
  assert.ok(checked >= 6, `XML 文件太少：${checked}`);
});

test('自检工具能发现没转义的 & 和没闭合的标签', async () => {
  assert.throws(() => assertWellFormedXml('<p>a & b</p>', 't'), /没有转义的 &/);
  assert.throws(() => assertWellFormedXml('<p><b>x</p></b>', 't'), /不匹配/);
  assert.throws(() => assertWellFormedXml('<p>x', 't'), /没有闭合/);
  assert.doesNotThrow(() => assertWellFormedXml('<p>a &amp; b <br/></p>', 't'));
});

// v0.9 C-3（安全审计 C6）：书可能来自别处（导入的文件夹里 书目.json 是别人的），
// 书名 / 卷名 / 章名可以是 `../`、反斜杠、盘符、控制字符。它们只该进正文，
// 一个字节都不该进 zip 条目名（否则解压时会写到包外面）。
test('敌意书名 / 卷名 / 章名只进正文，进不了 zip 条目名（zip-slip 回归）', async () => {
  const meta = {
    title: '../../逃逸:书名<>',
    id: 'b_evil',
    titleTemplate: '第{num}章：{name}',
    volumes: [{ id: 'v1', name: '..\\..\\邪卷' }],
    chapters: [
      { id: 'c1', file: '001.txt', name: '..\\..\\邪章' },
      { id: 'c2', file: '002.txt', name: '../../卷内章', volumeId: 'v1' }
    ]
  };
  const { buffer } = await epub.buildEpub({ meta, texts: ['正文一', '正文二'], modified: FIXED });
  const zip = readZip(buffer);
  for (const name of zip.names) {
    assert.equal(entryNameProblem(name), '', `条目名不合法：${name}`);
    assert.ok(!name.includes('..') && !name.includes('\\') && !name.includes(':'), `条目名里混进路径片段：${name}`);
    assert.ok(!name.includes('逃逸') && !name.includes('邪'), `作者输入混进条目名：${name}`);
  }
  // 条目名形状固定：只有这一点点部位
  assert.ok(
    zip.names.every((name) => /^(mimetype|META-INF\/container\.xml|OEBPS\/(content\.opf|nav\.xhtml|style\.css|cover\.xhtml|text\/(volume|chapter)-\d{4}\.xhtml))$/.test(name)),
    zip.names.join(', ')
  );
  const byName = new Map(zip.entries.map((entry) => [entry.name, entry]));
  const text = (name) => byName.get(name).data.toString('utf8');
  // 敌意内容照旧原样出现在正文里（只做 XML 转义，不改字）
  assert.ok(text('OEBPS/cover.xhtml').includes('<h1 class="cover-title">../../逃逸:书名&lt;&gt;</h1>'));
  assert.ok(text('OEBPS/text/volume-0001.xhtml').includes('..\\..\\邪卷'));
  assert.ok(text('OEBPS/text/chapter-0001.xhtml').includes('第1章：..\\..\\邪章'));
  // 默认文件名：路径分隔符 / 非法字符在 safeName 就清掉了，另存为对话框只在当前目录落文件
  assert.equal(epub.epubFileName(meta), '逃逸书名.epub');
  assert.equal(epub.epubFileName(meta, { mode: 'volume', volumeId: 'v1' }), '逃逸书名-邪卷.epub');
  for (const name of [epub.epubFileName(meta), epub.epubFileName(meta, { mode: 'volume', volumeId: 'v1' })]) {
    assert.ok(!/[\\/:*?"<>|]/.test(name), `默认文件名里还有非法字符：${name}`);
    assert.ok(!name.startsWith('.'), `默认文件名不该以点开头：${name}`);
  }
});

// A4U-02（待确认→确认）：没有 meta.id 的书导出简 / 繁两档时，title 会被 convertMeta 转换，
// dc:identifier 也跟着漂 —— 阅读器当成两本书重复导入。调用方传 identitySeed（转换前的身份）后稳定。
test('A4U-02：无 meta.id 时 identifier 不随简繁转换漂移（identitySeed 取转换前的身份）', async () => {
  const simplified = {
    title: '测试书',
    chapters: [{ id: 'c1', file: '001.txt', name: '第一章' }]
  };
  const traditional = {
    title: '測試書',
    chapters: [{ id: 'c1', file: '001.txt', name: '第一章' }]
  };
  const texts = ['第一章正文'];
  const zh = await epub.buildEpub({ meta: simplified, texts, identitySeed: '测试书', modified: FIXED });
  const tw = await epub.buildEpub({ meta: traditional, texts, identitySeed: '测试书', modified: FIXED });
  assert.equal(zh.identifier, tw.identifier, '同一本书的简 / 繁导出必须共用 identifier');
  assert.match(zh.identifier, /^urn:uuid:/);

  // 不传 identitySeed 时保留旧口径（按当前 title）—— 旧调用不受影响
  const legacyZh = await epub.buildEpub({ meta: simplified, texts, modified: FIXED });
  const legacyTw = await epub.buildEpub({ meta: traditional, texts, modified: FIXED });
  assert.notEqual(legacyZh.identifier, legacyTw.identifier, '旧调用仍按传入 title 生成（兼容）');

  // 范围种子仍参与：同身份、不同范围不能共用 identifier
  const volumeMeta = {
    id: 'b1',
    title: '测试书',
    volumes: [{ id: 'v1', name: '上卷' }],
    chapters: [{ id: 'c1', file: '001.txt', name: '一', volumeId: 'v1' }]
  };
  const volume = await epub.buildEpub({
    meta: volumeMeta,
    texts,
    range: { mode: 'volume', volumeId: 'v1' },
    identitySeed: 'b1',
    modified: FIXED
  });
  const full = await epub.buildEpub({ meta: volumeMeta, texts, identitySeed: 'b1', modified: FIXED });
  assert.notEqual(volume.identifier, full.identifier, '按卷导出不能和整本共用 identifier');
});
