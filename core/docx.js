// DOCX 导出：把「书目 + 各章正文」拼成一份 Word 能直接打开的书稿。
//
// 全部是纯函数：不读盘、不依赖 Electron；docx 本质就是一个 zip 包，用 core/zip.js
// 手拼 WordprocessingML（OOXML），不引入任何第三方运行时依赖。
//
// 结构（最小可用 OOXML 包）：
//   [Content_Types].xml            内容类型声明
//   _rels/.rels                    包关系：document / core / app
//   word/document.xml              正文（标题页 + 卷 + 章 + 段落）
//   word/styles.xml                样式（标题 / 卷 / 章 / 正文：段首缩进 2 字、行距 1.5）
//   word/_rels/document.xml.rels   document → styles
//   docProps/core.xml              标题 / 作者 / 修改时间
//   docProps/app.xml               应用程序信息
//
// 支持整本 / 按卷 / 按章节范围导出（v0.8 P0 N9）：范围解析复用
// core/exporter.resolveExportRange（和 TXT / EPUB 导出同一份纯逻辑），
// 只把选中的章节写进文档；章号 / 章名仍按全书顺序，卷标题只生成选中章所在的卷。
const chaptersLib = require('./chapters');
const exporter = require('./exporter');
const { buildZip, streamZip } = require('./zip');
// XML 字符清洗 / 转义 / 切段只有一份实现（和 EPUB 导出共用，见 core/xml.js）；
// 导出时间戳也在那里（经 core/exporter.normalizeExportInput 统一取，本文件不再直接引用）。
const { escapeXml, paragraphsFromText } = require('./xml');

const WORD_NAMESPACE = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const WORD_LANGUAGE = 'zh-CN';
const WORD_FONT = '宋体';
const WORD_HEADING_FONT = '黑体';
const WORD_BODY_SIZE = 24; // 半磅：24 = 12pt
const WORD_LINE_SPACING = 360; // 240 = 单倍行距，360 = 1.5 倍

// ---------- XML ----------
// 字符清洗 / 转义 / 切段在 core/xml.js（和 EPUB 导出共用同一份实现），这里只拼 WordprocessingML 标签。
// 审计修复 #53（R8）：删掉第三个死参数 extraProperties（全仓没有调用方传过，paragraph 只产样式 + 文本）。
function paragraph(style, text) {
  const properties = `<w:pPr><w:pStyle w:val="${escapeXml(style)}"/></w:pPr>`;
  return `  <w:p>${properties}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function pageBreakParagraph() {
  return '  <w:p><w:pPr><w:spacing w:after="0"/></w:pPr><w:r><w:br w:type="page"/></w:r></w:p>';
}

// ---------- OOXML 部件 ----------
function contentTypesDocument() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    `  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`,
    '  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
    '</Types>',
    ''
  ].join('\n');
}

function packageRelsDocument() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>',
    '  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>',
    '</Relationships>',
    ''
  ].join('\n');
}

function documentRelsDocument() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '</Relationships>',
    ''
  ].join('\n');
}

function stylesDocument() {
  const spacing = `<w:spacing w:after="0" w:line="${WORD_LINE_SPACING}" w:lineRule="auto"/>`;
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<w:styles xmlns:w="${WORD_NAMESPACE}">`,
    '  <w:docDefaults>',
    '    <w:rPrDefault>',
    '      <w:rPr>',
    '        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="' +
      WORD_FONT +
      '" w:cs="Times New Roman"/>',
    `        <w:sz w:val="${WORD_BODY_SIZE}"/><w:szCs w:val="${WORD_BODY_SIZE}"/>`,
    `        <w:lang w:val="en-US" w:eastAsia="${WORD_LANGUAGE}"/>`,
    '      </w:rPr>',
    '    </w:rPrDefault>',
    '    <w:pPrDefault>',
    `      <w:pPr>${spacing}</w:pPr>`,
    '    </w:pPrDefault>',
    '  </w:docDefaults>',
    '  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">',
    '    <w:name w:val="Normal"/><w:qFormat/>',
    '  </w:style>',
    '  <w:style w:type="paragraph" w:styleId="Title">',
    '    <w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Subtitle"/><w:qFormat/>',
    // A4U-01（待确认→确认）：pPr 子元素必须按 ECMA-376 CT_PPr 的 sequence（keepNext → spacing → ind → jc）
    // 排列，Word 对乱序容忍度低，严格校验的实现（POI / python-docx / 部分移动端）会报 schema 错。
    '    <w:pPr><w:spacing w:before="1440" w:after="240" w:line="' +
      WORD_LINE_SPACING +
      '" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>',
    `    <w:rPr><w:rFonts w:eastAsia="${WORD_HEADING_FONT}"/><w:b/><w:bCs/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr>`,
    '  </w:style>',
    '  <w:style w:type="paragraph" w:styleId="Subtitle">',
    '    <w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>',
    '    <w:pPr><w:spacing w:after="120"/><w:jc w:val="center"/></w:pPr>',
    `    <w:rPr><w:color w:val="595959"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>`,
    '  </w:style>',
    '  <w:style w:type="paragraph" w:styleId="Heading1">',
    '    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Heading2"/><w:qFormat/>',
    '    <w:pPr><w:keepNext/><w:spacing w:before="480" w:after="360"/><w:jc w:val="center"/></w:pPr>',
    `    <w:rPr><w:rFonts w:eastAsia="${WORD_HEADING_FONT}"/><w:b/><w:bCs/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>`,
    '  </w:style>',
    '  <w:style w:type="paragraph" w:styleId="Heading2">',
    '    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="BodyText"/><w:qFormat/>',
    '    <w:pPr><w:keepNext/><w:spacing w:before="360" w:after="240"/><w:jc w:val="center"/></w:pPr>',
    `    <w:rPr><w:rFonts w:eastAsia="${WORD_HEADING_FONT}"/><w:b/><w:bCs/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>`,
    '  </w:style>',
    '  <w:style w:type="paragraph" w:styleId="BodyText">',
    '    <w:name w:val="Body Text"/><w:basedOn w:val="Normal"/><w:qFormat/>',
    `    <w:pPr>${spacing}<w:ind w:firstLineChars="200" w:firstLine="480"/><w:jc w:val="both"/></w:pPr>`,
    '  </w:style>',
    '</w:styles>',
    ''
  ].join('\n');
}

