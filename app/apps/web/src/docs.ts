/**
 * 文档处理的单一实现（P-02：一处定义，工具箱与知识库导入共用）。
 *
 * 这一个文件里没有第三方库：
 *   - .docx 与 .xlsx 本质就是 ZIP 包，浏览器原生有 `DecompressionStream("deflate-raw")`；
 *   - 包里的 XML 用原生的 `DOMParser` 解析，比正则可靠；
 *   - HTML 到 Markdown 用原生 `DOMParser("text/html")` 建树后遍历；
 *   - 图片合成 PDF 只要按 PDF 语法拼字节，不需要排版引擎。
 *
 * 这个文件之外仍然有一处非得用真解析器：PDF 的**文本提取**要解析内容流、字体编码与 ToUnicode
 * CMap，不在「零依赖」的范畴内——它单独放在 pdftext.ts，用 PDF.js（Mozilla 的权威实现），
 * 而不是在这里手写一个只对简单文件有效的半成品。
 */
import { decodeText } from "../../../packages/core/encoding.ts";

/** ZIP 中央目录里我们真正需要的那几列。 */
type ZipEntry = { name: string; method: number; compressed: number; uncompressed: number; offset: number };

/**
 * 读一个 ZIP 包里的所有文件。
 * 不支持 ZIP64 与加密条目：Office 文件正常不会用到（单个成员超过 4 GB 才会走 ZIP64），
 * 加密的 Office 文件本来就打不开，这里直接当作损坏报错，而不是给出半截内容。
 */
async function unzip(bytes: Uint8Array, maxInflatedBytes = 128 * 1024 * 1024): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // 中央目录的结束记录（EOCD）在文件末尾，后面最多跟 65535 字节的注释，所以从尾部往回找签名。
  let eocd = -1;
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65557); index--) {
    if (view.getUint32(index, true) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) throw new Error("这不是一个 ZIP 包（找不到中央目录）。.docx 与 .xlsx 本质是 ZIP，如果扩展名被改过，请确认文件本身是不是这个格式。");
  const count = view.getUint16(eocd + 10, true);
  if (count === 0xffff) throw new Error("这个压缩包使用 ZIP64，请换成普通 ZIP 格式后重试");
  let cursor = view.getUint32(eocd + 16, true);
  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) throw new Error("ZIP 中央目录不完整");
    const nameLength = view.getUint16(cursor + 28, true), extraLength = view.getUint16(cursor + 30, true), commentLength = view.getUint16(cursor + 32, true);
    entries.push({
      name: decodeText(bytes.subarray(cursor + 46, cursor + 46 + nameLength)),
      method: view.getUint16(cursor + 10, true),
      compressed: view.getUint32(cursor + 20, true),
      uncompressed: view.getUint32(cursor + 24, true),
      offset: view.getUint32(cursor + 42, true)
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  const files = new Map<string, Uint8Array>();
  let inflated = 0;
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    if (inflated + entry.uncompressed > maxInflatedBytes) throw new Error("技能包解压后占用过大，已停止以保护本机内存");
    // 本地头里的名字与扩展区长度未必等于中央目录里的，必须以本地头为准才能算对数据起点。
    const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
    const raw = bytes.subarray(start, start + entry.compressed);
    if (![0, 8].includes(entry.method)) throw new Error(`不支持的 ZIP 压缩方式：${entry.name}`);
    const data = entry.method === 0 ? raw : await inflateRaw(raw, maxInflatedBytes - inflated);
    if (data.length !== entry.uncompressed) throw new Error(`ZIP 条目大小与目录不一致：${entry.name}`);
    inflated += data.length;
    files.set(entry.name, data);
  }
  return files;
}

