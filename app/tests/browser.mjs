import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRawSync, deflateSync, inflateRawSync } from "node:zlib";
import { PDFDocument, degrees } from "pdf-lib";
import QRCode from "qrcode";
import assert from "node:assert/strict";
import { APP_VERSION, MOBILE_APP_VERSION, createApplication, ROOT } from "../packages/core/server.ts";
import { listenSafe } from "./listen.ts";
/**
 * 现场编码一张真 PNG。浏览器本地工具读的是真图片，喂一个「看着像图片的字节串」测不出
 * createImageBitmap 是否真的解出了像素，也测不出配色提取到底读了什么。
 */
function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1); // 每行开头是过滤器字节，全 0 表示不滤波
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw[row + 1 + x * 3] = r; raw[row + 2 + x * 3] = g; raw[row + 3 + x * 3] = b;
    }
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0); head.write(type, 4, "ascii");
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8 位深、真彩色
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** 左半 #d94f3d、右半 #1f6feb：两个纯色块，配色提取的期望值因此是确定的。 */
const sampleImage = png(200, 120, x => x < 100 ? [217, 79, 61] : [31, 111, 235]);
/**
 * 现场打一个真 ZIP。.docx 与 .xlsx 本质就是 ZIP 包，喂一个「看着像 Office 的字节串」
 * 测不出解压流、中央目录偏移与 XML 命名空间这几处到底有没有接对。
 */
function zip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    // 允许直接塞二进制（PPTX 里的图片素材就是原样字节），字符串才走 utf8 编码。
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const deflated = deflateRawSync(raw), crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0x21, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18); local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, deflated);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6);
    head.writeUInt16LE(8, 10); head.writeUInt16LE(0x21, 14); head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(deflated.length, 20); head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(nameBytes.length, 28); head.writeUInt32LE(offset, 42);
    central.push(head, nameBytes);
    offset += local.length + nameBytes.length + deflated.length;
  }
  const localBytes = Buffer.concat(locals), centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(localBytes.length, 16);
  return Buffer.concat([localBytes, centralBytes, end]);
}
/** ZIP 的条目名在本地头里是明文存放的，所以直接在字节里找名字就能验证包内清单。 */
const zipHas = (buffer, name) => buffer.includes(Buffer.from(name, "utf8"));
/** 条目数从结尾的 EOCD 记录里读，比数本地头签名可靠——PNG 的压缩数据里可能正好撞上那四个字节。 */
const zipEntryCount = buffer => {
  const end = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(end), 0x06054b50, "ZIP 结尾应当有 EOCD 记录");
  return buffer.readUInt16LE(end + 10);
};
/**
 * 从 ZIP 里取回一个条目的原始字节。只核条目名只能证明「打包时写对了名字」，
 * 证明不了内容真的搬对了——「PPT 图片提取」的契约是原样取出、不重新编码，那就得比字节。
 */
function zipRead(buffer, name) {
  const target = Buffer.from(name, "utf8");
  let index = 0;
  while ((index = buffer.indexOf(Buffer.from("PK\x03\x04", "latin1"), index)) !== -1) {
    const method = buffer.readUInt16LE(index + 8);
    const size = buffer.readUInt32LE(index + 18);
    const nameLength = buffer.readUInt16LE(index + 26);
    const start = index + 30 + nameLength + buffer.readUInt16LE(index + 28);
    if (buffer.subarray(index + 30, index + 30 + nameLength).equals(target)) {
      const data = buffer.subarray(start, start + size);
      return method === 0 ? data : inflateRawSync(data);
    }
    index = start + size;
  }
  throw new Error(`ZIP 里没有 ${name}`);
}
const xmlHead = '<?xml version="1.0" encoding="UTF-8"?>';
/** 一份最小的 .docx：一级标题、含制表符的正文段、一个列表项、一个空段。 */
const sampleDocx = zip([
  ["[Content_Types].xml", xmlHead + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'],
  ["docProps/core.xml", xmlHead + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>2026 Q3 复盘</dc:title></cp:coreProperties>'],
  ["word/document.xml", xmlHead + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度复盘</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>本季度</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>增长 12%。</w:t></w:r></w:p>'
    + '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>复购率上升</w:t></w:r></w:p>'
    + '<w:p/>'
    + '<w:p><w:r><w:t>下季度重点：</w:t></w:r></w:p>'
    + '</w:body></w:document>']
]);
/**
 * 一份最小的 .xlsx：共享字符串、跳列的 C3（检验空列补齐）、
 * 以及一个含引号和逗号的值（检验 RFC 4180 的转义）。
 */
const sampleXlsx = zip([
  ["xl/workbook.xml", xmlHead + '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="销售明细" sheetId="1" r:id="rId1"/></sheets></workbook>'],
  ["xl/_rels/workbook.xml.rels", xmlHead + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
  ["xl/sharedStrings.xml", xmlHead + '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="5" uniqueCount="5"><si><t>城市</t></si><si><t>北京</t></si><si><t>上海</t></si><si><t>销量</t></si><si><t>含"引号",与逗号</t></si></sst>'],
  ["xl/worksheets/sheet1.xml", xmlHead + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>3</v></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>120</v></c></row>'
    + '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="C3" t="s"><v>4</v></c></row>'
    + '</sheetData></worksheet>']
]);
/**
 * 一份最小的 .pptx。故意把幻灯片编号写成 1、2、10——
 * 按文件名字典序排会把 slide10 排到 slide2 前面，所以这三分页的顺序就是那条排序逻辑的回归测试。
 */
const slide = text => xmlHead + '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>' + text + '</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>';
const samplePptx = zip([
  ["[Content_Types].xml", xmlHead + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'],
  ["ppt/slides/slide1.xml", slide("第一页文字")],
  ["ppt/slides/slide2.xml", slide("第二页文字")],
  ["ppt/slides/slide10.xml", slide("第十页文字")],
  // 素材故意用真 PNG 字节：图片提取要原样取出，喂文本测不出这条路径。
  ["ppt/media/image1.png", sampleImage],
  // 音频与视频也住在 ppt/media 下：工具说明写的是「只导图片类文件」，这条用来证明它真的过滤了。
  ["ppt/media/media1.mp3", Buffer.from("not-really-mp3-but-that-is-irrelevant")]
]);
// 本次运行独占一个父目录，跑完在 finally 里整体删掉：原先是直接在 .tmp 下留一个 browser-*，
// 谁也不清，跑一次攒一个。
const temp = join(ROOT, "tests/.tmp"); mkdirSync(temp, { recursive: true });
/**
 * 本次运行独占一个父目录。
 *
 * ★ 为什么这里**不删**它：这个环境里删除不可靠 —— 宿主对批量删除有保护（单次超过 50 个文件就拦），
 *   而这里一次要删五百多个。撞上之后它**不是抛错，是阻塞**：报告早就写完了、进程却卡在收尾里
 *   （实测挂过 8 分钟、CPU 归零）。**一个会挂住的验收比几百个临时文件糟得多**，
 *   所以这里只建不删，清理交给 `npm run clean:stale`。
 */
const runRoot = mkdtempSync(join(temp, "run-"));
/**
 * 用 pdf-lib 现造一份真 PDF 当输入，再用它核对产物。
 * 被测工具搬的是对象表与页面树，喂一个「看着像 PDF 的字节串」测不出这些结构有没有搬对。
 * 核对同样交给 pdf-lib：产物是 PDF 文件，而它是这个格式的外部事实标准，不是我自己的实现。
 * label 只能用 ASCII——pdf-lib 的内置 Helvetica 是 WinAnsi 编码，中文会在 drawText 时直接抛错。
 */
async function samplePdf(pages, label) {
  const doc = await PDFDocument.create();
  for (let index = 0; index < pages; index++) doc.addPage([300, 400]).drawText(`${label} #${index + 1}`, { x: 20, y: 360, size: 12 });
  return Buffer.from(await doc.save());
}
/** 工具箱里的工具总数：目录数量、行列号都从这里推，加工具只改这一处。 */
const TOOLBOX_TOOLS = 26;
const pdfPageCount = async buffer => (await PDFDocument.load(buffer)).getPageCount();
const pdfRotations = async buffer => (await PDFDocument.load(buffer)).getPages().map(page => page.getRotation().angle);
process.env.NEXCORE_PAIR_HOST = "mobile.test";
const app = createApplication({ dataDir: mkdtempSync(join(runRoot, "browser-")) });
await listenSafe(app.server);
/**
 * 浏览器验收只打本机的 mock 上游。
 *
 * 产品现在默认装了两家内置的免费端点（硅基流动 2 个对话；Agnes 2 个对话/看图 + 1 个出图），
 * Auto 会优先挑它们——那样这一套验收就会真的打到外网，既慢又不可复现。所以这里把**所有内置供应商**
 * 停用（卡片仍在，界面上照样能验「已停用」），同时删掉内置的免费 ASR：下面有一条用例要验
 * 「未配置时点麦克风会引导去配置」，最后由那条用例自己配一个指向 mock 的端点。
 */
for (const item of app.store.list("providers").filter(row => /^builtin-(siliconflow|agnes)-/.test(String(row.id)))) {
  app.store.put("providers", { ...item, enabled: false });
}
app.store.remove("asr", "asr");
const extraction = JSON.stringify([
  { topic: "浏览器提炼样本", layer: "L1", content: "自动提炼写入的浏览器验收样本条目", confidence: 0.9 },
  { topic: "凭据", layer: "L1", content: "api_key: " + ["sk", "browserreject123456"].join("-"), confidence: 0.9 }
]);
let audioUpload = null;
/** 让最终转写慢一点，才能在界面上观察到「正在转写…」这个中间态。 */
let slowAsr = false;
let delayNextReply = false;
/** 写文件触发的次数：写文件禁止覆盖，所以每次换个文件名，让第二、第三次能真的落盘。 */
let writeIndex = 0;
/** 这个场景里每次回复都慢一点，好在「运行中」观察到气泡内容（见下面工具调用那段）。 */
let slowAllReplies = false;
const mock = createServer(async (req, res) => {
  if (req.url.endsWith("/models")) { res.end(JSON.stringify({ data: [{ id: "browser-test" }] })); return; }
  // 音频转写：确认服务端把原始文件真的转发了出去，而不是只发个空壳请求。
  if (req.url.endsWith("/audio/transcriptions")) {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = Buffer.concat(parts);
    // 热词按 OpenAI 兼容的 prompt 字段发：从 multipart 原文里把它抠出来，确认真的随音频走了。
    audioUpload = { multipart: String(req.headers["content-type"] || "").startsWith("multipart/form-data"), bytes: body.length, prompt: /name="prompt"\r\n\r\n([^\r]*)/.exec(body.toString("utf8"))?.[1] ?? null };
    if (slowAsr) await new Promise(resolve => setTimeout(resolve, 800));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ text: "浏览器验收会议记录", language: "zh", duration: 42.5, segments: [
      { start: 0, end: 12.5, speaker: 1, text: "先确认这次的目标。" },
      { start: 12.5, end: 42.5, speaker: 2, text: "我来补充实现路径。" }
    ] }));
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  // 记忆提炼走同一条通道，用系统提示首句区分。
  if (JSON.parse(raw).messages.some(message => String(message.content).startsWith("你是记忆提炼器"))) {
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: extraction } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 60, completion_tokens: 40 } }) + '\n\n');
    res.end("data: [DONE]\n\n"); return;
  }
  if (delayNextReply) { delayNextReply = false; await new Promise(resolve => setTimeout(resolve, 1800)); }
  if (slowAllReplies) await new Promise(resolve => setTimeout(resolve, 1200));
  const chat = JSON.parse(raw);
  /**
   * 三个触发词只看**最后一条用户消息**。
   *
   * 原先按「历史里任何一条」判断，结果上一轮说过「列一下工作区」，这一轮说「写一个文件」时
   * 仍然命中列目录那条——触发词会一直生效，用例之间会互相污染（实测踩了两次）。
   * fresh 表示这一轮还没拿到过工具结果：拿到之后就该回正文，而不是再来一次调用。
   */
  const lastUser = [...(chat.messages || [])].reverse().find(message => message.role === "user");
  const said = String(lastUser?.content || "");
  const fresh = !chat.messages?.some(message => message.role === "tool");
  /**
   * 让模型调一个**要写工作区**的工具。放在「列目录」这条之前：历史里还留着上一句触发词，先判列目录就永远轮不到它（risk 2，必须人工审批）。触发词是「写一个验收文件」；
   * 同样是「历史里还没有工具结果」时给调用，拿到结果之后正常回文本。
   */
  /**
   * 按需下发（19.2，现在是默认）：模型手里只有加载器与分组索引。
   * 假上游照真实模型的走法来——手上没有那个工具就先加载它的分组，下一轮再真正调用。
   * toolRounds 数的是这一轮里已经回过几次工具结果：最多两次（加载 + 真调用），之后正常回文本。
   */
  const offered = (chat.tools || []).map(tool => String(tool?.function?.name || ""));
  const toolRounds = (chat.messages || []).filter(message => message.role === "tool").length;
  const planned = (name, args) => offered.includes(name)
    ? { name, arguments: args }
    : offered.includes("builtin_tool_load") ? { name: "builtin_tool_load", arguments: { group: "工作区文件" } } : { name, arguments: args };
  /**
   * 写文件只回一次。以前这里写的是 `toolRounds < 2`，因为第一轮要先回「加载工作区文件分组」、
   * 第二轮才真正写；路由预加载之后，代码类任务第一轮就已经拿到了 builtin_write_file，
   * 再按两次算会让同一轮连写两个文件、连着要两次审批（测试会卡在第二个弹窗上）。
   */
  const wantsWrite = said.includes("写一个验收文件") && toolRounds < 1;
  if (wantsWrite) {
    writeIndex += 1;
    const plan = planned("builtin_write_file", { path: "验收产物-" + writeIndex + ".txt", content: "浏览器验收产物 " + writeIndex, append: false });
    res.write('data: ' + JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: "call-write-" + writeIndex, function: { name: plan.name, arguments: JSON.stringify(plan.arguments) } }] }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 30, completion_tokens: 12 }
    }) + "\n\n");
    res.end("data: [DONE]\n\n");
    return;
  }
  /**
   * 让模型先调一个**只读**工具（不需要审批），用来验证「运行中的气泡会说清这一步在干什么」。
   * 触发条件是用户那句话里带「列一下工作区」，并且历史里还没有工具结果——第二次请求就正常回文本。
   */
  const wantsTool = said.includes("列一下工作区") && toolRounds < 2;
  if (wantsTool) {
    const plan = planned("builtin_list_files", { path: "." });
    res.write('data: ' + JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: "call-browse", function: { name: plan.name, arguments: JSON.stringify(plan.arguments) } }] }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 30, completion_tokens: 12 }
    }) + "\n\n");
    res.end("data: [DONE]\n\n");
    return;
  }
  /**
   * 长回复：把对话区撑到需要滚动，才测得到「自动下滑」到底有没有跟随。
   * 短对话在 1440×1000 里根本不出滚动条，那时「有没有停在底部」是永远成立的假通过。
   */
  /**
   * Markdown 样本：标题、表格、列表、行内代码、围栏代码块、两种写法的链接各来一份。
   * 用户报的是「表格和文字太乱了」「链接点不动」——这条样本就是用来证明气泡会把它排出来。
   */
  if (said.includes("表格测试")) {
    const sample = [
      "## 用量对比",
      "",
      "| 模型 | 输入单价 | 输出单价 | 说明 |",
      "| --- | ---: | ---: | --- |",
      "| agnes-3.0-flash | ¥0 | ¥0 | 免费，默认启用 |",
      "| deepseek-chat | ¥2.00 | ¥8.00 | 需自己填单价 |",
      "",
      "结论：**默认模型现价免费**，换供应商时要自己填单价，否则预算护栏会少算。",
      "",
      "- 第一条结论",
      "  - 嵌套的那条",
      "- 第二条结论",
      "",
      "行内代码长这样：`npm run check`，代码块长这样：",
      "",
      "```bash",
      "npm run check",
      "```",
      "",
      "> 单价填错，护栏就形同虚设。",
      "",
      "显式链接：[官方文档](https://example.com/docs)。句子里的裸网址：详见 https://example.com/pricing，后面还有字。",
      "",
      "不安全的协议不点也不执行：[点我](javascript:alert(1))。"
    ].join("\n");
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: sample } }] }) + "\n\n");
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 200 } }) + "\n\n");
    res.end("data: [DONE]\n\n");
    return;
  }
  /** 文件链接：把用户给的路径回成「行内代码」与「markdown 链接」两种写法，界面两种都要能点。 */
  if (said.includes("文件链接测试")) {
    const path = (/[A-Za-z]:\\[^\s，。]+/.exec(said) || [""])[0];
    const reply = `产出文件：\n\n- 行内写法：\`${path}\`\n- 链接写法：[打开这个文件](${path})\n`;
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: reply } }] }) + "\n\n");
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 40 } }) + "\n\n");
    res.end("data: [DONE]\n\n");
    return;
  }
  const wantsLong = said.includes("写一段很长的回答");
  if (wantsLong) {
    const long = Array.from({ length: 80 }, (_, index) => `第 ${index + 1} 行：这是验收用的长段落，用来把对话区撑到需要滚动。`).join("\n");
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: long } }] }) + "\n\n");
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 400 } }) + "\n\n");
    res.end("data: [DONE]\n\n");
    return;
  }
  /**
   * 一大段推理：用来验证「思考只占一行、原文可展开」。20 句 ≈ 400 字，压完必须短到一行以内，
   * 而展开后要能看到最后那句——两句断言一起才能证明「压缩了展示、没丢原文」。
   */
  if (said.includes("先想清楚再回答")) {
    const long = Array.from({ length: 20 }, (_, index) => `第 ${index + 1} 点：先把范围定清楚，再决定怎么做。`).join("");
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: long } }] }) + "\n\n");
    // 真实模型是「先想几秒、再出正文」；一口气写完的话运行几十毫秒就结束了，运行中的气泡根本来不及看见。
    await new Promise(resolve => setTimeout(resolve, 1500));
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: "浏览器端到端测试回复。" } }] }) + "\n\n");
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 60 } }) + "\n\n");
    res.end("data: [DONE]\n\n");
    return;
  }
  res.write('data: {"choices":[{"delta":{"content":"浏览器端到端测试回复。"}}]}\n\n');
  res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":10}}\n\n');
  res.end("data: [DONE]\n\n");
});
await listenSafe(mock);
let browser;
const checks = [], errors = [], consoleErrors = [];
/**
 * 浏览器会把「服务端返回 4xx」也记成一条控制台错误。故意触发的坏输入用例先在这里预登记数量，
 * 只有登记过的那几条才放行；其余任何控制台错误仍然让验收失败，门禁强度不变。
 */