function corePropertiesDocument({ title, author, modified }) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    `  <dc:title>${escapeXml(title)}</dc:title>`,
    `  <dc:creator>${escapeXml(author)}</dc:creator>`,
    `  <cp:lastModifiedBy>${escapeXml(author)}</cp:lastModifiedBy>`,
    `  <dcterms:created xsi:type="dcterms:W3CDTF">${escapeXml(modified)}</dcterms:created>`,
    `  <dcterms:modified xsi:type="dcterms:W3CDTF">${escapeXml(modified)}</dcterms:modified>`,
    '</cp:coreProperties>',
    ''
  ].join('\n');
}

function appPropertiesDocument() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">',
    '  <Application>章回</Application>',
    '  <DocSecurity>0</DocSecurity>',
    '  <ScaleCrop>false</ScaleCrop>',
    '  <AppVersion>1.0</AppVersion>',
    '</Properties>',
    ''
  ].join('\n');
}

// B1（审计 #17 / WP13）：document.xml 的行拼装只在这里定义。
// documentDocument 用 join('\n') 出整份字符串（buildDocx 原路径逐字节不变）；
// documentXmlChunks 按同一批行逐行 + '\n' 喂给流式 zip（拼接结果与 join 等价，
// 末尾那个空元素行等价于最后一行后的一个换行）。
function documentPrefixLines({ title, author, metaLine }) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<w:document xmlns:w="${WORD_NAMESPACE}">`,
    '  <w:body>',
    paragraph('Title', title),
    author ? paragraph('Subtitle', author) : '',
    metaLine ? paragraph('Subtitle', metaLine) : '',
    pageBreakParagraph()
  ].filter(Boolean);
}

const DOCUMENT_SUFFIX_LINES = [
  '    <w:sectPr>',
  '      <w:pgSz w:w="11906" w:h="16838"/>',
  '      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/>',
  '      <w:cols w:space="425"/>',
  '      <w:docGrid w:linePitch="312"/>',
  '    </w:sectPr>',
  '  </w:body>',
  '</w:document>'
];

function documentDocument({ title, author, metaLine, content }) {
  return [...documentPrefixLines({ title, author, metaLine }), ...content, ...DOCUMENT_SUFFIX_LINES, ''].join('\n');
}

// ---------- 书籍结构 ----------
// 审计修复 #24（R1）：chapterList / 入参归一 / 空书与空范围检查全部收进
// core/exporter.normalizeExportInput（和 EPUB 导出共用一份），本文件不再抄第二份。
function normalizeInput(input) {
  const { meta, chapters, texts, title, plan, stamp } = exporter.normalizeExportInput(input);
  const author = String(meta.author == null ? '' : meta.author).trim();
  // V115（WP-32 / 审计 V115）：这里原来读 input.language 并存进 bundle.lang，但 styles.xml 的
  // w:lang 是固定模板（WORD_LANGUAGE），返回值也没有任何消费者 —— 「传了但没写」的接口空洞。
  // 导出对话界面没有语言选项（简繁转换走 exporter/conversion，不是语言标记），所以删掉这个参数，
  // 而不是凭空调一个 w:lang。以后真要按书设置语言，先加导出入口与 XML 断言。
  // 范围解析 / 空范围检查在 core/exporter.normalizeExportInput（只读，不改 meta）。
  return { meta, chapters, texts, title, author, stamp, plan };
}

// B1（审计 #17 / WP13）：导出计划的元数据只有这一份；buildBundle 用整本 texts 同步拼
// document.xml，streamDocx 用 readText 逐章喂 collected chunks（XML 不整份物化）。
function planBundle(input) {
  const { meta, chapters, texts, title, author, stamp, plan } = normalizeInput(input);
  let volumeCount = 0;
  for (const group of exporter.groupByVolume(meta, plan.indexes)) {
    if (group.name) volumeCount += 1;
  }
  const metaBits = [];
  if (plan.mode !== 'all') metaBits.push(plan.label);
  metaBits.push(`共 ${plan.count} 章`);
  if (volumeCount > 0) metaBits.push(`${volumeCount} 卷`);
  const metaLine = metaBits.join(' · ');
  const displayAuthor = author ? `作者：${author}` : '';
  return {
    meta,
    chapters,
    texts,
    title,
    author,
    stamp,
    plan,
    volumeCount,
    metaLine,
    displayAuthor,
    chapterCount: plan.count
  };
}

function buildBundle(input) {
  const planInfo = planBundle(input);
  const { meta, chapters, texts, title, author, stamp, plan, volumeCount, metaLine, displayAuthor } = planInfo;
  const content = [];
  for (const group of exporter.groupByVolume(meta, plan.indexes)) {
    if (group.name) content.push(paragraph('Heading1', group.name));
    for (const index of group.indexes) {
      const chapter = chapters[index];
      const chapterTitle = chaptersLib.formatTitle(meta, index, chapter && chapter.name);
      content.push(paragraph('Heading2', chapterTitle));
      for (const text of paragraphsFromText(texts[index])) {
        content.push(paragraph('BodyText', text));
      }
    }
  }

  const files = [
    { name: '[Content_Types].xml', data: contentTypesDocument() },
    { name: '_rels/.rels', data: packageRelsDocument() },
    { name: 'word/document.xml', data: documentDocument({ title, author: displayAuthor, metaLine, content }) },
    { name: 'word/styles.xml', data: stylesDocument() },
    { name: 'word/_rels/document.xml.rels', data: documentRelsDocument() },
    {
      name: 'docProps/core.xml',
      data: corePropertiesDocument({ title, author: author || '章回', modified: stamp.iso })
    },
    { name: 'docProps/app.xml', data: appPropertiesDocument() }
  ];

  return {
    files,
    title,
    author,
    chapterCount: plan.count,
    volumeCount,
    modified: stamp.iso,
    date: stamp.date,
    rangeMode: plan.mode,
    rangeLabel: plan.label,
    metaLine
  };
}

// 只产出文件清单（单测用）；写盘请用 buildDocx()
function docxFiles(input) {
  return buildBundle(input).files;
}

// 产出可写盘的 DOCX 字节（异步：zip 压缩在线程池里跑，整本导出不卡主进程）。
// input = { meta, texts, range?, modified?, zipDate? }
//   meta / texts 和 TXT / EPUB 导出一致（texts 与 meta.chapters 顺序对齐）；
//   range 可选（见 core/exporter.resolveExportRange）：只导出选中的卷 / 章节范围；
//   modified 默认现在；传固定值（再配 zipDate）可让同样的内容导出成完全一样的字节（单测用）。
async function buildDocx(input) {
  const bundle = buildBundle(input);
  const zipDate = (input && input.zipDate) || bundle.date;
  const buffer = await buildZip(bundle.files, { date: zipDate });
  return {
    buffer,
    chapterCount: bundle.chapterCount,
    volumeCount: bundle.volumeCount,
    bytes: buffer.length,
    title: bundle.title,
    modified: bundle.modified,
    rangeMode: bundle.rangeMode,
    rangeLabel: bundle.rangeLabel
  };
}

// B1（审计 #17 / WP13）：document.xml 的流式版本 —— 逐行产出（每行带 '\n'），
// 与 documentDocument 的 join('\n') 逐字节等价；正文由 readText 逐章读，
// 不再先建整本 content 数组 / 整份 XML 字符串的多份拷贝。工厂可被调用两次（压缩兜底时）。
async function* documentXmlChunks({ title, author, metaLine, meta, chapters, texts, plan, readText }) {
  for (const line of documentPrefixLines({ title, author, metaLine })) yield `${line}\n`;
  for (const group of exporter.groupByVolume(meta, plan.indexes)) {
    if (group.name) yield `${paragraph('Heading1', group.name)}\n`;
    for (const index of group.indexes) {
      const chapter = chapters[index];
      const chapterTitle = chaptersLib.formatTitle(meta, index, chapter && chapter.name);
      yield `${paragraph('Heading2', chapterTitle)}\n`;
      const text = readText ? await readText(index, chapter) : texts[index];
      for (const para of paragraphsFromText(text)) yield `${paragraph('BodyText', para)}\n`;
    }
  }
  for (const line of DOCUMENT_SUFFIX_LINES) yield `${line}\n`;
}

// B1（审计 #17 / WP13）：流式 DOCX —— 静态部位照旧，word/document.xml 用分块生成器喂 zip。
// 产物与 buildDocx 逐字节一致（R4 对拍）；返回字段与 buildDocx 相同（没有 buffer）。
// 说明：document.xml 是单一 zip 条目，本地头需要压缩后长度，所以压缩块（通常只有原文的
// 1/10 量级）仍会按块收在内存里；换来的是「不建整本 content 数组、不物化整份 XML 字符串」。
async function streamDocx(input, write) {
  if (typeof write !== 'function') throw new TypeError('streamDocx 需要写入回调');
  const planInfo = planBundle(input);
  const { meta, chapters, texts, title, author, stamp, plan, volumeCount, metaLine, displayAuthor } = planInfo;
  const readText = input && typeof input.readText === 'function' ? input.readText : null;
  const fallbackTexts = Array.isArray(texts) ? texts : [];
  const files = [
    { name: '[Content_Types].xml', data: contentTypesDocument() },
    { name: '_rels/.rels', data: packageRelsDocument() },
    {
      name: 'word/document.xml',
      chunks: () =>
        documentXmlChunks({
          title,
          author: displayAuthor,
          metaLine,
          meta,
          chapters,
          texts: fallbackTexts,
          plan,
          readText
        })
    },
    { name: 'word/styles.xml', data: stylesDocument() },
    { name: 'word/_rels/document.xml.rels', data: documentRelsDocument() },
    {
      name: 'docProps/core.xml',
      data: corePropertiesDocument({ title, author: author || '章回', modified: stamp.iso })
    },
    { name: 'docProps/app.xml', data: appPropertiesDocument() }
  ];
  const zipDate = (input && input.zipDate) || stamp.date;
  const result = await streamZip(files, { date: zipDate }, write);
  return {
    chapterCount: planInfo.chapterCount,
    volumeCount,
    bytes: result.bytes,
    title,
    modified: stamp.iso,
    rangeMode: plan.mode,
    rangeLabel: plan.label
  };
}

// 导出对话框默认文件名：全书 = 书名.docx；按卷 / 按范围 = 书名-范围.docx
// （范围规则和 TXT / EPUB 导出完全一致，由 core/exporter.exportFileName 统一实现）
function docxFileName(meta, range) {
  return exporter.exportFileName(meta, range, 'docx');
}

module.exports = {
  WORD_FONT,
  WORD_LINE_SPACING,
  docxFiles,
  buildDocx,
  streamDocx,
  docxFileName
};