async function inflateRaw(raw: Uint8Array, limit = Infinity): Promise<Uint8Array> {
  const reader = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) { await reader.cancel(); throw new Error("技能包解压后占用过大，已停止以保护本机内存"); }
    chunks.push(value);
  }
  return concat(chunks);
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function concat(chunks: Uint8Array[]) {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

/** ZIP 的每条记录都要带 CRC-32；浏览器没有现成实现，表驱动算一遍就够。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();
function crc32(bytes: Uint8Array) {
  let value = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) value = CRC_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/**
 * 把若干文件打成一个 ZIP。浏览器原生有 deflate-raw 压缩流，所以打包同样不需要第三方库。
 * 压不小的条目（JPEG、PNG、已经压过的数据）按 stored 原样存：对已压缩数据再 deflate 只会更大，还白费 CPU。
 */
export async function zip(entries: { name: string; bytes: Uint8Array }[]) {
  if (!entries.length) throw new Error("没有要打包的文件");
  const encoder = new TextEncoder(), chunks: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const sum = crc32(entry.bytes);
    const deflated = await deflateRaw(entry.bytes);
    const stored = deflated.length >= entry.bytes.length;
    const body = stored ? entry.bytes : deflated, method = stored ? 0 : 8;
    const local = new Uint8Array(30 + name.length), localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true); localView.setUint16(4, 20, true); localView.setUint16(8, method, true);
    localView.setUint16(12, 0x21, true); localView.setUint32(14, sum, true);
    localView.setUint32(18, body.length, true); localView.setUint32(22, entry.bytes.length, true);
    localView.setUint16(26, name.length, true);
    local.set(name, 30);
    chunks.push(local, body);
    const head = new Uint8Array(46 + name.length), headView = new DataView(head.buffer);
    headView.setUint32(0, 0x02014b50, true); headView.setUint16(4, 20, true); headView.setUint16(6, 20, true);
    headView.setUint16(10, method, true); headView.setUint16(14, 0x21, true); headView.setUint32(16, sum, true);
    headView.setUint32(20, body.length, true); headView.setUint32(24, entry.bytes.length, true);
    headView.setUint16(28, name.length, true); headView.setUint32(42, offset, true);
    head.set(name, 46);
    central.push(head);
    offset += local.length + body.length;
  }
  const centralBytes = concat(central), end = new Uint8Array(22), endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true); endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralBytes.length, true); endView.setUint32(16, offset, true);
  return new Blob([...chunks, centralBytes, end] as BlobPart[], { type: "application/zip" });
}

const decode = decodeText;
const TEXT_ENTRY = /\.(?:md|txt|json|ya?ml|toml|js|mjs|cjs|ts|tsx|jsx|css|html?|py|sh|ps1|csv|xml|svg|ini)$/i;
/** 上传文本可能来自 Windows 旧程序，不能假定一定是 UTF-8。 */
export async function readTextFile(file: Blob): Promise<string> {
  return decodeText(new Uint8Array(await file.arrayBuffer()));
}
/**
 * 解开一份技能包（zip），把文本和二进制资源交给服务端。
 *
 * 压缩包在浏览器里解开，服务端会再次检查资源路径再写入数据目录。
 * 不在这里解析技能头部：技能长什么样是服务端的事，两处各写一份迟早会分叉。
 *
 * 只跳过压缩工具自动塞进来的 `__MACOSX/` 与 `.DS_Store`。
 */
export async function unpackSkillArchive(bytes: Uint8Array): Promise<{ entries: { path: string; text?: string; base64?: string }[]; skipped: string[] }> {
  const files = await unzip(bytes, 128_000_000);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries: { path: string; text?: string; base64?: string }[] = [];
  const skipped: string[] = [];
  for (const [path, raw] of files) {
    if (path.endsWith("/")) continue;
    if (path.startsWith("__MACOSX/") || /(^|\/)\.DS_Store$/.test(path)) { skipped.push(path); continue; }
    try {
      const text = decoder.decode(raw);
      if (!text.includes("\0")) { entries.push({ path, text }); continue; }
    } catch {
      if (TEXT_ENTRY.test(path) && !raw.includes(0)) {
        entries.push({ path, text: decodeText(raw) });
        continue;
      }
    }
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob([raw as BlobPart]));
    });
    entries.push({ path, base64 });
  }
  return { entries, skipped };
}
const parseXml = (text: string) => new DOMParser().parseFromString(text, "application/xml");
/** XML 解析失败时浏览器会塞一个 parsererror 元素，这里统一转成可读的错误。 */
function xmlOf(text: string, what: string) {
  const doc = parseXml(text);
  if (doc.getElementsByTagName("parsererror").length) throw new Error(`${what} 解析失败，文件可能已损坏。`);
  return doc;
}

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/**
 * 取一段段落里的可见文本。必须按文档顺序走一遍，因为 `<w:tab/>` 与 `<w:br/>` 都不是 `<w:t>`，
 * 直接拼所有 `<w:t>` 会把制表符和手动换行吃掉。
 */
function inlineOfWord(node: Element): string {
  let out = "";
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType !== 1) continue;
    const element = child as Element;
    const local = element.localName;
    if (local === "t") out += element.textContent || "";
    else if (local === "tab") out += "\t";
    else if (local === "br" || local === "cr") out += "\n";
    else if (local === "p") continue; // 文本框里嵌套的段落会自己单独成行，不在这里重复一次
    else out += inlineOfWord(element);
  }
  return out;
}

export type DocResult = { text: string; format: string; details: [string, string][] };

/**
 * .docx → Markdown 近似文本。
 * 标题靠 pStyle / outlineLvl 还原；列表一律输出成无序列表——有序还是无序存在 numbering.xml 里，
 * 要还原得连编号格式一起解析，收益远小于代价，所以宁可不猜。
 */