let expectedBadRequests = 0;
/**
 * 收尾阶段任何一步都不该无限等。
 * 报告在 try 块最后就写完了，如果卡在收尾，外面看到的是「测试挂了 8 分钟」，
 * 而实际上所有断言早就通过了 —— 这种假故障会让人去查被测代码。
 * 所以每一步都给个上限，超时就打印是哪一步，然后继续往下走。
 */
async function bounded(label, work, ms = 5000) {
  let done = false;
  await Promise.race([Promise.resolve(work).then(() => { done = true; }, () => { done = true; }), new Promise(resolve => setTimeout(resolve, ms))]);
  if (!done) console.error(`[browser] 收尾：${label} 超过 ${ms}ms 未完成，不再等它`);
}
try {
  // 假麦克风：语音输入要走真实的 getUserMedia + MediaRecorder，只有给浏览器一个假音频设备才测得到。
  browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--host-resolver-rules=MAP mobile.test 127.0.0.1"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce", permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  /**
   * 记下页面自己创建的每个 Blob。文档工具产出的内容要逐字节核对，但 CSP 的 connect-src 只放行 'self'，
   * fetch 一个 blob: 链接会被挡掉——而产品本身从来不用 fetch 读自己的产物（预览走 img、下载走 a[download]），
   * 所以那是测试手法的问题，不该为了测试去放宽 CSP。这里直接抓住页面交出的 Blob 来读。
   */
  await page.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL);
    window.__blobs = [];
    URL.createObjectURL = blob => { window.__blobs.push(blob); return create(blob); };
  });
  page.on("pageerror", error => { errors.push(error.message); console.error("PAGE ERROR:", error.message); });
  page.on("console", message => {
    if (message.type() !== "error") return;
    if (expectedBadRequests > 0 && /status of 4\d\d/.test(message.text())) { expectedBadRequests--; return; }
    // Office/PDF 的原生转换 helper 未安装时，页面会按设计回退到浏览器解析；
    // 这个 502 是回退路径的预期探测失败，不算页面运行时错误。
    if (/status of 502/.test(message.text()) && message.location().url?.endsWith("/api/file-read/convert")) return;
    consoleErrors.push(message.text()); console.error("CONSOLE:", message.text(), message.location());
  });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#token=${app.launchToken}`);
  await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-web.png"), fullPage: true });
  checks.push("桌面首屏真实渲染、空态和截图");

  /**
   * 打开一个工具。工具箱是「目录 → 点进去只留这一个工具」的两段式，
   * 所以每次进新工具都要先从上一个里退出——这也顺带把退出按钮走了一遍。
   */
  /**
   * 走到侧边栏的某一页。
   *
   * 导航改版后，常用四项常驻、其余收在「更多」里。断言本身没变，
   * 只是不再假设所有条目都露在外面——找不到就先展开「更多」。
   */
  const navTo = async label => {
    const aliases = { 模型供应商: "接入模型", 技能商城: "技能市场" };
    const targets = {
      接入模型: "models", 智能体: "agents", 技能市场: "market", "MCP 服务": "mcp",
      能力目录: "capabilities", 知识库: "knowledge"
    };
    const wanted = aliases[label] || label;
    if (await page.locator(".modal-overlay").isVisible().catch(() => false)) await page.keyboard.press("Escape");
    const expected = targets[wanted];
    if (expected && await page.locator(".app").getAttribute("data-page") === expected) return;
    if (expected) {
      await page.locator('.sidebar [data-page-target="extensions"]').click();
      const card = page.locator(`.extension-card[data-page-target="${expected}"]`);
      if (await card.isVisible().catch(() => false)) {
        await card.click();
        await page.waitForFunction(target => document.querySelector(".app")?.getAttribute("data-page") === target, expected);
        return;
      }
    }
    const item = page.locator(".sidebar").getByRole("button", { name: wanted, exact: true });
    if (await item.first().isVisible().catch(() => false)) {
      await item.first().click();
      return;
    }
    await page.getByRole("button", { name: "搜索与命令" }).click();
    await page.locator(".command-search input").fill(wanted);
    await page.locator(".command-group button").filter({ hasText: wanted }).first().click();
  };
  const openTool = async title => {
    if (await page.locator(".tool-exit").count()) await page.locator(".tool-exit").click();
    await page.locator(".tool-card-deck .tool-card").filter({ hasText: title }).click();
    await page.locator(".tool-panel").waitFor({ timeout: 15000 });
  };
  /** 侧边栏只保留三个一级入口；“更多”这一行与 WorkBuddy 的信息架构不符，也不再造成横向滚动。 */
  {
    const rail = page.locator(".sidebar");
    const visibleItems = await rail.locator("nav .nav-item:visible").count();
    assert.equal(visibleItems, 3, `侧边栏常驻入口应当只有三个，实际 ${visibleItems} 个`);
    assert.ok(await rail.locator('[data-page-target="extensions"]').first().isVisible(), "扩展能力入口必须可见");
    assert.equal(await rail.locator(".nav-more").count(), 0, "侧栏不应再出现多余的“更多”行");
    assert.equal(await rail.locator("nav").evaluate(element => getComputedStyle(element).overflowX), "hidden", "侧栏导航不应出现横向滚动条");
    await page.getByRole("button", { name: "搜索与命令" }).click();
    for (const label of ["运行洞察", "运行轨迹", "API 管理"]) {
      assert.ok(await page.locator(".command-group button").filter({ hasText: label }).first().isVisible(), `命令面板里要有 ${label}`);
    }
    await page.keyboard.press("Escape");
    await navTo("扩展能力");
    assert.equal(await page.locator(".extension-card").count(), 6, "扩展中心要统一收纳六类能力");
    for (const target of ["models", "agents", "market", "mcp", "capabilities", "knowledge"]) {
      assert.ok(await page.locator(`.extension-card[data-page-target="${target}"]`).isVisible(), `扩展中心缺少 ${target}`);
    }
    await navTo("运行洞察");
    await page.getByRole("heading", { name: "运行洞察", exact: true }).waitFor({ timeout: 15000 });
    await navTo("对话工作台");
    checks.push("侧边栏只保留三层入口，移除多余“更多”行；低频页面由扩展中心和命令面板到达");
  }
  /** 顶部三个入口必须固定；只有项目树滚动。用真实溢出内容验证，不靠 CSS 名称猜。 */
  {
    await page.evaluate(async () => {
      const token = localStorage.getItem("nexcore-token") || "";
      for (let index = 0; index < 18; index++) {
        const response = await fetch("/api/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ title: `侧栏滚动验收 ${index + 1}` })
        });
        if (!response.ok) throw new Error(await response.text());
      }
    });
    await page.reload();
    await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor({ timeout: 15000 });
    const rail = page.locator(".sidebar");
    const nav = rail.locator("nav");
    const tree = rail.locator(".project-tree");
    await tree.waitFor();
    const before = await nav.boundingBox();
    const scroll = await tree.evaluate(element => {
      const previous = element.scrollTop;
      element.scrollTop = element.scrollHeight;
      return {
        previous,
        current: element.scrollTop,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        overflowY: getComputedStyle(element).overflowY
      };
    });
    await page.waitForTimeout(80);
    const after = await nav.boundingBox();
    assert.ok(scroll.scrollHeight > scroll.clientHeight, `项目树应产生独立滚动：${JSON.stringify(scroll)}`);
    assert.ok(scroll.current > scroll.previous, "项目树必须实际滚动");
    assert.equal(scroll.overflowY, "auto", "只有项目树承担纵向滚动");
    assert.ok(before && after && Math.abs(before.y - after.y) <= 1, "项目树滚动后顶部三个入口不能移动");
    checks.push("项目树独立滚动，顶部三个主入口固定");
  }
  await navTo("模型供应商");
  await page.locator(".page .page-header button.primary").first().click();
  await page.getByRole("button", { name: "自定义端点", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("供应商名称").fill("浏览器测试模型");
  await dialog.getByLabel("API 基地址", { exact: false }).fill(`http://127.0.0.1:${mock.address().port}/v1`);
  await dialog.getByLabel("模型标识", { exact: true }).fill("browser-test");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("heading", { name: "浏览器测试模型" }).waitFor();
  checks.push("通过 UI 保存模型供应商");
  /**
   * 免费模型预设：内置模型下线之后，这是「从零到能对话」的唯一入口。
   * 每张免费卡片都要带「去申请 Key」——只给地址不给申请入口，用户拿不到密钥。
   */
  {
    const freeCards = page.locator(".preset-card").filter({ hasText: "免费" });
    assert.ok(await freeCards.count() >= 4, "免费预设至少要覆盖四家");
    const applyLinks = await page.locator(".preset-link").evaluateAll(nodes => nodes.map(node => String(node.getAttribute("href") || "")));
    assert.ok(applyLinks.some(href => href.includes("aistudio.google.com")), "Gemini 要给申请入口");
    assert.ok(applyLinks.some(href => href.includes("console.groq.com")), "Groq 要给申请入口");
    checks.push("模型页：免费预设标出「免费」并带「去申请 Key」入口");
  }
  // 模型能力标签（文档 556、560 行）：决定这个模型出现在哪些下拉里。
  // 第二个供应商只声明「语音识别」——它能在语音端点里被导入，但不该出现在对话的模型下拉里。
  await page.locator(".page .page-header button.primary").first().click();
  await page.getByRole("button", { name: "自定义端点", exact: true }).click();
  await dialog.getByLabel("供应商名称").fill("语音测试模型");
  await dialog.getByLabel("API 基地址", { exact: false }).fill(`http://127.0.0.1:${mock.address().port}/v1`);
  await dialog.getByLabel("模型标识", { exact: true }).fill("asr-test");
  await dialog.getByRole("checkbox", { name: "语音识别" }).check();
  await dialog.getByRole("checkbox", { name: "对话" }).uncheck();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("heading", { name: "语音测试模型" }).waitFor();
  assert.match(await page.locator(".asset-card").filter({ hasText: "asr-test" }).innerText(), /语音识别/, "模型卡片要标出声明的能力");
  checks.push("模型能力标签：卡片标出能力，只声明语音识别的模型可保存");
  await page.locator('.sidebar [data-page-target="chat"]').click();
  // R-07：语音是按需组件，未配置端点时入口仍要在，点了引导去配置而不是消失。
  await page.getByRole("button", { name: "语音输入", exact: true }).click();
  await dialog.getByRole("heading", { name: "语音识别端点", exact: true }).waitFor();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  checks.push("语音入口在未配置时仍可见，点击引导到端点配置");
  // 能力标签真的被读：对话的模型下拉里没有只声明了语音识别的那个模型。
  const modelOptions = (await page.getByLabel("选择模型").locator("option").allInnerTexts()).join("|");
  assert.ok(modelOptions.includes("browser-test"), "声明了对话能力的模型要能选");
  assert.ok(!modelOptions.includes("asr-test"), "没有对话能力的模型不该出现在对话的模型下拉里");
  assert.ok(modelOptions.includes("免费模型Auto"), "免费模型只能通过统一入口选择");
  assert.ok(!modelOptions.includes("agnes-3.0-flash") && !modelOptions.includes("THUDM/"), "内置免费端点不能被用户逐个选择");
  {
    const access = page.getByLabel("选择权限模式");
    const options = (await access.locator("option").allInnerTexts()).join("|");
    assert.match(options, /部分权限 · 仅工作区/);
    assert.match(options, /完全权限 · 可改其他文件夹/);
    await access.selectOption("workspace");
    assert.equal(await access.inputValue(), "workspace");
    assert.ok(await page.locator(".access-row.workspace").isVisible(), "部分权限要用可见状态反馈当前边界");
    page.once("dialog", async prompt => { assert.match(prompt.message(), /允许修改工作区以外的文件夹/); await prompt.dismiss(); });
    await access.selectOption("full");
    assert.equal(await access.inputValue(), "workspace", "取消危险确认后不能悄悄切到完全权限");
    await access.selectOption("ask");
    checks.push("对话权限：逐项确认、部分权限、完全权限可切换，完全权限必须二次确认");
  }
  delayNextReply = true;
  await page.getByRole("textbox", { name: "任务输入" }).fill("端到端对话验收流程");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await page.locator(".message.assistant.live .thinking-dots").waitFor({ timeout: 10000 });
  assert.equal(await page.locator(".message.assistant.live .live-bubble").isVisible(), true, "首字到来前就应在聊天气泡内显示思考动画");
  assert.equal(await page.locator(".thinking-dots i").first().evaluate(element => getComputedStyle(element).animationName), "none", "减少动态效果时保留静态状态");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert.equal(await page.locator(".thinking-dots i").first().evaluate(element => getComputedStyle(element).animationName), "thinking-pulse", "正常模式下三个点应有动画");
  await page.screenshot({ path: join(ROOT, "outputs/think-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(ROOT, "outputs/think-mobile.png") });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(".timeline-text").filter({ hasText: "浏览器端到端测试回复。" }).waitFor({ timeout: 15000 });
  await page.locator(".message.assistant:not(.live) .message-meta").filter({ hasText: "已处理" }).last().waitFor();
  await page.locator(".thinking-dots").waitFor({ state: "detached" });
  assert.equal(await page.locator(".message.assistant:not(.live) .message-avatar").first().isVisible(), false, "Codex 式助手正文不显示头像");
  assert.equal(await page.locator(".message.assistant:not(.live) .timeline-text").last().evaluate(element => getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)", "助手正文直接铺在白底上，不再套气泡");
  const chatAreaBox = await page.locator(".message-area").boundingBox();
  const userBubbleBox = await page.locator(".message.user .message-text").last().boundingBox();
  assert.ok(chatAreaBox && userBubbleBox && userBubbleBox.x > chatAreaBox.x + chatAreaBox.width / 2, "用户消息应靠右显示");
  await page.screenshot({ path: join(ROOT, "outputs/codex-style-chat.png"), fullPage: true });
  checks.push("浏览器提交任务、首字前气泡思考动画、SSE 更新、完成后停止动画");
  /**
   * 对话气泡是一个小型 Markdown 渲染器（用户要的）：表格排成真表格，链接点得动。
   *
   * 钉住四件事：表格成型（不是一堆竖线）、列表与代码块成形、
   * **显式链接与句子里的裸网址都能点**（裸网址以前是死的）、
   * 以及不安全协议不许进 href——模型输出是不可信数据，这条是安全底线。
   */
  {
    await page.getByLabel("任务输入").fill("表格测试");
    await page.getByRole("button", { name: "发送任务", exact: true }).click();
    const bubble = page.locator(".message.assistant").last().locator(".conversation-timeline");
    await bubble.locator("table").waitFor({ timeout: 20000 });
    assert.equal(await bubble.locator("table th").count(), 4, "表头要有四列");
    assert.equal(await bubble.locator("table tbody tr").count(), 2, "两行数据");
    assert.match(await bubble.locator("table tbody tr").first().innerText(), /agnes-3\.0-flash/, "单元格内容要对上");
    assert.ok(!(await bubble.innerText()).includes("| --- |"), "分隔行不该原样显示");
    assert.equal(await bubble.locator("ul li").count(), 3, "两级列表要成条");
    assert.match(await bubble.locator(".md-code pre").innerText(), /npm run check/, "围栏代码块要成块");
    assert.ok(await bubble.locator(".md-code-head button").isVisible(), "代码块要给复制按钮");
    assert.equal(await bubble.locator("strong").first().innerText(), "默认模型现价免费", "粗体要生效");
    assert.equal(await bubble.locator("blockquote").count(), 1, "引用要成形");
    const links = await bubble.locator("a").evaluateAll(nodes => nodes.map(node => ({ href: node.getAttribute("href"), target: node.getAttribute("target") })));
    assert.ok(links.some(link => link.href === "https://example.com/docs"), "显式链接要能点");
    assert.ok(links.some(link => link.href === "https://example.com/pricing"), "句子里的裸网址也要能点");
    assert.ok(links.every(link => link.target === "_blank"), "站外链接一律新窗口打开，别把应用窗口导航走");
    assert.ok(links.every(link => !String(link.href).startsWith("javascript:")), "不安全协议不许进 href");
    // 不安全的链接不点也不执行：文字与地址都要原样摆出来，用户看得见它是什么。
    const unsafeText = await bubble.innerText();
    assert.ok(unsafeText.includes("点我") && unsafeText.includes("javascript:alert(1)"), "不安全的链接要当普通文本摆出来");
    checks.push("对话气泡按 Markdown 渲染：表格成型、列表与代码块成形、粗体生效；显式链接与裸网址都能点、不安全协议只当文本");
  }
  /**
   * 「免费模型Auto」：下拉里选它 → 服务端在已启用的 0/0 端点里挑一个 → 真的跑完一轮。
   * 再刷新一次，确认这个选择被记住了（不然每次开应用都得重选，等于没有默认）。
   */
  {
    await page.getByLabel("选择模型").selectOption("auto:free");
    await page.getByLabel("任务输入").fill("Auto 路由验收");
    await page.getByRole("button", { name: "发送任务", exact: true }).click();
    await page.locator(".timeline-text").filter({ hasText: "浏览器端到端测试回复。" }).last().waitFor({ timeout: 25000 });
    const autoRun = app.store.list("runs").filter(run => run.kind === "chat" && run.input === "Auto 路由验收").sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.ok(autoRun, "这一轮要落库");
    assert.notEqual(autoRun.providerId, "auto:free", "选完要落成具体端点，历史里不能写着一个叫 Auto 的模型");
    assert.equal(autoRun.model, "browser-test", "候选里只有这一个 0/0 端点，就该选中它");
    assert.ok(app.store.trace(autoRun.id).some(event => event.type === "route.auto"), "要留一条「这次 Auto 选了谁」的事件");
    await page.reload();
    await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor({ timeout: 15000 });
    assert.equal(await page.getByLabel("选择模型").inputValue(), "auto:free", "刷新之后要记住「免费模型Auto」这个选择");
    checks.push("对话：免费模型Auto 真的跑通一轮、落成具体端点、刷新后记住选择");
  }
  /**
   * 检视栏可以收起，也可以再打开（用户的原话：「这个检视栏做一个隐藏功能可以收回和打开」）。
   * 收起后只留一条竖边；刷新还要保持收起，否则每次重开都白收一次。
   */
  {
    const inspector = page.locator(".inspector");
    if (!(await inspector.isVisible())) {
      const rail = page.locator(".inspector-rail");
      if (await rail.count()) await rail.click();
      await inspector.waitFor({ timeout: 10000 });
    }
    await page.getByRole("button", { name: "收起检视栏", exact: true }).click();
    await page.locator(".inspector-rail").waitFor({ timeout: 10000 });
    assert.ok(!(await inspector.isVisible()), "收起后检视栏不该还占着位置");
    await page.reload();
    await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor({ timeout: 15000 });
    await page.locator(".inspector-rail").waitFor({ timeout: 10000 });
    assert.ok(!(await inspector.isVisible()), "刷新后要保持收起");
    await page.locator(".inspector-rail").click();
    await inspector.waitFor({ timeout: 10000 });
    assert.ok(await inspector.isVisible(), "点竖条要能重新打开");
    await page.setViewportSize({ width: 900, height: 900 });
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".inspector")).display === "none");
    assert.equal(await page.locator(".inspector-rail").isVisible(), false, "窄屏不应再保留占位的检视栏竖条");
    await page.setViewportSize({ width: 1440, height: 900 });
    if (!(await inspector.isVisible())) await page.locator(".inspector-rail").click();
    await inspector.waitFor({ timeout: 10000 });
    checks.push("检视栏可收起/展开，刷新后记住选择");
  }
  /**
   * 本地文件链接（用户要的「本地文件链接」）：回答里的路径点开就该看到内容。
   *
   * 这里用一个**真存在**的文件：先在当前工作区里写一份，再把它的完整路径交给 mock 回给界面，
   * 点开之后断言弹窗里是那份文件的内容——只有真读到内容才算这条链路通了。
   */
  {
    const latest = app.store.list("runs").filter(run => run.kind === "chat" && run.workspace).sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.ok(latest, "要能拿到带工作区的运行");
    const latestSession = app.store.require("sessions", latest.sessionId);
    await page.locator(".recent-row").filter({ hasText: String(latestSession.title) }).first().locator("button").first().click();
    await page.getByLabel("任务输入").waitFor();
    const workspace = String(latest.workspace);
    const target = join(workspace, "链接验收.md");
    writeFileSync(target, "# 链接验收\n\n这个文件是为了验证「回答里的本地文件路径点得开」。\n");
    await page.getByLabel("任务输入").fill(`文件链接测试 ${target}`);
    await page.getByRole("button", { name: "发送任务", exact: true }).click();
    const chips = page.locator(".message.assistant").last().locator(".md-file");
    await chips.first().waitFor({ timeout: 20000 });
    assert.equal(await chips.count(), 2, "行内代码与 markdown 链接两种写法都要能点");
    await chips.last().click();
    const preview = page.getByRole("dialog").filter({ hasText: "链接验收.md" });
    await preview.waitFor({ timeout: 15000 });
    await preview.locator(".file-preview").waitFor({ timeout: 15000 });
    assert.match(await preview.locator(".file-preview").innerText(), /验证「回答里的本地文件路径点得开」/, "预览里要是那份文件的内容");
    await preview.getByRole("button", { name: "关闭", exact: true }).click();
    await preview.waitFor({ state: "detached", timeout: 10000 });
    checks.push("本地文件链接：回答里的路径（行内代码与 markdown 链接两种写法）点开能在弹窗里读到文件内容");
  }
  /**
   * 对话上传文档：浏览器先转 Markdown → 随消息发送 → 消息里可点开看正文。
   * 这里用一份真的 .md 走完整链路；Word/Excel/PPT/PDF 的转换由工具箱同一套实现覆盖。
   */
  {
    const docInput = page.locator('.composer-wrap input[type=file][accept*=".docx"]');
    await docInput.setInputFiles({ name: "说明.md", mimeType: "text/markdown", buffer: Buffer.from("# 项目说明\n\n部署端口是 4310。") });
    const pendingChip = page.locator(".file-chips .file-chip").filter({ hasText: "说明.md" });
    await pendingChip.waitFor({ timeout: 15000 });
    await page.getByLabel("任务输入").fill("总结这份文件");
    await page.getByRole("button", { name: "发送任务", exact: true }).click();
    await page.locator(".timeline-text").filter({ hasText: "浏览器端到端测试回复。" }).last().waitFor({ timeout: 25000 });
    const sentChip = page.locator(".message-files .file-chip").filter({ hasText: "说明.md" }).last();
    await sentChip.waitFor({ timeout: 15000 });
    await sentChip.click();
    const preview = page.getByRole("dialog").filter({ hasText: "说明.md" });
    await preview.waitFor({ timeout: 15000 });
    assert.match(await preview.innerText(), /部署端口是 4310/, "点开要能看到本机转换出的正文");
    await preview.getByRole("button", { name: "关闭弹窗", exact: true }).click();
    checks.push("对话上传文档：本机转 Markdown、随消息发送、消息里可点开看正文");
  }
  /**
   * 图片这条路：粘贴 → 缩略图 → 发送 → **真的交给识图端点读一遍**。
   *
   * 用户的原话是「上传图片不去识别，答非所问」。粘一张截图直接 Ctrl+V 是最常见的「上传」手势，
   * 而这里以前什么都没有发生——输入框没有粘贴处理，图根本没进这一轮，模型自然答非所问。
   * 这条挡三件事：粘贴能收图、图确实随消息落库、识别确实发生（气泡里也要看得见）。
   */
  {
    const call = async (path, method, body) => page.evaluate(async ([path, method, body]) => {
      const response = await fetch("/api" + path, { method, headers: { Authorization: "Bearer " + (localStorage.getItem("nexcore-token") || ""), "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, data: await response.json().catch(() => null) };
    }, [path, method, body]);
    // 另起一个**专门读图**的端点并指定它：识别这条路要走通得有端点可指。
    // 不复用对话模型本身——按设计「识图端点就是当前对话模型」时不会重复读一遍，
    // 那种情况下这条验收就验不到识别了。
    const reader = (await call("/providers", "POST", { name: "浏览器识图模型", baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, model: "browser-vision", inputPrice: 0, outputPrice: 0, capabilities: ["vision"] })).data;
    await call("/settings", "PUT", { visionProvider: reader.id });
    await page.reload();
    await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor({ timeout: 15000 });

    // ① 粘贴一张真 PNG：缩略图要立刻出现（粘贴是 File 不是 FileList，走的另一条分支）。
    await page.getByLabel("任务输入").evaluate((node, base64) => {
      const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "粘贴的截图.png", { type: "image/png" }));
      node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    }, sampleImage.toString("base64"));
    const chip = page.locator(".attachment-chip");
    await chip.first().waitFor({ timeout: 10000 });
    assert.equal(await page.locator(".attachment-chip img").count(), 1, "粘贴的图要进附件区");
    assert.ok(String(await page.locator(".attachment-chip img").first().getAttribute("src")).startsWith("data:image/"), "预览就是真正会发出去的那张");
    checks.push("对话：粘贴图片直接进附件区（不用先点加图按钮）");

    // ② 发送：气泡里要看得见「图片交给谁识别」，运行记录里要有附件与识别结果。
    slowAllReplies = true;   // 每次回复都慢一点，这一行「运行中」的信息才读得到（跑完就随气泡消失）
    await page.getByLabel("任务输入").fill("这张图里是什么");
    await page.getByRole("button", { name: "发送任务", exact: true }).click();
    let visionText = "";
    const visionDeadline = Date.now() + 25000;
    while (Date.now() < visionDeadline && !visionText) {
      visionText = await page.locator(".live-detail.vision").first().innerText().catch(() => "");
      if (!visionText) await page.waitForTimeout(80);
    }
    assert.match(visionText, /张/, `运行中要写明识别了几张图、由谁识别的（现场：${JSON.stringify((() => { const run = app.store.list("runs").filter(item => item.kind === "chat").sort((a, b) => b.createdAt - a.createdAt)[0]; return { status: run?.status, error: run?.error, visionNote: String(run?.visionNote || "").slice(0, 120), provider: run?.model, attachments: run?.attachments?.length }; })())}）`);
    await page.locator(".timeline-text").filter({ hasText: "浏览器端到端测试回复。" }).last().waitFor({ timeout: 30000 });
    slowAllReplies = false;
    const latest = app.store.list("runs").filter(run => run.kind === "chat" && run.attachments?.length).sort((a, b) => b.createdAt - a.createdAt)[0];
    assert.ok(latest, "带图的那一轮要落库");
    assert.equal(latest.attachments.length, 1, "图要跟着这一轮进运行记录");
    assert.match(String(latest.visionNote || ""), /图片证据/, "OCR 与视觉模型证据要留在运行上（答非所问的根因就是这里没有东西）");
    await page.locator(".message-attachments img").last().waitFor({ timeout: 10000 });
    /**
     * 关键一步：图**真的解码出来了**才算显示。
     *
     * 只断言元素存在是不够的——这次的 bug 正是「元素在、图是坏的」：
     * 界面把附件记录的 JSON 当成图片塞给 <img>，元素照样在，画面上什么都没有。
     * 所以这里读 naturalWidth：解码成功才大于 0。
     */
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".message-attachments img")).some(image => image.naturalWidth > 0), null, { timeout: 15000 });
    // 点一下：要在**本窗口里**放大，而不是交给系统浏览器去开 blob 地址（那打不开）。
    await page.locator(".message-attachments .message-attachment").last().click();
    const viewer = page.getByRole("dialog", { name: "图片预览" });
    await viewer.waitFor({ timeout: 10000 });
    assert.ok(await viewer.locator("img").isVisible(), "预览里要有图");
    await viewer.getByRole("button", { name: "关闭预览" }).click();
    await viewer.waitFor({ state: "detached", timeout: 10000 });
    checks.push("对话：带图的一轮真的交给识图端点识别，结果进上下文与运行记录；发送后图在对话里正常显示（能解码，不是坏图）");
  }
  /**
   * 运行中的气泡要说清「这一步在干什么」：让模型先调一个只读工具（列目录，不需要审批），
   * 断言气泡里出现步序与工具明细——过去这些只在结束后的「执行过程」里折叠着，运行中什么都看不到。
   */
  await page.getByLabel("任务输入").fill("列一下工作区里的文件");
  slowAllReplies = true;   // 每一步都慢一点，好观察运行中的那一段
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  const liveStep = page.locator(".message.assistant .conversation-timeline .timeline-tool").last();
  await liveStep.waitFor({ timeout: 20000 });
  const liveStepText = await liveStep.innerText();
  assert.match(liveStepText, /已运行|运行失败/, "运行中要出现工具操作行");
  assert.match(liveStepText, /group=|path=/, "工具参数也要看得见");
  checks.push("运行中的气泡显示这一步在做什么：步序、工具与耗时");
  /**
   * 思考只占一行（用户的原话：「有很多没必要展示的思考，一大段直接压缩成一句话给用户看就行了」）。
   * 两条一起断言：压得够短，而且原文点开还在——只验短会漏掉「干脆把原文丢了」这种假通过。
   */
  await page.getByLabel("任务输入").fill("先想清楚再回答");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  const thinking = page.locator(".live-detail.thinking");
  await thinking.waitFor({ timeout: 20000 });
  const thinkingLine = await thinking.locator("span").first().innerText();
  assert.ok(thinkingLine.length <= 90, `思考要压成一行，实测 ${thinkingLine.length} 字：${thinkingLine}`);
  assert.match(await thinking.innerText(), /展开完整思考/, "要有展开入口");
  await thinking.locator("details.thinking-full summary").click();
  assert.match(await thinking.locator("details.thinking-full .thinking-full-body").innerText(), /第 20 点/, "展开后要看得到原文末尾，说明只是折叠不是删除");
  // 再收起来：折叠必须是真的不见，而不只是画了个箭头（给 details 子元素写 display 会把它露出来，这里当场抓过一次）。
  await thinking.locator("details.thinking-full summary").click();
  assert.ok(!(await page.locator("body").innerText()).includes("第 20 点：先把范围定清楚"), "收起来之后页面上不该还铺着整段思考");
  checks.push("思考压成一行、原文可展开");
  // 结束后翻执行过程：同一段思考在历史里也必须是压过的，否则用户回头一看还是那一大段。
  // 结束后：整段思考不该出现在页面上（默认收起、压成一行），但它仍然完好地存在运行记录里。
  assert.ok(!(await page.locator("body").innerText()).includes("第 20 点：先把范围定清楚"), "页面上不该铺开整段思考");
  await page.locator(".timeline-text").filter({ hasText: "浏览器端到端测试回复。" }).last().waitFor({ timeout: 20000 });
  await page.locator(".timeline-text").filter({ hasText: "浏览器端到端测试回复。" }).last().waitFor({ timeout: 20000 });
  slowAllReplies = false;
  /**
   * 任务开始后要能直接取消：不用等模型返回、不用切到检视栏。
   * 这里让回复慢 1.2 秒，确保取消按钮出现时这一轮还在跑。
   */
  {
    slowAllReplies = true;
    await page.getByLabel("任务输入").fill("这条任务要被取消");
    await page.getByRole("button", { name: "发送任务", exact: true }).click();
    const cancel = page.getByRole("button", { name: "取消当前任务", exact: true });
    await cancel.waitFor({ timeout: 10000 });
    await cancel.click();
    await page.locator(".notice.warn").filter({ hasText: "用户已终止" }).waitFor({ timeout: 15000 });
    slowAllReplies = false;
    checks.push("任务开始后可用按钮取消，不必等模型返回");
  }
  /**
   * 审批与白名单（用户明确要的）：写文件必然触发审批，卡片上要能选「本对话内自动批准」或「加入白名单」，
   * 选了白名单之后设置页要看得见、撤得掉，撤掉之后同一个工具必须重新问——不然白名单只是一次单向放行。
   */
  await page.getByLabel("任务输入").fill("帮我写一个验收文件");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  const approvalCard = page.locator(".approval-card");
  await approvalCard.waitFor({ timeout: 20000 });
  /**
   * 需要确认时**要弹窗**（用户的原话：「有需要审批的应该发弹窗，不然别人怎么知道」）。
   * 弹窗是通知、卡片是待办：关掉弹窗不等于放弃确认，卡片与排队的消息都还在。
   */
  const approvalDialog = page.getByRole("dialog").filter({ hasText: "有一步操作需要你确认" });
  await approvalDialog.waitFor({ timeout: 15000 });
  const dialogText = await approvalDialog.innerText();
  assert.match(dialogText, /审批绑定的是.*当时那份内容|不设过期时间/, "弹窗要说清审批绑的是什么、是否过期");
  await approvalDialog.getByRole("button", { name: "稍后处理", exact: true }).click();
  await approvalDialog.waitFor({ state: "detached", timeout: 10000 });
  assert.equal(await approvalCard.count(), 1, "关掉弹窗不等于放弃确认：卡片还在");
  await page.getByRole("button", { name: /需要你，\d+ 条待确认/ }).click();
  await page.locator(".approval-list button").filter({ hasText: "新建文件" }).first().click();
  await approvalDialog.getByRole("button", { name: "稍后处理", exact: true }).click();
  checks.push("需要审批时弹出确认窗口；关掉弹窗后卡片仍在（通知与待办分开）");
  const cardText = await approvalCard.innerText();
  assert.match(cardText, /本对话内自动批准/, "要能选「只在这次对话里放行」");
  assert.match(cardText, /加入白名单/, "要能把这条权限记下来");
  assert.match(cardText, /新建文件/, "审批卡片要说清这次要动什么工具");
  await approvalCard.getByRole("button", { name: "加入白名单", exact: true }).click();
  await page.locator(".toast").getByText(/加入白名单/).waitFor({ timeout: 15000 });
  await approvalCard.waitFor({ state: "detached", timeout: 20000 });
  checks.push("审批卡片：可只批这一次、本对话内放行，或加入白名单（并回一句说清后果）");
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  const ruleRow = page.locator(".rule-row").first();
  await ruleRow.waitFor({ timeout: 15000 });
  assert.match(await ruleRow.innerText(), /新建文件/);
  await ruleRow.getByRole("button", { name: "撤销", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll(".rule-row").length === 0, null, { timeout: 15000 });
  checks.push("自动批准白名单：设置页列得出来、撤销按钮就在同一行");
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.getByLabel("任务输入").fill("再帮我写一个验收文件");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await approvalCard.waitFor({ timeout: 20000 });
  // 这一次**直接在弹窗里批**：弹窗不只是通知，它本身就能把决定做掉。
  const secondDialog = page.getByRole("dialog").filter({ hasText: "有一步操作需要你确认" });
  await secondDialog.waitFor({ timeout: 15000 });
  await secondDialog.getByRole("button", { name: "批准此次操作", exact: true }).click();
  await page.locator(".approval-card").waitFor({ state: "detached", timeout: 20000 });
  const deliverableSection = page.locator(".message.assistant:not(.live)").last().locator(".task-deliverables");
  await deliverableSection.waitFor({ timeout: 20000 });
  const deliverableCard = deliverableSection.locator(".deliverable-card").filter({ hasText: "验收产物-2.txt" });
  await deliverableCard.waitFor();
  assert.match(await deliverableCard.innerText(), /\+1/, "产物卡片要显示新增行数");
  await deliverableCard.hover();
  await deliverableCard.getByRole("button", { name: "预览", exact: true }).click();
  const deliverablePreview = page.getByRole("dialog").filter({ hasText: "验收产物-2.txt" });
  await deliverablePreview.waitFor({ timeout: 15000 });
  assert.match(await deliverablePreview.innerText(), /浏览器验收产物 2/, "产物卡片点击后要能直接预览");
  await deliverablePreview.getByRole("button", { name: "关闭", exact: true }).click();
  checks.push("每次任务显示实际文件产物：路径、增删行数、点击预览，桌面端支持右键定位");
  checks.push("撤销白名单后同一个工具会重新要求确认（白名单不是单向门）；弹窗里直接批准即可放行");
  await page.locator('.sidebar [data-page-target="knowledge"]').click();
  await page.getByRole("button", { name: "粘贴文本", exact: true }).click();
  await dialog.getByLabel("文档标题", { exact: true }).fill("浏览器知识样本");
  await dialog.getByLabel("正文", { exact: true }).fill("知识检索测试：审批必须绑定具体内容，不能扩大权限。");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".knowledge-doc-list button").filter({ hasText: "浏览器知识样本" }).waitFor();
  assert.match(await page.locator(".knowledge-doc-list").innerText(), /浏览器知识样本/);
  checks.push("文本导入后进入知识档案列表，并可打开版本编辑");
  // 文档导入与工具箱的文档处理共用同一段实现：原文件不上传，抽出来的正文才进服务端索引。
  await page.locator('.knowledge-studio input[type=file][accept*=".docx"]').setInputFiles({ name: "复盘.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: sampleDocx });
  await page.locator(".knowledge-doc-list button").filter({ hasText: "复盘.docx" }).waitFor({ timeout: 20000 });
  assert.match(await page.locator(".knowledge-doc-list").innerText(), /复盘\.docx/);
  checks.push("知识库导入 .docx：浏览器抽出正文后进入知识档案");
  // PDF 同样先在浏览器里抽成文字再入库：原文件不上传，服务端仍然只处理文本。
  await page.locator('.knowledge-studio input[type=file][accept*=".docx"]').setInputFiles({ name: "手册.pdf", mimeType: "application/pdf", buffer: await samplePdf(1, "Manual") });
  await page.locator(".knowledge-doc-list button").filter({ hasText: "手册.pdf" }).waitFor({ timeout: 30000 });
  assert.match(await page.locator(".knowledge-doc-list").innerText(), /手册\.pdf/);
  checks.push("知识库导入 .pdf：PDF.js 抽出文字后进入知识档案");
  // 音频转写：配置端点 -> 上传音频 -> 渲染说话人与时间戳 -> 一键存入知识库。
  await page.getByRole("button", { name: "配置端点", exact: true }).click();
  await dialog.getByLabel("API 基地址", { exact: false }).fill(`http://127.0.0.1:${mock.address().port}/v1`);
  await dialog.getByLabel("模型标识", { exact: false }).fill("vibe-voice-asr");
  await dialog.getByLabel("领域热词", { exact: false }).fill("NexcoreWork，MCP，向量检索");
  // 语音端点可以直接导入声明了「语音识别」的模型，省得把地址与模型名再抄一遍。
  assert.deepEqual(await dialog.getByLabel("从已配置模型导入").locator("option").allInnerTexts(), ["选择一个已配置的语音模型…", "语音测试模型 · asr-test"]);
  await dialog.getByLabel("从已配置模型导入").selectOption({ label: "语音测试模型 · asr-test" });
  assert.equal(await dialog.getByLabel("模型标识", { exact: false }).inputValue(), "asr-test", "导入要填进模型名");
  await dialog.getByLabel("模型标识", { exact: false }).fill("vibe-voice-asr");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".asr-drop").waitFor({ timeout: 15000 });
  await page.locator('input[type=file][accept*="audio"]').setInputFiles({ name: "meeting.wav", mimeType: "audio/wav", buffer: Buffer.alloc(4096, 7) });
  await page.locator(".asr-panel .trial-result pre").waitFor({ timeout: 15000 });
  const transcript = await page.locator(".asr-panel .trial-result pre").innerText();
  assert.match(transcript, /\[说话人 1\] \[00:00 → 00:12\] 先确认这次的目标。/);
  assert.match(transcript, /\[说话人 2\] \[00:12 → 00:42\] 我来补充实现路径。/);
  assert.equal(audioUpload.multipart, true, "转写请求应以 multipart 转发");
  assert.ok(audioUpload.bytes > 4096, "音频应原样转发，而不是空壳请求");
  assert.equal(audioUpload.prompt, "NexcoreWork，MCP，向量检索", "热词要随音频一起发给端点");
  await page.getByRole("button", { name: "存入知识库", exact: true }).click();
  await page.locator(".knowledge-doc-list button").filter({ hasText: "音频转写 20" }).first().waitFor({ timeout: 15000 });
  checks.push("音频转写：配置 ASR 端点、上传音频、渲染说话人与时间戳并存入知识库");
  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-asr.png"), fullPage: true });
  // 语音输入：在对话输入框里录音，转写文本只落进输入框、不自动发送。
  await page.locator('.sidebar [data-page-target="chat"]').click();
  const beforeDictation = await page.locator(".message").count();
  await page.getByRole("button", { name: "语音输入", exact: true }).click();
  const recordingBar = page.locator(".dictation-bar.recording");
  await recordingBar.waitFor({ timeout: 15000 });
  assert.match(await recordingBar.innerText(), /正在录音/, "开录就要明确说正在录音");
  assert.ok(await recordingBar.locator(".voice-wave i").count() >= 12, "录音时要有实时波形");
  // 边录边出中间结果：录音期间每 12 秒把已录部分整段识别一次，先出一段可看的文字。
  // 占位文案（开始说话…）一开录就有，所以要等的是**文字真的被替换**，而不是等元素出现。
  await page.waitForFunction(() => (document.querySelector(".dictation-bar .dictation-text")?.textContent || "").includes("浏览器验收会议记录"), null, { timeout: 30000 });
  assert.match(await recordingBar.locator(".dictation-text").innerText(), /浏览器验收会议记录/, "中间结果要在停止之前就出现");
  // 让最终转写慢 800ms，专门观察「停止后 → 正在转写 → 填入输入框」这一段。
  slowAsr = true;
  await page.getByRole("button", { name: "停止并转写", exact: true }).click();
  const transcribingBar = page.locator(".dictation-bar.transcribing");
  await transcribingBar.waitFor({ timeout: 5000 });
  assert.match(await transcribingBar.innerText(), /正在转写/, "停止录音后要明确显示正在转写");
  slowAsr = false;
  // MediaRecorder 的 onstop 是异步回调，中间态在下一帧才撤掉。要断言的是「停止后不再显示」，
  // 而不是「点下去的同一帧就消失」——所以给一个上界等它消失，再断言。
  await transcribingBar.waitFor({ state: "detached", timeout: 10000 }).catch(() => { });
  assert.equal(await page.locator(".dictation-bar").count(), 0, "转写完成后状态条要收起来");
  await page.waitForFunction(() => document.querySelector('textarea[aria-label="任务输入"]')?.value.trim() === "浏览器验收会议记录", null, { timeout: 20000 });
  assert.equal(await page.locator(".message").count(), beforeDictation, "转写结果不能自己发出去，必须等用户确认");
  await page.getByLabel("任务输入").fill("");
  checks.push("语音输入：录音有波形与计时、停止后显示正在转写，结果只填入输入框");
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  const memoryMode = page.getByLabel("记忆读写模式", { exact: true });
  assert.deepEqual(await memoryMode.locator("option").allInnerTexts(), ["读写", "只读", "关闭"]);
  const readSaved = page.waitForResponse(response => response.url().endsWith("/api/settings") && response.request().method() === "PUT" && String(response.request().postData() || "").includes('"memoryMode":"read"'));
  await memoryMode.selectOption("read");
  await readSaved;
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  await page.waitForFunction(() => document.querySelector('select[aria-label="记忆读写模式"]')?.value === "read");
  assert.equal(await page.getByLabel("记忆读写模式", { exact: true }).inputValue(), "read", "记忆模式要持久化");
  const writeSaved = page.waitForResponse(response => response.url().endsWith("/api/settings") && response.request().method() === "PUT" && String(response.request().postData() || "").includes('"memoryMode":"write"'));
  await page.getByLabel("记忆读写模式", { exact: true }).selectOption("write");
  await writeSaved;
  checks.push("记忆支持读写/只读/关闭三态，切换后由服务端持久化");
  await navTo("长期记忆");
  // 空闲触发设置：在 UI 改值 → 离开焦点 → 切换到对话页 → 切回仍读到新值。
  // 与 19.2 的工具下发方式下拉同一套路：守住「UI 改的真的会写进服务端」这条契约。
  const idle = page.getByLabel("空闲触发", { exact: false });
  await idle.fill("60");
  await idle.blur();
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await navTo("长期记忆");
  assert.equal(await idle.inputValue(), "60", "空闲触发未持久化到服务端");
  await idle.fill("30");
  await idle.blur();
  checks.push("记忆空闲触发分钟数可设置并持久化");
  await page.getByRole("button", { name: "添加记忆", exact: true }).click();
  await dialog.getByLabel("主题", { exact: true }).fill("项目约定");
  await dialog.getByLabel("确认保存的内容", { exact: true }).fill("先完成最小闭环，再扩展能力。");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("heading", { name: "项目约定", exact: true }).waitFor();
  checks.push("显式记忆保存");
  await page.getByRole("button", { name: "立即提炼最近一次对话", exact: true }).click();
  await page.getByRole("heading", { name: "浏览器提炼样本", exact: true }).waitFor({ timeout: 15000 });
  // 手动提炼可能是第一次（写入 1 条），也可能「每 5 轮」的自动提炼已经跑过（这次没有新内容）。
  // 两种都正常，真正要守住的是：敏感条目被拒并记进提炼日志。
  await page.locator("table").last().getByText(/条被跳过/).first().waitFor({ timeout: 15000 });
  await page.getByText("自动提炼写入的浏览器验收样本条目", { exact: true }).waitFor();
  await page.getByRole("cell", { name: /L1 浏览器提炼样本/ }).waitFor();
  checks.push("自动记忆提炼：写入、拒绝敏感条目与提炼记录可见");
  // 淘汰历史区块：当前没有淘汰条目时显示 Empty 占位，避免「装了 UI 但永远看不到东西」式静默回归。
  await page.getByRole("heading", { name: "淘汰历史", exact: true }).waitFor();
  await page.getByText("还没有被淘汰的条目", { exact: true }).waitFor();
  checks.push("记忆淘汰历史区块可见，空时给出 Empty 占位");
  /**
   * 对话自动下滑：断言滚动位置本身，而不是某个元素在不在。
   * 判据是 scrollTop + clientHeight 贴近 scrollHeight ——「看得到最新一条」只靠元素可见性判断会假通过。
   */
  // 这一段要发消息，先回到对话页（上一个用例停在长期记忆页上）。
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.getByLabel("任务输入").fill("请写一段很长的回答");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await page.locator(".timeline-text").filter({ hasText: "第 80 行：这是验收用的长段落" }).waitFor({ timeout: 20000 });
  const distanceToBottom = () => page.evaluate(() => { const node = document.querySelector(".message-area"); return Math.round(node.scrollHeight - node.scrollTop - node.clientHeight); });
  assert.ok(await distanceToBottom() < 60, `新内容之后应当停在底部，实测距底部 ${await distanceToBottom()}px`);
  assert.ok(await page.evaluate(() => { const node = document.querySelector(".message-area"); return node.scrollHeight - node.clientHeight > 200; }), "这条用例的前提是内容真的能滚（否则测的是假通过）");
  await page.evaluate(() => { document.querySelector(".message-area").scrollTop = 0; });
  await page.locator(".to-bottom").waitFor({ timeout: 10000 });
  await page.locator(".to-bottom").click();
  assert.ok(await distanceToBottom() < 60, "点「回到最新」要真的回到底部");
  checks.push("对话自动下滑：新内容跟随到底部，手动上翻后不抢滚动条，可一键回到最新");

  await navTo("技能商城");
  const presentationSkill = page.locator(".asset-card").filter({ hasText: "演示编排" }).first();
  await presentationSkill.waitFor();
  assert.match(await presentationSkill.innerText(), /已安装|停用|启用/, "演示编排应随应用内置并直接可用");
  await page.getByRole("button", { name: "安装技能", exact: true }).first().click();
  await dialog.getByRole("button", { name: "确认安装", exact: true }).click();
  await page.getByRole("button", { name: "停用", exact: true }).first().waitFor();
  checks.push("内置技能权限确认与安装");
  // 本地上传技能包：现场打一个真 ZIP（含 SKILL.md 与一个资源文件），走完整的
  // 「浏览器解压 → 服务端预检 → 用户确认 → 安装」。资源包括文本和二进制。
  const skillZip = zip([
    ["SKILL.md", ["---", "name: 会议纪要", "description: 把零散记录整理成带决议与待办的纪要",
      "when_to_use: 用户贴出会议记录或要求整理纪要时", "version: 2.1.0", "author: 本地上传测试",
      "tools: [builtin_kb_search]", "permissions: [fs:read:workspace]", "---", "",
      "按「议题 / 结论 / 待办」三段输出，待办必须有负责人与期限。", ""].join("\n")],
    ["templates/agenda.md", "# 议题清单\n- 结论\n- 待办"],
    ["assets/sample.png", sampleImage]
  ]);
  await page.locator('input[type=file][accept*=".zip"]').setInputFiles({ name: "会议纪要.zip", mimeType: "application/zip", buffer: skillZip });
  await page.getByRole("heading", { name: "安装技能「会议纪要」？" }).waitFor();
  // 预检页要逐条列出声明的东西——文档 6.4 要求安装确认页把权限含义列清楚。
  const preview = dialog;
  assert.match(await preview.innerText(), /fs:read:workspace/, "预检页要列出声明的权限");
  assert.match(await preview.innerText(), /builtin_kb_search/, "预检页要列出声明的工具");
  assert.match(await preview.innerText(), /templates\/agenda\.md/, "预检页要列出包里的资源文件");
  assert.match(await preview.innerText(), /不会自动执行/, "要说清资源不会被自动执行");
  await preview.getByRole("button", { name: "确认安装", exact: true }).click();
  await page.getByRole("button", { name: "本地上传", exact: true }).click();
  const uploaded = page.locator(".asset-card").filter({ hasText: "会议纪要" }).first();
  await uploaded.waitFor();
  assert.match(await uploaded.innerText(), /本地上传/, "上传的技能要出现在列表里并标明来源");
  assert.match(await uploaded.innerText(), /何时使用：/, "列表要显示何时使用");
  // 资源按需读取：列表里只给路径与字节数，点开哪一个才取哪一个（一个包可能有上百份文档，
  // 全塞进列表响应里会让每次开技能页都搬一遍整包）。
  await uploaded.getByRole("button", { name: "agenda.md", exact: true }).click();
  await page.getByRole("heading", { name: "agenda.md", exact: true }).waitFor();
  assert.match(await dialog.innerText(), /议题清单/, "点开资源要能看到原文");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await uploaded.getByRole("button", { name: "sample.png", exact: true }).click();
  await page.getByRole("heading", { name: "sample.png", exact: true }).waitFor();
  assert.match(await dialog.innerText(), /二进制资源/, "图片资源应原样保留");
  const [skillDownload] = await Promise.all([
    page.waitForEvent("download"),
    dialog.getByRole("button", { name: "下载完整文件" }).click()
  ]);
  assert.deepEqual(readFileSync(await skillDownload.path()), sampleImage, "下载的图片字节须与技能包一致");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  checks.push("本地上传技能包：浏览器解压、预检页列出权限与资源、安装后出现在列表、资源可按需点开");
  await page.locator('.sidebar [data-page-target="chat"]').click();
  const composer = page.getByRole("textbox", { name: "任务输入" });
  await composer.fill("/");
  const skillList = page.getByRole("listbox", { name: "选择技能" });
  await skillList.waitFor();
  await page.screenshot({ path: join(ROOT, "outputs/skill-picker-desktop.png") });
  assert.ok(await skillList.getByRole("option").count() >= 2, "已启用的内置和上传技能都应出现在列表");
  await composer.fill("/会议");
  assert.equal(await skillList.getByRole("option").count(), 1, "输入名称应筛选技能");
  await composer.press("Enter");
  assert.equal(await composer.inputValue(), "/会议纪要 ", "Enter 应填入技能名而不是发送任务");
  assert.equal(await skillList.count(), 0, "选择后应关闭候选列表");
  await composer.fill("/会议");
  await composer.press("Escape");
  assert.equal(await skillList.count(), 0, "Escape 应关闭候选列表");
  await composer.fill("请帮我 /会议");
  await skillList.getByRole("option", { name: /会议纪要/ }).click();
  assert.equal(await composer.inputValue(), "请帮我 /会议纪要 ", "点击应在光标处插入技能名并保留已有内容");
  await composer.fill("/会议");
  await composer.press("Tab");
  assert.equal(await composer.inputValue(), "/会议纪要 ", "Tab 也应选择候选");
  await composer.fill("");
  await page.setViewportSize({ width: 390, height: 844 });
  await composer.fill("/");
  assert.equal(await skillList.evaluate(element => { const box = element.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && box.top >= 0; }), true, "窄屏候选列表不能超出视口");
  await page.screenshot({ path: join(ROOT, "outputs/skill-picker-mobile.png") });
  await composer.fill("");
  await page.setViewportSize({ width: 1440, height: 1000 });
  checks.push("对话输入 / 显示已启用技能：筛选、键盘与点击选择、Escape 关闭、窄屏可见");
  // 能力目录：统一注册表（元数据 + 健康度 + 按来源批量停用）。
  await navTo("能力目录");
  await page.getByRole("heading", { name: "能力目录", exact: true }).waitFor();
  const registry = page.locator("table").first();
  await registry.getByText("builtin.write_file", { exact: true }).waitFor();
  const writeRow = registry.locator("tr", { hasText: "builtin.write_file" });
  const writeText = await writeRow.innerText();
  assert.match(writeText, /需人工审批/);
  assert.match(writeText, /超时 5000 ms · 上限 15000/, "5.3 的 timeout 元数据要出现在目录里，且显示的是实际生效值");
  assert.match(writeText, /幂等/);
  assert.match(writeText, /返回：/, "19.4 的返回结构契约要出现在目录里");
  // 「没跑过就不编造健康度」这条改用改文件工具来验：写文件在审批用例里已经真跑过两次，
  // 它的健康度本来就该有数字——拿它当「没用过」的样本是用例过期，不是产品回归。
  assert.match(await registry.locator("tr", { hasText: "builtin.edit_file" }).innerText(), /未使用/, "没跑过的工具不编造健康度数字");
  assert.match(await registry.locator("tr", { hasText: "builtin.read_file" }).innerText(), /只读/);
  assert.equal(await page.locator(".source-grid .source-card").count(), 3, "三个来源各一张卡片");
  // 语音识别是可发现的按需组件（R-07），不是藏在某页角落的一句「未配置」。
  const asrCard = page.locator(".asr-card");
  await asrCard.getByText("已启用", { exact: true }).waitFor();
  assert.match(await asrCard.innerText(), /vibe-voice-asr/, "能力目录要能看到语音端点用的模型");
  await asrCard.getByRole("button", { name: "编辑端点", exact: true }).waitFor();
  await asrCard.getByRole("button", { name: "去知识库转写音频文件", exact: true }).waitFor();
  await page.getByText("尚未探测到 MCP 工具", { exact: true }).waitFor();
  await page.locator(".asset-card").filter({ hasText: "已启用" }).first().waitFor();
  checks.push("能力目录：统一注册表带来源、作用域、超时与返回契约");
  // 按来源批量停用：来源卡片与每一行的状态同时翻转，而且可逆。
  const builtinCard = page.locator(".source-grid .source-card").filter({ hasText: "内置工具" });
  await builtinCard.getByRole("button", { name: "停用此来源", exact: true }).click();
  await builtinCard.getByRole("button", { name: "启用此来源", exact: true }).waitFor();
    // 注册表里每一条内置工具都要标停用：含按需加载器、图像生成与技能资源读取——
    // 它们同样是注册表里的条目，也照样得受「内置来源」那道全局开关管。
    assert.equal(await registry.locator("tr", { hasText: "已停用" }).count(), await registry.locator("tbody tr").count(), "停用来源后每个内置工具都应标为已停用");
  await builtinCard.getByRole("button", { name: "启用此来源", exact: true }).click();
  await builtinCard.getByRole("button", { name: "停用此来源", exact: true }).waitFor();
  assert.equal(await registry.locator("tr", { hasText: "已停用" }).count(), 0, "重新启用后状态要还原");
  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-capabilities.png"), fullPage: true });
  checks.push("能力目录：按来源批量停用并即时可逆");
  // 手机控制：默认关闭，开启后才生成一次性配对码；二维码、入口地址与设备撤销同屏。
  await page.locator('.sidebar [data-page-target="mobile"]').click();
  await page.getByRole("heading", { name: "手机控制", exact: true }).waitFor();
  const mobileSwitch = page.getByRole("switch", { name: "允许局域网手机控制" });
  assert.equal(await mobileSwitch.getAttribute("aria-checked"), "false", "局域网控制默认关闭");
  await mobileSwitch.click();
  await page.getByText("局域网已开启", { exact: true }).waitFor();
  await page.getByRole("button", { name: "生成下载二维码", exact: true }).click();
  await page.locator(".mobile-install-preview img").waitFor();
  assert.equal(await page.locator(".mobile-install-preview a").getAttribute("href"), `https://yan-stone-computer.github.io/nexcorework-site/downloads/NexcoreWork-Mobile-${MOBILE_APP_VERSION}-debug.apk`);
  const installPage = await page.context().newPage();
  await installPage.goto(`http://127.0.0.1:${app.server.address().port}/install.html`);
  await installPage.getByRole("heading", { name: "把工作台装到手机主屏幕" }).waitFor();
  assert.match(await installPage.locator(".steps").innerText(), /添加到主屏幕/);
  const pwaIcons = await installPage.evaluate(async () => {
    const declared = (await (await fetch("/manifest.webmanifest")).json()).icons;
    return Promise.all(declared.map(async icon => {
      const bitmap = await createImageBitmap(await (await fetch(icon.src)).blob());
      return `${bitmap.width}x${bitmap.height}:${icon.purpose || "any"}`;
    }));
  });
  assert.deepEqual(pwaIcons, ["192x192:any", "512x512:any", "512x512:maskable"], "PWA 图标的声明尺寸必须与实际 PNG 一致");
  await installPage.setViewportSize({ width: 390, height: 844 });
  assert.equal(await installPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "扫码安装页在 390px 出现横向溢出");
  await installPage.screenshot({ path: join(ROOT, "outputs/nexcorework-mobile-install.png"), fullPage: true });
  await installPage.close();
  await page.getByRole("button", { name: "生成手机配对码", exact: true }).click();
  await page.locator(".mobile-pair-card img").waitFor();
  await page.locator(".mobile-install-preview").waitFor({ state: "detached" });
  assert.match(await page.locator(".mobile-pair-card code").innerText(), /^\d{6}$/);
  await page.getByRole("button", { name: "复制配对信息", exact: true }).click();
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).startsWith("NEXCORE-PAIR:1:"));
  const pairPayload = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(pairPayload?.startsWith("NEXCORE-PAIR:1:"), "二维码必须是安装包专用配对载荷");
  const decodedPair = JSON.parse(
    Buffer.from(pairPayload.slice("NEXCORE-PAIR:1:".length), "base64url").toString("utf8")
  );
  assert.match(decodedPair.base, /mobile\.test:\d+/, "安装包载荷里应保留可读的局域网入口");
  const authHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${app.sessionToken}` };
  const insideProject = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/projects`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ title: "当前电脑项目" })
  })).json();
  const outsideWorkspace = mkdtempSync(join(runRoot, "outside-project-"));
  const outsideProject = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/projects`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ title: "其他电脑项目", workspace: outsideWorkspace })
  })).json();
  assert.equal(insideProject.ok, true);
  assert.equal(outsideProject.ok, true);
  const scannerUrl = new URL(decodedPair.base);
  scannerUrl.hostname = "localhost";
  scannerUrl.pathname = "/";
  scannerUrl.search = "?scan=1";
  scannerUrl.hash = "";
  const mobilePage = await page.context().newPage();
  await mobilePage.goto(scannerUrl.toString());
  await mobilePage.getByRole("heading", { name: "扫描电脑连接码" }).waitFor();
  const pairQr = await QRCode.toBuffer(pairPayload, { type: "png", width: 420, margin: 2, errorCorrectionLevel: "M" });
  await mobilePage.locator(".scanner-card input[type=file]").last().setInputFiles({ name: "pair.png", mimeType: "image/png", buffer: pairQr });
  await mobilePage.locator(".mobile-client .mobile-topbar").waitFor({ timeout: 20000 });
  await mobilePage.getByRole("heading", { name: "要电脑做什么？" }).waitFor();
  assert.equal(await mobilePage.evaluate(() => window.isSecureContext), true, "手机安装包使用本地安全上下文，扫描后应直接重连电脑");
  assert.equal(await mobilePage.evaluate(async () => (await fetch("/manifest.webmanifest")).ok), true);
  assert.equal(await mobilePage.evaluate(async () => (await fetch("/sw.js")).headers.get("content-type")?.includes("javascript")), true);
  await mobilePage.setViewportSize({ width: 390, height: 844 });
  assert.equal(await mobilePage.locator(".sidebar").evaluate(element => getComputedStyle(element).visibility), "hidden", "手机首屏不应常驻桌面侧边栏");
  assert.equal(await mobilePage.locator(".workspace-row").isVisible(), false, "手机端不展示桌面的工作区选择器");
  assert.equal(await mobilePage.locator(".access-row").isVisible(), false, "手机端不展示桌面的权限选择器");
  const mobileComposer = mobilePage.locator(".composer");
  const mobileComposerBox = await mobileComposer.boundingBox();
  const mobileInputBox = await mobilePage.getByLabel("任务输入").boundingBox();
  const mobileActions = mobilePage.getByRole("toolbar", { name: "手机输入选项" });
  await mobileActions.waitFor();
  assert.ok(mobileComposerBox && mobileComposerBox.height >= 168, `手机输入框应更大，实测 ${mobileComposerBox?.height || 0}px`);
  assert.ok(mobileInputBox && mobileInputBox.height >= 104, `手机文本输入区应至少 104px，实测 ${mobileInputBox?.height || 0}px`);
  assert.equal(await mobileActions.getByRole("button").count(), 6, "常用按钮移到输入框上方，保留电脑、知识库、图片、文件、语音和助手设置");
  assert.ok(await mobileActions.evaluate(element => getComputedStyle(element).display) !== "none", "手机输入选项不能继续挤在文本框底部");
  await mobilePage.getByRole("button", { name: /本机设置：智能体、模型和权限/ }).click();
  const mobileSettings = mobilePage.getByRole("dialog");
  await mobileSettings.getByRole("heading", { name: "本机助手设置", exact: true }).waitFor();
  assert.deepEqual(await mobileSettings.getByLabel("手机权限", { exact: true }).locator("option").allInnerTexts(), [
    "部分权限 · 当前子工作区", "完全权限 · 电脑总工作区"
  ]);
  await mobileSettings.getByRole("button", { name: "复制", exact: true }).waitFor();
  await mobileSettings.getByRole("button", { name: "粘贴", exact: true }).waitFor();
  mobilePage.once("dialog", prompt => prompt.accept());
  await mobileSettings.getByLabel("手机权限", { exact: true }).selectOption("root");
  await mobileSettings.getByRole("button", { name: "完成", exact: true }).click();
  assert.match(await mobilePage.getByRole("button", { name: /本机设置：智能体、模型和权限/ }).innerText(), /完全权限/);
  await mobilePage.getByRole("button", { name: "打开对话菜单" }).click();
  await mobilePage.screenshot({ path: join(ROOT, "outputs/nexcorework-mobile-menu.png"), fullPage: true });
  await mobilePage.getByText("电脑上的对话", { exact: true }).waitFor();
  await mobilePage.getByRole("button", { name: /新建任务/ }).waitFor();
  assert.equal(await mobilePage.locator(".mobile-drawer .project-group", { hasText: "当前电脑项目" }).count(), 1, "手机端应显示当前电脑根目录下的项目");
  assert.equal(await mobilePage.locator(".mobile-drawer .project-group", { hasText: "其他电脑项目" }).count(), 0, "手机端不能混入当前电脑工作区之外的项目");
  await mobilePage.getByRole("button", { name: "关闭对话菜单", exact: true }).click();
  await mobilePage.waitForFunction(() => getComputedStyle(document.querySelector(".sidebar")).visibility === "hidden");
  await mobilePage.screenshot({ path: join(ROOT, "outputs/nexcorework-mobile-simple.png"), fullPage: true });
  await mobilePage.getByLabel("任务输入").fill("qzx4711mobile");
  await mobilePage.getByRole("button", { name: "发送任务" }).click();
  await mobilePage.locator(".message.user").getByText("qzx4711mobile", { exact: true }).waitFor({ timeout: 20000 });
  const mobileUserActions = mobilePage.locator(".message.user .message-actions");
  await mobileUserActions.getByRole("button", { name: "复制", exact: true }).waitFor();
  await mobileUserActions.getByRole("button", { name: "修改", exact: true }).waitFor();
  const mobileAssistantActions = mobilePage.locator(".message.assistant:not(.live) .message-actions").last();
  await mobileAssistantActions.getByRole("button", { name: "重新生成", exact: true }).waitFor({ timeout: 20000 });
  await mobilePage.screenshot({ path: join(ROOT, "outputs/nexcorework-mobile-task.png"), fullPage: true });
  await mobilePage.screenshot({ path: join(ROOT, "outputs/nexcorework-mobile-secure.png"), fullPage: true });
  assert.equal(await mobilePage.evaluate(() => localStorage.getItem("nexcore-mobile-device")), "1");
  await mobilePage.close();
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.locator(".mobile-device-row").waitFor();
  assert.match(await page.locator(".mobile-device-row").innerText(), /NexCode Phone/);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "手机配对页在 390px 出现横向溢出");
  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-mobile-pair.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole("switch", { name: "允许局域网手机控制" }).click();
  await page.getByText("局域网已关闭", { exact: true }).waitFor();
  checks.push("手机控制：扫码连接、本机设置可选智能体/模型/部分或完全权限，消息支持复制/修改/重新生成");
  // 工具箱：与智能体共用同一份实现的纯计算工具，界面里直接可用，不需要模型也不需要审批。
  await navTo("工具箱");
  await page.getByRole("heading", { name: "工具箱", exact: true }).waitFor();
  await page.locator(".tool-card-deck .tool-card").first().waitFor({ timeout: 15000 });
  assert.equal(await page.locator(".tool-card-deck .tool-card").count(), TOOLBOX_TOOLS, "工具箱应列出 8 个服务端工具、5 个图像工具、8 个文档工具、4 个 PDF 工具与 1 个本机环境工具");
  for (const width of [1920, 1440, 1280, 1024, 900, 768, 390]) {
    await page.setViewportSize({ width, height: width <= 768 ? 844 : 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `工具箱目录在 ${width}px 出现横向溢出`);
    assert.equal(await page.locator(".tool-card-deck .tool-card").first().isVisible(), true, `工具箱目录在 ${width}px 内容不可见`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator(".tool-card-deck").evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length), 1, "窄屏工具卡片应收成单列");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-toolbox-grid.png"), fullPage: true });
  assert.equal(await page.locator(".tool-panel").count(), 0, "还没点进去之前只显示目录");
  // 点进一个工具：整个目录收起来，只留它自己的功能，退出按钮在这一块的左上角。
  await openTool("文本统计");
  assert.equal(await page.locator(".tool-card-deck").count(), 0, "聚焦后目录应完全收起");
  const focusBox = await page.locator(".tool-focus").boundingBox(), exitBox = await page.locator(".tool-exit").boundingBox();
  assert.ok(exitBox.x - focusBox.x < 40 && exitBox.y - focusBox.y < 40, "退出按钮要落在这一块的左上角");
  // 聚焦视图在窄屏也要能收得住：坐标那一行最长，最容易把宽度撑出去。
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "工具箱聚焦视图在 390px 出现横向溢出");
  assert.equal(await page.locator(".tool-exit").isVisible(), true, "窄屏下退出按钮不能跑出可视区");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator(".tool-exit").click();
  assert.equal(await page.locator(".tool-card-deck .tool-card").count(), TOOLBOX_TOOLS, "退出后要回到完整目录");
  assert.equal(await page.locator(".tool-panel").count(), 0, "退出后工具面板也要收起");
  checks.push("工具箱：卡片目录响应式收束，点进去只留当前工具，左上角退出回到目录");
  // 显式点选，不依赖默认选中项——默认项跟着注册表顺序走，测试不该把它当成契约。
  await openTool("文本统计");
  await page.getByLabel("文本", { exact: true }).fill("第一行 hello world\n第二行，中文测试。\n\n第三段。");
  await page.getByRole("button", { name: "运行", exact: true }).click();
  const stats = page.locator(".tool-result");
  await stats.getByText("汉字数", { exact: true }).waitFor({ timeout: 15000 });
  const statsText = await stats.innerText();
  assert.match(statsText, /汉字数\s*13/);
  assert.match(statsText, /词数\s*2/);
  assert.match(statsText, /预计阅读（分钟）\s*0\.1/);
  // 换工具时表单按注册表的参数定义重建，不需要为每个工具写一套界面。
  await openTool("哈希与编码");
  await page.getByLabel("文本", { exact: true }).fill("hello");
  await page.getByLabel("操作方式", { exact: true }).selectOption("sha256");
  await page.getByRole("button", { name: "运行", exact: true }).click();
  await page.locator(".tool-result").getByText("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", { exact: true }).waitFor({ timeout: 15000 });
  // 坏输入要定位到行列；而且失败时不能把上一次的结果留在屏幕上冒充本次输出。
  await openTool("JSON 格式化");
  await page.getByLabel("文本", { exact: true }).fill('{\n  "a": 1,\n}');
  expectedBadRequests++; // 这一次 400 是故意触发的，预登记后放行这一条控制台错误。
  await page.getByRole("button", { name: "运行", exact: true }).click();
  await page.getByText(/JSON 解析失败：第 \d+ 行第 \d+ 列附近/).waitFor({ timeout: 15000 });
  assert.equal(await page.locator(".tool-result").count(), 0, "运行失败时应清掉上一次的结果");
  checks.push("工具箱：纯计算工具在界面直接可用，表单按注册表参数生成");
  // 强密码生成器：默认参数就能用，结果里能看出强度、字符类别与爆破时间。
  await openTool("强密码生成器");
  const passwordPanel = page.locator(".tool-panel");
  await passwordPanel.getByLabel("字符集", { exact: true }).selectOption("纯字母数字");
  await passwordPanel.getByLabel("长度", { exact: true }).fill("16");
  await passwordPanel.getByRole("button", { name: "运行", exact: true }).click();
  const passwordResult = page.locator(".tool-result");
  await passwordResult.getByText("字符类别", { exact: true }).waitFor({ timeout: 15000 });
  const passwordText = await passwordResult.innerText();
  assert.match(passwordText, /小写 \+ 大写 \+ 数字（不含符号）/);
  assert.match(passwordText, /离线爆破时间/, "强度要换算成人能理解的时间，而不是只给一个熵的数字");
  assert.match(passwordText, /复用/, "强度再高也要说清复用与钓鱼才是现实风险");
  // 选了纯字母数字，生成的就必须真的是纯字母数字，而不是把符号藏起来了。
  // 取第一个输出块：items 在最前，后面的 caveat 也是长文本、同样会被渲染成输出块。
  assert.match((await passwordResult.locator(".output-block pre").first().innerText()).trim(), /^[A-Za-z0-9]{16}$/);
  checks.push("工具箱：强密码生成器按字符集生成，并给出强度、字符类别与离线爆破时间");
  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-password.png"), fullPage: true });
  // 浏览器本地工具：图片只在本页内存里处理，产物是 blob 链接——服务端根本不该看到这个文件。
  await openTool("图片格式转换");
  const localPanel = page.locator(".tool-panel");
  const picker = localPanel.locator('input[type="file"]');
  const runLocal = localPanel.getByRole("button", { name: "开始处理", exact: true });
  assert.equal(await runLocal.isDisabled(), true, "没选文件时不该能点开始处理");
  await picker.setInputFiles({ name: "样例.png", mimeType: "image/png", buffer: sampleImage });
  assert.equal(await runLocal.isDisabled(), false);
  await localPanel.getByLabel("目标格式", { exact: true }).selectOption("image/jpeg");
  await runLocal.click();
  const localResult = page.locator(".tool-result");
  await localResult.getByText("样例.jpg", { exact: true }).waitFor({ timeout: 20000 });
  const file = localResult.locator(".output-file").first();
  assert.equal(await file.getAttribute("download"), "样例.jpg", "转 JPEG 要换扩展名，不能拼成 样例.png.jpg");
  assert.match(String(await file.getAttribute("href")), /^blob:/, "产物必须是浏览器本地生成的 blob 链接");
  assert.match(await localResult.innerText(), /200×120/, "结果要报出真实尺寸，而不是只说「已处理」");
  // 换工具要把上一批产物的链接释放掉，否则每跑一次漏一批内存。
  await openTool("配色提取");
  assert.equal(await page.locator(".tool-result").count(), 0, "换工具应清掉上一次的结果");
  await page.locator(".tool-panel").locator('input[type="file"]').setInputFiles({ name: "样例.png", mimeType: "image/png", buffer: sampleImage });
  await page.locator(".tool-panel").getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("#d94f3d", { exact: true }).waitFor({ timeout: 20000 });
  const palette = await page.locator(".tool-result").innerText();
  assert.match(palette, /#1f6feb/, "两个纯色块都要被提取出来");
  assert.match(palette, /占比 50\.0%/, "占比要按真实像素统计");
  checks.push("工具箱：图片工具在浏览器本地处理，文件不上传，产物为本地 blob 链接");
  // 文档处理：Office 文件是 ZIP 包，靠浏览器原生解压流拆开读。这条路径必须喂真 ZIP 才测得出来。
  // 产物内容从页面自己创建的 Blob 上读（见 addInitScript），不走 fetch，避免撞上 CSP。
  const readOutput = () => page.evaluate(async () => await window.__blobs.at(-1).text());
  const readBytes = () => page.evaluate(async () => Array.from(new Uint8Array(await window.__blobs.at(-1).arrayBuffer())));
  await openTool("Word 转 Markdown");
  await page.locator(".tool-panel").locator('input[type="file"]').setInputFiles({ name: "复盘.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: sampleDocx });
  await page.locator(".tool-panel").getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("复盘.md", { exact: true }).waitFor({ timeout: 20000 });
  const markdown = await readOutput();
  assert.match(markdown, /^# 季度复盘$/m, "Heading1 样式要还原成一级标题");
  assert.match(markdown, /^本季度\t增长 12%。$/m, "w:tab 不能丢——直接拼所有 w:t 会把它吃掉");
  assert.match(markdown, /^- 复购率上升$/m, "带 numPr 的段落要输出成列表项");
  assert.doesNotMatch(markdown, /\n{3,}/, "连续空段要压掉，Word 里为了分页塞的空段落不该原样带出来");
  assert.match(await page.locator(".tool-result").innerText(), /2026 Q3 复盘/, "标题取文档属性，而不是文件名");
  checks.push("工具箱：Word 转 Markdown 用原生解压流读真 .docx，标题、制表符与列表都还原");

  await openTool("Excel 转 CSV");
  await page.locator(".tool-panel").locator('input[type="file"]').setInputFiles({ name: "销售.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: sampleXlsx });
  await page.locator(".tool-panel").getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("销售.csv", { exact: true }).waitFor({ timeout: 20000 });
  // BOM 必须核原始字节：Blob.text() 按规范会顺手剥掉开头的 BOM，用它读就永远看不到。
  const csvBytes = await readBytes();
  assert.deepEqual(csvBytes.slice(0, 3), [0xef, 0xbb, 0xbf], "CSV 要带 BOM（EF BB BF），否则 Windows 版 Excel 打开中文是乱码");
  const csv = Buffer.from(csvBytes).toString("utf8").replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  assert.match(csv, /^城市,销量,$/m, "表头要按最宽的一行补足列数");
  assert.match(csv, /^北京,120,$/m, "共享字符串与数字都要取到");
  assert.match(csv, /^上海,,"含""引号"",与逗号"$/m, "跳列的 C3 要补空列，含逗号引号的值要按 RFC 4180 转义");
  checks.push("工具箱：Excel 转 CSV 按单元格引用补齐空列，并按 RFC 4180 转义");

  await openTool("图片合成 PDF");
  await page.locator(".tool-panel").locator('input[type="file"]').setInputFiles([
    { name: "第一页.png", mimeType: "image/png", buffer: sampleImage },
    { name: "第二页.png", mimeType: "image/png", buffer: sampleImage }
  ]);
  await page.locator(".tool-panel").getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("合并-2页.pdf", { exact: true }).waitFor({ timeout: 20000 });
  const pdf = Buffer.from(await readBytes());
  const pdfText = pdf.toString("latin1");
  assert.equal(pdf.subarray(0, 8).toString("latin1"), "%PDF-1.4", "产物要真的是 PDF，而不是改了个扩展名");
  assert.match(pdfText, /\/Count 2/, "两张图应该生成两页");
  assert.match(pdfText, /\/Filter \/DCTDecode/, "图片必须以 JPEG 直接嵌入，不能先解码成位图");
  assert.ok(pdf.subarray(-6).toString("latin1").startsWith("%%EOF"), "PDF 要以 %%EOF 收尾，否则阅读器会判为截断");
  checks.push("工具箱：图片合成 PDF 现场生成可读的多页 PDF，JPEG 直接嵌入");

  // 第二批：PPT、图标、PDF 与本机环境。PPT 与图标复用同一套原生 ZIP 路径；
  // PDF 的搬运与抽文字交给 pdf-lib 与 PDF.js，不自己写半个解析器。
  await openTool("PPT 转文本");
  await page.locator(".tool-panel").locator('input[type="file"]').setInputFiles({ name: "汇报.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", buffer: samplePptx });
  await page.locator(".tool-panel").getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("汇报.md", { exact: true }).waitFor({ timeout: 20000 });
  const slides = await readOutput();
  assert.match(slides, /^## 第 1 页$/m);
  assert.match(slides, /^## 第 10 页$/m);
  assert.ok(slides.indexOf("第一页文字") < slides.indexOf("第二页文字") && slides.indexOf("第二页文字") < slides.indexOf("第十页文字"), "幻灯片要按页号排序——按文件名字典序会把 slide10 排到 slide2 前面");
  assert.match(slides, /^- 第一页文字$/m, "每页的文字段落输出成列表项");
  checks.push("工具箱：PPT 转文本按幻灯片页号排序，而不是按文件名字典序");

  await openTool("PPT 图片提取");
  await page.locator(".tool-panel").locator('input[type="file"]').setInputFiles({ name: "汇报.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", buffer: samplePptx });
  await page.locator(".tool-panel").getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("汇报素材.zip", { exact: true }).waitFor({ timeout: 20000 });
  const mediaZip = Buffer.from(await readBytes());
  assert.ok(zipHas(mediaZip, "image1.png"), "包内条目名要剥掉 ppt/media/ 前缀");
  // 契约是「原样取出、不重新编码」，所以要比字节——只核名字证明不了这一点。
  assert.ok(zipRead(mediaZip, "image1.png").equals(sampleImage), "取出的素材要和演示文稿里内嵌的原始字节完全一致");
  // 说明写的是只导图片类文件：同一个目录里的音频不能被一起装进 ZIP，也不能安静地少给几个。
  assert.ok(!zipHas(mediaZip, "media1.mp3"), "ppt/media 下的音频不属于图片素材，不该进 ZIP");
  assert.match(await page.locator(".tool-result").innerText(), /跳过[\s\S]*1 个/, "跳过的非图片素材要如实报出来");
  checks.push("工具箱：PPT 图片提取原样取出图片素材，字节与文稿内嵌的一致，音频按说明过滤并报出");

  await openTool("图标生成器");
  await page.locator(".tool-panel").locator('input[type="file"]').setInputFiles({ name: "标志.png", mimeType: "image/png", buffer: sampleImage });
  await page.locator(".tool-panel").getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("图标包.zip", { exact: true }).waitFor({ timeout: 30000 });
  const iconZip = Buffer.from(await readBytes());
  assert.equal(zipEntryCount(iconZip), 9, "八档 PNG 加一份 favicon 片段，共 9 个条目");
  for (const target of [16, 32, 48, 64, 128, 180, 256, 512]) assert.ok(zipHas(iconZip, `icon-${target}.png`), `缺 icon-${target}.png`);
  const icon = zipRead(iconZip, "icon-512.png");
  assert.equal(icon.readUInt32BE(16), 512, "IHDR 里的宽要是 512——只把文件名改成 512 不算生成");
  assert.equal(icon.readUInt32BE(20), 512, "IHDR 里的高要是 512");
  // favicon 片段里声明的尺寸必须真有对应的文件：声明 180×180 却指向 256，浏览器就挑错了图。
  const favicon = zipRead(iconZip, "favicon.html").toString("utf8");
  for (const [, url] of favicon.matchAll(/href="\/([^"]+)"/g)) assert.ok(zipHas(iconZip, url), `favicon 片段引用的 ${url} 不在包里`);
  assert.equal(zipRead(iconZip, "icon-180.png").readUInt32BE(16), 180, "apple-touch-icon 声明的 180×180 要有真的 180×180 文件");
  assert.match(await page.locator(".tool-result").innerText(), /按短边 120px 居中裁切/, "非正方形源图要先按短边裁成正方形");
  checks.push("工具箱：图标生成器真生成八档正方形 PNG 并打包，favicon 片段引用的每一档都在包里");

  await openTool("Markdown 转 Word");
  const writePanel = page.locator(".tool-panel");
  await writePanel.locator('input[type="file"]').setInputFiles({ name: "报告.md", mimeType: "text/markdown", buffer: Buffer.from("# 季度报告\n\n这是**加粗**正文，还有 `code`。\n\n- 第一项\n- 第二项\n\n> 引用一句。\n") });
  await writePanel.getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result .output-file").filter({ hasText: "报告.docx" }).waitFor({ timeout: 20000 });
  const docx = Buffer.from(await readBytes());
  assert.ok(zipHas(docx, "word/document.xml") && zipHas(docx, "word/styles.xml") && zipHas(docx, "word/numbering.xml"), "要是真的 Word 包结构，不是改了扩展名的文本");
  const written = zipRead(docx, "word/document.xml").toString("utf8");
  // 标题要落到 Word 的标题样式上：只把「#」当文本写进去，在 Word 里就只是一个井号。
  assert.match(written, /w:pStyle w:val="Heading1"/);
  assert.match(written, /季度报告/);
  assert.match(written, /<w:b\/>/, "行内粗体要变成真的加粗 run，而不是把星号也写进正文");
  assert.equal((written.match(/<w:numPr>/g) || []).length, 2, "两个列表项都要带编号属性（回读时才能还原成列表）");
  assert.match(await page.locator(".tool-result").innerText(), /2 个列表项/);
  checks.push("工具箱：Markdown 转 Word 生成真的 .docx 包，标题/列表/粗体都落到 Word 样式上");

  // PDF 的输入与核对都交给 pdf-lib：它是这个格式的事实标准，不是我自己的实现。
  await openTool("PDF 合并");
  await page.locator(".tool-panel").locator('input[type="file"]').setInputFiles([
    { name: "甲.pdf", mimeType: "application/pdf", buffer: await samplePdf(2, "A") },
    { name: "乙.pdf", mimeType: "application/pdf", buffer: await samplePdf(1, "B") }
  ]);
  await page.locator(".tool-panel").getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("合并-2个.pdf", { exact: true }).waitFor({ timeout: 30000 });
  const merged = Buffer.from(await readBytes());
  assert.equal(await pdfPageCount(merged), 3, "2 页 + 1 页应该得到 3 页；页数不对说明页面没被搬过来");
  const mergedDoc = await PDFDocument.load(merged);
  assert.equal(mergedDoc.getPage(0).getWidth(), 300, "合并要保留原页面尺寸");
  assert.equal(mergedDoc.getPage(2).getHeight(), 400);
  checks.push("工具箱：PDF 合并按选择顺序搬运页面，页数与尺寸都对");

  await openTool("PDF 拆分与提取");
  const pagesPanel = page.locator(".tool-panel");
  await pagesPanel.locator('input[type="file"]').setInputFiles({ name: "原始.pdf", mimeType: "application/pdf", buffer: await samplePdf(5, "P") });
  await pagesPanel.getByLabel("页码范围", { exact: true }).fill("2-3");
  await pagesPanel.getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("原始-2页.pdf", { exact: true }).waitFor({ timeout: 30000 });
  assert.equal(await pdfPageCount(Buffer.from(await readBytes())), 2, "提取 2-3 页应该得到 2 页");
  // 越界要直接报错，不能静默截断——按「第 9 页」去翻却拿到 5 页，比报错难查得多。
  await pagesPanel.getByLabel("页码范围", { exact: true }).fill("9");
  await pagesPanel.getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".toast").getByText(/超出范围：这份 PDF 共 5 页/).waitFor({ timeout: 15000 });
  assert.equal(await page.locator(".tool-result").count(), 0, "运行失败时应清掉上一次的结果");
  // 拆成单页：一次几十个文件不能变成几十次下载，所以打包成 ZIP，并按原始页号命名。
  await pagesPanel.getByLabel("页码范围", { exact: true }).fill("1-3,5");
  await pagesPanel.getByLabel("导出方式", { exact: true }).selectOption("each");
  await pagesPanel.getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result").getByText("原始-4页.zip", { exact: true }).waitFor({ timeout: 30000 });
  const parts = Buffer.from(await readBytes());
  assert.equal(zipEntryCount(parts), 4);
  assert.ok(zipHas(parts, "第001页.pdf") && zipHas(parts, "第005页.pdf"), "单页 PDF 要按原始页号命名，拆完还能对上原件");
  assert.equal(await pdfPageCount(zipRead(parts, "第005页.pdf")), 1, "拆出来的每一份应该正好一页");
  checks.push("工具箱：PDF 拆分与提取支持合成与逐页打包，越界直接报错不静默截断");

  await openTool("PDF 页面旋转");
  const rotatePanel = page.locator(".tool-panel");
  await rotatePanel.locator('input[type="file"]').setInputFiles({ name: "扫描件.pdf", mimeType: "application/pdf", buffer: await samplePdf(2, "S") });
  await rotatePanel.getByRole("button", { name: "开始处理", exact: true }).click();
  // 产物名和输入名一样，所以不能按文字找——详情里也会出现同一个名字。直接盯下载链接。
  const rotated = page.locator(".tool-result .output-file").filter({ hasText: "扫描件.pdf" });
  await rotated.waitFor({ timeout: 30000 });
  assert.equal(await rotated.getAttribute("download"), "扫描件.pdf");
  assert.deepEqual(await pdfRotations(Buffer.from(await readBytes())), [90, 90], "默认顺时针 90°，两页都要转");
  // 旋转要叠加到页面已有的方向：本来就转了 90° 的页面再转 90° 应得到 180°，直接覆盖会把它打回 90°。
  const preRotated = await PDFDocument.create();
  preRotated.addPage([300, 400]).setRotation(degrees(90));
  await rotatePanel.locator('input[type="file"]').setInputFiles({ name: "已转.pdf", mimeType: "application/pdf", buffer: Buffer.from(await preRotated.save()) });
  await rotatePanel.getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result .output-file").filter({ hasText: "已转.pdf" }).waitFor({ timeout: 30000 });
  assert.deepEqual(await pdfRotations(Buffer.from(await readBytes())), [180], "已有 90° 的页面再转 90° 应得到 180°");
  checks.push("工具箱：PDF 页面旋转叠加到页面已有方向上，不覆盖原有旋转");

  await openTool("PDF 转文本");
  const textPanel = page.locator(".tool-panel");
  await textPanel.locator('input[type="file"]').setInputFiles({ name: "论文.pdf", mimeType: "application/pdf", buffer: await samplePdf(2, "Extract") });
  await textPanel.getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".tool-result .output-file").filter({ hasText: "论文.md" }).waitFor({ timeout: 30000 });
  const extracted = await readOutput();
  // label 只能是 ASCII：pdf-lib 的内置 Helvetica 是 WinAnsi 编码，写中文会在造数阶段就抛错。
  assert.match(extracted, /Extract #1/, "第一页的文字要真的抽出来");
  assert.match(extracted, /## 第 2 页/, "按页分块，页号要对得上");
  assert.match(await page.locator(".tool-result").innerText(), /抽到文字 2 页/);
  checks.push("工具箱：PDF 转文本按页抽出文字（PDF.js 解析，非自己写的半个解析器）");
  // 没有文本层的 PDF（扫描件）要明确报错，而不是给一份空文件——空文件会被当成「这个 PDF 本来就没字」。
  const blank = await PDFDocument.create(); blank.addPage([300, 400]);
  await textPanel.locator('input[type="file"]').setInputFiles({ name: "纯扫描件.pdf", mimeType: "application/pdf", buffer: Buffer.from(await blank.save()) });
  await textPanel.getByRole("button", { name: "开始处理", exact: true }).click();
  await page.locator(".toast").getByText(/没有抽到任何文字[\s\S]*扫描件/).waitFor({ timeout: 20000 });
  assert.equal(await page.locator(".tool-result").count(), 0, "抽不出文字时不能留下上一次的结果");
  checks.push("工具箱：PDF 转文本对无文本层的扫描件明确报错，不返回空文件");

  await openTool("本机环境概览");
  const infoPanel = page.locator(".tool-panel");
  assert.equal(await infoPanel.locator('input[type="file"]').count(), 0, "不需要输入文件的工具不该渲染文件选择框");
  const readInfo = infoPanel.getByRole("button", { name: "读取", exact: true });
  assert.equal(await readInfo.isDisabled(), false, "不选文件也要能点");
  await readInfo.click();
  await page.locator(".tool-result").getByText("本机环境.txt", { exact: true }).waitFor({ timeout: 20000 });
  const info = await readOutput();
  assert.match(info, /^CPU 逻辑核心：\d+ 核$/m, "CPU 核心数是浏览器真能读到的");
  assert.match(info, /^读不到的：/m, "读不到的项目要一并列出，免得看起来像漏了功能");
  assert.match(info, /主板与固件/);
  checks.push("工具箱：本机环境概览不需要输入文件，并如实列出浏览器读不到的项目");

  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-toolbox.png"), fullPage: true });
  await navTo("编排画布");
  await page.getByRole("button", { name: "新建工作流", exact: true }).click();
  await dialog.getByLabel("名称", { exact: true }).fill("浏览器流程");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".flow-node").first().waitFor();
  assert.equal(await page.locator(".flow-node").count(), 3);
  await page.getByRole("button", { name: "保存版本", exact: true }).click();
  await page.getByText("已保存版本 v2", { exact: true }).waitFor();
  checks.push("工作流创建、节点渲染与版本保存");
  // 版本面板：改一个节点再保存，确认差异是结构化的人话，并且能一键回滚。
  await page.locator(".flow-node").nth(1).click();
  if (!(await page.getByLabel("节点指令", { exact: false }).isVisible())) await page.locator(".inspector-rail").click();
  await page.getByLabel("节点指令", { exact: false }).fill("围绕以下目标输出结构化结果：{{input}} 并附上不确定性说明");
  await page.getByRole("button", { name: "保存版本", exact: true }).click();
  await page.getByText("已保存版本 v3", { exact: true }).waitFor();
  await page.getByRole("button", { name: "版本", exact: true }).click();
  await dialog.getByRole("heading", { name: "版本历史", exact: true }).waitFor();
  assert.equal(await dialog.locator(".run-list > button").count(), 3, "应列出三个版本快照");
  await dialog.locator(".run-list > button").last().click();
  await dialog.locator(".version-diff li").first().waitFor();
  assert.equal(await dialog.locator(".version-diff li").count(), 1, "v1 与当前定义应只有一处差异");
  assert.match(await dialog.locator(".version-diff li").first().innerText(), /节点指令/);
  await dialog.getByRole("button", { name: "回滚到此版本", exact: true }).click();
  await page.getByText("已回滚到 v1，并生成新的当前版本 v4", { exact: true }).waitFor();
  checks.push("版本面板：结构化差异对比与一键回滚");
  // 单步试跑：只运行选中的节点，不产生运行记录，但真实计费。
  await page.locator(".flow-node").nth(1).click();
  await page.getByRole("button", { name: "试跑此节点", exact: true }).click();
  await dialog.getByRole("heading", { name: /单步试跑/ }).waitFor();
  await dialog.locator("textarea").first().fill("试跑样本任务");
  await dialog.locator("textarea").nth(1).fill("上游材料：浏览器验收");
  await dialog.getByRole("button", { name: "运行此节点", exact: true }).click();
  await dialog.locator(".trial-result pre").waitFor({ timeout: 15000 });
  assert.match(await dialog.locator(".trial-result pre").innerText(), /浏览器端到端测试回复。/);
  assert.match(await dialog.locator(".trial-result .table-title span").innerText(), /\d+ ms · \d+ tokens · ¥/);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  checks.push("单步试跑：只跑选中节点并回报输出、耗时与费用");
  // 连续试跑：选更早的起点，一路串行跑到目标节点，逐节点回报——不用手工搬运上游结果。
  await page.locator(".flow-node").nth(1).click();
  await page.getByRole("button", { name: "试跑此节点", exact: true }).click();
  await dialog.getByRole("heading", { name: /单步试跑/ }).waitFor();
  await dialog.getByLabel("试跑起点", { exact: false }).selectOption("0");
  assert.equal(await dialog.locator("textarea").count(), 1, "从起点跑时不需要再填上游结果");
  await dialog.locator("textarea").first().fill("连续试跑样本任务");
  await dialog.getByRole("button", { name: "运行此节点", exact: true }).click();
  await dialog.locator(".trial-step").first().waitFor({ timeout: 15000 });
  assert.equal(await dialog.locator(".trial-step").count(), 2, "从第 1 个节点跑到第 2 个，应逐步回报两步");
  assert.match(await dialog.locator(".trial-result .table-title span").first().innerText(), /2 个节点 · 合计 \d+ ms/);
  assert.match(await dialog.locator(".trial-step").first().innerText(), /开始/);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  checks.push("连续试跑：从更早的起点一路跑过来，逐节点回报耗时与费用");
  // 断点：在节点执行前停下，前序结果留在检查点里；命中即消费，恢复后不会又停在同一处。
  await page.locator(".flow-node").nth(1).click();
  await page.getByRole("button", { name: "在此设断点", exact: true }).click();
  await page.getByRole("button", { name: "取消断点", exact: true }).waitFor();
  assert.equal(await page.locator(".node-break").count(), 1, "画布上应出现断点标记");
  await page.getByRole("button", { name: "运行", exact: true }).click();
  await dialog.getByRole("heading", { name: "启动任务", exact: true }).waitFor();
  assert.equal(await dialog.locator(".breakpoint-picker input[type=checkbox]").first().isChecked(), true, "已设的断点应在启动弹窗里预选");
  await dialog.getByLabel("本次任务目标", { exact: false }).fill("断点验收样本");
  await dialog.getByRole("button", { name: "启动运行", exact: true }).click();
  // 停在节点之前：运行进入「已暂停」，检视栏出现「恢复」，画布上的断点标记被消费掉。
  await page.getByRole("button", { name: "恢复", exact: true }).waitFor({ timeout: 15000 });
  await page.getByText("已暂停", { exact: true }).first().waitFor();
  assert.equal(await page.locator(".node-break").count(), 0, "命中后断点被消费，画布上不应还留着标记");
  checks.push("断点：停在指定节点之前、保留前序检查点并消费断点");
  await page.getByRole("button", { name: "恢复", exact: true }).click();
  await page.getByText("已完成", { exact: true }).first().waitFor({ timeout: 15000 });
  checks.push("断点恢复：从检查点继续执行且不重复调用已完成节点");
  // 回放：用当时的输入与定义快照重跑，便于逐条对照。
  await navTo("运行轨迹");
  await page.getByRole("button", { name: "回放", exact: true }).click();
  await page.getByText("已按原始输入与当时的定义快照重跑，可在轨迹里逐条对照", { exact: true }).waitFor({ timeout: 15000 });
  await page.locator(".trace-list details").filter({ hasText: "run.replay" }).first().waitFor({ timeout: 15000 });
  checks.push("运行回放：按原始输入与定义快照重跑并留下 run.replay 事件");
  await navTo("运行洞察");
  await page.getByRole("heading", { name: "运行洞察", exact: true }).waitFor();
  await page.getByRole("cell", { name: "browser-test", exact: true }).first().waitFor();
  // 对话、记忆提炼、单步试跑、连续试跑、断点恢复与回放各产生一条用量记录：每条旁路都走独立计量，没有免费通道。
  // 连续试跑的链上只有模型节点计费，所以那一条链只记 1 次——开始节点不调用模型。
  // 再加上「运行中显示步骤明细」那条流程：先调一次工具、再出最终回答，各算一次模型调用，共 2 条。
  const usageRows = await page.evaluate(async () => {
    const response = await fetch("/api/dashboard/overview", { headers: { Authorization: "Bearer " + (localStorage.getItem("nexcore-token") || "") } });
    return (await response.json()).data.usage;
  });
  const expectedRows = usageRows.filter(row => row.model === "browser-test").length;
  assert.equal(await page.getByRole("cell", { name: "browser-test", exact: true }).count(), expectedRows, "看板行数要与服务端用量记录一一对应，不能合成一条");
  assert.ok(expectedRows >= 8, `对话、提炼、单步试跑、连续试跑、断点恢复与回放都该各留一条用量，实测 ${expectedRows} 条`);
  checks.push("看板展示真实调用用量，含记忆提炼与单步试跑的独立计量");
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  await page.getByRole("button", { name: "浅色主题", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  await page.getByRole("button", { name: "深色主题", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  checks.push("主题切换并持久化");
  const workspaceRootBar = page.locator(".workspace-root-bar");
  await workspaceRootBar.waitFor();
  const chosenRoot = mkdtempSync(join(runRoot, "workspace-root-choice-"));
  await workspaceRootBar.getByRole("button", { name: "更换根目录", exact: true }).click();
  await page.getByRole("dialog").getByText("手动输入或浏览目录").click();
  await page.locator(".ws-alternate input").fill(chosenRoot);
  await page.getByRole("button", { name: "使用此工作区", exact: true }).click();
  await page.locator(".toast").getByText(new RegExp(chosenRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).waitFor();
  assert.match(await workspaceRootBar.innerText(), new RegExp(chosenRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "设置页要回显新的默认工作区根目录");
  checks.push("默认工作区根目录可在安装后从设置页更换并持久化");
  const daily = page.getByLabel("单日预算上限 ¥", { exact: false });
  await daily.fill("33");
  await daily.blur();
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  assert.equal(await page.getByLabel("单日预算上限 ¥", { exact: false }).inputValue(), "33", "单日预算未持久化到服务端");
  const chain = page.locator(".settings-block").filter({ hasText: "模型降级链" });
  await chain.locator("label").filter({ hasText: "浏览器测试模型" }).locator("input[type=checkbox]").check();
  await chain.getByText("第 1 顺位").waitFor({ timeout: 10000 });
  checks.push("单日预算写入后回读一致、降级链勾选并显示顺位");
  // 工具下发方式（19.2）：下拉选中要真的写进服务端，来回切换都能回读一致。默认是按需下发（省 token）。
  const loading = page.getByLabel("工具下发方式", { exact: false });
  await loading.selectOption("lazy");
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  assert.equal(await page.getByLabel("工具下发方式", { exact: false }).inputValue(), "lazy", "工具下发方式未持久化到服务端");
  await page.getByLabel("工具下发方式", { exact: false }).selectOption("all");
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  assert.equal(await page.getByLabel("工具下发方式", { exact: false }).inputValue(), "all", "改回全部下发也要落库");
  checks.push("工具下发方式可切换并持久化");
  // 工具超时（5.3 的 timeout 元数据从声明走向强制）：设置里的全局值要真的改变执行用的超时，
  // 且目录里显示的是生效值而不是声明值——否则「目录看到的就是执行的」这句话不成立。
  const toolTimeout = () => page.getByLabel("工具超时 ms", { exact: false });
  await toolTimeout().fill("2000");
  await toolTimeout().blur();
  await navTo("能力目录");
  await registry.getByText("builtin.write_file", { exact: true }).waitFor();
  assert.match(await registry.locator("tr", { hasText: "builtin.write_file" }).innerText(), /超时 2000 ms · 上限 15000 · 已按设置覆盖/);
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  assert.equal(await toolTimeout().inputValue(), "2000", "工具超时未持久化到服务端");
  await toolTimeout().fill("0");
  await toolTimeout().blur();
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  assert.equal(await toolTimeout().inputValue(), "0", "改回按声明值也要落库");
  await navTo("能力目录");
  await registry.getByText("builtin.write_file", { exact: true }).waitFor();
  assert.match(await registry.locator("tr", { hasText: "builtin.write_file" }).innerText(), /超时 5000 ms · 上限 15000/);
  assert.doesNotMatch(await registry.locator("tr", { hasText: "builtin.write_file" }).innerText(), /已按设置覆盖/);
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  checks.push("工具超时可设置并持久化，目录显示实际生效值");
  await page.getByRole("button", { name: "新建对话", exact: true }).click();
  // 新对话直接开始，不再每次拦住用户选目录；需要覆盖默认目录时仍可点输入框上方那一行。
  await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0, "新建对话不应强制弹出工作目录选择器");
  assert.match(await page.locator(".workspace-row").innerText(), /工作区|workspace/i);
  await page.locator(".workspace-row").click();
  await page.getByRole("heading", { name: "这个对话在哪个文件夹里干活？" }).waitFor();
  // 系统对话框那个按钮只断言它**在**——点下去会在用户屏幕上真的弹出一个文件夹选择框，
  // 并且一直挂着直到用户关掉，测试就永远跑不完了。这里走内置的目录浏览来验路径。
  assert.equal(await page.getByRole("button", { name: "选择文件夹…", exact: true }).isVisible(), true, "要提供系统文件夹对话框入口");
  await page.getByText("手动输入或浏览目录").click();
  await page.locator(".ws-alternate input").fill(join(process.cwd(), "missing-workspace-for-browser-test"));
  await page.getByRole("button", { name: "使用此工作区", exact: true }).click();
  await page.locator(".ws-error").getByText("这个路径不存在", { exact: false }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 1, "无效路径不能关闭选择器");
  await page.getByRole("dialog").getByRole("button", { name: "应用默认工作区", exact: false }).click();
  await page.getByRole("button", { name: "浏览本机目录", exact: true }).click();
  await page.locator(".ws-list button").first().waitFor();
  assert.ok(await page.locator(".ws-list button").count() > 0, "目录选择器要能列出可选的起始位置");
  checks.push("新建对话直接开始并使用默认工作区；需要时仍可打开目录选择器覆盖");
  await page.getByRole("button", { name: "使用此工作区", exact: true }).click();
  await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor();
  const widths = [1920, 1440, 1280, 1024, 768, 390];
  for (const width of widths) {
    await page.setViewportSize({ width, height: width <= 768 ? 844 : 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px 出现横向溢出`);
    assert.equal(await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).isVisible(), true, `${width}px 首屏内容不可见`);
  }
  checks.push(`六档宽度 ${widths.join("/")} 无横向溢出且内容可见`);
  await page.setViewportSize({ width: 768, height: 844 });
  const workspaceBox = await page.locator(".workspace-row").boundingBox();
  const accessBox = await page.locator(".access-row").boundingBox();
  assert.ok(workspaceBox && accessBox, "窄屏必须保留工作区和权限选择器");
  assert.ok(Math.abs((workspaceBox.y + workspaceBox.height / 2) - (accessBox.y + accessBox.height / 2)) <= 2, "工作区路径与权限选择器必须保持同一水平线");
  assert.ok(accessBox.x > workspaceBox.x, "权限选择器应固定在工作区路径右侧");
  checks.push("窄屏工作区路径与权限选择保持单行");
  // 以下是这一轮修掉的问题的回归：附件不再整批丢弃、知识库收 PPT、会话可删、供应商可停用可删、
  // 命令面板有动作与分组、商城能搜、检索无命中要给反馈。
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('.sidebar [data-page-target="chat"]').click();
  // ① 一次选 5 张图（上限 4）：要留下 4 张，只报跳过的 1 张。以前是「弹一句错误、一张不留」。
  await page.locator('input[type=file][accept*="image/"]').setInputFiles([1, 2, 3, 4, 5].map(index => ({ name: `批量图${index}.png`, mimeType: "image/png", buffer: sampleImage })));
  await page.locator(".toast").getByText(/跳过 1 张/).waitFor({ timeout: 10000 });
  assert.equal(await page.locator(".attachment-chip").count(), 4, "超上限时要把能加的加上，而不是整批丢掉");
  for (const _ of [1, 2, 3, 4]) await page.locator(".attachment-chip button").first().click();
  checks.push("附件超上限：保留 4 张、只报跳过的那一张");
  // ② 知识库导入 .pptx（文档 9.1 要求 PPT，解析器与工具箱共用同一份实现）
  await page.locator('.sidebar [data-page-target="knowledge"]').click();
  await page.locator('.knowledge-studio input[type=file][accept*=".docx"]').setInputFiles({ name: "汇报.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", buffer: samplePptx });
  await page.locator(".knowledge-doc-list button").filter({ hasText: "汇报.pptx" }).waitFor({ timeout: 20000 });
  await page.getByPlaceholder("检索知识，验证召回结果…").fill("第一页文字");
  await page.getByRole("button", { name: "检索测试", exact: true }).click();
  await page.locator(".search-results").getByText("汇报.pptx", { exact: false }).waitFor({ timeout: 10000 });
  checks.push("知识库导入 .pptx：幻灯片正文抽成文本后入库并可检索");
  // ③ 检索无命中要有明文反馈（以前结果区直接空着，用户分不清「没命中」与「没执行」）
  await page.getByPlaceholder("检索知识，验证召回结果…").fill("这个词一定搜不到zzz");
  await page.getByRole("button", { name: "检索测试", exact: true }).click();
  await page.locator(".search-empty").waitFor({ timeout: 10000 });
  assert.match(await page.locator(".search-empty").innerText(), /没有匹配/, "无命中要写明「没有匹配」");
  checks.push("检索无命中给出可读反馈，而不是空着");
  // ④ 演示设计师：不是普通写手，入口必须能在智能体页直接找到
  await navTo("智能体");
  await page.locator(".asset-card").filter({ hasText: "演示设计师" }).first().waitFor();
  assert.match(await page.locator(".asset-card").filter({ hasText: "演示设计师" }).first().innerText(), /PPT 与演示编排/);
  checks.push("内置演示设计师：演示编排技能与完整资源随应用安装，不需要用户另找 skill");

  // ⑤ 技能商城搜索（64 个内置技能，只有分类标签是找不到东西的）
  await navTo("技能商城");
  const marketCards = page.locator(".asset-grid .asset-card");
  await page.getByRole("button", { name: "全部", exact: true }).click();
  await page.waitForTimeout(300);
  const beforeSearch = await marketCards.count();
  // 拿第一张卡片的真实名字做关键词：既保证有命中，又不依赖具体有哪些内置技能。
  const keyword = (await marketCards.first().locator("h3").innerText()).slice(0, 2);
  await page.getByLabel("搜索技能").fill(keyword);
  await page.waitForTimeout(400);
  const afterSearch = await marketCards.count();
  assert.ok(afterSearch > 0 && afterSearch < beforeSearch, `搜「${keyword}」应缩小结果集（${beforeSearch} → ${afterSearch}）`);
  await page.getByLabel("搜索技能").fill("");
  await page.waitForTimeout(300);
  assert.equal(await marketCards.count(), beforeSearch, "清空关键词要恢复全部");
  checks.push("技能商城支持关键词搜索并可清空");
  // ⑤ 命令面板：页面 + 动作 + 智能体 + 模型，且按类型分组（文档 14.6）
  await page.keyboard.press("Control+k");
  const paletteGroups = page.getByRole("dialog", { name: "命令面板" });
  await paletteGroups.waitFor();
  for (const group of ["页面", "动作", "智能体", "模型"]) assert.equal(await paletteGroups.locator(".nav-label", { hasText: group }).count() > 0, true, `命令面板缺「${group}」分组`);
  assert.equal(await paletteGroups.getByRole("button", { name: /打开设置/ }).count(), 1, "命令面板要能跳到设置");
  await paletteGroups.locator(".command-search input").fill("新建对话");
  await page.waitForTimeout(300);
  assert.equal(await paletteGroups.getByRole("button", { name: /新建对话/ }).count() > 0, true, "过滤要能命中动作");
  await page.keyboard.press("Escape");
  checks.push("命令面板覆盖页面/动作/智能体/模型并按类型分组");
  // ⑥ 会话可删（以前只能建不能删）
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.locator(".new-chat").click();
  assert.equal(await page.getByRole("dialog").count(), 0, "新建对话直接开始，不弹目录选择器");
  await page.getByLabel("任务输入").fill("待删除的会话");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await page.locator(".timeline-text").filter({ hasText: "浏览器端到端测试回复。" }).last().waitFor({ timeout: 15000 });
  assert.equal(await page.locator(".recent").getByText("待删除的会话", { exact: false }).count() > 0, true, "新会话应先出现在最近对话里");
  // 改名：列表与标题要跟着变（以前只能建不能改）。
  await page.locator(".recent").getByRole("button", { name: "重命名对话：待删除的会话" }).click();
  const renameDialog = page.getByRole("dialog");
  await renameDialog.getByLabel("对话名称").fill("改过名的会话");
  await renameDialog.getByRole("button", { name: "保存名称", exact: true }).click();
  await page.locator(".recent").getByText("改过名的会话", { exact: false }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator(".recent").getByText("待删除的会话", { exact: false }).count(), 0, "旧名字要消失，不能两个都留着");
  checks.push("侧边栏可重命名会话：改完列表与标题同步，旧名字不残留");
  await page.locator(".recent").getByRole("button", { name: "删除对话：改过名的会话" }).click();
  assert.equal(await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).count(), 0, "确认前不能清空当前对话");
  await page.getByRole("dialog").getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(await page.locator(".recent").getByText("改过名的会话", { exact: false }).count() > 0, true, "取消删除后会话仍存在");
  await page.locator(".recent").getByRole("button", { name: "删除对话：改过名的会话" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "确认删除", exact: true }).click();
  await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor({ timeout: 10000 });
  await page.locator(".recent").getByText("改过名的会话", { exact: false }).waitFor({ state: "detached", timeout: 10000 });
  checks.push("侧边栏可删除会话：确认/取消有效，删除后界面回到空态");
  // ⑦ 供应商可停用、可删除（错误端点以前只能留着，一直占着模型下拉）
  await navTo("模型供应商");
  const providerCard = page.locator(".asset-card").filter({ hasText: "浏览器测试模型" });
  await providerCard.getByRole("button", { name: "停用", exact: true }).click();
  await page.locator(".toast").getByText(/已停用/).waitFor({ timeout: 10000 });
  assert.match(await providerCard.innerText(), /已停用/, "卡片要标出停用状态");
  await page.locator('.sidebar [data-page-target="chat"]').click();
  assert.equal((await page.getByLabel("选择模型").locator("option").allInnerTexts()).join("|").includes("browser-test"), false, "停用的模型不该再出现在对话的模型下拉里");
  await navTo("模型供应商");
  await providerCard.getByRole("button", { name: "启用", exact: true }).click();
  await page.locator(".toast").getByText(/已启用/).waitFor({ timeout: 10000 });
  await page.locator('.sidebar [data-page-target="chat"]').click();
  assert.equal((await page.getByLabel("选择模型").locator("option").allInnerTexts()).join("|").includes("browser-test"), true, "重新启用后要回到下拉里");
  await navTo("模型供应商");
  await providerCard.getByRole("button", { name: "删除 浏览器测试模型" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "确认删除", exact: true }).click();
  await page.waitForTimeout(600);
  assert.equal(await page.locator(".asset-card").filter({ hasText: "浏览器测试模型" }).count(), 0, "删除后卡片要消失");
  checks.push("供应商可停用/启用/删除，停用后不再出现在模型下拉里");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-mobile.png"), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  /**
   * 远程模型第一次发送要先问一句联网（默认是本地隐私模式）。
   *
   * 这条不是可有可无的礼貌：出厂自带的免费模型就是远程端点，换一台电脑开箱即用时，
   * 用户第一次按发送必然撞上「隐私模式禁止外部网络」。以前只有一句错误，看着像模型坏了；
   * 现在要先弹确认，拒绝之后输入内容必须留着——重打一遍是最没必要的惩罚。
   */
  await navTo("模型供应商");
  await page.locator(".page .page-header button.primary").first().click();
  await page.getByRole("button", { name: "自定义端点", exact: true }).click();
  await dialog.getByLabel("供应商名称").fill("远程测试模型");
  await dialog.getByLabel("API 基地址", { exact: false }).fill("https://api.example.com/v1");
  await dialog.getByLabel("模型标识", { exact: true }).fill("remote-test");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "detached", timeout: 15000 });
  await page.getByRole("heading", { name: "远程测试模型" }).waitFor({ timeout: 10000 });
  await page.locator('.sidebar [data-page-target="chat"]').click();
  /**
   * 凭据来源要如实标出来（出厂密钥那一档已随内置模型一起下线，这里验的是「你自己的 Key」）。
   * 先回到对话页——这一步在下面填完 Key 之后再断言。
   */
  await page.locator('.sidebar [data-page-target="chat"]').click();
  // 换回默认模型，后面用自建端点验证「远程端点首次发送先问联网」。
  await page.getByLabel("选择模型").selectOption("");
  // 下拉里免费端点会在模型名后面加「· 免费」，所以按 id 选，不按显示文本选。
  const remoteProvider = app.store.list("providers").find(item => item.model === "remote-test");
  assert.ok(remoteProvider, "刚建的远程端点要能在下拉里选到");
  await page.getByLabel("选择模型").selectOption(remoteProvider.id);
  // 填上密钥（任意值即可，这一步只验证流程；真正调用会打到 example.com，本用例不会让它发生）。
  await navTo("模型供应商");
  await page.locator(".asset-card").filter({ hasText: "远程测试模型" }).getByRole("button", { name: "编辑", exact: true }).click();
  await dialog.getByLabel("API Key", { exact: false }).fill("test-key-not-real");
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await dialog.waitFor({ state: "detached", timeout: 15000 });
  await page.getByRole("heading", { name: "远程测试模型" }).waitFor({ timeout: 10000 });
  // 凭据来源要如实标出来：填过自己的 Key 就写「已配置」，且绝不回显 Key 本身。
  const ownCard = page.locator(".asset-card").filter({ hasText: "远程测试模型" });
  const ownText = await ownCard.innerText();
  assert.match(ownText, /已配置：你自己的 Key/, "填了 Key 的端点要如实标出来源");
  assert.ok(!ownText.includes("test-key-not-real"), "卡片上不能出现 Key 的值");
  assert.equal(await ownCard.locator(".free-tag").count(), 0, "用户自建端点不能因为价格填了 0/0 就被标成免费");
  const builtinFreeCard = page.locator(".asset-card").filter({ hasText: "内置 · 硅基流动 GLM-4-9B" });
  await builtinFreeCard.waitFor({ timeout: 10000 });
  assert.equal(await builtinFreeCard.locator(".free-tag").innerText(), "免费", "只有内置免费端点才显示免费标记");
  checks.push("模型端点：凭据来源如实标注（你自己的 Key），且不回显密钥");
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.getByLabel("选择模型").selectOption(remoteProvider.id);
  await page.getByLabel("任务输入").fill("这条在同意联网之前不该发出去");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await page.getByRole("dialog").getByRole("heading", { name: "允许访问外部网络？" }).waitFor({ timeout: 10000 });
  await page.getByRole("dialog").getByRole("button", { name: "保持离线", exact: true }).click();
  assert.equal(await page.getByLabel("任务输入").inputValue(), "这条在同意联网之前不该发出去", "没同意之前不能发出去，输入内容要留着");
  assert.equal(await page.locator(".message.assistant.live").count(), 0, "拒绝之后不该有任务在跑");
  checks.push("远程模型首次发送先问联网同意：拒绝后不发出去，输入内容保留");
  // 把选择拨回默认，免得这次挑的远程模型影响后面的检查。
  await page.getByLabel("选择模型").selectOption("");
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  await page.getByRole("button", { name: "浅色主题", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.screenshot({ path: join(ROOT, "outputs/nexcorework-dark.png"), fullPage: true });
  const contrast = await page.evaluate(() => {
    const parse = value => { const parts = value.match(/[\d.]+/g); return parts ? parts.slice(0, 3).map(Number) : null; };
    const luminance = ([r, g, b]) => { const channel = value => { const v = value / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b); };
    const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return Number(((x + 0.05) / (y + 0.05)).toFixed(2)); };
    // 逐级向上找第一个不透明背景：按钮文字不能拿 body 背景来比。
    const backdrop = node => {
      for (let el = node; el; el = el.parentElement) {
        const value = getComputedStyle(el).backgroundColor;
        const rgb = parse(value);
        if (rgb && !/rgba\([^)]*,\s*0\s*\)/.test(value)) return rgb;
      }
      return [255, 255, 255];
    };
    const measure = node => ratio(parse(getComputedStyle(node).color), backdrop(node));
    const results = [];
    // 页面真实元素：禁用态不计入（WCAG 1.4.3 豁免失效控件），当前页不存在的记 null。
    for (const selector of [".welcome h1", ".intro", ".welcome-meta", ".quick-action small", ".statusbar", ".composer-caption", ".nav-item.selected span", ".new-chat"]) {
      const node = document.querySelector(selector);
      if (!node) { results.push({ selector, ratio: null, note: "当前页面不存在" }); continue; }
      if (node.disabled || node.closest(":disabled")) { results.push({ selector, ratio: null, note: "禁用态不计入" }); continue; }
      results.push({ selector, ratio: measure(node) });
    }
    // token 探针：直接量按钮配色对，不受页面当前状态影响。
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:-9999px;top:0";
    host.innerHTML = '<button class="primary">主操作</button><button class="send-button">发</button><span class="tile-icon">图标</span>';
    document.body.appendChild(host);
    for (const node of host.children) results.push({ selector: "探针 " + node.className, ratio: measure(node) });
    host.remove();
    return results;
  });
  const sampled = contrast.filter(item => item.ratio !== null);
  const failing = sampled.filter(item => item.ratio < 4.5);
  checks.push(`深色主题对比度抽检 ${sampled.length} 处，最低 ${Math.min(...sampled.map(item => item.ratio))}:1`);
  assert.deepEqual(failing, [], "存在对比度低于 AA 4.5:1 的文本");
  await page.locator('.sidebar-bottom [data-page-target="settings"]').click();
  await page.getByRole("button", { name: "深色主题", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "命令面板" }).waitFor();
  await page.keyboard.press("Escape");
  checks.push("键盘命令面板与 Escape 关闭");
  assert.deepEqual(errors, [], "页面存在未捕获异常");
  assert.deepEqual(consoleErrors, [], "控制台存在资源或运行时错误");
  assert.equal(expectedBadRequests, 0, "预登记的错误没有真的发生，说明那条用例没有覆盖到预期路径");
  const report = { passed: checks.length, checks, contrast, contrastBelowAA: failing, pageErrors: errors, consoleErrors };
  console.log(JSON.stringify(report, null, 2));
  writeFileSync(join(ROOT, "outputs/browser-checks.json"), JSON.stringify(report, null, 2));
} finally {
  console.error("[browser] 收尾开始");
  /**
   * 看门狗：报告这时已经写完并落盘了，收尾最多再给 25 秒。
   * 不设的话，收尾里只要有一个句柄没释放（实测 Windows 上 browser.close() 就会超时），
   * 事件循环会一直挂着 —— 所有断言早就通过了，进程却永远不退出，
   * 外面看到的是「测试挂了十几分钟」，然后跑去查被测代码。
   */
  const watchdog = setTimeout(() => { console.error("[browser] 收尾超时，强制退出"); process.exit(0); }, 25000);
  watchdog.unref();
  await bounded("关闭浏览器", browser?.close());
  await bounded("关闭被测服务", app.close());
  console.error("[browser] 服务已收，关模拟上游");
  mock.closeAllConnections();
  await bounded("关闭模拟上游", new Promise(resolve => mock.close(() => resolve())));
  // 就算 close 的回调还没来，也别再让这个监听句柄拖着进程不退出。
  mock.unref();
  // 临时目录不在这里删：删除会阻塞（见上面 runRoot 那段注释），清理交给 `npm run clean:stale`。
}
/**
 * 走到这一行说明所有断言都过了（断言失败时异常会从 try 里抛出来，根本到不了这里）。
 * 显式退出，理由和收尾里那段看门狗一样：只要有一个句柄没释放，事件循环就会一直挂着。
 * 先等 stdout 刷完再退 —— stdout 接的是管道，Windows 上往管道写是异步的，
 * 直接 process.exit 会把最后那份报告截掉。
 */
await new Promise(resolve => process.stdout.write("", resolve));
process.exit(0);