export async function docxToMarkdown(bytes: Uint8Array, fileName: string): Promise<DocResult> {
  const files = await unzip(bytes);
  const body = files.get("word/document.xml");
  if (!body) throw new Error(`${fileName}：包里没有 word/document.xml，可能不是 Word 文档，或文件已损坏。`);
  const xml = xmlOf(decode(body), "文档正文");
  const lines: string[] = [];
  let paragraphs = 0, headings = 0, lists = 0, tables = 0;
  for (const node of Array.from(xml.getElementsByTagNameNS(WORD, "p"))) {
    const text = inlineOfWord(node).replace(/[ \t]+$/gm, "");
    paragraphs++;
    if (!text.trim()) { lines.push(""); continue; }
    const style = node.getElementsByTagNameNS(WORD, "pStyle")[0]?.getAttributeNS(WORD, "val") || "";
    const outline = node.getElementsByTagNameNS(WORD, "outlineLvl")[0]?.getAttributeNS(WORD, "val");
    const matched = /^heading\s*([1-6])$/i.exec(style) || /^([1-6])$/.exec(style);
    const level = matched ? Number(matched[1]) : outline !== undefined && outline !== null && Number(outline) < 6 ? Number(outline) + 1 : 0;
    if (level) { lines.push("#".repeat(level) + " " + text.trim(), ""); headings++; continue; }
    if (/^title$/i.test(style)) { lines.push("# " + text.trim(), ""); headings++; continue; }
    if (node.getElementsByTagNameNS(WORD, "numPr").length) {
      // 续行要缩进，否则会被当成新的列表项。
      lines.push(text.trim().split("\n").map((line, index) => (index ? "  " : "- ") + line).join("\n"));
      lists++; continue;
    }
    lines.push(text.trimEnd());
  }
  tables = xml.getElementsByTagNameNS(WORD, "tbl").length;
  // 连着三个以上空行压成一个，Word 里为了分页塞的空段落没必要原样带出来。
  const markdown = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  const title = coreTitle(files) || (lines.find(line => line.startsWith("# ")) || "").slice(2).trim() || fileName.replace(/\.[^.]+$/, "");
  return {
    text: markdown, format: "markdown",
    details: [
      ["标题", title],
      ["段落", `${paragraphs} 段`],
      ["结构", `${headings} 个标题 · ${lists} 个列表项${tables ? ` · ${tables} 个表格（按段落展开成行，未还原成表格）` : ""}`],
      ["正文字符", String(markdown.length)]
    ]
  };
}

/**
 * Markdown → .docx（生成方向）。反过来（.docx → Markdown）在上面，两边共用同一套 ZIP 写出与样式口径。
 *
 * 生成的是 **ECMA-376 最小文档**：只有标题、正文、项目符号、引用、代码五种段落样式，
 * 没有主题、页眉页脚、图片、分页与真实表格。写出来的东西用本项目自己的解析器回读验证过结构，
 * 但**没有在真实 Word 里打开验证**——这一点在工具的说明里如实写明，不假装等于 Word 另存为。
 */
const escapeXml = (value: string) => value.replace(/[&<>]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]!));
type Block = { kind: "heading" | "bullet" | "quote" | "code" | "text"; level: number; text: string };

function markdownBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let code: string[] | null = null;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*```/.test(line)) {
      if (code) { blocks.push({ kind: "code", level: 0, text: code.join("\n") }); code = null; }
      else code = [];
      continue;
    }
    if (code) { code.push(line); continue; }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) { blocks.push({ kind: "heading", level: Math.min(heading[1].length, 4), text: heading[2].trim() }); continue; }
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (bullet) { blocks.push({ kind: "bullet", level: 0, text: bullet[1].trim() }); continue; }
    const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    // 有序列表也写成项目符号：真正的编号要带 numbering.xml 的编号格式与计数器，
    // 而读取方向本来就把有序一律还原成无序（猜编号格式比不猜更糟），两边保持同一个口径。
    if (ordered) { blocks.push({ kind: "bullet", level: 0, text: ordered[1].trim() }); continue; }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) { blocks.push({ kind: "quote", level: 0, text: quote[1].trim() }); continue; }
    if (!line.trim()) continue;
    // Markdown 里同一个段落的换行是软换行，拆成两个段落会把一段话变成两段。
    const last = blocks.at(-1);
    if (last && last.kind === "text") last.text += " " + line.trim();
    else blocks.push({ kind: "text", level: 0, text: line.trim() });
  }
  if (code?.length) blocks.push({ kind: "code", level: 0, text: code.join("\n") });
  return blocks;
}

/** 行内标记只支持粗体、斜体与行内代码：再多就要做完整的 Markdown 行内解析器了，收益不抵复杂度。 */
function runsOf(text: string): string {
  return text.split(/(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`)/g).filter(Boolean).map(part => {
    const body = escapeXml(part);
    if (/^\*\*[^*]+\*\*$/.test(part)) return `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${escapeXml(part.slice(2, -2))}</w:t></w:r>`;
    if (/^\*[^*\n]+\*$/.test(part)) return `<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">${escapeXml(part.slice(1, -1))}</w:t></w:r>`;
    if (/^`[^`]+`$/.test(part)) return `<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">${escapeXml(part.slice(1, -1))}</w:t></w:r>`;
    return `<w:r><w:t xml:space="preserve">${body}</w:t></w:r>`;
  }).join("");
}

function paragraphOf(block: Block): string {
  if (block.kind === "heading") return `<w:p><w:pPr><w:pStyle w:val="Heading${block.level}"/></w:pPr>${runsOf(block.text)}</w:p>`;
  if (block.kind === "bullet") return `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>${runsOf(block.text)}</w:p>`;
  if (block.kind === "quote") return `<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr>${runsOf(block.text)}</w:p>`;
  // 代码块按行拆成多个段落，每行都用等宽：合成一个段落再加 w:br 也能行，但那样回读时会粘成一段。
  if (block.kind === "code") return block.text.split("\n").map(line => `<w:p><w:pPr><w:pStyle w:val="Code"/></w:pPr>${runsOf(line)}</w:p>`).join("");
  return `<w:p>${runsOf(block.text)}</w:p>`;
}

const WORD_STYLES = [1, 2, 3, 4].map(level => `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${36 - level * 4}"/></w:rPr></w:style>`).join("");

function docxParts(body: string) {
  const xml = (text: string) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${text}`);
  const RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
  const WML = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  return [
    { name: "[Content_Types].xml", bytes: xml(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`) },
    { name: "_rels/.rels", bytes: xml(`<Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${WML}/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { name: "word/_rels/document.xml.rels", bytes: xml(`<Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="${WML}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${WML}/numbering" Target="numbering.xml"/></Relationships>`) },
    { name: "word/document.xml", bytes: xml(`<w:document xmlns:w="${WORD}"><w:body>${body}<w:sectPr/></w:body></w:document>`) },
    { name: "word/styles.xml", bytes: xml(`<w:styles xmlns:w="${WORD}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/><w:sz w:val="21"/></w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${WORD_STYLES}<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="420"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="420"/></w:pPr><w:rPr><w:i/><w:color w:val="595959"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="120" w:after="120"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="18"/></w:rPr></w:style></w:styles>`) },
    { name: "word/numbering.xml", bytes: xml(`<w:numbering xmlns:w="${WORD}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="420"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:hint="default"/></w:rPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`) }
  ];
}

export async function markdownToDocx(markdown: string, fileName: string) {
  const blocks = markdownBlocks(markdown);
  if (!blocks.length) throw new Error(`${fileName}：没有可写进文档的内容。`);
  const blob = await zip(docxParts(blocks.map(paragraphOf).join("")));
  const count = (kind: string) => blocks.filter(block => block.kind === kind).length;
  return {
    blob,
    details: [
      ["段落", `${blocks.length} 段`],
      ["结构", `${count("heading")} 个标题 · ${count("bullet")} 个列表项${count("quote") ? ` · ${count("quote")} 段引用` : ""}${count("code") ? ` · ${count("code")} 个代码块` : ""}`],
      ["版式", "ECMA-376 最小文档：标题 / 正文 / 项目符号 / 引用 / 代码五种样式"]
    ] as [string, string][]
  };
}

/** 文档属性里的标题（docProps/core.xml），没有就返回空串。 */
function coreTitle(files: Map<string, Uint8Array>): string {
  const core = files.get("docProps/core.xml");
  if (!core) return "";
  try {
    // 命名空间前缀由写文件的工具决定（dc:title、dcterms:title、干脆没有前缀），按 localName 找才不挑前缀。
    for (const node of Array.from(parseXml(decode(core)).getElementsByTagName("*"))) {
      if (node.localName === "title") return (node.textContent || "").trim();
    }
  } catch { /* 属性文件坏了不该让整篇正文都读不出来 */ }
  return "";
}

/** "BC12" → 1（0 起算的列号）。遇到数字就停，所以行号会被忽略。 */
function columnIndex(reference: string) {
  let index = 0;
  for (const char of reference) {
    const code = char.charCodeAt(0);
    if (code < 65 || code > 90) break;
    index = index * 26 + (code - 64);
  }
  return index - 1;
}

/** RFC 4180：含逗号、引号或换行时必须整体加引号，内部的引号翻倍。 */
export const quoteCsv = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

/**
 * .xlsx → 第一个工作表的 CSV。
 * 单元格只取缓存值 `<v>`：公式本身不算，因为重算不是这里该干的事。
 * 单元格引用会跳号（A1、C1），必须按引用补齐空列，否则整行会左移错位。
 */
export async function xlsxToCsv(bytes: Uint8Array, fileName: string): Promise<DocResult> {
  const files = await unzip(bytes);
  const book = files.get("xl/workbook.xml");
  if (!book) throw new Error(`${fileName}：包里没有 xl/workbook.xml，可能不是 Excel 工作簿，或文件已损坏。`);
  const sheets = xmlOf(decode(book), "工作簿索引").getElementsByTagNameNS("*", "sheet");
  if (!sheets.length) throw new Error(`${fileName}：工作簿里没有工作表。`);
  const name = sheets[0].getAttribute("name") || "Sheet1";
  const rid = sheets[0].getAttributeNS(REL, "id") || sheets[0].getAttribute("r:id") || "";
  let path = "";
  const rels = files.get("xl/_rels/workbook.xml.rels");
  if (rels && rid) {
    for (const node of Array.from(xmlOf(decode(rels), "工作簿关系表").getElementsByTagNameNS("*", "Relationship"))) {
      if (node.getAttribute("Id") !== rid) continue;
      const target = node.getAttribute("Target") || "";
      path = target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "");
    }
  }
  const sheetBytes = files.get(path) || files.get("xl/worksheets/sheet1.xml");
  if (!sheetBytes) throw new Error(`${fileName}：找不到第一个工作表的内容。`);

  const shared: string[] = [];
  const sst = files.get("xl/sharedStrings.xml");
  if (sst) {
    for (const item of Array.from(xmlOf(decode(sst), "共享字符串表").getElementsByTagNameNS("*", "si"))) {
      // 一个 <si> 可能由多个 <r><t> 片段拼成（富文本），要连起来而不是只取第一个。
      shared.push(Array.from(item.getElementsByTagNameNS("*", "t")).map(node => node.textContent || "").join(""));
    }
  }
  const rows: string[][] = [];
  let columns = 0;
  for (const row of Array.from(xmlOf(decode(sheetBytes), "工作表").getElementsByTagNameNS("*", "row"))) {
    const cells: string[] = [];
    for (const cell of Array.from(row.getElementsByTagNameNS("*", "c"))) {
      const type = cell.getAttribute("t") || "";
      const raw = cell.getElementsByTagNameNS("*", "v")[0]?.textContent || "";
      let value: string;
      if (type === "s") value = shared[Number(raw)] ?? "";
      else if (type === "inlineStr") value = Array.from(cell.getElementsByTagNameNS("*", "t")).map(node => node.textContent || "").join("");
      else if (type === "b") value = raw === "1" ? "TRUE" : "FALSE";
      else value = raw;
      const index = columnIndex(cell.getAttribute("r") || "");
      while (cells.length < index) cells.push("");
      cells[index] = value;
    }
    columns = Math.max(columns, cells.length);
    rows.push(cells);
  }
  // 尾部整行为空的丢掉：Excel 常在数据下面带一大片格式化过的空行，原样导出会多出几千行空行。
  while (rows.length && rows[rows.length - 1].every(cell => !cell)) rows.pop();
  const csv = rows.map(cells => Array.from({ length: columns }, (_, index) => quoteCsv(cells[index] || "")).join(",")).join("\r\n");
  return {
    // 这里不带 BOM：BOM 是给 Excel 看的显示约定，不是数据的一部分。写文件的那一步再加，
    // 知识库导入用的就是这份干净的文本——否则正文开头会多一个不可见的 U+FEFF 进索引。
    text: csv + "\r\n", format: "csv",
    details: [
      ["工作表", name],
      ["尺寸", `${rows.length} 行 × ${columns} 列`],
      ["首个单元格", rows[0]?.[0] || "—"],
      ["公式", "只取缓存值，不重算"]
    ]
  };
}

/** 解析 CSV（RFC 4180：双引号包裹、内部引号翻倍、引号内允许逗号与换行）。 */
export function parseCsv(source: string): string[][] {
  const text = source.replace(/^\ufeff/, "");
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char !== '"') { field += char; continue; }
      if (text[index + 1] === '"') { field += '"'; index++; } else quoted = false;
    }
    else if (char === '"') quoted = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\r") continue; // 交给 \n 统一处理，避免 CRLF 被算成两行
    else if (char === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else field += char;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter(cells => cells.some(cell => cell !== ""));
}

const escapeHtml = (value: string) => value.replace(/[&<>"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[char]!));

/** 行内 Markdown → HTML。先把行内代码抽成占位符，否则代码里的 * 和 _ 会被当成强调语法。 */
export function inlineMarkdown(value: string) {
  const codes: string[] = [];
  let text = value.replace(/`([^`]+)`/g, (_, code: string) => { codes.push(code); return `\u0000${codes.length - 1}\u0000`; });
  text = escapeHtml(text);
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img alt="$1" src="$2">');
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>");
  text = text.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>").replace(/(^|[^_])_([^_]+)_/g, "$1<em>$2</em>");
  text = text.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  return text.replace(/\u0000(\d+)\u0000/g, (_, index: string) => "<code>" + escapeHtml(codes[Number(index)]) + "</code>");
}

/** Markdown → HTML 的常用子集：标题、段落、列表（含缩进嵌套）、引用、围栏代码、分隔线、行内强调与链接。 */
export function markdownToHtml(source: string) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const html: string[] = [];
  const stack: ("ul" | "ol")[] = [];
  const closeTo = (depth: number) => { while (stack.length > depth) html.push(`</${stack.pop()}>`); };
  const opensBlock = (line: string) => /^(#{1,6}\s|\s*```|\s*([-*+]|\d+[.)])\s|>)/.test(line);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      for (index++; index < lines.length && !/^\s*```/.test(lines[index]); index++) body.push(lines[index]);
      closeTo(0);
      html.push("<pre><code>" + escapeHtml(body.join("\n")) + "</code></pre>");
      continue;
    }
    if (!line.trim()) { closeTo(0); continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { closeTo(0); html.push(`<h${heading[1].length}>${inlineMarkdown(heading[2].trim())}</h${heading[1].length}>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { closeTo(0); html.push("<hr>"); continue; }
    const item = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const depth = Math.floor(item[1].replace(/\t/g, "  ").length / 2) + 1;
      const kind: "ul" | "ol" = /^\d/.test(item[2]) ? "ol" : "ul";
      closeTo(depth);
      if (stack.length < depth) { stack.push(kind); html.push(`<${kind}>`); }
      else if (stack[depth - 1] !== kind) { html.push(`</${stack[depth - 1]}>`); stack[depth - 1] = kind; html.push(`<${kind}>`); }
      html.push(`<li>${inlineMarkdown(item[3].trim())}</li>`);
      continue;
    }
    if (/^>/.test(line)) {
      closeTo(0);
      const body: string[] = [line.replace(/^>\s?/, "")];
      while (index + 1 < lines.length && /^>/.test(lines[index + 1])) body.push(lines[++index].replace(/^>\s?/, ""));
      html.push("<blockquote>" + body.map(item => inlineMarkdown(item)).join("<br>") + "</blockquote>");
      continue;
    }
    closeTo(0);
    const body: string[] = [line.trim()];
    while (index + 1 < lines.length && lines[index + 1].trim() && !opensBlock(lines[index + 1])) body.push(lines[++index].trim());
    html.push(`<p>${inlineMarkdown(body.join(" "))}</p>`);
  }
  closeTo(0);
  return html.join("\n") + "\n";
}

/** HTML → Markdown。用原生 HTML 解析器建树再遍历，比正则删标签可靠得多。 */
export async function htmlToMarkdown(source: string, fileName: string): Promise<DocResult> {
  const doc = new DOMParser().parseFromString(source, "text/html");
  // 脚本与样式不是内容；head 里的 meta 也不该进正文。
  for (const node of Array.from(doc.querySelectorAll("script, style, noscript, head, template"))) node.remove();
  const markdown = walk(doc.body).replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  const headings = doc.body.querySelectorAll("h1, h2, h3, h4, h5, h6").length;
  const links = doc.body.querySelectorAll("a[href]").length;
  return {
    text: markdown, format: "markdown",
    details: [
      ["标题", (doc.querySelector("title")?.textContent || doc.body.querySelector("h1")?.textContent || fileName.replace(/\.[^.]+$/, "")).trim()],
      ["结构", `${headings} 个标题 · ${links} 个链接 · ${doc.body.querySelectorAll("img").length} 张图片`],
      ["正文字符", String(markdown.length)]
    ]
  };
}

const EMPHASIS: Record<string, (text: string) => string> = {
  STRONG: text => `**${text}**`, B: text => `**${text}**`,
  EM: text => `*${text}*`, I: text => `*${text}*`,
  DEL: text => `~~${text}~~`, S: text => `~~${text}~~`, CODE: text => "`" + text + "`"
};

/** 行内层：把一段没有块级子节点的内容压成一行 Markdown。 */
function inlineNode(node: Node): string {
  if (node.nodeType === 3) return (node.textContent || "").replace(/\s+/g, " ");
  if (node.nodeType !== 1) return "";
  const element = node as Element, tag = element.tagName;
  if (tag === "BR") return "\n";
  if (tag === "IMG") return `![${element.getAttribute("alt") || ""}](${element.getAttribute("src") || ""})`;
  const inner = Array.from(element.childNodes).map(inlineNode).join("");
  if (tag === "A") { const href = element.getAttribute("href") || ""; return href ? `[${inner.trim()}](${href})` : inner; }
  return EMPHASIS[tag] ? EMPHASIS[tag](inner.trim()) : inner;
}

/** 块级层：按标签决定要不要换行，再把行内的部分交给 inlineNode。 */
function walk(node: Node): string {
  if (node.nodeType === 3) return (node.textContent || "").trim();
  if (node.nodeType !== 1) return "";
  const element = node as Element, tag = element.tagName;
  const children = () => Array.from(element.childNodes).map(walk).filter(Boolean).join("\n\n");
  const heading = /^H([1-6])$/.exec(tag);
  if (heading) return "#".repeat(Number(heading[1])) + " " + inlineNode(element).trim();
  if (tag === "P") return inlineNode(element).trim();
  if (tag === "PRE") return "```\n" + (element.textContent || "").replace(/\n+$/, "") + "\n```";
  if (tag === "HR") return "---";
  if (tag === "BLOCKQUOTE") return children().split("\n").map(line => "> " + line).join("\n");
  if (tag === "UL" || tag === "OL") {
    return Array.from(element.children).filter(child => child.tagName === "LI").map((child, index) => {
      const marker = tag === "OL" ? `${index + 1}. ` : "- ";
      // 嵌套列表要单独递归；克隆一份删掉它们，剩下的才是这一项自己的文字。
      const nested = Array.from(child.children).filter(item => item.tagName === "UL" || item.tagName === "OL").map(item => walk(item)).filter(Boolean).join("\n");
      const clone = child.cloneNode(true) as Element;
      for (const item of Array.from(clone.querySelectorAll("ul, ol"))) item.remove();
      const head = marker + inlineNode(clone).trim().replace(/\n/g, "\n" + " ".repeat(marker.length));
      return nested ? head + "\n" + nested.split("\n").map(line => "  " + line).join("\n") : head;
    }).join("\n");
  }
  if (tag === "TABLE") {
    const rows = Array.from(element.querySelectorAll("tr")).map(row => Array.from(row.children).map(cell => inlineNode(cell).trim().replace(/\|/g, "\\|")));
    if (!rows.length) return "";
    const width = Math.max(...rows.map(row => row.length));
    const line = (cells: string[]) => "| " + Array.from({ length: width }, (_, index) => cells[index] || "").join(" | ") + " |";
    return [line(rows[0]), "| " + Array.from({ length: width }, () => "---").join(" | ") + " |", ...rows.slice(1).map(line)].join("\n");
  }
  return children();
}

/**
 * 把若干张 JPEG 合成一个 PDF，每张占一页。
 * 只支持 JPEG（PDF 原生支持 DCTDecode，可以直接把原始字节塞进去）；其他格式由调用方先转成 JPEG。
 */
export function imagesToPdf(images: { bytes: Uint8Array; width: number; height: number }[]) {
  if (!images.length) throw new Error("请先选择图片");
  const A4 = { width: 595.28, height: 841.89 }, margin = 24;
  const chunks: Uint8Array[] = [], offsets: number[] = [];
  const encoder = new TextEncoder();
  let length = 0;
  const push = (data: string | Uint8Array) => { const bytes = typeof data === "string" ? encoder.encode(data) : data; chunks.push(bytes); length += bytes.length; };
  const object = (id: number, body: string) => { offsets[id] = length; push(`${id} 0 obj\n${body}\nendobj\n`); };

  push("%PDF-1.4\n");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Kids [${images.map((_, index) => `${3 + index * 3} 0 R`).join(" ")}] /Count ${images.length} >>`);
  images.forEach((image, index) => {
    const page = 3 + index * 3, content = page + 1, stream = page + 2;
    // 等比缩放到 A4 可打印区域内并居中——按像素当点用会得到一张五十英寸的巨页。
    const scale = Math.min((A4.width - margin * 2) / image.width, (A4.height - margin * 2) / image.height);
    const width = image.width * scale, height = image.height * scale;
    object(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.width} ${A4.height}] /Resources << /XObject << /Im0 ${stream} 0 R >> >> /Contents ${content} 0 R >>`);
    const commands = `q\n${width.toFixed(2)} 0 0 ${height.toFixed(2)} ${((A4.width - width) / 2).toFixed(2)} ${((A4.height - height) / 2).toFixed(2)} cm\n/Im0 Do\nQ\n`;
    object(content, `<< /Length ${commands.length} >>\nstream\n${commands}endstream`);
    // 图片流是二进制，不能走 push(string)，要单独记偏移。
    offsets[stream] = length;
    push(`${stream} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.bytes.length} >>\nstream\n`);
    push(image.bytes);
    push("\nendstream\nendobj\n");
  });
  const start = length, size = images.length * 3 + 3;
  push(`xref\n0 ${size}\n0000000000 65535 f \n`);
  for (let id = 1; id < size; id++) push(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  push(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
  return new Blob(chunks as BlobPart[], { type: "application/pdf" });
}

const DRAWING = "http://schemas.openxmlformats.org/drawingml/2006/main";

/** 幻灯片按页号排序，不能按文件名字典序——字典序会把 slide10 排到 slide2 前面。 */
function slideOrder(names: string[]) {
  const numbered = names.map(name => ({ name, index: Number(/(\d+)\.xml$/.exec(name)?.[1] || 0) }));
  numbered.sort((a, b) => a.index - b.index);
  return numbered;
}

/**
 * .pptx → Markdown 近似文本。和 .docx 一样是 ZIP + XML，所以复用同一套解包。
 * 每页的文字段落输出成列表项——幻灯片里的段落绝大多数就是项目符号。
 */
export async function pptxToText(bytes: Uint8Array, fileName: string): Promise<DocResult> {
  const files = await unzip(bytes);
  const slides = slideOrder([...files.keys()].filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)));
  if (!slides.length) throw new Error(`${fileName}：包里没有 ppt/slides，可能不是 PowerPoint 演示文稿（.pptx），或文件已损坏。`);
  const lines: string[] = [];
  let paragraphs = 0, characters = 0;
  for (const { name, index } of slides) {
    lines.push(`## 第 ${index} 页`, "");
    for (const node of Array.from(xmlOf(decode(files.get(name)!), name).getElementsByTagNameNS(DRAWING, "p"))) {
      // 一个 <a:p> 里的文字可能被拆成多个 <a:t> 片段，要按顺序连起来。
      const text = Array.from(node.getElementsByTagNameNS(DRAWING, "t")).map(item => item.textContent || "").join("").trim();
      if (!text) continue;
      lines.push("- " + text);
      paragraphs++; characters += text.length;
    }
    lines.push("");
  }
  const notes = [...files.keys()].filter(name => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name)).length;
  // 只数图片：pptx 把内嵌音频与视频也放在 ppt/media 下，全算成「图片素材」会把数量报大。
  const media = [...files.keys()].filter(name => /^ppt\/media\//.test(name) && IMAGE_MEDIA.test(name)).length;
  const markdown = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  return {
    text: markdown, format: "markdown",
    details: [
      ["标题", coreTitle(files) || fileName.replace(/\.[^.]+$/, "")],
      ["幻灯片", `${slides.length} 页`],
      ["结构", `${paragraphs} 个文字段落${notes ? ` · ${notes} 页备注（未导出）` : ""}${media ? ` · ${media} 个图片素材（请用「PPT 图片提取」）` : ""}`],
      ["正文字符", String(characters)]
    ]
  };
}

/** ppt/media/ 下不只有图片：内嵌的音频与视频也住在这个目录里，只能按扩展名挑。 */
const IMAGE_MEDIA = /\.(png|jpe?g|gif|bmp|tiff?|webp|svg|emf|wmf|ico|avif|heic)$/i;

/**
 * .pptx 里的图片素材原样放在 ppt/media/ 下，取出来即可，不需要解码重编码。
 *
 * 只取图片类：同一目录里的音频与视频属于「其它资源」，工具的说明写的是导出图片素材，
 * 一起塞进 ZIP 就是生成结果和说明对不上。跳过几个一并返回，由调用方如实报出来，
 * 而不是安静地少给几个文件。
 */
export async function pptxMedia(bytes: Uint8Array, fileName: string) {
  const files = await unzip(bytes);
  const all = [...files.entries()].filter(([name]) => /^ppt\/media\/[^/]+$/.test(name)).sort(([a], [b]) => a.localeCompare(b));
  if (!all.length) throw new Error(`${fileName}：这个演示文稿里没有嵌入的图片素材。`);
  const media = all.filter(([name]) => IMAGE_MEDIA.test(name));
  if (!media.length) throw new Error(`${fileName}：ppt/media 下的 ${all.length} 个文件都是音频或视频，没有图片素材可导出。`);
  return { media, skipped: all.length - media.length };
}
