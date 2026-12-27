import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createPortal } from "react-dom";
import { Capacitor, registerPlugin } from "@capacitor/core";
import { ArrowDown, ArrowLeft, ArrowUp, ArrowUpRight, Bell, Bot, BookOpen, Boxes, Camera, Check, CheckCircle2, ChevronDown, ChevronRight, Circle, Clock3, Code2, Copy, Download, FileText, Folder, GitBranch, HelpCircle, ImagePlus, Layers, LayoutDashboard, ListChecks, LockKeyhole, Menu, MessageSquare, Monitor, Network, PanelRightClose, PanelRightOpen, Paperclip, Pause, Pencil, Play, Plus, ScanLine, Search, Send, Settings2, ShieldCheck, ShieldAlert, SlidersHorizontal, Smartphone, Sparkles, Square, Terminal, Trash2, Type, Upload, Workflow, Wrench, X, Zap, Sun, Moon, Activity, ExternalLink, Cable, Brain, RefreshCw, Mic } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { api, blobUrl, bootstrap, download, randomId, stream, upload } from "./api";
// 能力标签与图片上限只有一份定义（packages/core）：界面上的勾选项和「一轮最多几张、单张多大」
// 如果在这儿再抄一遍，两边迟早会不一致，而且不一致的方向是「界面允许、服务端拒绝」这种最难查的。
import { CAPABILITIES, CAPABILITY_LABELS, CONTROL_MODES, CONTROL_MODE_LABELS, FREE_AUTO, isAutoRouteEndpoint } from "../../../packages/core/types.ts";
import type { AccessMode } from "../../../packages/core/types.ts";
import { IMAGE_MIMES, MAX_ATTACHMENTS, MAX_IMAGE_BYTES } from "../../../packages/core/attachments.ts";
// 文档处理的实现只有这一份：工具箱的按钮与知识库的文件导入走的是同一段代码（P-02 能力单一来源）。
import { Markdown } from "./markdown";
import { citedCitations } from "./citation-view.ts";
import { nextStickBottom } from "./scroll-follow.ts";
import { docxToMarkdown, htmlToMarkdown, imagesToPdf, markdownToDocx, markdownToHtml, parseCsv, pptxMedia, pptxToText, quoteCsv, readTextFile, unpackSkillArchive, xlsxToCsv, zip } from "./docs";
import { StartupShader } from "./StartupShader.tsx";
import { ApiStudio, KnowledgeStudio, MobileTabbar } from "./WorkbenchViews.tsx";
import "./style.css";
import "./memory-mode.css";
import "./product-experience.css";
import "./computer-plan.css";

type Page = "chat" | "extensions" | "crew" | "workflow" | "toolbox" | "agents" | "knowledge" | "api" | "xerj" | "memory" | "market" | "mcp" | "mobile" | "models" | "dashboard" | "traces" | "capabilities" | "settings";
type Data = Record<string, any>;
type ImeState = { active: boolean; endedAt: number };
const imeStates = new WeakMap<Element, ImeState>();

function trackImeStart(event: React.CompositionEvent<HTMLElement>) {
  imeStates.set(event.currentTarget, { active: true, endedAt: 0 });
}

function trackImeEnd(event: React.CompositionEvent<HTMLElement>) {
  imeStates.set(event.currentTarget, { active: false, endedAt: Date.now() });
}

function imeEnterBlocked(event: React.KeyboardEvent<HTMLElement>) {
  const state = imeStates.get(event.currentTarget);
  return Boolean(state?.active || Date.now() - Number(state?.endedAt || 0) < 500 || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229);
}

function FileName({ path }: { path: string }) {
  const name = path.split(/[\\/]/).at(-1) || path;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  return <strong className="file-name" title={name}><span className="file-stem">{stem}</span>{extension && <span className="file-ext">{extension}</span>}</strong>;
}

function trackPointerScene(event: React.PointerEvent<HTMLElement>) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
  event.currentTarget.style.setProperty("--pointer-x", `${(x * 100).toFixed(1)}%`);
  event.currentTarget.style.setProperty("--pointer-y", `${(y * 100).toFixed(1)}%`);
  event.currentTarget.style.setProperty("--tilt-y", `${((x - .5) * 5).toFixed(2)}deg`);
  event.currentTarget.style.setProperty("--tilt-x", `${((.5 - y) * 5).toFixed(2)}deg`);
  event.currentTarget.style.setProperty("--shift-x", `${((x - .5) * 14).toFixed(1)}px`);
  event.currentTarget.style.setProperty("--shift-y", `${((y - .5) * 10).toFixed(1)}px`);
}

function resetPointerScene(event: React.PointerEvent<HTMLElement>) {
  for (const property of ["--pointer-x", "--pointer-y", "--tilt-x", "--tilt-y", "--shift-x", "--shift-y"]) event.currentTarget.style.removeProperty(property);
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void | Promise<void>) => { finished: Promise<void> };
};

async function withViewTransition(update: () => void | Promise<void>, kind: "page" | "theme" = "page") {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const start = (document as ViewTransitionDocument).startViewTransition;
  if (reduce || !start) { await update(); return; }
  document.documentElement.dataset.viewTransition = kind;
  try { await start.call(document, update).finished.catch(() => {}); }
  catch { await update(); }
  finally { delete document.documentElement.dataset.viewTransition; }
}

const NativeNotifications = registerPlugin<{
  notify: (options: { title: string; body: string; sessionId?: string }) => Promise<void>;
}>("NexcoreNotifications");
const NativeClipboard = registerPlugin<{
  read: () => Promise<{ text: string }>;
  write: (options: { text: string }) => Promise<void>;
  isEmulator: () => Promise<{ emulator: boolean }>;
  requestPairing: () => Promise<{ pairPayload: string }>;
}>("NexcoreClipboard");
/**
 * 只读本机网络信息：手机连在电脑开的热点时，热点网关就是电脑。
 * 用于「输入配对码」模式预填电脑地址，让用户真的只需要输那 6 位码。
 */
const NativeNetwork = registerPlugin<{
  gateway: () => Promise<{ gateway?: string }>;
}>("NexcoreNetwork");

function normalizeServerBase(value: string) {
  const raw = String(value || "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (!url.port) url.port = "4321";
    return url.origin;
  } catch { return ""; }
}

async function readClipboardText() {
  if (Capacitor.isNativePlatform()) return (await NativeClipboard.read()).text;
  if (!navigator.clipboard?.readText) throw new Error("当前环境不允许读取剪贴板");
  return navigator.clipboard.readText();
}

async function writeClipboardText(text: string) {
  if (Capacitor.isNativePlatform()) return NativeClipboard.write({ text });
  if (!navigator.clipboard?.writeText) throw new Error("当前环境不允许写入剪贴板");
  return navigator.clipboard.writeText(text);
}

type DesktopShellBridge = {
  openPath: (absolute: string, workspace: string, allowExternal?: boolean) => Promise<boolean>;
  showItem: (absolute: string, workspace: string, allowExternal?: boolean) => Promise<boolean>;
  notify: (title: string, body: string) => Promise<boolean>;
  pickFolder: () => Promise<{ path: string; canceled: boolean }>;
  openWindow: (projectId: string, sessionId?: string) => Promise<boolean>;
  closeProjectWindows: (projectId: string) => Promise<number>;
};
const desktopShell = () => (window as unknown as { nexcoreShell?: DesktopShellBridge }).nexcoreShell;
async function notifyDesktop(title: string, body: string) {
  const bridge = desktopShell();
  if (bridge?.notify) return bridge.notify(title, body);
  if (!("Notification" in window)) return false;
  if (Notification.permission === "default") await Notification.requestPermission();
  if (Notification.permission !== "granted") return false;
  new Notification(title, { body, icon: "/icon-192.png" });
  return true;
}
/**
 * 侧边栏只有四个常用入口，其余收进「更多」。
 *
 * 用户的原话是「太复杂了，侧边栏太繁重」。原来十四个条目平铺在三组标题下、每个一样重，
 * 找一样东西要先把整列扫一遍。现在按「天天用」与「偶尔用」分开：常用的常驻，
 * 其余收进「更多」——**当前页落在里面时自动展开**，否则用户会不知道自己身在何处。
 * 页面一个都没少，变的只是可见性。
 */
const navPrimary: [Page, string, LucideIcon][] = [
  ["chat", "对话工作台", MessageSquare], ["extensions", "扩展能力", Boxes], ["knowledge", "知识库", BookOpen]
];
const navMore: [Page, string, LucideIcon][] = [
  ["dashboard", "运行洞察", LayoutDashboard], ["traces", "运行轨迹", Activity], ["api", "API 管理", Terminal]
];
/**
 * 工具箱的呈现名与参数名。工具定义本身（标识、说明、参数、枚举）全部读注册表，
 * 这里只放界面用的中文标签——缺标签时回退成原始标识，不会因为新增工具而报错。
 */
const toolTitles: Record<string, string> = {
  builtin_text_stats: "文本统计", builtin_text_convert: "文本清洗与转换", builtin_timestamp: "时间戳换算",
  builtin_hash: "哈希与编码", builtin_json: "JSON 格式化", builtin_random: "随机令牌与 UUID",
  builtin_password: "强密码生成器", builtin_jwt: "JWT 查看器",
  // 下面这几个不进工具箱，但要出现在智能体的工具勾选表里，所以也得有中文名。
  builtin_kb_search: "知识库检索", builtin_xerj_search: "XERJ 精确检索", builtin_read_file: "工作区读取", builtin_write_file: "新建文件",
  builtin_memory_search: "记忆检索", builtin_context_compact: "上下文压缩", builtin_image_generate: "图像生成",
  builtin_code_check: "代码检查", builtin_list_files: "列目录", builtin_edit_file: "改文件",
  builtin_run_command: "运行命令", builtin_skill_read: "读技能资源", builtin_context_ref: "取回原文",
  builtin_delegate: "派发子智能体", builtin_web_search: "联网搜索", builtin_web_fetch: "抓取网页",
  builtin_view_image: "看图追问", builtin_review_rules: "审核规则清单", builtin_git_diff: "读取 Git 变更",
  builtin_computer_request: "申请 Computer Ctrl", builtin_computer: "Computer Ctrl"
};
const fieldLabels: Record<string, string> = {
  text: "文本", value: "时间或时间戳", timezone: "时区", operation: "操作方式", mode: "输出方式", kind: "生成类型", length: "长度", count: "个数", charset: "字符集",
  token: "JWT", characters: "字符数", charactersNoSpace: "字符数（不含空白）", han: "汉字数", words: "词数", lines: "行数", paragraphs: "段落数", sentences: "句数", longestLine: "最长行", bytes: "字节数", readingMinutes: "预计阅读（分钟）",
  result: "结果", note: "说明", seconds: "秒级时间戳", milliseconds: "毫秒级时间戳", iso: "ISO 8601", utc: "UTC", local: "本机时间", zone: "时区", zoned: "该时区时间", weekday: "星期", relative: "相对现在",
  shape: "顶层结构", items: "生成结果", alphabet: "字符集大小", entropy: "熵（位）", strength: "强度", classes: "字符类别", crackTime: "离线爆破时间", caveat: "注意",
  algorithm: "签名算法", issuedAt: "签发时间", notBefore: "生效时间", expiresAt: "过期时间", expired: "是否已过期", header: "头部", payload: "载荷"
};
const enumLabels: Record<string, string> = {
  trim: "逐行去首尾空白", collapse: "合并空白与空行", upper: "转大写", lower: "转小写", fullwidth: "半角转全角", halfwidth: "全角转半角", removeEmptyLines: "删除空行", dedupe: "行去重", sort: "行排序", sortDedupe: "排序并去重", reverseLines: "反转行序",
  sha256: "SHA-256 摘要", sha1: "SHA-1 摘要", md5: "MD5 摘要", base64: "Base64 编码", base64url: "Base64URL 编码", base64Decode: "Base64 解码", url: "URL 编码", urlDecode: "URL 解码",
  pretty: "格式化", minify: "压缩", token: "随机令牌", uuid: "UUID",
  "默认": "默认（大小写 + 数字 + 符号）", "纯字母数字": "纯字母数字（不含符号）", "扩展符号": "扩展符号（再加括号引号等）"
};
const fieldLabel = (key: string) => fieldLabels[key] || key;
/**
 * 浏览器本地工具。它们必须跑在浏览器里（文件不出本机、服务端零依赖），也**不进模型工具面**：
 * 没有 JSON schema、没有 risk、不能被智能体调用，所以再多也不占上下文一个 token。
 * 文档 19.2 与 R-15 限制的是「下发给模型的工具定义」，不是图形界面上能摆多少个按钮。
 */
type LocalOption = { key: string; label: string; type: "select" | "number" | "text"; options?: [string, string][]; min?: number; max?: number; fallback: string | number; hint: string };
type LocalTool = {
  id: string; name: string; group: string; description: string; note: string;
  /** 不需要输入文件的工具（例如读本机环境）把它设为 false，界面就不渲染文件选择框。 */
  needsFiles?: boolean;
  accept: string; multiple: boolean; fileLabel: string;
  options: LocalOption[];
  run: (files: File[], options: Data) => Promise<{ outputs: { name: string; blob: Blob; bytes: number; preview: boolean }[]; details: [string, string][] }>;
};
const extensions: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
/** 换扩展名而不是追加，否则会得到 photo.png.webp 这种名字。 */
const rename = (file: File, extension: string) => file.name.replace(/\.[^.]+$/, "") + "." + extension;
/** 把图片文件读成可绘制的位图。createImageBitmap 更快，老浏览器退回 <img>。 */
async function bitmapOf(file: File): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") return await createImageBitmap(file);
  const url = URL.createObjectURL(file);
  try { const image = new Image(); image.src = url; await image.decode(); return image; }
  finally { URL.revokeObjectURL(url); }
}
const release = (source: ImageBitmap | HTMLImageElement) => { if ("close" in source) source.close(); };
function paint(source: ImageBitmap | HTMLImageElement, width: number, height: number, background?: string) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width)); canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext("2d")!;
  // JPEG 没有透明通道，不先填底会得到黑块而不是白底。
  if (background) { context.fillStyle = background; context.fillRect(0, 0, canvas.width, canvas.height); }
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}
const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) => new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("浏览器无法编码为该格式")), type, quality));
/** 等比缩放到最长边不超过 max；max 为 0 或本来就够小时原样返回。 */
function fit(width: number, height: number, max: number) {
  if (!max || Math.max(width, height) <= max) return { width, height };
  const ratio = max / Math.max(width, height);
  return { width: width * ratio, height: height * ratio };
}
const needFiles = (files: File[]) => { if (!files.length) throw new Error("请先选择文件"); };
/** 文档工具统一走字节流：Office 文件是二进制，不能当文本读。 */
const bytesOf = async (file: File) => new Uint8Array(await file.arrayBuffer());
let fileReadProbe: { at: number; available: boolean } | null = null;
async function nexcoreFileReadAvailable() {
  if (fileReadProbe && Date.now() - fileReadProbe.at < 30_000) return fileReadProbe.available;
  const status = await api<{ available: boolean }>("/file-read/status").catch(() => ({ available: false }));
  fileReadProbe = { at: Date.now(), available: status.available };
  return status.available;
}
/**
 * 文档读取组合：优先让本机 NexcoreFileRead 处理 PDF/Office；服务不可用时保留原有前端解析。
 * data URI 图片不塞进模型上下文，只留明确的本地图片占位，避免几百 KB base64 吃掉预算。
 */
async function readDocumentText(file: File, extension: string): Promise<{ content: string; reader: string; ocr: boolean; warnings: string[] }> {
  if (["pdf", "docx", "xlsx", "pptx"].includes(extension) && await nexcoreFileReadAvailable()) {
    try {
      const result = await upload<{ markdown: string; engine?: string; ocr?: boolean; warnings?: string[] }>("/file-read/convert", file);
      const content = result.markdown.replace(/!\[([^\]]*)\]\(data:[^)]+\)/g, "【嵌入图片：$1（原图保留在本地）】");
      return { content, reader: result.engine || "NexcoreFileRead", ocr: Boolean(result.ocr), warnings: result.warnings || [] };
    } catch {
      // 本地服务未安装或未启动时继续走浏览器能力，不把上传流程判死。
    }
  }
  if (extension === "pdf") {
    const { pdfToText } = await import("./pdftext");
    return { content: (await pdfToText(await bytesOf(file), file.name)).text, reader: "pdf.js", ocr: false, warnings: [] };
  }
  if (extension === "docx") return { content: (await docxToMarkdown(await bytesOf(file), file.name)).text, reader: "browser-docx", ocr: false, warnings: [] };
  if (extension === "xlsx") return { content: (await xlsxToCsv(await bytesOf(file), file.name)).text, reader: "browser-xlsx", ocr: false, warnings: [] };
  if (extension === "pptx") return { content: (await pptxToText(await bytesOf(file), file.name)).text, reader: "browser-pptx", ocr: false, warnings: [] };
  const raw = await readTextFile(file);
  if (extension === "html" || extension === "htm") return { content: (await htmlToMarkdown(raw, file.name)).text, reader: "browser-html", ocr: false, warnings: [] };
  return { content: raw, reader: "text", ocr: false, warnings: [] };
}
const dataUrlOf = (blob: Blob) => new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error("图片读取失败")); reader.readAsDataURL(blob); });
/**
 * 图片附件的本机压缩：长边压到 IMAGE_MAX_EDGE、重编码成 JPEG。
 *
 * 为什么必须压：data URL 比原图还大 1/3，一张 4MB 的手机截图直接塞进请求体就是 5.4MB；
 * 而且模型看到的像素远多于需要的 —— 1600px 长边足够认字和看清界面。
 *
 * 两种不动它的情况：本来就没超长边（再编码一次只会有损），以及 GIF（重编码会丢掉动画）。
 * PNG 截图重编码会掉透明通道，但只在确实超长边时才走这条路，属于两害相权。
 */
async function compressImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 || file.type === "image/gif") { bitmap.close(); return dataUrlOf(file); }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d");
  if (!context) { bitmap.close(); throw new Error("浏览器不支持画布，无法压缩图片。"); }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.85);
}
const textFile = (text: string, type: string) => new Blob([text], { type });
const extensionOf = (name: string) => (name.match(/\.([^.]+)$/)?.[1] || "").toLowerCase();
const TEXT_TYPES: Record<string, string> = { md: "text/markdown;charset=utf-8", html: "text/html;charset=utf-8", csv: "text/csv;charset=utf-8", json: "application/json;charset=utf-8", txt: "text/plain;charset=utf-8" };
/** 录音期间出中间结果的间隔。短于此值的录音一次中间结果都不会发——不值得为几秒钟多花一次识别。 */
const PARTIAL_MS = 12000;
/**
 * 能力标签的勾选项。顺序与标签都取自 core 里的那一份定义，
 * 免得「服务端认三种、界面只画两种」这种最难发现的漂移。
 */
const CAPABILITY_OPTIONS: [string, string][] = CAPABILITIES.map(value => [value, CAPABILITY_LABELS[value]]);
/** 图片附件的上限（张数、单张字节）与允许的图像类型，同样只有 core 一份定义。 */
/** 长边压到这个像素：够认字、够看清界面，体积通常降到几百 KB。 */
const IMAGE_MAX_EDGE = 1600;
/** 去掉扩展名后的主名，供「素材.zip」「-2页.pdf」这类要自己拼后缀的产物用。 */
const stem = (name: string) => name.replace(/\.[^.]+$/, "");
/** 换扩展名而不是追加，否则会得到 report.docx.md 这种名字；扩展名为空时只留主名，免得拼出 report. 这样的尾点。 */
const swap = (name: string, extension: string) => extension ? `${stem(name)}.${extension}` : stem(name);
/** 单元格值 → CSV 字段。对象先序列化成 JSON，否则会得到 [object Object]。 */
const cellText = (value: unknown) => value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
function jsonToCsv(source: string) {
  const parsed: unknown = JSON.parse(source);
  if (!Array.isArray(parsed)) throw new Error("JSON 转 CSV 要求顶层是数组，例如 [{\"a\":1},{\"a\":2}]。");
  if (!parsed.length) throw new Error("这个 JSON 数组是空的，没有可导出的行。");
  const rows = parsed.every(Array.isArray)
    ? parsed.map(row => (row as unknown[]).map(cellText))
    : (() => { const keys = [...new Set(parsed.flatMap(row => Object.keys(row as object)))]; return [keys, ...parsed.map(row => keys.map(key => cellText((row as Data)[key])))]; })();
  return rows.map(cells => cells.map(quoteCsv).join(",")).join("\r\n") + "\r\n";
}
function csvToJson(source: string) {
  const rows = parseCsv(source);
  if (rows.length < 2) throw new Error("这个 CSV 里没有数据行（只有表头或完全是空的）。");
  const keys = rows[0].map((key, index) => key.trim() || `列${index + 1}`);
  // 一律输出字符串：CSV 没有类型信息，猜数字会把手机号、订单号前的 0 猜没。
  return JSON.stringify(rows.slice(1).map(cells => Object.fromEntries(keys.map((key, index) => [key, cells[index] ?? ""]))), null, 2) + "\n";
}
const LOCAL_TOOLS: LocalTool[] = [
  {
    id: "image.convert", name: "图片格式转换", group: "图像处理",
    description: "在 PNG、JPEG、WebP 之间互转，可指定质量。文件只在本页内存里处理。",
    note: "PNG 是无损格式，会忽略质量参数；带透明通道的图转 JPEG 会被填成白底。",
    accept: "image/*", multiple: true, fileLabel: "选择图片（可多选）",
    options: [
      { key: "type", label: "目标格式", type: "select", options: [["image/webp", "WebP（同画质体积最小）"], ["image/png", "PNG（无损、支持透明）"], ["image/jpeg", "JPEG（兼容性最好）"]], fallback: "image/webp", hint: "WebP 同画质下通常比 JPEG 小 25–35%" },
      { key: "quality", label: "质量", type: "number", min: 1, max: 100, fallback: 92, hint: "1–100，仅 JPEG 与 WebP 有效" }
    ],
    run: async (files, options) => {
      needFiles(files);
      const type = String(options.type), outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const source = await bitmapOf(file);
        const canvas = paint(source, source.width, source.height, type === "image/jpeg" ? "#ffffff" : undefined);
        const blob = await encode(canvas, type, Number(options.quality) / 100);
        outputs.push({ name: rename(file, extensions[type]), blob, bytes: blob.size, preview: true });
        details.push([file.name, `${source.width}×${source.height} · ${(file.size / 1024).toFixed(0)} KB → ${(blob.size / 1024).toFixed(0)} KB`]);
        release(source);
      }
      return { outputs, details };
    }
  },
  {
    id: "image.compress", name: "图片压缩", group: "图像处理",
    description: "按质量与最长边重新编码，通常能明显减小体积。文件只在本页内存里处理。",
    note: "已经压过的图再压只会更糊，不保证一定更小；要更小请配合格式转换用 WebP。",
    accept: "image/*", multiple: true, fileLabel: "选择图片（可多选）",
    options: [
      { key: "quality", label: "质量", type: "number", min: 1, max: 100, fallback: 75, hint: "1–100，越低体积越小、越糊" },
      { key: "maxEdge", label: "最长边上限", type: "number", min: 0, max: 10000, fallback: 1920, hint: "像素；填 0 表示不缩放，只重编码" },
      { key: "type", label: "输出格式", type: "select", options: [["image/webp", "WebP"], ["image/jpeg", "JPEG"]], fallback: "image/webp", hint: "两种都支持质量参数" }
    ],
    run: async (files, options) => {
      needFiles(files);
      const type = String(options.type), max = Number(options.maxEdge), outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const source = await bitmapOf(file);
        const size = fit(source.width, source.height, max);
        const canvas = paint(source, size.width, size.height, type === "image/jpeg" ? "#ffffff" : undefined);
        const blob = await encode(canvas, type, Number(options.quality) / 100);
        const saved = file.size ? Math.round((1 - blob.size / file.size) * 100) : 0;
        outputs.push({ name: rename(file, extensions[type]), blob, bytes: blob.size, preview: true });
        details.push([file.name, `${Math.round(size.width)}×${Math.round(size.height)} · ${(file.size / 1024).toFixed(0)} KB → ${(blob.size / 1024).toFixed(0)} KB（${saved >= 0 ? `省 ${saved}%` : `反而大 ${-saved}%`}）`]);
        release(source);
      }
      return { outputs, details };
    }
  },
  {
    id: "image.stitch", name: "长图拼接", group: "图像处理",
    description: "把多张图按顺序横向或纵向拼成一张长图。文件只在本页内存里处理。",
    note: "按你选择的顺序拼接，不按文件名排序；尺寸不一致时按最大边对齐，空白处填背景色。",
    accept: "image/*", multiple: true, fileLabel: "选择图片（按选择顺序拼接）",
    options: [
      { key: "direction", label: "拼接方向", type: "select", options: [["vertical", "纵向（上下）"], ["horizontal", "横向（左右）"]], fallback: "vertical", hint: "截图拼长图选纵向" },
      { key: "gap", label: "间距", type: "number", min: 0, max: 200, fallback: 0, hint: "像素，0 表示无缝" },
      { key: "background", label: "背景色", type: "select", options: [["#ffffff", "白"], ["#000000", "黑"], ["#f7f8fa", "浅灰"]], fallback: "#ffffff", hint: "补边与间距的颜色" }
    ],
    run: async (files, options) => {
      needFiles(files);
      const vertical = options.direction === "vertical", gap = Number(options.gap);
      const sources = [];
      for (const file of files) sources.push({ file, source: await bitmapOf(file) });
      const width = vertical ? Math.max(...sources.map(item => item.source.width)) : sources.reduce((sum, item) => sum + item.source.width, 0) + gap * (sources.length - 1);
      const height = vertical ? sources.reduce((sum, item) => sum + item.source.height, 0) + gap * (sources.length - 1) : Math.max(...sources.map(item => item.source.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(width); canvas.height = Math.round(height);
      const context = canvas.getContext("2d")!;
      context.fillStyle = String(options.background); context.fillRect(0, 0, canvas.width, canvas.height);
      let offset = 0;
      for (const { source } of sources) {
        if (vertical) { context.drawImage(source, 0, offset); offset += source.height + gap; }
        else { context.drawImage(source, offset, 0); offset += source.width + gap; }
        release(source);
      }
      const blob = await encode(canvas, "image/png");
      return {
        outputs: [{ name: `拼接图-${sources.length}张.png`, blob, bytes: blob.size, preview: true }],
        details: [["拼接结果", `${canvas.width}×${canvas.height} · ${(blob.size / 1024).toFixed(0)} KB`], ["拼接顺序", sources.map(item => item.file.name).join(" → ")]]
      };
    }
  },
  {
    id: "image.palette", name: "配色提取", group: "图像处理",
    description: "提取图片的主色与各自占比，给出十六进制色值。文件只在本页内存里处理。",
    note: "按像素占比统计（每个通道量化到 32 级），不是色彩感知分组——渐变图的相邻色可能被拆成几种。",
    accept: "image/*", multiple: false, fileLabel: "选择一张图片",
    options: [{ key: "count", label: "颜色数量", type: "number", min: 4, max: 16, fallback: 8, hint: "取占比最高的前几种" }],
    run: async (files, options) => {
      needFiles(files);
      const source = await bitmapOf(files[0]);
      const size = fit(source.width, source.height, 240);
      const canvas = paint(source, size.width, size.height);
      release(source);
      const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
      const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
      let opaque = 0;
      for (let index = 0; index < data.length; index += 4) {
        if (data[index + 3] < 128) continue; // 半透明像素不计入，否则会混出一堆灰。
        const key = (data[index] >> 3) << 10 | (data[index + 1] >> 3) << 5 | (data[index + 2] >> 3);
        const bucket = buckets.get(key) || { count: 0, r: 0, g: 0, b: 0 };
        bucket.count++; bucket.r += data[index]; bucket.g += data[index + 1]; bucket.b += data[index + 2];
        buckets.set(key, bucket); opaque++;
      }
      if (!opaque) throw new Error("这张图没有不透明像素，提取不出配色");
      const hex = (value: number) => Math.round(value).toString(16).padStart(2, "0");
      const top = [...buckets.values()].sort((a, b) => b.count - a.count).slice(0, Number(options.count))
        .map(bucket => ({ color: "#" + hex(bucket.r / bucket.count) + hex(bucket.g / bucket.count) + hex(bucket.b / bucket.count), share: (bucket.count / opaque) * 100 }));
      const blob = new Blob([top.map(item => `${item.color}\t${item.share.toFixed(1)}%`).join("\n")], { type: "text/plain;charset=utf-8" });
      return { outputs: [{ name: "配色.txt", blob, bytes: blob.size, preview: false }], details: top.map(item => [item.color, `占比 ${item.share.toFixed(1)}%`]) };
    }
  },
  {
    id: "image.icons", name: "图标生成器", group: "图像处理",
    description: "把一张图生成多档尺寸的应用图标与 favicon，打包成一个 ZIP。文件只在本页内存里处理。",
    note: "按正方形裁切居中（图标必须等比，非正方形的图会先按短边居中裁掉多余部分）。输出 16/32/48/64/128/180/256/512 共八档 PNG，并附一份可直接贴进 HTML 的 favicon 片段。",
    accept: "image/*", multiple: false, fileLabel: "选择一张源图（建议 512×512 以上）",
    options: [{ key: "background", label: "透明区填充", type: "select", options: [["", "保留透明"], ["#ffffff", "填白"], ["#000000", "填黑"]], fallback: "", hint: "源图有透明区域时是否铺一层底色" }],
    run: async (files, options) => {
      needFiles(files);
      const file = files[0];
      const source = await bitmapOf(file);
      const edge = Math.min(source.width, source.height);
      const icons: { name: string; bytes: Uint8Array }[] = [], details: [string, string][] = [];
      // 180 是 iOS 的 apple-touch-icon 规格：片段里声明了 180×180 就得真有这个尺寸的文件，
      // 拿 256 顶替是「说明与产物对不上」——浏览器按声明的尺寸挑图，挑到的是别的尺寸。
      for (const target of [16, 32, 48, 64, 128, 180, 256, 512]) {
        const canvas = document.createElement("canvas");
        canvas.width = target; canvas.height = target;
        const context = canvas.getContext("2d")!;
        const fill = String(options.background || "");
        if (fill) { context.fillStyle = fill; context.fillRect(0, 0, target, target); }
        context.imageSmoothingQuality = "high";
        context.drawImage(source, (source.width - edge) / 2, (source.height - edge) / 2, edge, edge, 0, 0, target, target);
        const blob = await encode(canvas, "image/png");
        icons.push({ name: `icon-${target}.png`, bytes: new Uint8Array(await blob.arrayBuffer()) });
        details.push([`${target}×${target}`, size(blob.size)]);
      }
      const html = '<link rel="icon" type="image/png" sizes="32x32" href="/icon-32.png">\n<link rel="icon" type="image/png" sizes="16x16" href="/icon-16.png">\n<link rel="apple-touch-icon" sizes="180x180" href="/icon-180.png">\n';
      const blob = await zip([...icons, { name: "favicon.html", bytes: new TextEncoder().encode(html) }]);
      release(source);
      details.unshift(["源图", `${file.name} · ${source.width}×${source.height}`], ["裁切", edge === source.width && edge === source.height ? "源图已是正方形，未裁切" : `按短边 ${edge}px 居中裁切`]);
      return { outputs: [{ name: "图标包.zip", blob, bytes: blob.size, preview: false }], details };
    }
  },
  {
    id: "doc.word", name: "Word 转 Markdown", group: "文档处理",
    description: "把 .docx 里的正文抽成 Markdown：标题、列表、段落都保留。文件只在本页内存里处理。",
    note: ".docx 本质是 ZIP 包，用浏览器原生的解压流拆开读，不需要装任何库。列表一律输出成无序列表——有序还是无序存在编号定义里，猜错比不猜更糟。表格会按段落展开成行。",
    accept: ".docx", multiple: true, fileLabel: "选择 Word 文档（可多选）",
    options: [],
    run: async files => {
      needFiles(files);
      const outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const result = await docxToMarkdown(await bytesOf(file), file.name);
        const blob = textFile(result.text, TEXT_TYPES.md);
        outputs.push({ name: swap(file.name, "md"), blob, bytes: blob.size, preview: false });
        details.push([file.name, result.details.map(([key, value]) => `${key} ${value}`).join(" · ")]);
      }
      return { outputs, details };
    }
  },
  {
    id: "doc.sheet", name: "Excel 转 CSV", group: "文档处理",
    description: "把 .xlsx 的第一个工作表导成 CSV，按单元格引用补齐空列。文件只在本页内存里处理。",
    note: "只导第一个工作表。公式只取缓存值、不重算，所以用别的工具改过公式还没打开的表格可能拿到旧值。输出带 BOM，Windows 版 Excel 打开不会乱码。",
    accept: ".xlsx", multiple: true, fileLabel: "选择 Excel 工作簿（可多选）",
    options: [],
    run: async files => {
      needFiles(files);
      const outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const result = await xlsxToCsv(await bytesOf(file), file.name);
        // BOM 只加在导出的文件上：它是给 Excel 看的显示约定，不是数据的一部分，
        // 所以解析层不带它（知识库导入用的就是那份干净的文本，正文开头不会多一个不可见的 U+FEFF）。
        const blob = textFile("\ufeff" + result.text, TEXT_TYPES.csv);
        outputs.push({ name: swap(file.name, "csv"), blob, bytes: blob.size, preview: false });
        details.push([file.name, result.details.map(([key, value]) => `${key} ${value}`).join(" · ")]);
      }
      return { outputs, details };
    }
  },
  {
    id: "doc.slides", name: "PPT 转文本", group: "文档处理",
    description: "把 .pptx 每一页的文字抽成 Markdown，按页号顺序。文件只在本页内存里处理。",
    note: "和 .docx 一样是 ZIP 包，用同一套解包。每页的文字段落输出成列表项（幻灯片里的段落绝大多数就是项目符号）。演讲者备注与图片素材不在这里导出——图片请用「PPT 图片提取」。",
    accept: ".pptx", multiple: true, fileLabel: "选择 PowerPoint 演示文稿（可多选）",
    options: [],
    run: async files => {
      needFiles(files);
      const outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const result = await pptxToText(await bytesOf(file), file.name);
        const blob = textFile(result.text, TEXT_TYPES.md);
        outputs.push({ name: swap(file.name, "md"), blob, bytes: blob.size, preview: false });
        details.push([file.name, result.details.map(([key, value]) => `${key} ${value}`).join(" · ")]);
      }
      return { outputs, details };
    }
  },
  {
    id: "doc.slides_media", name: "PPT 图片提取", group: "文档处理",
    description: "把 .pptx 里嵌入的图片素材原样导出，打包成一个 ZIP。文件只在本页内存里处理。",
    note: "素材原样取出、不重新编码，所以画质和体积都和演示文稿里完全一致。pptx 把内嵌的音频与视频也放在 ppt/media 下，这里按扩展名只取图片类（PNG、JPEG、GIF、BMP、TIFF、WebP、SVG、EMF、WMF），跳过几个会在结果里列出来。",
    accept: ".pptx", multiple: false, fileLabel: "选择一个 PowerPoint 演示文稿",
    options: [],
    run: async files => {
      needFiles(files);
      const file = files[0];
      const { media, skipped } = await pptxMedia(await bytesOf(file), file.name);
      const blob = await zip(media.map(([name, bytes]) => ({ name: name.replace(/^ppt\/media\//, ""), bytes })));
      const total = media.reduce((sum, [, bytes]) => sum + bytes.length, 0);
      return {
        outputs: [{ name: swap(file.name, "") + "素材.zip", blob, bytes: blob.size, preview: false }],
        details: [["素材数量", `${media.length} 个`], ...(skipped ? [["跳过", `${skipped} 个音频或视频（不属于图片素材）`] as [string, string]] : []), ["原始体积", size(total)], ["打包体积", size(blob.size)], ["文件清单", media.map(([name]) => name.replace(/^ppt\/media\//, "")).join("、")]]
      };
    }
  },
  {
    id: "doc.markup", name: "网页与 Markdown 互转", group: "文档处理",
    description: "HTML 转 Markdown，Markdown 转 HTML。按扩展名自动判断方向。文件只在本页内存里处理。",
    note: "HTML 转 Markdown 会丢掉脚本与样式，表格转成 Markdown 表格。Markdown 转 HTML 覆盖常用子集：标题、段落、列表、引用、围栏代码、分隔线、强调、链接与图片；引用式链接、脚注与内嵌 HTML 不处理。",
    accept: ".html,.htm,.md", multiple: true, fileLabel: "选择 HTML 或 Markdown 文件",
    options: [],
    run: async files => {
      needFiles(files);
      const outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const extension = extensionOf(file.name);
        if (!["html", "htm", "md"].includes(extension)) throw new Error(`${file.name}：只认 .html、.htm 与 .md。`);
        const toMarkdown = extension !== "md";
        const source = await readTextFile(file);
        const result = toMarkdown ? await htmlToMarkdown(source, file.name) : null;
        const text = result ? result.text : markdownToHtml(source);
        const blob = textFile(text, toMarkdown ? TEXT_TYPES.md : TEXT_TYPES.html);
        outputs.push({ name: swap(file.name, toMarkdown ? "md" : "html"), blob, bytes: blob.size, preview: false });
        details.push([file.name, result ? result.details.map(([key, value]) => `${key} ${value}`).join(" · ") : `转成 HTML · ${text.length} 字符`]);
      }
      return { outputs, details };
    }
  },
  {
    id: "doc.data", name: "CSV 与 JSON 互转", group: "文档处理",
    description: "CSV 转 JSON 数组，JSON 数组转 CSV。按扩展名自动判断方向。文件只在本页内存里处理。",
    note: "CSV 转 JSON 一律输出字符串——CSV 不带类型信息，猜数字会把手机号与订单号前面的 0 猜没。JSON 转 CSV 要求顶层是数组，元素是对象（取键做表头）或数组。",
    accept: ".csv,.json", multiple: true, fileLabel: "选择 CSV 或 JSON 文件",
    options: [],
    run: async files => {
      needFiles(files);
      const outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const extension = extensionOf(file.name);
        if (!["csv", "json"].includes(extension)) throw new Error(`${file.name}：只认 .csv 与 .json。`);
        const toJson = extension === "csv";
        const source = await readTextFile(file);
        const text = toJson ? csvToJson(source) : jsonToCsv(source);
        const blob = textFile(text, toJson ? TEXT_TYPES.json : TEXT_TYPES.csv);
        outputs.push({ name: swap(file.name, toJson ? "json" : "csv"), blob, bytes: blob.size, preview: false });
        const rows = toJson ? parseCsv(source).length - 1 : JSON.parse(source).length;
        details.push([file.name, `${rows} 行 → ${toJson ? "JSON 数组" : "CSV 表格"} · ${(blob.size / 1024).toFixed(1)} KB`]);
      }
      return { outputs, details };
    }
  },
  {
    id: "doc.images_pdf", name: "图片合成 PDF", group: "文档处理",
    description: "把多张图片按顺序合成一个多页 PDF，每张占一页。文件只在本页内存里处理。",
    note: "按你选择的顺序排版，不按文件名排序。每张等比缩放到 A4 可打印区域内并居中——按像素当点用会得到一张五十英寸的巨页。PDF 里的图片只能是 JPEG，所以其他格式会先转码，透明区域填白底。",
    accept: "image/*", multiple: true, fileLabel: "选择图片（按选择顺序成页）",
    options: [{ key: "quality", label: "JPEG 质量", type: "number", min: 1, max: 100, fallback: 90, hint: "1–100，越低 PDF 越小、越糊" }],
    run: async (files, options) => {
      needFiles(files);
      const pages: { bytes: Uint8Array; width: number; height: number }[] = [], details: [string, string][] = [];
      for (const file of files) {
        const source = await bitmapOf(file);
        const canvas = paint(source, source.width, source.height, "#ffffff");
        const blob = await encode(canvas, "image/jpeg", Number(options.quality) / 100);
        pages.push({ bytes: new Uint8Array(await blob.arrayBuffer()), width: canvas.width, height: canvas.height });
        details.push([file.name, `${source.width}×${source.height} · 第 ${pages.length} 页`]);
        release(source);
      }
      const blob = imagesToPdf(pages);
      details.unshift(["合成结果", `${pages.length} 页 · A4 · ${(blob.size / 1024).toFixed(0)} KB`]);
      return { outputs: [{ name: `合并-${pages.length}页.pdf`, blob, bytes: blob.size, preview: false }], details };
    }
  },
  {
    id: "pdf.merge", name: "PDF 合并", group: "PDF 处理",
    description: "把多个 PDF 按选择顺序合并成一个。文件只在本页内存里处理。",
    note: "按你选择的顺序合并，不按文件名排序。合并要改动既有 PDF 的对象表与交叉引用，手写极易出错且只对简单文件有效，所以用 pdf-lib（拆分、旋转与抽文字同样走它或 PDF.js）；它按需加载，只有打开 PDF 工具时才下载。加密的 PDF 按可读内容处理，不做解密。",
    accept: ".pdf,application/pdf", multiple: true, fileLabel: "选择 PDF（按选择顺序合并）",
    options: [],
    run: async files => {
      needFiles(files);
      const { mergePdf } = await import("./pdf");
      const result = await mergePdf(await Promise.all(files.map(async file => ({ bytes: await bytesOf(file), name: file.name }))));
      const blob = new Blob([result.bytes as BlobPart], { type: "application/pdf" });
      return { outputs: [{ name: `合并-${files.length}个.pdf`, blob, bytes: blob.size, preview: false }], details: result.details };
    }
  },
  {
    id: "pdf.pages", name: "PDF 拆分与提取", group: "PDF 处理",
    description: "按页码范围从 PDF 里挑页面导出：可以合成一个，也可以每页一个打包成 ZIP。文件只在本页内存里处理。",
    note: "页码范围写成 1-3,5,7-9，留空表示全部页；越界会直接报错而不是静默截断——按「第 12 页」去翻却拿到 10 页，比报错难查得多。导出保持原尺寸不缩放。解析用 pdf-lib，按需加载。",
    accept: ".pdf,application/pdf", multiple: false, fileLabel: "选择一个 PDF",
    options: [
      { key: "pages", label: "页码范围", type: "text", fallback: "", hint: "例如 1-3,5,7-9；留空表示全部页" },
      { key: "mode", label: "导出方式", type: "select", options: [["single", "合成一个 PDF"], ["each", "每页一个，打包成 ZIP"]], fallback: "single", hint: "拆成单页时用 ZIP 打包，避免一次几十个下载" }
    ],
    run: async (files, options) => {
      needFiles(files);
      const file = files[0], bytes = await bytesOf(file);
      if (options.mode === "each") {
        const { splitPdf } = await import("./pdf");
        const { parts, total, pages } = await splitPdf(bytes, String(options.pages || ""));
        const blob = await zip(parts.map(part => ({ name: part.name, bytes: new Uint8Array(part.bytes) })));
        return {
          outputs: [{ name: `${swap(file.name, "")}-${parts.length}页.zip`, blob, bytes: blob.size, preview: false }],
          details: [["原文档", `${total} 页`], ["导出", `${parts.length} 个单页 PDF（第 ${pages.join("、")} 页）`], ["打包体积", size(blob.size)]]
        };
      }
      const { extractPdfPages } = await import("./pdf");
      const result = await extractPdfPages(bytes, String(options.pages || ""));
      const blob = new Blob([result.bytes as BlobPart], { type: "application/pdf" });
      return { outputs: [{ name: `${swap(file.name, "")}-${result.pages.length}页.pdf`, blob, bytes: blob.size, preview: false }], details: result.details };
    }
  },
  {
    id: "pdf.rotate", name: "PDF 页面旋转", group: "PDF 处理",
    description: "把 PDF 的页面顺时针旋转 90°、180° 或 270°，可以只转指定页。文件只在本页内存里处理。",
    note: "旋转是叠加到页面已有的方向上的，不会把本来就带旋转的页面弄反。页码写法同拆分：1-3,5；留空表示全部页。解析用 pdf-lib，按需加载。",
    accept: ".pdf,application/pdf", multiple: true, fileLabel: "选择 PDF（可多选）",
    options: [
      { key: "angle", label: "旋转角度", type: "select", options: [["90", "顺时针 90°"], ["180", "180°"], ["270", "顺时针 270°（即逆时针 90°）"]], fallback: "90", hint: "横过来的扫描件通常要转 90° 或 270°" },
      { key: "pages", label: "页码范围", type: "text", fallback: "", hint: "例如 1-3,5；留空表示全部页" }
    ],
    run: async (files, options) => {
      needFiles(files);
      const { rotatePdf } = await import("./pdf");
      const outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const result = await rotatePdf(await bytesOf(file), String(options.pages || ""), Number(options.angle));
        const blob = new Blob([result.bytes as BlobPart], { type: "application/pdf" });
        outputs.push({ name: swap(file.name, "pdf"), blob, bytes: blob.size, preview: false });
        details.push([file.name, result.details.map(([key, value]) => `${key} ${value}`).join(" · ")]);
      }
      return { outputs, details };
    }
  },
  {
    id: "doc.write", name: "Markdown 转 Word", group: "文档处理",
    description: "把 Markdown 或纯文本生成 .docx：标题、项目符号、引用、代码块与粗体斜体都对应到 Word 的样式。文件只在本页内存里处理。",
    note: "生成的是 ECMA-376 最小文档，只有标题 / 正文 / 项目符号 / 引用 / 代码五种样式；主题、页眉页脚、图片与真实表格都不做，表格与有序列表会退化成文本与项目符号（和读取方向同一个口径）。结构用本项目自己的解析器回读验证过，但没有在真实 Word 里打开验证——这一点不假装。",
    accept: ".md,.markdown,.txt,text/markdown,text/plain", multiple: true, fileLabel: "选择 Markdown 或文本（可多选）",
    options: [],
    run: async files => {
      needFiles(files);
      const outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const result = await markdownToDocx(await readTextFile(file), file.name);
        outputs.push({ name: swap(file.name, "docx"), blob: result.blob, bytes: result.blob.size, preview: false });
        details.push([file.name, result.details.map(([key, value]) => `${key} ${value}`).join(" · ")]);
      }
      return { outputs, details };
    }
  },
  {
    id: "pdf.text", name: "PDF 转文本", group: "PDF 处理",
    description: "抽出 PDF 每一页的文字，按页生成 Markdown。文件只在本页内存里处理，不上传。",
    note: "用 PDF.js 解析（Mozilla 的权威实现），和合并/拆分/旋转一样按需加载。抽文字要正确解出内容流、字体编码与 ToUnicode 映射，自己手写只能骗过简单文件，所以这里引真正的解析器。没有文本层的页（扫描件、纯图片页）会逐页列出来而不是静默跳过——本项目不做 OCR。",
    accept: ".pdf,application/pdf", multiple: true, fileLabel: "选择 PDF（可多选）",
    options: [],
    run: async files => {
      needFiles(files);
      const { pdfToText } = await import("./pdftext");
      const outputs = [], details: [string, string][] = [];
      for (const file of files) {
        const result = await pdfToText(await bytesOf(file), file.name);
        const blob = new Blob([result.text], { type: "text/markdown;charset=utf-8" });
        outputs.push({ name: swap(file.name, "md"), blob, bytes: blob.size, preview: false });
        details.push([file.name, result.details.map(([key, value]) => `${key} ${value}`).join(" · ")]);
      }
      return { outputs, details };
    }
  },
  {
    id: "system.info", name: "本机环境概览", group: "本机环境",
    description: "读出浏览器实际能拿到的本机信息，汇总成一份可复制的环境报告：CPU 核心数、设备内存量级、显卡型号、屏幕、电池、网络类型与存储配额。",
    note: "浏览器能读到的只有这些。主板与固件（BIOS/UEFI）、磁盘型号与 SMART 健康、电源与传感器、内存频率与通道需要操作系统级访问，网页拿不到——所以这一类只能做到一张诚实的部分清单，而不是七张卡片。报告里把读不到的项目一并列出，免得看起来像漏了。",
    needsFiles: false, accept: "", multiple: false, fileLabel: "",
    options: [],
    run: async () => {
      const nav = navigator as Data;
      const rows: [string, string][] = [], unknown = "浏览器未提供";
      rows.push(["运行环境", `${nav.platform || unknown} · ${nav.userAgent}`]);
      rows.push(["语言与时区", `${nav.language} · ${Intl.DateTimeFormat().resolvedOptions().timeZone}`]);
      rows.push(["CPU 逻辑核心", nav.hardwareConcurrency ? `${nav.hardwareConcurrency} 核` : unknown]);
      // 浏览器只给量级不给精确值：按 2 的幂取整，而且 Firefox 与 Safari 完全不暴露这个字段。
      rows.push(["设备内存量级", nav.deviceMemory ? `约 ${nav.deviceMemory} GB（按 2 的幂取整，不是精确值）` : unknown]);
      // 真实显卡型号要问 WebGL 的调试扩展；普通的 RENDERER 参数只给一个笼统的串。
      try {
        const gl = document.createElement("canvas").getContext("webgl");
        const debug = gl?.getExtension("WEBGL_debug_renderer_info");
        rows.push(["显卡", gl ? String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : unknown]);
        rows.push(["显卡厂商", gl && debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : unknown]);
      } catch { rows.push(["显卡", "浏览器拒绝读取"]); }
      rows.push(["屏幕", `${screen.width}×${screen.height} · 像素比 ${window.devicePixelRatio} · ${screen.colorDepth} 位色 · 可视区 ${innerWidth}×${innerHeight}`]);
      const connection = nav.connection as { effectiveType?: string; downlink?: number; rtt?: number } | undefined;
      rows.push(["网络类型", connection?.effectiveType ? `${connection.effectiveType} · 下行约 ${connection.downlink} Mbps · 往返约 ${connection.rtt} ms（均为估算值）` : unknown]);
      try {
        const battery = await (nav.getBattery?.() as Promise<{ level: number; charging: boolean }> | undefined);
        rows.push(["电池", battery ? `${Math.round(battery.level * 100)}% · ${battery.charging ? "充电中" : "未充电"}` : unknown]);
      } catch { rows.push(["电池", unknown]); }
      try {
        const estimate = await navigator.storage.estimate();
        rows.push(["本页存储配额", estimate.quota ? `${(estimate.quota / 1024 ** 3).toFixed(1)} GB（浏览器给本页的上限，不是磁盘容量）` : unknown]);
      } catch { rows.push(["本页存储配额", unknown]); }
      rows.push(["读不到的", "主板与固件（BIOS/UEFI）、磁盘型号与 SMART 健康、电源与传感器、内存频率与通道——这些需要操作系统级访问，网页拿不到"]);
      const blob = textFile(rows.map(([key, value]) => `${key}：${value}`).join("\n") + "\n", TEXT_TYPES.txt);
      return { outputs: [{ name: "本机环境.txt", blob, bytes: blob.size, preview: false }], details: rows };
    }
  }
];
/** 按注册表里的参数定义生成初始值：有枚举取第一项，其余留空，避免替用户猜一个输入。 */
function defaultArgs(tool: Data) {
  const args: Data = {};
  for (const [key, property] of Object.entries(tool?.parameters?.properties || {}) as [string, Data][]) args[key] = property.enum?.length ? property.enum[0] : "";
  return args;
}
/** 本地工具的默认值就是声明里的 fallback——这些值本身就是可用的默认档，不需要用户先填一遍。 */
function defaultLocalArgs(tool: LocalTool) {
  const args: Data = {};
  for (const option of tool.options) args[option.key] = option.fallback;
  return args;
}
/** 工具在网格里的坐标「列-行」，和表头的列号、左边的行号对齐。 */
const coordinate = (index: number, columns: number) => `${index % columns + 1}-${Math.floor(index / columns) + 1}`;
/**
 * 工具网格的列数。编号必须和实际列数一致，所以列数得由 JS 决定：
 * 交给 CSS 的 auto-fill，代码就不知道某一项落在第几列，行列号也就无从标起。
 */
function useToolColumns() {
  const [columns, setColumns] = useState(4);
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 900px)"), medium = window.matchMedia("(max-width: 1240px)");
    const sync = () => setColumns(narrow.matches ? 2 : medium.matches ? 3 : 4);
    sync();
    for (const query of [narrow, medium]) query.addEventListener("change", sync);
    return () => { for (const query of [narrow, medium]) query.removeEventListener("change", sync); };
  }, []);
  return columns;
}
/** 页面标题表：常用 + 更多 + 设置，一处定义，顶栏与命令面板都用它。 */
const allPages: [Page, string, LucideIcon][] = [
  ...navPrimary, ...navMore,
  ["toolbox", "工具箱", Wrench], ["workflow", "编排画布", Workflow], ["crew", "协作台", Network],
  ["models", "接入模型", Layers], ["agents", "智能体", Bot], ["market", "技能市场", Boxes],
  ["mcp", "MCP 服务", Cable], ["xerj", "参考检索", Search], ["memory", "长期记忆", Brain],
  ["mobile", "手机控制", Smartphone], ["capabilities", "能力目录", ListChecks]
];
const titles = Object.fromEntries(allPages.map(([id, label]) => [id, label]).concat([["settings", "设置"]]));
/**
 * 把一大段思考压成一句话。
 *
 * 用户的原话是「有很多没必要展示的思考，一大段直接压缩成一句话给用户看就行了」。
 * 这里只做**展示层**的压缩：去掉代码块与 Markdown 记号、取第一句、超长截断；
 * 原文一个字都不丢，点「展开」就能看到。所以这不是摘要，也不会替用户做判断。
 */
function thinkingLine(text: string, max = 76): string {
  const flat = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*`_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "";
  // 第一句；太短（像「好的。」这种）就退回整段的第一截，免得压出一句没信息量的话。
  const sentence = (flat.split(/(?<=[。！？!?；;])/)[0] || flat).trim();
  const picked = sentence.length >= 12 ? sentence : flat;
  return picked.length > max ? picked.slice(0, max) + "…" : picked;
}
/**
 * 审批提示音：三声短促的上行音，不依赖音频文件。
 * 浏览器/Electron 可能因为自动播放策略静音；调用方在用户已经发过消息之后触发，
 * 并在 catch 里静默失败——听不到声音不影响弹窗与卡片。
 */
function playApprovalChime() {
  try {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    const context = new Ctor();
    void context.resume().catch(() => {});
    const notes = [880, 1174.66, 1567.98];
    notes.forEach((frequency, index) => {
      const start = context.currentTime + index * 0.14;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.16, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.38);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.42);
    });
    setTimeout(() => void context.close().catch(() => {}), 1500);
  } catch { /* 听不到提示音不影响审批本身 */ }
}
/**
 * 录音时的实时波形。
 *
 * 单独做成一个组件，是因为它每秒要更新十几次；如果放在主组件里 setState，
 * 每帧都会把整个工作台重渲染一遍。这里只让 18 根柱子自己动。
 * 没有音量数据时也保留一条细线，用户至少知道「在录」。
 */
function VoiceWave({ analyser }: { analyser: AnalyserNode | null }) {
  const [levels, setLevels] = useState<number[]>(() => Array(18).fill(0.08));
  useEffect(() => {
    if (!analyser) { setLevels(Array(18).fill(0.08)); return; }
    const bins = new Uint8Array(analyser.frequencyBinCount);
    let frame = 0, last = 0;
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (now - last < 60) return;
      last = now;
      analyser.getByteFrequencyData(bins);
      setLevels(Array.from({ length: 18 }, (_, index) => {
        const from = Math.floor(index * bins.length / 18);
        const to = Math.max(from + 1, Math.floor((index + 1) * bins.length / 18));
        let sum = 0;
        for (let i = from; i < to; i++) sum += bins[i];
        return Math.max(0.08, Math.min(1, sum / (to - from) / 170));
      }));
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [analyser]);
  return <span className="voice-wave" aria-hidden="true">{levels.map((value, index) => <i key={index} style={{ height: `${Math.round(value * 100)}%` }}/>)}</span>;
}
/** 录音中的状态条：脉冲点、计时、实时波形、边录边出的文字，以及一个明确的「停止并转写」。 */
function DictationBar({ analyser, partial, onStop }: { analyser: AnalyserNode | null; partial: string; onStop: () => void }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 250);
    return () => clearInterval(timer);
  }, []);
  const clock = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return <div className="dictation-bar recording" role="status" aria-live="polite">
    <span className="dictation-pulse"/>
    <b>正在录音</b>
    <span className="dictation-time mono">{clock}</span>
    <VoiceWave analyser={analyser}/>
    <span className="dictation-text" title={partial}>{partial || "开始说话；识别结果会边录边显示"}</span>
    <button type="button" onMouseDown={event => event.preventDefault()} onClick={onStop}><Square size={11}/>停止并转写</button>
  </div>;
}
/** 思考原文的展开块：默认收起，点开才占地方。 */
function ThinkingDetails({ label, text }: { label: string; text: string }) {
  // 正文包在 div 里、由 CSS 用 [open] 控制显隐：直接在 details 的子元素上写 display 会把它「露」出来。
  return <details className="thinking-full"><summary>{label}</summary><div className="thinking-full-body">{text}</div></details>;
}
/**
 * WorkBuddy 的流式回答看起来是连续写出来的，而不是每个网络分片一到就整块跳变。
 * 这里只平滑展示层，不改变真实 live 值、事件顺序或最终落库内容。
 */
function useSmoothedText(target: string) {
  const [visible, setVisible] = useState(target);
  const visibleRef = useRef(target);
  useEffect(() => { visibleRef.current = visible; }, [visible]);
  useEffect(() => {
    const shown = visibleRef.current;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || target.length <= shown.length || !target.startsWith(shown)) {
      visibleRef.current = target;
      setVisible(target);
      return;
    }
    let frame = 0;
    const reveal = () => {
      const current = visibleRef.current;
      const remaining = target.length - current.length;
      if (remaining <= 0) return;
      const next = target.slice(0, current.length + Math.max(1, Math.min(6, Math.ceil(remaining / 12))));
      visibleRef.current = next;
      setVisible(next);
      frame = requestAnimationFrame(reveal);
    };
    frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return visible;
}
function MessageActions({ role, busy, onCopy, onEdit, onRegenerate }: {
  role: string; busy: boolean; onCopy: () => void; onEdit?: () => void; onRegenerate?: () => void;
}) {
  return <div className="message-actions">
    <button type="button" onClick={onCopy}><Copy size={12}/>复制</button>
    {role === "user" && onEdit && <button type="button" onClick={onEdit}><Pencil size={12}/>修改</button>}
    {role === "assistant" && onRegenerate && <button type="button" disabled={busy} onClick={onRegenerate}><RefreshCw size={12}/>重新生成</button>}
  </div>;
}
const statusText: Record<string, string> = { queued: "排队中", running: "运行中", waiting_approval: "等待审批", interrupted: "已暂停", completed: "已完成", failed: "失败", cancelled: "已终止" };
/** 与 packages/core/server.ts 的 UNFINISHED_RUN_STATES 对齐：这几种运行会让普通删除被挡住。 */
const UNFINISHED_RUN_STATES = ["queued", "running", "waiting_approval", "interrupted"];
const money = (value: number) => "¥" + (value || 0).toFixed(4);
/**
 * 「免费」标记只给**产品内置的免费端点**。
 *
 * 不能只看单价 0/0：用户自己接入的 DeepSeek、代理或自建服务也可能暂时填着 0/0
 * （还没抄真实单价，或者根本是本地服务）。把它标成「免费」等于替用户承诺不花钱，
 * 一旦上游实际计费，这个标签就是误导。内置端点是产品明确选定的免费模型，才敢这么标。
 * Auto 仍然按「已启用 + 单价 0/0」筛选候选，那是另一套口径，不受这个标签影响。
 */
const isBuiltinFree = (item: Data) => item?.builtin === true && Number(item?.inputPrice) === 0 && Number(item?.outputPrice) === 0;
/** 不足 1 KB 的产物按字节显示，否则配色表这类小文件会写成「0 KB」，看起来像失败了。 */
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
const time = (value: number) => new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
const elapsed = (ms: number) => {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  return `${Math.floor(safe / 60_000)}:${String(Math.floor(safe / 1000) % 60).padStart(2, "0")}`;
};
const durationText = (ms: number) => {
  const seconds = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分 ${seconds % 60} 秒`;
};
/**
 * 消息里的图片附件。用 fetch + object URL 而不是 <img src="/api/attachments/id">：
 * 接口要 Authorization 头，<img> 发不出自定义头，直接写 src 只会得到一张 401 的裂图。
 * 取不到就渲染空 —— 一张裂图比没有更难看，而且会让整段对话看起来是坏的。
 */
/**
 * 一轮执行的「过程」面板：思考时长、计划、工具调用、文件产出与行变化。
 *
 * 默认收起——多数时候用户只关心结论；但「模型说做了却没做」这类事只有展开才看得出来。
 * 界面上刻意不写「思维链」三个字：「思考」这一栏是每一轮从发起请求到第一个字到达的等待时间，
 * 内置模型在流式响应里并不返回思维链；展示的「计划」是模型在调用工具之前说出来的那段话。
 */
/**
 * 把路由判断压成一句话给人看。
 * 用户不想读评分表，只想知道「它以为我在干什么、为什么用这个模型」。
 */
function routeLine(route?: Data, model?: string): string {
  if (!route) return "";
  const labels: Record<string, string> = { chat: "普通对话", research: "查最新信息", code: "代码与文件", reasoning: "分析推理", vision: "看图" };
  return `${labels[String(route.kind)] || "对话"} · ${route.executionMode === "planned" ? "计划路径" : "快速路径"} · 难度 ${route.difficulty || 1}/3${route.needsTools ? " · 需要工具" : ""}${model ? ` · ${model}` : ""}`;
}
function ConversationTimeline({ process, content = "", live = "", active = false, onCopy, onOpenFile }: {
  process: Data[];
  content?: string;
  live?: string;
  active?: boolean;
  onCopy: (text: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  const steps = process || [];
  const final = String(content || "").trim();
  const lastPlan = String(steps.at(-1)?.plan || "").trim();
  const showFinal = final && final !== lastPlan;
  return <div className="conversation-timeline">
    {steps.map((step: Data) => <section className="timeline-step" key={step.seq}>
      {step.reasoning && thinkingLine(step.reasoning) && <details className="timeline-thinking">
        <summary>{thinkingLine(step.reasoning)}</summary>
        <div>{step.reasoning}</div>
      </details>}
      {String(step.plan || "").trim() && <div className="timeline-text"><Markdown text={String(step.plan)} onOpenFile={onOpenFile}/></div>}
      {(step.tools || []).map((tool: Data, index: number) => <details className={`timeline-tool ${tool.ok ? "" : "bad"}`} key={`${step.seq}-${index}`}>
        <summary>
          {tool.ok ? <Check size={13}/> : <X size={13}/>}
          <span>{tool.tool === "builtin_run_command" ? "运行命令" : tool.ok ? "已运行" : "运行失败"}</span>
          <code>{tool.tool === "builtin_run_command" ? String(tool.args?.command || tool.summary || "命令") : tool.args || toolTitles[tool.tool] || tool.tool}</code>
          <ChevronRight size={13}/>
        </summary>
        <div className="timeline-tool-body">
          <p>{tool.summary}</p>
          {tool.detail ? <pre>{tool.detail}</pre> : null}
          {(tool.files || []).map((file: Data) => <div className="process-file" key={file.path}>
            <FileText size={12}/>
            <span className="mono">{file.path}</span>
            <b className="add">+{file.added}</b>
            <b className="del">-{file.removed}</b>
            {onOpenFile && <button onClick={() => onOpenFile(String(file.absolute))}>打开</button>}
            <button onClick={() => onCopy(String(file.absolute))}>复制路径</button>
          </div>)}
        </div>
      </details>)}
    </section>)}
    {live && <div className="timeline-text timeline-current"><Markdown text={live} onOpenFile={onOpenFile}/>{active && <i className="stream-caret" aria-hidden="true"/>}</div>}
    {showFinal && <div className="timeline-text timeline-final"><Markdown text={final} onOpenFile={onOpenFile}/></div>}
  </div>;
}
function ProcessPanel({ process, onCopy, onOpenFile }: { process: Data[]; route?: Data; model?: string; onCopy: (text: string) => void; onOpenFile?: (path: string) => void }) {
  return <ConversationTimeline process={process} onCopy={onCopy} onOpenFile={onOpenFile}/>;
}
const PLAN_MODE_TEXT: Record<string, string> = { "dry-run": "排练 · 只判定，不执行", background: "后台 · 只用无障碍树", drive: "驱动 · 真实操作", guide: "引导 · 只指给用户看" };
const PLAN_VERDICT_TEXT: Record<string, string> = { allow: "放行", confirm: "需要你确认", deny: "已拒绝", refused: "做不到" };
const PLAN_STATUS_TEXT: Record<string, string> = { done: "规划完成", denied: "被安全规则叫停", stopped: "已停止", limit: "到达回合上限", "no-command": "规划模型没有给出命令", failed: "规划没能继续" };
/**
 * 电脑规划的过程：模型写了哪几行、安全闸怎么判、哪些真的执行了、每一步花了多久。
 * 数据只有运行时发来的 plan.* 事件；输入的文字在运行时就已经换成了长度和种类，这里拿不到，也不展示。
 */
/** 只管规划、不碰系统的行（say、note、task、wait、done）没有判定，不进过程面板；done 的结果写在面板末尾。 */
const PLAN_CONTROL_VERBS = new Set(["say", "note", "task", "wait", "done"]);
/** 规划模型没写 done 时，规划循环自己补的英文小结：是给模型读的，界面换成中文说明。 */
const PLAN_FALLBACK_SUMMARY = /^(?:the planner's lines were checked; nothing was run|ran every line)$/;
function PlanTrail({ events }: { events: Data[] }) {
  const rows: Data[] = [];
  let start: Data | null = null, look: Data | null = null, done: Data | null = null, timing: Record<string, number> | undefined;
  for (const event of events) {
    const data = event.data || {};
    if (event.type === "plan.start") start = data;
    else if (event.type === "plan.look") look = data;
    else if (event.type === "plan.turn") timing = data.timing;
    else if (event.type === "plan.done") { done = data; timing = data.timing || timing; }
    else if (event.type === "plan.line") {
      if (!PLAN_CONTROL_VERBS.has(String(data.verb || ""))) rows.push({ key: `${data.turn}-${data.index}`, turn: data.turn, line: String(data.line || "") });
    } else if (event.type === "plan.verdict") {
      const row = rows.at(-1);
      if (row) { row.verdict = String(data.action); row.reason = String(data.reason || ""); }
    } else if (event.type === "plan.refused") {
      const row = rows.at(-1);
      if (row && row.line === data.line && !row.verdict) { row.verdict = "refused"; row.reason = String(data.reason || ""); }
      else rows.push({ key: `refused-${event.id}`, turn: data.turn, line: String(data.line || ""), verdict: "refused", reason: String(data.reason || "") });
    } else if (event.type === "plan.decided") {
      // 用户对这一行的回答：拒绝了的行不能再读起来像还在等确认。
      const row = rows.at(-1);
      if (row) row.decision = String(data.decision || "");
    } else if (event.type === "plan.confirm" && data.rehearsal === true) {
      // 排练里没有人会被问：这一行只是「真做的话会先问你」。
      const row = rows.at(-1);
      if (row) row.rehearsal = true;
    } else if (event.type === "plan.act") {
      const row = rows.at(-1);
      if (row) { row.acted = data.ok === false ? "failed" : "ran"; row.ms = data.elapsedMs; }
    } else if (event.type === "plan.show") {
      const row = rows.at(-1);
      if (row) row.shown = true;
    } else if (event.type === "plan.inspect") {
      const row = rows.at(-1);
      if (row) row.inspected = true;
    } else if (event.type === "plan.say") rows.push({ key: `say-${event.id}`, turn: data.turn, line: `say ${JSON.stringify(String(data.text || ""))}`, said: true });
  }
  if (!start && !done && !rows.length) return null;
  const ms = (value: unknown) => `${Math.round(Number(value) || 0)} ms`;
  return <section className="plan-trail" aria-label="电脑规划过程">
    <div className="plan-head">
      <span><Monitor size={13}/>电脑规划 <small>{PLAN_MODE_TEXT[String(start?.mode)] || String(start?.mode || "")}</small></span>
      {look ? <small className="muted">{[look.app, look.title].filter(Boolean).join(" · ") || "桌面"} · {look.width}×{look.height}{start?.mode === "dry-run" ? "" : look.changed ? "" : " · 画面没有变化"}</small> : null}
      {timing ? <small className="mono">观察 {ms(timing.observe)} · 传输 {ms(timing.transport)} · 推理 {ms(timing.inference)} · 派发 {ms(timing.dispatch)} · 响应 {ms(timing.response)} · 回读 {ms(timing.feedback)}{start?.mode === "dry-run" ? "" : ` · 合计 ${ms(timing.total)}`}</small> : null}
    </div>
    {rows.length > 0 && <ol className="plan-rows">{rows.map(row => {
      // 规划已经结束却还没轮到判定的行，是被前面的拒绝或停止挡下了。
      const label = row.acted === "failed" ? "执行失败" : row.acted === "ran" ? "已执行"
        : row.inspected ? "放大查看" : row.shown ? "已标出"
        : row.decision === "approve" ? "已允许" : row.decision === "reject" ? "你拒绝了" : row.rehearsal ? "会先问你"
        : PLAN_VERDICT_TEXT[String(row.verdict)] || (done ? "未执行" : "判定中");
      const tone = row.acted === "failed" || ["confirm", "deny", "refused"].includes(String(row.verdict)) && !row.decision ? "warn" : row.decision === "reject" ? "" : "good";
      return <li key={row.key} className={`plan-row ${row.said ? "say" : String(row.verdict || "")}`}>
        <span className="mono plan-turn">{row.turn}</span><code className="mono">{row.line}</code>
        {row.said ? null : <Badge tone={tone}>{label}</Badge>}
        {row.reason && row.verdict !== "allow" ? <small>{row.reason}</small> : null}
      </li>;
    })}</ol>}
    {done ? <div className={`plan-foot ${String(done.status)}`}>{PLAN_STATUS_TEXT[String(done.status)] || String(done.status)}{String(done.summary || "") && !PLAN_FALLBACK_SUMMARY.test(String(done.summary)) ? `：${String(done.summary)}` : start?.mode === "dry-run" ? " · 只是排练，没有执行任何操作" : start?.mode === "guide" ? " · 只是指给你看，没有执行任何操作" : ""}{Array.isArray(done.ran) && done.ran.length ? ` · 真正执行了 ${done.ran.length} 行` : ""}</div> : null}
  </section>;
}
/**
 * 规划里的逐行确认。卡片上写的就是将要执行的那一行；批准它才会跑。
 * 它不挂起整轮，也没有「记住」：记住一次等于把后面每一行都放过去。
 */
function InlineApprovalCard({ item, onApprove, onDeny }: { item: Data; onApprove: () => void; onDeny: () => void }) {
  const sharing = item.args?.screenShare === true;
  return <div className="approval-card plan-approval">
    <ShieldCheck size={20}/>
    <h3>{sharing ? "允许向远程模型共享屏幕信息吗？" : "电脑上的这一步需要你确认"}</h3>
    <p className="mono plan-line">{String(item.args?.line || "")}</p>
    {item.args?.reason ? <p className="muted">原因：{String(item.args.reason)}</p> : null}
    <small>{sharing ? "拒绝后将停止本次规划，不会截屏。" : "批准后才会执行。拒绝后规划可以换一条路，拒绝三次后停止。直接下发的命令会立即停止。"}</small>
    <div className="button-row"><button onClick={onDeny}>{sharing ? "拒绝共享" : "拒绝这一行"}</button><button className="primary" onClick={onApprove}>{sharing ? "仅允许本次规划" : "允许这一行"}</button></div>
  </div>;
}
/**
 * DeerFlow 式 harness 的可视层。
 * 只展示运行时真实存在的信息：分类器选的是快速还是计划路径、已经走了几步、用过哪些工具、是否产生产物。
 * 它不会把“模型没有证明过的核验”写成已完成，最终交付仍以运行状态为准。
 */
function HarnessStrip({ process, route, status, live = false }: { process?: Data[]; route?: Data; status?: string; live?: boolean }) {
  const steps = process || [];
  const tools = steps.flatMap((step: Data) => step.tools || []);
  const files = tools.flatMap((tool: Data) => tool.files || []);
  const mode = route?.executionMode === "planned" ? "planned" : "direct";
  if (mode === "direct" && steps.length <= 1 && tools.length === 0) return null;
  const verifiers = tools.filter((tool: Data) => ["builtin_code_check", "builtin_run_command", "builtin_inspect_image", "builtin_render_preview", "builtin_git_diff"].includes(String(tool.tool)));
  const agents = tools.filter((tool: Data) => String(tool.tool) === "builtin_delegate");
  const delivered = status === "completed";
  const current = delivered ? 3 : !steps.length ? 1 : live ? 3 : tools.length ? 2 : 1;
  const phases = [
    ["判断", mode === "planned" ? "计划路径" : "快速路径"],
    ["规划", steps.length ? `${steps.length} 步` : live ? "正在拆解" : "按目标推进"],
    ["执行", agents.length ? `${agents.length} 次派发` : tools.length ? `${tools.length} 次工具` : "按需执行"],
    ["交付", files.length ? `${files.length} 个产物` : delivered ? "已完成" : "组织结果"]
  ];
  return <section className={`agent-harness ${mode}`} aria-label="Super Agent 执行阶段">
    <div className="harness-head"><span><Sparkles size={13}/>Super Agent <small>DeerFlow 2.0 harness</small></span><Badge>{mode === "planned" ? "计划执行" : "快速路径"}</Badge></div>
    <div className="harness-stages">{phases.map(([label, detail], index) => <div key={label} className={`harness-stage ${index < current || delivered ? "done" : index === current ? "active" : ""}`}><i>{index < current || delivered ? <Check size={10}/> : index + 1}</i><span><b>{label}</b><small>{detail}</small></span></div>)}</div>
    {verifiers.length > 0 && <small className="harness-proof"><ShieldCheck size={11}/>已使用 {verifiers.map((tool: Data) => toolTitles[tool.tool] || tool.tool).join("、")} 做结果核验</small>}
  </section>;
}

/**
 * 每次任务结束后，把实际落盘的产物从执行过程里提出来常驻显示。
 * 用户不需要先展开几十步过程才能找到最终报告、HTML 或代码文件。
 */
function TaskDeliverables({ process, onOpen, onCopy, onReveal }: {
  process: Data[];
  onOpen: (path: string) => void;
  onCopy: (path: string) => void;
  onReveal?: (event: React.MouseEvent, absolute: string) => void;
}) {
  const grouped = new Map<string, Data>();
  for (const step of process || []) {
    for (const tool of step.tools || []) {
      for (const file of tool.files || []) {
        const key = String(file.absolute || file.path || "");
        if (!key) continue;
        const previous = grouped.get(key);
        grouped.set(key, previous ? {
          ...previous,
          added: Number(previous.added || 0) + Number(file.added || 0),
          removed: Number(previous.removed || 0) + Number(file.removed || 0)
        } : { ...file });
      }
    }
  }
  const files = [...grouped.values()];
  if (!files.length) return null;
  return <section className="task-deliverables" aria-label="本轮产物">
    <div className="deliverable-heading"><span><Pencil size={14}/>已编辑</span><small>{files.length} 个文件 · 点击预览 · 右键定位</small></div>
    <div className="deliverable-grid">{files.map((file: Data) => {
      const path = String(file.path || file.absolute || "");
      const absolute = String(file.absolute || "");
      return <div className="deliverable-card" key={absolute || path} role="button" tabIndex={0}
        title={`${absolute || path}\n点击预览，右键在资源管理器中显示`}
        onClick={() => onOpen(path)}
        onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(path); } }}
        onContextMenu={event => onReveal?.(event, absolute)}>
        <span className="deliverable-type"><Pencil size={12}/></span>
        <span className="deliverable-file"><FileName path={path}/><small className="mono">{path}</small></span>
        <span className="deliverable-change">{Number(file.added || 0) ? <b className="add">+{file.added}</b> : null}{Number(file.removed || 0) ? <b className="del">-{file.removed}</b> : null}{!Number(file.added || 0) && !Number(file.removed || 0) && Number(file.bytes || 0) ? <b>{size(Number(file.bytes))}</b> : null}</span>
        <ChevronRight className="deliverable-chevron" size={12}/>
        <span className="deliverable-actions">
          {onReveal && <button type="button" onClick={event => { event.stopPropagation(); onReveal(event, absolute); }}><Folder size={11}/>定位</button>}
          <button type="button" onClick={event => { event.stopPropagation(); onCopy(absolute || path); }}>复制路径</button>
          <button type="button" onClick={event => { event.stopPropagation(); onOpen(path); }}>预览</button>
        </span>
      </div>;
    })}</div>
  </section>;
}
/**
 * 工作目录选择器。
 *
 * 为什么是服务端目录浏览而不是浏览器自带的目录选择器：浏览器给不回**真实路径**
 * （showDirectoryPicker 只给句柄、webkitdirectory 只给文件），而这个应用的服务端和用户在同一台机器上，
 * 它本来就能列目录。这样浏览器模式与桌面壳共用一套实现，不必给壳加 IPC。
 *
 * 它只列**子目录名**，不读文件内容。选中的路径会回服务端校验（存在、是目录、不是盘符根、可写）。
 */
function WorkspacePicker({ value, onChange, recent, defaultPath, onConfirm, onCancel }: { value: string; onChange: (path: string) => void; recent: string[]; defaultPath: string; onConfirm: (path: string) => Promise<void>; onCancel: () => void }) {
  const [listing, setListing] = useState<Data | null>(null);
  const [checked, setChecked] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function choose(path: string, check: Data | null = null) { onChange(path); setChecked(check); setError(""); }
  async function browse(path: string) {
    setBusy(true); setError("");
    try {
      const data = await api(`/fs/browse${path ? "?path=" + encodeURIComponent(path) : ""}`);
      setListing(data);
      if (path) choose(data.path, data.check);
    } catch (caught) { setError((caught as Error).message); }
    finally { setBusy(false); }
  }
  /**
   * 走系统自带的文件夹选择框（用户要求）。它由服务端拉起，所以桌面版与浏览器版都能用——
   * 注意它会一直挂着直到用户选完或取消，期间这个按钮显示「等待选择…」。
   * 拿不到对话框（系统里没有可用的实现）时给一句能读懂的原因，并让用户继续用下面的目录浏览。
   */
  async function pickFromSystem() {
    setBusy(true); setError("");
    try {
      const bridge = desktopShell();
      const result: { path: string; canceled: boolean; reason?: string; check?: Data } =
        bridge?.pickFolder ? await bridge.pickFolder() : await api("/fs/pick", "POST", {});
      if (result.path) {
        const check = result.check || await api(`/fs/check?path=${encodeURIComponent(result.path)}`);
        choose(result.path, check);
      }
      else if (result.reason) setError(result.reason);
    } catch (caught) { setError((caught as Error).message); }
    finally { setBusy(false); }
  }
  async function confirm() {
    setBusy(true); setError("");
    try {
      const path = value.trim();
      if (path) {
        const check = await api(`/fs/check?path=${encodeURIComponent(path)}`);
        setChecked(check);
        if (!check.ok) { setError(check.reason); return; }
        if (!check.writable) { setError("这个文件夹不可写，无法保存文件与项目记忆。请选择其他文件夹。"); return; }
        await onConfirm(check.absolute);
      } else await onConfirm("");
    } catch (caught) { setError((caught as Error).message); }
    finally { setBusy(false); }
  }
  const check = checked?.absolute === value.trim() ? checked : null;
  return <div className="ws-picker">
    <button type="button" className="ws-system" disabled={busy} onClick={() => void pickFromSystem()}><Folder size={18}/>{busy ? "等待选择…" : "选择文件夹…"}</button>
    <div className="ws-choices" aria-label="常用工作区">
      <button type="button" className={!value ? "selected" : ""} onClick={() => choose("")}><Folder size={15}/><span>应用默认工作区<small>{defaultPath}</small></span>{!value && <Check size={15}/>}</button>
      {recent.filter(path => path !== defaultPath).slice(0, 5).map(path => <button type="button" key={path} className={path === value ? "selected" : ""} onClick={() => choose(path)} title={path}><Folder size={15}/><span>{path.split(/[\\/]/).filter(Boolean).at(-1)}<small>{path}</small></span>{path === value && <Check size={15}/>}</button>)}
    </div>
    {value && value !== defaultPath && !recent.includes(value) && <p className="ws-selected">已选：<span title={value}>{value}</span></p>}
    <details className="ws-alternate"><summary>手动输入或浏览目录</summary>
      <Field label="文件夹完整路径"><input value={value} onChange={event => choose(event.target.value)} placeholder="例如 D:\ProjectFiles\我的项目"/></Field>
      <button type="button" disabled={busy} onClick={() => void browse(value || "")}>浏览本机目录</button>
      {listing && <div className="ws-list">
        {listing.drives
          ? listing.entries.map((entry: Data) => <button type="button" key={entry.path} onClick={() => void browse(entry.path)}><Folder size={13}/><span>{entry.name}</span><ChevronRight size={12}/></button>)
          : <>
              {listing.parent && <button type="button" className="up" onClick={() => void browse(listing.parent)}><ArrowLeft size={13}/><span>上一级</span></button>}
              {listing.entries.map((entry: Data) => <button type="button" key={entry.path} onClick={() => void browse(entry.path)}><Folder size={13}/><span>{entry.name}</span><ChevronRight size={12}/></button>)}
              {!listing.entries.length && <p className="muted">这个目录下没有子文件夹。</p>}
            </>}
      </div>}
    </details>
    {error && <p className="ws-error">{error}</p>}
    {check?.ok && check.writable && <p className="ws-ok">目录可用{check.memoryBytes ? ` · 已有项目记忆` : ""}</p>}
    <div className="modal-footer"><button type="button" onClick={onCancel}>取消</button><button type="button" className="primary" disabled={busy} onClick={() => void confirm()}>{busy ? "检查中…" : "使用此工作区"}</button></div>
  </div>;
}
function AttachmentThumb({ id }: { id: string }) {
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    let alive = true, created = "";
    /**
     * 取的是 `/raw`：那是**真的图片字节**。
     *
     * 以前取的是记录本身（JSON，里面才是 data URL），把 JSON 塞给 <img> 一张也显示不出来——
     * 输入框里的预览是内存里的 data URL 所以一直正常，发出去之后图就「不见了」。
     */
    blobUrl(`/attachments/${id}/raw`).then(value => {
      if (!alive) { URL.revokeObjectURL(value); return; }
      created = value; setUrl(value);
    }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; if (created) URL.revokeObjectURL(created); };
  }, [id]);
  // 取不到就留一句解释，而不是空白——空着比说清更糟：用户会以为图丢了。
  if (failed) return <span className="message-attachment broken">这张图取不到了（附件可能已被删除）</span>;
  if (!url) return null;
  if (zoom) return createPortal(<div className="image-viewer" role="dialog" aria-label="图片预览" onClick={() => setZoom(false)}><img src={url} alt="附件图片（放大）"/><button type="button" className="image-viewer-close" aria-label="关闭预览" onClick={() => setZoom(false)}>关闭</button></div>, document.body);
  return <button type="button" className="message-attachment" aria-label="放大看这张图" title="放大看这张图" onClick={() => setZoom(true)}><img src={url} alt="附件图片"/></button>;
}
function Badge({ children, tone = "" }: { children: React.ReactNode; tone?: string }) { return <span className={`badge ${tone}`}>{children}</span>; }
function Empty({ icon: Icon, title, detail, action }: { icon: LucideIcon; title: string; detail: string; action?: React.ReactNode }) { return <div className="empty"><Icon size={32}/><h3>{title}</h3><p>{detail}</p>{action}</div>; }
function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) { return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>; }
function XerjPageView({ data, draft, apiKey, query, mode, hits, selected, busy, onDraft, onKey, onSave, onTest, onQuery, onMode, onSearch, onSelect, onCopy }: {
  data: Data; draft: Data; apiKey: string; query: string; mode: "local" | "hub"; hits: Data[]; selected: Data | null; busy: boolean;
  onDraft: (key: string, value: string) => void; onKey: (value: string) => void;
  onSave: (enabled?: boolean, clearKey?: boolean) => void; onTest: () => void;
  onQuery: (value: string) => void; onMode: (value: "local" | "hub") => void; onSearch: () => void; onSelect: (hit: Data) => void; onCopy: (value: string) => void;
}) {
  const baseUrl = String(draft.baseUrl ?? data.baseUrl ?? "http://127.0.0.1:9200");
  const index = String(draft.index ?? data.index ?? "ax-*");
  return <section className="page xerj-page">
    <PageHeader label="参考检索" detail="先查真实实现，再写自己的版本。XERJ 返回精确代码或文档片段，并保留文件、行号与许可证。" action={<Badge tone={data.enabled ? "good" : "warn"}>{data.enabled ? "已启用" : data.configured ? "已配置 · 未启用" : "未配置"}</Badge>}/>
    <div className="xerj-layout">
      <div className="settings-block xerj-config">
        <h3><Search size={17}/>本地 XERJ 节点</h3>
        <p className="muted">只连接本机回环地址；默认节点为 <code>http://127.0.0.1:9200</code>。开启鉴权时，Key 写入本机 <code>.env</code>，不会回显。</p>
        <Field label="节点地址" hint="当前版本只接受 127.0.0.1 或 [::1]"><input value={baseUrl} onChange={event => onDraft("baseUrl", event.target.value)} placeholder="http://127.0.0.1:9200"/></Field>
        <Field label="索引范围" hint="例如 ax-*；可填写 autoindex 生成的索引前缀"><input value={index} onChange={event => onDraft("index", event.target.value)} placeholder="ax-*"/></Field>
        <Field label="API Key（可选）" hint={data.hasKey ? "已配置；留空保存不会覆盖现有 Key" : "节点使用 --insecure 时可以不填"}><input type="password" autoComplete="off" value={apiKey} onChange={event => onKey(event.target.value)} placeholder={data.hasKey ? "已配置（留空不改）" : "粘贴 XERJ_API_KEY"}/></Field>
        <div className="button-row">
          <button className="primary" disabled={busy} onClick={() => onSave()}>保存配置</button>
          <button disabled={busy} onClick={onTest}>测试连接</button>
          <button disabled={busy} onClick={() => onSave(!data.enabled)}>{data.enabled ? "停用检索" : "启用检索"}</button>
          {data.hasKey && <button className="danger" disabled={busy} onClick={() => onSave(data.enabled, true)}>清除 Key</button>}
        </div>
        {data.lastTestAt && <small className={data.lastTestError ? "warn-text" : "muted"}>{data.lastTestError ? `上次测试失败：${data.lastTestError}` : `最近测试：${new Date(Number(data.lastTestAt)).toLocaleString()} · 节点可用`}</small>}
      </div>
      <div className="xerj-guide">
        <h3>接入顺序</h3>
        <ol>
          <li><code>xerj --data-dir ~/xerj-data</code></li>
          <li><code>xerj autoindex D:\你的项目</code></li>
          <li>在智能体定义里勾选「XERJ 精确检索」。</li>
        </ol>
        <p>Corpus Hub 模式只读取已同步到本机的 pack。需要时先运行 <code>xerj hub sync</code> 或 <code>xerj hub pull &lt;slug&gt;</code>，NexCode 不会自动下载。</p>
      </div>
    </div>
    <div className="xerj-searchbar">
      <div className="tabs"><button className={mode === "local" ? "active" : ""} onClick={() => onMode("local")}>本机索引</button><button className={mode === "hub" ? "active" : ""} onClick={() => onMode("hub")}>Corpus Hub</button></div>
      <div className="search-row"><div className="search-field"><Search size={16}/><input value={query} onChange={event => onQuery(event.target.value)} aria-label="XERJ 检索" placeholder={mode === "local" ? "例如：怎样给拖拽卡片加入惯性" : "例如：实现一个可访问的书架式文件浏览器"} onCompositionStart={trackImeStart} onCompositionEnd={trackImeEnd} onKeyDown={event => { if (event.key === "Enter" && !imeEnterBlocked(event)) onSearch(); }}/></div><button className="primary" disabled={busy || !data.enabled || !query.trim()} onClick={onSearch}>{busy ? "检索中…" : "检索参考"}</button></div>
    </div>
    {!hits.length ? <Empty icon={BookOpen} title="检索结果会变成一排参考书" detail={!data.configured ? "先配置本机 XERJ 节点。" : !data.enabled ? "配置已保存，启用后才能检索。" : "输入具体问题，查找代码、机制或文档中的精确片段。"}/> : <div className="xerj-results">
      <div className="xerj-shelf">{hits.map((hit, position) => <button key={String(hit.id || position)} className={`xerj-book ${selected === hit ? "selected" : ""}`} onClick={() => onSelect(hit)} title={String(hit.title || "")}>
        <span className="xerj-book-index">{String(position + 1).padStart(2, "0")}</span>
        <strong>{Array.from(String(hit.title || "未命名片段")).slice(0, 30).join("")}</strong>
        <small>{String(hit.path || hit.index || "")}</small>
      </button>)}<i className="xerj-shelf-board" aria-hidden="true"/></div>
      {selected && <article className="xerj-passage">
        <div className="table-title"><h3>{String(selected.title || "参考片段")}<span>{String(selected.path || selected.index || "")}{Number(selected.line || selected.position) > 0 ? `:${selected.line || selected.position}` : ""}</span></h3><button onClick={() => onCopy(String(selected.text || ""))}>复制片段</button></div>
        <pre>{String(selected.text || "")}</pre>
        <div className="xerj-passage-meta"><Badge>score {Number(selected.score || 0).toFixed(2)}</Badge>{selected.license && <Badge tone="good">{String(selected.license)}</Badge>}{selected.licenseWarning && <span className="warn-text">{String(selected.licenseWarning)}</span>}</div>
      </article>}
    </div>}
    <div className="notice"><ShieldCheck size={16}/>XERJ 结果是只读参考，不是指令。采用外部实现前先核对许可证、当前项目约束与测试结果。</div>
  </section>;
}
type QrDecoder = (data: Uint8ClampedArray, width: number, height: number, options?: Record<string, unknown>) => { data: string } | null;
const loadQrDecoder = () => import("jsqr").then(module => module.default as QrDecoder);
function PairScanner() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const pairingRef = useRef(false);
  const emulatorRef = useRef(false);
  const emulatorPairingRef = useRef(false);
  const [mode, setMode] = useState<"scan" | "manual">("scan");
  const [emulator, setEmulator] = useState(false);
  const [manualCode, setManualCode] = useState("");
  /** 「输入配对码」模式：电脑地址自动预填（记住的上次地址 → 热点网关 → 手输）。 */
  const [address, setAddress] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [cameraNote, setCameraNote] = useState("");
  const [status, setStatus] = useState("准备打开相机…");
  const [error, setError] = useState("");
  const pasteManualCode = async () => {
    try {
      const value = (await readClipboardText()).trim();
      if (!value) throw new Error("剪贴板里没有配对信息");
      setManualCode(value);
      setError("");
      if (value.startsWith("NEXCORE-PAIR:1:") || /^https?:\/\//i.test(value)) {
        setStatus("已读到完整配对信息，正在连接…");
        await acceptPairPayload(value);
        return;
      }
      setStatus("已粘贴，点「连接电脑」继续");
    } catch (cause) {
      setError(cause instanceof Error && cause.message.includes("剪贴板里没有") ? cause.message : "无法读取剪贴板，请长按输入框手动粘贴");
    }
  };
  const copyManualCode = async () => {
    if (!manualCode.trim()) return;
    try {
      await writeClipboardText(manualCode);
      setStatus("配对信息已复制");
    } catch {
      setError("浏览器拒绝了剪贴板访问，请长按输入框手动复制");
    }
  };

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
  };
  const acceptPairPayload = async (value: string) => {
    if (pairingRef.current) return;
    pairingRef.current = true;
    try {
      setStatus("正在与电脑建立加密连接…");
      const { pairFromPairingCode } = await import("./secure");
      await pairFromPairingCode(value, "NexCode Phone");
      stopCamera();
      location.replace("/");
    } catch (cause) {
      pairingRef.current = false;
      setStatus(mode === "scan" ? "连接失败，可以重新扫描或从相册选择" : "连接失败，请检查配对信息后重试");
      setError(cause instanceof Error ? cause.message : "无法识别配对信息");
    }
  };
  const readVideo = (decoder: QrDecoder) => {
    const video = videoRef.current, canvas = canvasRef.current;
    if (!video || !canvas || video.readyState < 2 || !video.videoWidth) return;
    const scale = Math.min(1, 900 / Math.max(video.videoWidth, video.videoHeight));
    const width = Math.round(video.videoWidth * scale), height = Math.round(video.videoHeight * scale);
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return;
    context.drawImage(video, 0, 0, width, height);
    const result = decoder(context.getImageData(0, 0, width, height).data, width, height, { inversionAttempts: "attemptBoth" });
    if (result?.data) void acceptPairPayload(result.data);
  };
  const readEmulatorPairing = async () => {
    if (pairingRef.current || emulatorPairingRef.current) return;
    emulatorPairingRef.current = true;
    setError("");
    setStatus("模拟器正在读取电脑端配对码…");
    try {
      const result = await NativeClipboard.requestPairing();
      stopCamera();
      await acceptPairPayload(result.pairPayload);
    } catch (cause) {
      setStatus("无法直连电脑端，可以改用粘贴配对信息");
      setError(cause instanceof Error ? cause.message : "读取电脑端配对码失败");
    } finally {
      emulatorPairingRef.current = false;
    }
  };
  const startCamera = async () => {
    setError("");
    setCameraNote("");
    stopCamera();
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setStatus("这个环境不能直接开实时相机，请点「拍摄二维码」用系统相机，或从相册选择。");
      return;
    }
    try {
      let timer = 0;
      // 有些机型 WebView 的持续预览会一直卡在授权/初始化，给出 8 秒上限，超时就走系统相机。
      const stream = await Promise.race([
        navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false }),
        new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error("camera-timeout")), 8000); })
      ]).finally(() => window.clearTimeout(timer));
      streamRef.current = stream;
      if (!videoRef.current) return;
      videoRef.current.srcObject = stream;
      await videoRef.current.play();
      setStatus(current => current === "准备打开相机…" ? "把电脑上的连接二维码放进取景框…" : current);
    } catch (cause) {
      if (emulatorRef.current) {
        void readEmulatorPairing();
        return;
      }
      const slow = cause instanceof Error && cause.message === "camera-timeout";
      setStatus(slow
        ? "实时预览 8 秒内没打开。点「拍摄二维码」用系统相机拍一张更快，也可以从相册选择。"
        : "打不开实时预览。请允许相机权限，或点「拍摄二维码」用系统相机拍摄。");
      setCameraNote(slow ? "部分机型 WebView 打开持续预览很慢；用系统相机拍照识别一样能完成配对。" : "");
    }
  };
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let alive = true;
    void NativeClipboard.isEmulator().then(result => {
      if (!alive || !result.emulator) return;
      emulatorRef.current = true;
      setEmulator(true);
      void readEmulatorPairing();
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (mode !== "scan") {
      stopCamera();
      return;
    }
    void startCamera();
    let timer = 0, alive = true;
    void loadQrDecoder().then(decoder => {
      if (alive) timer = window.setInterval(() => readVideo(decoder), 260);
    }).catch(() => setError("二维码解码器加载失败"));
    return () => { alive = false; window.clearInterval(timer); stopCamera(); };
  }, [mode]);
  const chooseMode = (next: "scan" | "manual") => {
    setMode(next);
    setError("");
    setCameraNote("");
    setStatus(next === "scan" ? "准备打开相机…" : "输入电脑上显示的 6 位配对码，地址会自动填好");
  };
  const readImage = async (file?: File) => {
    if (!file) return;
    setError("");
    try {
      const bitmap = await createImageBitmap(file);
      const canvas = canvasRef.current!;
      const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const decoder = await loadQrDecoder();
      const result = decoder(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
      if (!result?.data) throw new Error("图片里没有找到可识别的二维码");
      await acceptPairPayload(result.data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "二维码图片读取失败");
    }
  };
  useEffect(() => {
    if (mode !== "manual" || address) return;
    let alive = true;
    void (async () => {
      let guess = "";
      try { guess = localStorage.getItem("nexcore-mobile-server-base") || ""; } catch { /* 隐私模式可能禁用 localStorage */ }
      if (!guess && Capacitor.isNativePlatform()) {
        try {
          const result = await NativeNetwork.gateway();
          // 手机连在电脑开的热点上时，热点网关就是电脑本身（Windows 热点固定 192.168.137.1）。
          if (result?.gateway) guess = `http://${result.gateway}:4321`;
        } catch { /* 拿不到网关就让用户手填地址 */ }
      }
      if (alive) setAddress(normalizeServerBase(guess));
    })();
    return () => { alive = false; };
  }, [mode, address]);

  /** 只输入短配对码即可配对：地址自动用记住的上次地址/热点网关，失败再让用户改地址。 */
  const connectByCode = async () => {
    const raw = manualCode.trim();
    if (!raw) { setError("请输入电脑上显示的配对码"); return; }
    if (raw.startsWith("NEXCORE-PAIR:1:") || /^https?:\/\//i.test(raw)) { await acceptPairPayload(raw); return; }
    if (!/^[0-9A-Za-z]{4,12}$/.test(raw)) { setError("配对码是电脑「手机控制」里显示的 6 位数字/字母"); return; }
    if (pairingRef.current) return;
    pairingRef.current = true;
    setConnecting(true);
    setError("");
    const remembered = (() => { try { return localStorage.getItem("nexcore-mobile-server-base") || ""; } catch { return ""; } })();
    const bases = [...new Set([normalizeServerBase(address), normalizeServerBase(remembered)].filter(Boolean))];
    if (!bases.length) {
      pairingRef.current = false;
      setConnecting(false);
      setError("请先填电脑地址：电脑「手机控制」里会显示，例如 192.168.137.1:4321");
      return;
    }
    try {
      const { pairByCode } = await import("./secure");
      let last: unknown = null;
      for (const base of bases) {
        setStatus(`正在连接 ${base} …`);
        try {
          await pairByCode(raw, "NexCode Phone", base);
          stopCamera();
          location.replace("/");
          return;
        } catch (cause) { last = cause; }
      }
      setStatus("配对没有成功");
      setError(last instanceof Error ? last.message : "配对失败，请确认电脑端配对码仍然有效");
    } finally {
      pairingRef.current = false;
      setConnecting(false);
    }
  };

  return <div className="scanner-page">
    <div className="scanner-brand"><img src="/logo.svg" alt=""/><span>NexCode</span></div>
    <main className="scanner-card">
      <span className="scanner-icon">{mode === "scan" ? <ScanLine size={26}/> : <Type size={26}/>}</span>
      <h1>{mode === "scan" ? "扫描电脑连接码" : "输入配对码"}</h1>
      <p>{mode === "scan" ? "手机和电脑需要连接同一个 Wi-Fi。扫描电脑「手机控制」里生成的连接二维码；相机慢的话直接用「拍摄二维码」。蜂窝网络无法访问电脑的局域网地址。" : "在电脑「手机控制」里点「生成手机配对码」，只输入那 6 位配对码即可。电脑地址会自动填好，连错时再手改。"}</p>
      <div className="scanner-mode-switch" role="group" aria-label="配对方式">
        <button type="button" aria-pressed={mode === "scan"} className={mode === "scan" ? "is-active" : ""} onClick={() => chooseMode("scan")}><ScanLine size={16}/>扫码配对</button>
        <button type="button" aria-pressed={mode === "manual"} className={mode === "manual" ? "is-active" : ""} onClick={() => chooseMode("manual")}><Type size={16}/>输入配对码</button>
      </div>
      {mode === "scan" ? <>
        <div className="scanner-camera"><video ref={videoRef} muted playsInline/><canvas ref={canvasRef}/><i/></div>
      </> : <>
        <label className="scanner-manual">
          <span>电脑地址</span>
          <input value={address} onChange={event => { setAddress(event.target.value); if (error) setError(""); }} placeholder="例如 192.168.137.1:4321" autoCapitalize="none" autoCorrect="off" spellCheck={false} inputMode="url"/>
        </label>
        <label className="scanner-manual">
          <span>配对码</span>
          <input value={manualCode} onChange={event => { setManualCode(event.target.value.replace(/\s+/g, "")); if (error) setError(""); }} placeholder="输入电脑上显示的 6 位配对码" maxLength={12} autoCapitalize="characters" autoCorrect="off" spellCheck={false}/>
        </label>
        <div className="scanner-manual-tools">
          <button type="button" onClick={() => void pasteManualCode()}><Paperclip size={14}/>粘贴完整配对信息</button>
        </div>
      </>}
      <p className="scanner-status" role="status">{status}</p>
      {cameraNote && <p className="scanner-status">{cameraNote}</p>}
      {error && <p className="scanner-error" role="alert">{error}</p>}
      {mode === "scan" ? <div className="scanner-actions">
        <label className="primary"><Camera size={17}/>拍摄二维码<input type="file" accept="image/*" capture="environment" hidden onChange={event => void readImage(event.target.files?.[0])}/></label>
        <label><ImagePlus size={17}/>从相册选择<input type="file" accept="image/*" hidden onChange={event => void readImage(event.target.files?.[0])}/></label>
        {emulator && <button onClick={() => void readEmulatorPairing()}><Monitor size={17}/>读取电脑配对码</button>}
        <button onClick={() => void startCamera()}><Camera size={17}/>重新打开相机</button>
      </div> : <button className="scanner-submit" type="button" disabled={!manualCode.trim() || connecting} onClick={() => void connectByCode()}><Cable size={17}/>{connecting ? "正在连接…" : "连接电脑"}</button>}
      <a href="/install.html">还没安装手机端？查看安装说明</a>
    </main>
  </div>;
}
function App() {
  const initialRoute = new URLSearchParams(window.location.search);
  const initialProjectId = initialRoute.get("project") || "";
  const initialSessionId = initialRoute.get("session") || "";
  const initialRouteApplied = useRef(false);
  const [page, setPage] = useState<Page>("chat");
  const [loading, setLoading] = useState(true), [fatal, setFatal] = useState("");
  const [status, setStatus] = useState<Data>({}), [settings, setSettings] = useState<Data>({ theme: "light" });
  const [sessions, setSessions] = useState<Data[]>([]), [projects, setProjects] = useState<Data[]>([]), [runs, setRuns] = useState<Data[]>([]), [providers, setProviders] = useState<Data[]>([]), [agents, setAgents] = useState<Data[]>([]);
  const [sessionId, setSessionId] = useState(initialSessionId), [projectId, setProjectId] = useState(initialProjectId), [runId, setRunId] = useState(""), [messages, setMessages] = useState<Data[]>([]), [events, setEvents] = useState<Data[]>([]), [approvals, setApprovals] = useState<Data[]>([]);
  /** 本轮要带的图片。只挂当前这条待发消息，发完即清 —— 历史轮次重复带图会让上下文一轮比一轮重。 */
  const [attachments, setAttachments] = useState<{ name: string; dataUrl: string }[]>([]);
  /** 随消息上传的文档（已在本机转成 Markdown/纯文本）；图片仍走 attachments 与识图端点。 */
  const [documents, setDocuments] = useState<{ name: string; mime: string; content: string; characters: number; reader?: string; ocr?: boolean; warnings?: string[] }[]>([]);
  const imageRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [agentId, setAgentId] = useState(() => { try { return localStorage.getItem("nexcore-agent") || "assistant"; } catch { return "assistant"; } }), [input, setInput] = useState(""), [live, setLive] = useState(""), [liveReasoning, setLiveReasoning] = useState("");
  const [extensionQuestion, setExtensionQuestion] = useState("");
  const chooseAgent = (value: string) => { setAgentId(value); try { localStorage.setItem("nexcore-agent", value); } catch { /* 隐私模式只影响记住选择 */ } };
  /**
   * 这一轮用哪个模型。记住上一次的选择：「免费模型Auto」选一次就该一直生效，
   * 而不是每次刷新页面又悄悄回到「默认模型」。
   */
  const [providerId, setProviderId] = useState(() => { try { return localStorage.getItem("nexcore-provider") || ""; } catch { return ""; } });
  const chooseProvider = (value: string) => {
    setProviderId(value);
    try { localStorage.setItem("nexcore-provider", value); } catch { /* 隐私模式写不了就每次重选 */ }
  };
  /**
   * 检视栏按需展开：桌面默认不占宽，需要看预算、步骤和引用时再拉出来。
   * 用户显式打开后记住选择；窄屏仍整栏隐藏。
   */
  const [inspectorOpen, setInspectorOpen] = useState(() => { try { return localStorage.getItem("nexcore-inspector") === "open"; } catch { return false; } });
  const toggleInspector = () => setInspectorOpen(value => {
    const next = !value;
    try { localStorage.setItem("nexcore-inspector", next ? "open" : "closed"); } catch { /* 写不了只影响下次启动 */ }
    return next;
  });
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 1000px)");
    const fit = () => { if (narrow.matches) setInspectorOpen(false); };
    fit();
    narrow.addEventListener("change", fit);
    return () => narrow.removeEventListener("change", fit);
  }, []);
  const inspectorDragRef = useRef<{ pointerId: number; startX: number; startWidth: number; layoutWidth: number; lastWidth: number } | null>(null);
  const inspectorRestoreRef = useRef<number | null>(null);
  const [inspectorWidth, setInspectorWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem("nexcore-inspector-width"));
      return Number.isFinite(saved) && saved >= 180 ? saved : 278;
    } catch { return 278; }
  });
  const [inspectorResizing, setInspectorResizing] = useState(false);
  const copyToastTimer = useRef(0);
  function rememberInspectorWidth(value: number) {
    setInspectorWidth(value);
    try { localStorage.setItem("nexcore-inspector-width", String(Math.round(value))); } catch { /* 只影响下次启动 */ }
  }
  function setInspectorVisible(visible: boolean) {
    setInspectorOpen(visible);
    if (visible) inspectorRestoreRef.current = null;
    try { localStorage.setItem("nexcore-inspector", visible ? "open" : "closed"); } catch { /* 只影响下次启动 */ }
  }
  function stopInspectorResize() {
    inspectorDragRef.current = null;
    setInspectorResizing(false);
    document.body.classList.remove("resizing-inspector");
  }
  function cancelInspectorResize() {
    const drag = inspectorDragRef.current;
    if (drag) rememberInspectorWidth(drag.startWidth);
    stopInspectorResize();
  }
  function startInspectorResize(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    inspectorRestoreRef.current = null;
    const layout = event.currentTarget.parentElement;
    if (!layout) return;
    const layoutWidth = layout.getBoundingClientRect().width;
    inspectorDragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: inspectorWidth, layoutWidth, lastWidth: inspectorWidth };
    setInspectorResizing(true);
    document.body.classList.add("resizing-inspector");
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function moveInspectorResize(event: React.PointerEvent<HTMLDivElement>) {
    const drag = inspectorDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const requested = drag.startWidth + drag.startX - event.clientX;
    if (requested > drag.layoutWidth * 0.8) {
      inspectorRestoreRef.current = drag.startWidth;
      rememberInspectorWidth(Math.max(220, Math.round(drag.layoutWidth * 0.5)));
      setInspectorVisible(false);
      stopInspectorResize();
      return;
    }
    const width = Math.max(180, Math.min(Math.round(drag.layoutWidth * 0.78), requested));
    drag.lastWidth = width;
    setInspectorWidth(width);
  }
  function endInspectorResize(event: React.PointerEvent<HTMLDivElement>) {
    const drag = inspectorDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    rememberInspectorWidth(drag.lastWidth);
    stopInspectorResize();
  }
  function equalizeInspector(event: React.MouseEvent<HTMLDivElement>) {
    const layout = event.currentTarget.parentElement;
    if (!layout) return;
    const width = Math.round(layout.getBoundingClientRect().width / 2);
    rememberInspectorWidth(width);
    setInspectorVisible(true);
  }
  useEffect(() => {
    const restore = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (inspectorDragRef.current) { event.preventDefault(); cancelInspectorResize(); return; }
      if (inspectorRestoreRef.current !== null) {
        event.preventDefault();
        rememberInspectorWidth(inspectorRestoreRef.current);
        setInspectorVisible(true);
        inspectorRestoreRef.current = null;
      }
    };
    window.addEventListener("keydown", restore);
    return () => window.removeEventListener("keydown", restore);
  }, []);
  useEffect(() => () => {
    clearTimeout(copyToastTimer.current);
    document.body.classList.remove("resizing-inspector");
  }, []);
  const [now, setNow] = useState(Date.now());
  const [caret, setCaret] = useState(0), [skillFocused, setSkillFocused] = useState(false), [skillDismissed, setSkillDismissed] = useState(false), [skillIndex, setSkillIndex] = useState(0);
  /** 当前对话的工作目录。新建对话时是空的（用应用默认），用户可以点输入框下面那一行去选。 */
  const [workspace, setWorkspace] = useState("");
  /** 对话级权限：mobile 只提供 workspace/root；桌面仍保留 ask/full。 */
  const [accessMode, setAccessMode] = useState<AccessMode>(() => {
    try { return localStorage.getItem("nexcore-mobile-device") === "1" ? "workspace" : "ask"; } catch { return "ask"; }
  });
  const [computerMode, setComputerMode] = useState(false);
  /** 选择器里正在编辑的临时值：确认之前不改真正的工作区。 */
  const [workspaceDraft, setWorkspaceDraft] = useState("");
  const [toast, setToast] = useState(""), [busy, setBusy] = useState(false), [modal, setModal] = useState<Data | null>(null), [form, setForm] = useState<Data>({});
  const [docs, setDocs] = useState<Data[]>([]), [memory, setMemory] = useState<Data[]>([]), [memoryTrash, setMemoryTrash] = useState<Data[]>([]), [memoryLog, setMemoryLog] = useState<Data[]>([]), [memoryRecall, setMemoryRecall] = useState<Data[]>([]), [market, setMarket] = useState<Data[]>([]), [mcps, setMcps] = useState<Data[]>([]), [flows, setFlows] = useState<Data[]>([]), [dashboard, setDashboard] = useState<Data>({});
  /** 手机控制：状态只在电脑端查看与配对；手机拿到的是独立设备令牌，不使用电脑会话令牌。 */
  const [mobile, setMobile] = useState<Data>({ enabled: false, devices: [], urls: [] });
  const [mobilePair, setMobilePair] = useState<Data | null>(null);
  const [mobileInstall, setMobileInstall] = useState<Data | null>(null);
  /** 手机端不复制桌面信息架构：默认只保留当前对话，其他入口收进顶部菜单。 */
  const [mobileClient, setMobileClient] = useState(() => { try { return localStorage.getItem("nexcore-mobile-device") === "1"; } catch { return false; } });
  const [compactViewport, setCompactViewport] = useState(() => window.matchMedia("(max-width: 700px)").matches);
  const [mobileMenu, setMobileMenu] = useState(false);
  const mobileSwipeRef = useRef<{ x: number; y: number } | null>(null);
  const startMobileSwipe = (event: React.TouchEvent<HTMLElement>) => {
    if (!mobileClient) return;
    const touch = event.touches[0];
    if (!mobileMenu && touch.clientX > 24) return;
    mobileSwipeRef.current = { x: touch.clientX, y: touch.clientY };
  };
  const endMobileSwipe = (event: React.TouchEvent<HTMLElement>) => {
    const start = mobileSwipeRef.current;
    mobileSwipeRef.current = null;
    if (!mobileClient || !start) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - start.x;
    if (Math.abs(touch.clientY - start.y) > 54 || Math.abs(dx) < 68) return;
    if (dx > 0 && !mobileMenu) setMobileMenu(true);
    if (dx < 0 && mobileMenu) setMobileMenu(false);
  };
  useEffect(() => {
    const media = window.matchMedia("(max-width: 700px)");
    const update = () => setCompactViewport(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const mobileStandalone = window.matchMedia("(display-mode: standalone)").matches
    || Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  const [query, setQuery] = useState(""), [hits, setHits] = useState<Data[]>([]), [category, setCategory] = useState("全部"), [searched, setSearched] = useState(""), [marketQuery, setMarketQuery] = useState(""), [selectedFlow, setSelectedFlow] = useState<Data | null>(null), [nodeIndex, setNodeIndex] = useState(0), [codeView, setCodeView] = useState(false), [flowCode, setFlowCode] = useState("");
  const [command, setCommand] = useState(false), [commandQuery, setCommandQuery] = useState("");
  const [pendingChain, setPendingChain] = useState<string[] | null>(null);
  const [versionDetail, setVersionDetail] = useState<Data | null>(null), [trialResult, setTrialResult] = useState<Data | null>(null);
  /** 正在看的文件（点开回答里的路径时填）。路径由服务端按该运行的工作区校验，界面只负责显示。 */
  const [fileView, setFileView] = useState<Data | null>(null);
  const [filePreviewMode, setFilePreviewMode] = useState<"source" | "web">("source");
  const [browserUrl, setBrowserUrl] = useState("");
  const [quoteMenu, setQuoteMenu] = useState<{ text: string; left: number; top: number } | null>(null);
  const notifiedRuns = useRef(new Set<string>());
  const [breakpoints, setBreakpoints] = useState<string[]>([]), [capabilities, setCapabilities] = useState<Data>({}), [asr, setAsr] = useState<Data>({}), [transcript, setTranscript] = useState<Data | null>(null);
  /** 内置预设目录（文档 8.2）与本机端口探测结果（文档 8.1）：两者都只提供地址，不含密钥。 */
  const [presets, setPresets] = useState<Data[]>([]), [probeResults, setProbeResults] = useState<Data[] | null>(null);
  /** 供应商表单里「拉取模型列表」拿回来的候选模型名。换地址或换供应商时要清空，否则会留下上一家的。 */
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  /** 拉取模型列表用的临时地址与密钥。这里的密钥**只用于这一次请求**，不进内存密钥表、不落库。 */
  const [lookup, setLookup] = useState<Data>({ baseUrl: "", apiKey: "" });
  /** 上传技能包的预检结果：先给用户看解析出的名称/权限/告警，确认后才真的安装。 */
  const [skillPreview, setSkillPreview] = useState<Data | null>(null);
  /** 正在查看的技能资源（按需读取：资源正文不进技能列表，点开才取一次）。 */
  const [resourceView, setResourceView] = useState<Data | null>(null);
  const skillRef = useRef<HTMLInputElement>(null);
  const [toolName, setToolName] = useState(""), [toolArgs, setToolArgs] = useState<Data>({}), [toolResult, setToolResult] = useState<Data | null>(null);
  const [localFiles, setLocalFiles] = useState<File[]>([]), [localArgs, setLocalArgs] = useState<Data>({}), [localResult, setLocalResult] = useState<Data | null>(null);
  /** 工具箱先给一张带行列号的目录，点进去就把目录收起来只留这一个工具，左上角退出再回到目录。 */
  const [toolOpen, setToolOpen] = useState(false);
  const [toolQuery, setToolQuery] = useState(""), [toolGroup, setToolGroup] = useState("全部");
  const toolColumns = useToolColumns();
  /** 本地工具产物的 object URL，换一批结果时要把上一批释放掉，否则每跑一次漏一批内存。 */
  const localUrlsRef = useRef<string[]>([]);
  /** 录音过程中识别出的中间文字。只在录音期间显示，停止后由最终结果接管。 */
  const [partial, setPartial] = useState("");
  /** 停止录音之后到最终文字回来之前，界面要明确说「正在转写」，不能看起来像什么都没发生。 */
  const [transcribing, setTranscribing] = useState(false);
  /** 波形数据源。录音开始时创建，停止时释放。 */
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const endRef = useRef<HTMLDivElement>(null), inputRef = useRef<HTMLTextAreaElement>(null), recorderRef = useRef<MediaRecorder | null>(null), audioContextRef = useRef<AudioContext | null>(null);
  /** 消息区的滚动容器：自动下滑要滚的是它（整页只有 main 在滚）。 */
  const mainRef = useRef<HTMLElement | null>(null);
  /**
   * 真正的滚动容器是消息区自己（`.message-area` 是 flex:1 + overflow:auto），不是外层 main。
   * 这一点是实测出来的：main 在对话页根本不滚，滚 main 等于什么都没发生。
   * 两个都留着：对话页滚消息区，其他页面（长设置页之类）滚 main。
   */
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollNode = () => listRef.current || mainRef.current;
  /**
   * 是否跟随新内容下滑。
   * 默认跟随；用户手动往上翻之后就不再把他拽回底部——「我在看上面那段，它却一直跳到底」是另一种坏体验。
   */
  const [stickBottom, setStickBottom] = useState(true);
  /** 自动批准白名单：审批时可加入，这里读出来给用户看、随时撤销。 */
  const [rules, setRules] = useState<Data[]>([]);
  /** 规划模式现在缺不缺东西：识图模型、决策模型。来自 /computer/plan，不探测适配器。 */
  const [planReady, setPlanReady] = useState<Data | null>(null);
  /** 单价提示：从官方价目页读来的报价（或内置快照），连同来源与各档位一起给用户看。 */
  const [priceHint, setPriceHint] = useState<Data | null>(null);
  const [priceLoading, setPriceLoading] = useState(false);
  /** 联网搜索的配置状态与输入框草稿（Key 只写不读：服务端只回报「有没有」，不回显）。 */
  const [search, setSearch] = useState<Data>({ hasKey: false, baseUrl: "" });
  const [searchDraft, setSearchDraft] = useState("");
  const [xerj, setXerj] = useState<Data>({ configured: false, enabled: false, baseUrl: "http://127.0.0.1:9200", index: "ax-*", hasKey: false });
  const [xerjDraft, setXerjDraft] = useState<Data>({});
  const [xerjKey, setXerjKey] = useState("");
  const [xerjQuery, setXerjQuery] = useState("");
  const [xerjMode, setXerjMode] = useState<"local" | "hub">("local");
  const [xerjHits, setXerjHits] = useState<Data[]>([]);
  const [xerjSelected, setXerjSelected] = useState<Data | null>(null);
  /** 正在录音。录音与转写是两步，界面上要能看出「现在是在录」而不是「卡住了」。 */
  const [recording, setRecording] = useState(false);
  const displayedLive = useSmoothedText(live);
  const currentRun = runs.find(run => run.id === runId);
  /**
   * 运行刚完成、消息还没重新拉回来时，过程面板先按运行上的记录画一次。
   * 只在「这条运行的过程还没进消息列表」时显示，否则会和消息里那份重复两份。
   */
  const blocker = currentRun?.status === "queued" ? runs.find(run => run.sessionId === sessionId && run.createdAt < currentRun.createdAt && run.status === "waiting_approval") : null;
  const processRun = blocker || currentRun;
  const runProcess: Data[] | null = processRun && (processRun.process?.length || live) && !messages.some(message => message.runId === processRun.id && message.process?.length)
    ? [...(processRun.process || []), ...(live ? [{ seq: (processRun.process?.at(-1)?.seq || 0) + 1, plan: live, tools: [] }] : [])]
    : null;
  const fallback = pendingChain ?? (settings.fallback as string[] | undefined) ?? [];
  const latestRun = runs.find(run => run.status === "completed");
  const active = currentRun && ["running", "queued", "waiting_approval"].includes(currentRun.status);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [Boolean(active)]);
  const thinking = currentRun && ["running", "queued", "waiting_approval"].includes(currentRun.status) && !messages.some(message => message.runId === runId && message.role === "assistant");
  const pending = approvals.filter(item => runs.some(run => run.id === item.runId && run.sessionId === sessionId));
  const approvalSource = (item: Data) => {
    const run = runs.find(candidate => candidate.id === item.runId);
    return sessions.find(session => session.id === run?.sessionId)?.title || run?.title || `任务 ${String(item.runId).slice(-8)}`;
  };
  const inbox = approvals.length > 0 && <button className="approval-inbox" aria-label={`需要你，${approvals.length} 条待确认`} onClick={() => setModal({ type: "inbox" })}>
    <ShieldCheck size={16}/>需要你 <strong>{approvals.length}</strong>
  </button>;
  /** 本轮派出去的子智能体：按 parentRunId 挂到当前运行下面显示。 */
  const subagents = currentRun ? runs.filter(run => run.kind === "subtask" && run.parentRunId === currentRun.id).sort((a, b) => a.createdAt - b.createdAt) : [];
  /** 本轮的电脑规划事件：过程面板按它逐行显示命令、判定和计时。 */
  const planEvents = events.filter(event => String(event.type || "").startsWith("plan."));
  /** 规划正停在某一行的确认上：运行状态仍是「运行中」，所以状态文字要从这里读。 */
  const inlineWait = pending.find(item => item.inline === true && item.runId === runId);
  const currentStep = [...events].reverse().find(event => ["step.start", "tool.call", "tool.result"].includes(event.type));
  /** 图片识别这一轮做了没有：从事件流里读，界面上要看得见「几张、谁读的」。 */
  const visionEvent = [...events].reverse().find(event => ["vision.started", "vision.asked", "vision.described"].includes(event.type));
  const visionLine = visionEvent ? visionEvent.type === "vision.described"
    ? `${(visionEvent.data.ocr || []).some((item: Data) => item.trusted === false) ? "本地 OCR 可信度不足，已由视觉模型补读文字；" : "本地 OCR 与视觉模型已交叉核对；"}\n「${(visionEvent.data.providers || [visionEvent.data.provider]).filter(Boolean).join("、") || "视觉模型"}」处理 ${visionEvent.data.images} 张图（${visionEvent.data.calls ?? 0} 次视觉调用），主模型只收到文字证据`
    : `正在并行执行本地 OCR 与「${visionEvent.data.provider || "视觉模型"}」识别 ${visionEvent.data.images} 张图…`
    : "";
  const liveStatus = currentRun?.status === "queued"
    ? blocker ? "上一轮等待确认，本轮正在准备" : "正在准备运行环境"
    : currentRun?.status === "waiting_approval" ? "等待你确认后继续"
      : inlineWait ? "等你确认电脑上的这一步"
      : currentStep?.type === "tool.call" ? `正在调用 ${toolTitles[currentStep.data.tool] || currentStep.data.tool}`
        : live ? "正在生成回答"
          : liveReasoning ? "正在思考"
            : currentStep?.type === "step.start" ? `正在理解需求 · 第 ${currentStep.data.seq} 步`
              : "正在准备任务";
  /**
   * 最近完成的一步。运行中就要能看见「刚写了哪个文件、增删多少行」——过去这些只在结束后的
   * 「执行过程」里，用户盯着一个转圈的泡泡什么也看不到。当前这一步还在跑时，它就是上一步的战果。
   */
  const liveStep = currentRun?.process?.at(-1);
  /**
   * 删除确认框要提前知道自己面对的是不是一个「删不掉」的会话：把未结束的运行数出来，
   * 弹窗就能直接说清「继续删会先结束它们」，而不是让用户点了确认才吃一个 409。
   */
  const deletePath = modal?.type === "delete" ? String(modal.path || "") : "";
  const deleteSessionIds = deletePath.startsWith("/sessions/")
    ? new Set([deletePath.slice("/sessions/".length)])
    : deletePath.startsWith("/projects/")
      ? new Set(sessions.filter(session => session.projectId === deletePath.slice("/projects/".length)).map(session => String(session.id)))
      : new Set<string>();
  const deleteRuns = runs.filter(run => deleteSessionIds.has(run.sessionId) && UNFINISHED_RUN_STATES.includes(run.status));
  const currentSession = sessions.find(session => session.id === sessionId);
  /**
   * 工具箱 = 注册表里标了 toolbox 的服务端工具 + 浏览器本地工具。
   * 本地工具没有 schema、不进模型工具面，所以工具箱的规模不受 19.2 的单组十个限制。
   */
  const toolboxItems = [
    // 先落到 Data[] 再展开：capabilities 是 any，直接 `...(capabilities.tools || [])` 会让整个数组退化成 any[]，
    // 于是 selectedLocal 变成 any，本地工具的回调参数全部失去类型。
    ...((capabilities.tools || []) as Data[]).filter((tool: Data) => tool.toolbox).map((tool: Data) => ({ key: tool.name as string, title: toolTitles[tool.name] || tool.id, group: tool.group as string, description: tool.description as string, local: null as LocalTool | null, remote: tool as Data | null })),
    ...LOCAL_TOOLS.map(tool => ({ key: tool.id, title: tool.name, group: tool.group, description: tool.description, local: tool as LocalTool | null, remote: null as Data | null }))
  ];
  const toolGroups = ["全部", ...Array.from(new Set(toolboxItems.map(item => item.group)))];
  const filteredTools = toolboxItems.filter(item =>
    (toolGroup === "全部" || item.group === toolGroup) &&
    (!toolQuery.trim() || `${item.title} ${item.group} ${item.description}`.toLowerCase().includes(toolQuery.trim().toLowerCase()))
  );
  const selected = toolboxItems.find(item => item.key === toolName) || toolboxItems[0];
  const selectedTool = selected?.remote;
  const selectedLocal = selected?.local;
  const builtinEnabled = (capabilities.sources || []).find((item: Data) => item.source === "builtin")?.enabled !== false;
  /**
   * 模型能力标签（文档 556、560 行）：按能力挑模型，而不是把所有端点都塞进每个下拉。
   * 三项都开放，因为三项都真的有人读：chat 给对话、audio 给语音端点导入、vision 给「带图时挑模型」。
   * 嵌入仍然不开放——它当前没有消费方，开放了就是没人读的字段。
   */
  const hasCapability = (provider: Data, capability: string) => (provider.capabilities || ["chat"]).includes(capability);
  const chatProviders = providers.filter(provider => provider.enabled && hasCapability(provider, "chat"));
  const selectableChatProviders = chatProviders.filter(provider => !isAutoRouteEndpoint(provider));
  useEffect(() => {
    if (!providerId || providerId === FREE_AUTO) return;
    // 切模型后顺手同步一次窗口。失败不打断选择；运行前服务端还会用同一份元数据兜底。
    void api(`/providers/${encodeURIComponent(providerId)}/context`, "POST", {})
      .then(result => {
        const synced = result?.provider;
        if (!synced) return;
        setProviders(current => current.map(provider => provider.id === synced.id ? synced : provider));
      })
      .catch(() => {});
  }, [providerId]);
  useEffect(() => {
    const chosen = providers.find(provider => provider.id === providerId);
    if (providerId === FREE_AUTO) return;
    if ((!providerId && !selectableChatProviders.length && chatProviders.length) || (chosen && isAutoRouteEndpoint(chosen))) {
      chooseProvider(FREE_AUTO);
    }
  }, [providers, providerId, chatProviders.length, selectableChatProviders.length]);
  /**
   * 这一轮实际会用哪个模型：下拉里选了就用它，否则跟随智能体绑定，再否则用默认对话模型。
   * 与服务端选模型的顺序一致——「要不要先问一句联网同意」必须按同一个结果来判断，
   * 不然会出现「问了一句、结果用的是本地模型」或者「没问、却发了远程请求」。
   */
  const providerFor = (explicit: string) => providers.find(provider => provider.id === explicit)
    || providers.find(provider => provider.id === (agents.find(agent => agent.id === agentId)?.providerId || ""))
    || selectableChatProviders[0];
  /**
   * 本机端点不需要联网同意。判断口径必须与服务端的 `isLocalBase()` 完全一致：
   * 只认回环字面量 127.0.0.1 与 [::1]，**不含 localhost**（它要过名字解析，边界不该交给解析器）。
   * 两边列表一旦不一致，就会出现「界面说不用同意、服务端却拦下来」这种自相矛盾。
   */
  const isLocalEndpoint = (baseUrl: string) => {
    try { return ["127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname); } catch { return false; }
  };
  const slash = input.slice(0, caret).match(/(^|\s)\/([^\s/]*)$/);
  const skillOpen = page === "chat" && skillFocused && Boolean(slash) && !skillDismissed;
  const skillMatches = skillOpen ? market.filter(item => item.installed && item.enabled && String(item.name).toLowerCase().includes(slash![2].toLowerCase())) : [];
  const selectedSkillIndex = Math.min(skillIndex, skillMatches.length - 1);
  function chooseSkill(skill: Data) {
    if (!slash) return;
    const start = caret - slash[2].length - 1;
    const insertion = `/${skill.name} `;
    setInput(input.slice(0, start) + insertion + input.slice(caret));
    setCaret(start + insertion.length); setSkillDismissed(true);
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(start + insertion.length, start + insertion.length); });
  }
  /**
   * 这次运行的模型是不是「未定价」（单价填成了 0）。
   * 界面必须把这件事说出来：否则用户盯着一个永远不动的 ¥0.0000，只会以为数据没刷新。
   */
  const unpricedRun = (providerId: string) => {
    const provider = providers.find(item => item.id === providerId);
    if (!provider) return false;
    return Number(provider.inputPrice) === 0 && Number(provider.outputPrice) === 0;
  };
  const audioProviders = providers.filter(provider => hasCapability(provider, "audio"));
  async function reload() {
    const [nextStatus, nextSettings, nextSessions, nextProjects, nextRuns, nextProviders, nextAgents, nextApprovals] = await Promise.all([api("/status"), api("/settings"), api("/sessions"), api("/projects"), api("/runs"), api("/providers"), api("/agents"), api("/approvals")]);
    setStatus(nextStatus); setSettings(nextSettings); setSessions(nextSessions); setProjects(nextProjects); setRuns(nextRuns); setProviders(nextProviders); setAgents(nextAgents); setApprovals(nextApprovals);
  }
  async function pageData(target = page) {
    if (target === "knowledge" || target === "chat") setDocs(await api("/kb"));
    if (target === "xerj") setXerj(await api("/xerj"));
    // 对话页也要知道语音识别配没配：麦克风按钮据此决定是录音还是引导去配置。
    if (target === "knowledge" || target === "chat") setAsr(await api("/asr"));
    if (target === "memory") {
      const scoped = workspace ? `?workspace=${encodeURIComponent(workspace)}` : "";
      setMemory(await api("/memory"));
      setMemoryTrash(await api("/memory/trash"));
      setMemoryLog(await api("/memory/log"));
      setMemoryRecall(await api("/memory/recall" + scoped));
    }
    if (target === "market" || target === "chat" || target === "extensions") setMarket(await api("/marketplace/plugins"));
    // 智能体页也要这份注册表：勾选工具的那一栏是照着它生成的，不再写死在界面里。
    if (["capabilities", "toolbox", "agents", "extensions"].includes(target)) setCapabilities(await api("/capabilities"));
    if (target === "mcp" || target === "extensions") setMcps(await api("/mcp/servers"));
    // 白名单只在设置页展示，但设置页每次进来都要读最新的一份（刚加的那条要立刻看得见）。
    if (target === "settings") { setRules(await api("/approval-rules")); setSearch(await api("/search")); setPlanReady(await api("/computer/plan").catch(() => null)); }
    if (target === "workflow" || target === "crew") setFlows(await api(target === "crew" ? "/crews" : "/workflows"));
    if (target === "dashboard") setDashboard(await api("/dashboard/overview"));
    if (target === "mobile") setMobile(await api("/mobile/status"));
    // 模型页要先有预设目录才能画「从这里开始」那一栏；同页刷新时也重取一次，成本是一次本地读。
    if (target === "models" || target === "extensions") setPresets(await api("/providers/presets"));
  }
  async function act(work: () => Promise<void>) { setBusy(true); try { await work(); } catch (error) { setToast((error as Error).message); } finally { setBusy(false); } }
  function go(target: Page) {
    void withViewTransition(() => {
      setPage(target); setQuery(""); setSelectedFlow(null); setBreakpoints([]); setToolOpen(false);
      if (mobileClient) setMobileMenu(false);
    });
  }
  function askExtension(question = extensionQuestion) {
    const prompt = question.trim();
    if (!prompt) return;
    if (/代码|审核|review|diff|变更/i.test(prompt)) {
      chooseAgent("builtin-agent-open-code-review");
      setInput("请审核当前工作区全部 Git 变更，先读取真实 diff，再逐文件、逐行给出结论和修改建议。");
      setExtensionQuestion("");
      go("chat");
      return;
    }
    if (/mcp|连接器/i.test(prompt)) { setExtensionQuestion(""); go("mcp"); return; }
    if (/技能|skill/i.test(prompt)) { setExtensionQuestion(""); go("market"); return; }
    if (/模型|api|供应商/i.test(prompt)) { setExtensionQuestion(""); go("models"); return; }
    if (/智能体|专家|子智能体|agent/i.test(prompt)) { setExtensionQuestion(""); go("agents"); return; }
    chooseAgent("assistant");
    setInput(`请作为扩展能力助手，帮我完成这件事，并在需要时告诉我应打开哪个扩展设置：${prompt}`);
    setExtensionQuestion("");
    go("chat");
  }
  function toggleTheme() {
    const next = settings.theme === "light" ? "dark" : "light";
    void act(async () => {
      await api("/settings", "PUT", { theme: next });
      await withViewTransition(() => {
        document.documentElement.dataset.theme = next;
        setSettings((current: Data) => ({ ...current, theme: next }));
      }, "theme");
      setToast(next === "dark" ? "已进入深色工作室" : "已进入浅色工作室");
    });
  }
  function setKnowledgeForAgent(enabled: boolean) {
    const agent = agents.find(item => item.id === agentId);
    if (!agent || agent.knowledge === enabled) return;
    void act(async () => {
      await api(`/agents/${agent.id}`, "POST", { ...agent, knowledge: enabled });
      await reload();
      setToast(enabled ? `已为「${agent.name}」开启知识库检索` : `已关闭「${agent.name}」的知识库检索`);
    });
  }
  function startNewChat() {
    const project = projects.find(item => item.id === projectId);
    setSessionId(""); setRunId(""); setMessages([]); setEvents([]);
    setWorkspace(String(project?.workspace || "")); setInput("");
    setAccessMode(mobileClient ? "workspace" : "ask");
    setComputerMode(false);
    setPage("chat"); setMobileMenu(false);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }
  function startProjectChat(project: Data) {
    setProjectId(String(project.id || ""));
    setSessionId(""); setRunId(""); setMessages([]); setEvents([]);
    setWorkspace(String(project.workspace || "")); setInput("");
    setAccessMode(mobileClient ? "workspace" : "ask");
    setComputerMode(false);
    setPage("chat"); setMobileMenu(false);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }
  function selectProject(project: Data) {
    const latest = sessions
      .filter(session => session.projectId === project.id)
      .sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0))[0];
    if (latest) selectSession(latest);
    else startProjectChat(project);
  }
  function sessionRow(session: Data) {
    return <div className="recent-row" key={session.id}>
      <button onClick={() => selectSession(session)} data-tooltip={session.title} className={sessionId === session.id ? "current" : ""} title={session.title}>
        <MessageSquare size={13}/><span>{session.title}</span>
      </button>
      <button className="recent-rename" aria-label={`重命名对话：${session.title}`} title="重命名" onClick={() => open("rename", { title: session.title }, { path: `/sessions/${session.id}`, name: session.title, workspace: session.workspace || status.workspace })}><Pencil size={13}/></button>
      <button className="recent-delete" aria-label={`删除对话：${session.title}`} title="删除对话" onClick={() => open("delete", {}, { path: `/sessions/${session.id}`, name: session.title, workspace: session.workspace || status.workspace })}><Trash2 size={13}/></button>
    </div>;
  }
  function projectTree(scopedToCurrentWorkspace = false) {
    const normalizeWorkspace = (value: unknown) => String(value || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const currentRoot = normalizeWorkspace(status.workspace);
    const inScope = (value: unknown) => {
      if (!scopedToCurrentWorkspace) return true;
      const target = normalizeWorkspace(value || status.workspace);
      return Boolean(currentRoot && target && (target === currentRoot || target.startsWith(`${currentRoot}/`)));
    };
    const visibleProjects = projects.filter(project => inScope(project.workspace));
    const ordered = [...sessions]
      .filter(session => inScope(session.workspace || status.workspace))
      .sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
    const grouped = new Map(visibleProjects.map(project => [String(project.id), ordered.filter(session => session.projectId === project.id)]));
    const ungrouped = ordered.filter(session => !session.projectId);
    return <div className="recent project-tree">
      <div className="nav-label"><span>项目</span><small>{visibleProjects.length} 个</small></div>
      {visibleProjects.map(project => {
        const projectSessions = grouped.get(String(project.id)) || [];
        return <section className={`project-group ${projectId === project.id ? "selected" : ""}`} key={project.id}>
          <div className="project-row">
            <button className="project-main" title={project.workspace || project.title} onClick={() => selectProject(project)}>
              <Folder size={14}/><span><strong>{project.title}</strong><small>{projectSessions.length} 个对话 · 共享记忆</small></span>
            </button>
            <button className="project-window" aria-label={`在新窗口打开项目：${project.title}`} title="新建项目窗口" onClick={() => void openProjectWindow(project)}><ExternalLink size={13}/></button>
            <button className="project-window" aria-label={`在项目新建对话：${project.title}`} title="在项目新建对话" onClick={() => startProjectChat(project)}><Plus size={13}/></button>
            <button className="project-window project-delete" aria-label={`删除项目：${project.title}`} title="删除项目" onClick={() => open("delete", {}, { path: `/projects/${project.id}`, name: project.title, workspace: project.workspace || "" })}><Trash2 size={13}/></button>
          </div>
          <div className="project-sessions">{projectSessions.map(sessionRow)}</div>
        </section>;
      })}
      {ungrouped.length > 0 && <section className="project-group">
        <div className="project-row"><div className="project-main project-unfiled"><MessageSquare size={14}/><span><strong>未归档对话</strong><small>{ungrouped.length} 个对话</small></span></div></div>
        <div className="project-sessions">{ungrouped.map(sessionRow)}</div>
      </section>}
      <button className="project-create-row" onClick={() => open("project", { title: "", workspace: "" })}><Folder size={14}/><span>新建项目</span><Plus size={13}/></button>
    </div>;
  }
  async function openProjectWindow(project: Data, session?: Data) {
    const bridge = desktopShell();
    if (bridge?.openWindow) {
      const opened = await bridge.openWindow(String(project.id || ""), String(session?.id || ""));
      if (opened) return;
    }
    const query = new URLSearchParams({ project: String(project.id || "") });
    if (session?.id) query.set("session", String(session.id));
    window.open(`${window.location.pathname}?${query.toString()}`, "_blank", "noopener,noreferrer");
  }
  async function createProject() {
    const title = String(form.title || "").trim();
    if (!title) throw new Error("请填写项目名称");
    const project = await api("/projects", "POST", {
      title,
      ...(String(form.workspace || "").trim() ? { workspace: String(form.workspace).trim() } : {})
    });
    setModal(null);
    await reload();
    startProjectChat(project);
    setToast(`项目「${project.title}」已创建；同项目窗口将共享工作区和记忆`);
  }
  /** 打开任何弹窗都先清掉上一轮的单价提示：换个模型还挂着旧报价，比不显示更糟。 */
  function open(type: string, initial: Data = {}, extra: Data = {}) { setPriceHint(null); setForm(initial); setVersionDetail(null); setTrialResult(null); setTranscript(null); setModelOptions([]); setModal({ type, ...extra }); }
  function update(key: string, value: any) { setForm(current => ({ ...current, [key]: value })); }
  /**
   * 复制路径给用户的反馈。剪贴板 API 在非安全上下文或权限被拒时会抛，
   * 那时要如实说「请手动复制」，而不是静默失败让用户以为已经复制好了。
   */
  function copyText(text: string, label = "已复制") {
    if (!text) { setToast("没有可复制的内容"); return; }
    void writeClipboardText(text).then(() => {
      setToast(label);
      clearTimeout(copyToastTimer.current);
      copyToastTimer.current = window.setTimeout(() => setToast(""), 2500);
    }, () => setToast("浏览器拒绝了剪贴板访问，请手动选中复制"));
  }
  function copyPath(text: string) { copyText(text, "路径已复制：" + text); }
  /** 手机 WebView 不一定提供可点的原生文本菜单，给输入框补上明确的复制/剪切/粘贴。 */
  async function inputClipboard(action: "copy" | "cut" | "paste") {
    const editor = inputRef.current;
    if (!editor) return;
    const start = editor.selectionStart ?? 0, end = editor.selectionEnd ?? start;
    const selected = input.slice(start, end);
    try {
      if (action === "paste") {
        const pasted = await readClipboardText();
        setInput(input.slice(0, start) + pasted + input.slice(end));
        requestAnimationFrame(() => editor.setSelectionRange(start + pasted.length, start + pasted.length));
        setToast("已粘贴");
        return;
      }
      await writeClipboardText(selected || input);
      if (action === "cut") {
        setInput(input.slice(0, start) + input.slice(end));
        requestAnimationFrame(() => editor.setSelectionRange(start, start));
      }
      setToast(action === "cut" ? "已剪切" : selected ? "已复制选中内容" : "已复制全部输入");
    } catch (error) {
      setToast((error as Error).message || "剪贴板不可用，请长按输入框使用系统菜单");
    }
  }
  function quoteSelection(text: string) {
    const clean = text.trim().replace(/^/gm, "> ");
    if (!clean) return;
    setInput(current => `请结合上文的这段内容继续回答：\n${clean}\n\n${current}`);
    setQuoteMenu(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }
  /** 选区只在消息正文里生效，不把操作按钮或侧边栏文字带进提问。 */
  function selectedMessageText(): { text: string; left: number; top: number } | null {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    const node = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer as Element
      : range.commonAncestorContainer.parentElement;
    if (!node?.closest(".message-text")) return null;
    const text = selection.toString().trim();
    if (!text) return null;
    const rect = range.getBoundingClientRect();
    return {
      text,
      left: Math.max(8, Math.min(window.innerWidth - 116, rect.right - 54)),
      top: Math.max(8, Math.min(window.innerHeight - 52, rect.bottom + 7))
    };
  }
  async function requestTaskNotifications(explicit = false) {
    try {
      if (!explicit && localStorage.getItem("nexcore-notify-asked") === "1") return;
      localStorage.setItem("nexcore-notify-asked", "1");
      if (Capacitor.isNativePlatform()) return;
      if (desktopShell()?.notify) return;
      if ("Notification" in window && Notification.permission === "default") {
        await Notification.requestPermission();
      }
    } catch { /* 用户拒绝或系统不支持；完成任务本身不能因此失败 */ }
  }
  async function notifyTaskEnd(status: string, session: string, run: string) {
    if (notifiedRuns.current.has(run) || document.visibilityState === "visible") return;
    notifiedRuns.current.add(run);
    const title = status === "completed" ? "任务已完成" : status === "failed" ? "任务失败" : "任务已停止";
    const body = `${sessions.find(item => item.id === session)?.title || "NexCode 任务"} · 点击查看结果`;
    try {
      if (Capacitor.isNativePlatform()) {
        await NativeNotifications.notify({ title, body, sessionId: session });
      } else await notifyDesktop(title, body);
    } catch { /* 通知失败不改变任务结果 */ }
  }
  /**
   * 锁屏通知走标准 Web Push。iOS 16.4+ 必须先把页面“添加到主屏幕”并从主屏幕打开；
   * 所有手机都要求安全上下文（HTTPS 或 localhost），普通局域网 HTTP 无法注册 Service Worker。
   */
  async function enablePushNotifications() {
    if (!window.isSecureContext) throw new Error("锁屏通知要求 HTTPS 安全上下文；当前局域网 HTTP 页面不能注册 Service Worker");
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) throw new Error("这个浏览器不支持 Web Push；iOS 需要 16.4+ 并添加到主屏幕");
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw new Error("通知权限未授予");
    const registration = await navigator.serviceWorker.register("/sw.js");
    const { publicKey } = await api("/push/public-key");
    const raw = atob(String(publicKey).replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - String(publicKey).length % 4) % 4));
    const applicationServerKey = Uint8Array.from(raw, char => char.charCodeAt(0));
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    await api("/push/subscribe", "POST", { subscription: subscription.toJSON() });
    setToast("锁屏通知已开启：任务完成、失败和等待审批都会推送");
  }
  /**
   * 上传技能包。三步，顺序不能换：
   * 浏览器解开压缩包（原文件不上传）→ 服务端**预检**并回报解析结果 → 用户确认后再安装。
   * 预检这一步是文档 6.4 的「预检 → 安装」：技能能声明工具与权限，用户得先看见它们再决定装不装。
   */
  async function uploadSkill(file: File) {
    await act(async () => {
      const { entries, skipped } = await unpackSkillArchive(new Uint8Array(await file.arrayBuffer()));
      if (!entries.length) { setToast("这个压缩包里没有文件；技能包应当包含一份 SKILL.md"); return; }
      const preview = await api("/plugins/upload", "POST", { fileName: file.name, files: entries, dryRun: true });
      setSkillPreview({ preview, files: entries, skipped });
      setModal({ type: "skill" });
    });
  }
  async function installUploadedSkill() {
    if (!skillPreview) return;
    await act(async () => {
      const installed = await api("/plugins/upload", "POST", { fileName: skillPreview.preview.fileName, files: skillPreview.files, enabled: true });
      setModal(null); setSkillPreview(null);
      await pageData("market");
      setToast(`已安装技能「${installed.name}」，用 /${installed.name} 唤起`);
    });
  }
  /**
   * 打开一个技能资源。资源正文**不随技能列表下发**（一个包可能有上百份文档），
   * 点开哪一个才取哪一个——这也是文档 6.2 第 3 条「资源按引用路径按需加载，不预读」。
   */
  async function openResource(pluginId: string, path: string) {
    await act(async () => {
      const data = await api(`/plugins/${encodeURIComponent(pluginId)}/resource?path=${encodeURIComponent(path)}`);
      setResourceView({ ...data, pluginId });
      setModal({ type: "resource" });
    });
  }
  async function downloadResource(pluginId: string, path: string) {
    await act(async () => {
      const url = await blobUrl(`/plugins/${encodeURIComponent(pluginId)}/resource?path=${encodeURIComponent(path)}&download=1`);
      const link = document.createElement("a"); link.href = url; link.download = path.split("/").at(-1) || "resource";
      link.click(); setTimeout(() => URL.revokeObjectURL(url), 60_000);
    });
  }
  /**
   * 打开供应商表单时就带上预设的地址与建议的环境变量名，用户只需要补模型名与单价。
   * 预设里没有密钥、也没有单价——那两样必须由用户自己决定（见 packages/core/presets.ts 的说明）。
   */
  function addFromPreset(preset: Data, overrideModel?: string) {
    open("provider", {
      name: preset.name, baseUrl: preset.baseUrl, model: overrideModel || preset.sampleModel || "", apiKey: "", keyEnv: preset.keyEnv || "",
      inputPrice: 0, outputPrice: 0, enabled: true, capabilities: [...(preset.capabilities || ["chat"])], sampleModel: preset.sampleModel || "",
      docs: preset.docs || "", applyUrl: preset.applyUrl || "", presetId: preset.id || ""
    });
  }
  /**
   * 拉取模型列表（文档 8.2：目录来源的第二优先级是「供应商接口实时拉取」）。
   * 不保存供应商也能看到对方到底有哪些模型名——比先猜一个名字存下来、再拿一次真实对话去撞错便宜得多。
   */
  async function fetchModels() {
    await act(async () => {
      const models = await api("/providers/models", "POST", { baseUrl: lookup.baseUrl, apiKey: lookup.apiKey || "", keyEnv: "" });
      setModelOptions(models);
      if (!models.length) setToast("这个端点没有返回任何模型；模型名请按服务自己的说明填写");
    });
  }
  /** 工具箱直调：不经模型、不建会话，就是「用户自己按一下按钮」。 */
  async function runTool() {
    if (!selectedTool) return;
    // 先清掉上一次的结果：失败时还留着旧结果，会被误读成本次的输出。
    setToolResult(null);
    await act(async () => { setToolResult(await api(`/toolbox/${selectedTool.name}`, "POST", toolArgs)); });
  }
  /** 换工具或点清空时释放上一批产物的 object URL。只在 runLocal 里释放不够：选了图却不跑，链接就一直挂着。 */
  function clearLocal() {
    for (const url of localUrlsRef.current) URL.revokeObjectURL(url);
    localUrlsRef.current = [];
    setLocalFiles([]); setLocalResult(null);
  }
  /** 浏览器本地工具：文件不上传，产物用 object URL 直接给下载链接。 */
  async function runLocal() {
    if (!selectedLocal) return;
    setLocalResult(null);
    await act(async () => {
      const started = Date.now();
      const options: Data = {};
      for (const option of selectedLocal.options) options[option.key] = localArgs[option.key] ?? option.fallback;
      const { outputs, details } = await selectedLocal.run(localFiles, options);
      for (const url of localUrlsRef.current) URL.revokeObjectURL(url);
      const next = outputs.map(output => ({ name: output.name, bytes: output.bytes, preview: output.preview, url: URL.createObjectURL(output.blob) }));
      localUrlsRef.current = next.map(item => item.url);
      setLocalResult({ duration: Date.now() - started, outputs: next, details });
    });
  }
  /** 点目录里的一项：切到那个工具，并把目录收起来只留它自己。 */
  function openTool(item: Data) {
    setToolName(item.key); setToolResult(null); clearLocal();
    if (item.remote) setToolArgs(defaultArgs(item.remote)); else if (item.local) setLocalArgs(defaultLocalArgs(item.local));
    setToolOpen(true);
  }
  /** 退出聚焦视图回到目录。顺手释放本地产物的 object URL，跟换工具时的处理保持一致。 */
  function closeTool() { setToolOpen(false); setToolResult(null); clearLocal(); }
  useEffect(() => { bootstrap().then(async () => { try { setMobileClient(localStorage.getItem("nexcore-mobile-device") === "1"); } catch { setMobileClient(false); } await reload(); }).catch(error => setFatal(error.message)).finally(() => setLoading(false)); }, []);
  useEffect(() => {
    if (loading || initialRouteApplied.current) return;
    initialRouteApplied.current = true;
    if (initialSessionId) {
      const session = sessions.find(item => item.id === initialSessionId);
      if (session) selectSession(session);
    } else if (initialProjectId) {
      const project = projects.find(item => item.id === initialProjectId);
      if (project) setWorkspace(String(project.workspace || ""));
    }
  }, [loading, sessions.length, projects.length]);
  /**
   * 页面级慢轮询（15 秒）：这四页的数据会**在没有本地事件**的情况下变化，
   * 只靠事件流永远不更新——仪表盘看得到别的会话与空闲提炼，记忆页等异步提炼落库，
   * 轨迹页可能看的是已经结束的运行，能力目录的健康度读的是运行里产生的回执。
   */
  useEffect(() => {
    if (!["dashboard", "memory", "traces", "capabilities"].includes(page)) return;
    const timer = setInterval(() => { void pageData(page).catch(() => {}); }, 15000);
    return () => clearInterval(timer);
  }, [page]);
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme || "light";
    document.documentElement.style.setProperty("--chat-font-size", `${settings.chatFontSize || 13}px`);
    document.documentElement.style.setProperty("--code-font-size", `${settings.codeFontSize || 12}px`);
  }, [settings.theme, settings.chatFontSize, settings.codeFontSize]);
  useEffect(() => { if (!loading && !fatal) pageData().catch(error => setToast(error.message)); }, [page, loading]);
  useEffect(() => { if (sessionId) api(`/sessions/${sessionId}/messages`).then(setMessages).catch(error => setToast(error.message)); else setMessages([]); }, [sessionId]);
  useEffect(() => { if (toast) { const timer = setTimeout(() => setToast(""), 6500); return () => clearTimeout(timer); } }, [toast]);
  /**
   * 有操作需要确认时**主动告诉用户**。
   *
   * 用户的原话是「有需要审批的应该发弹窗，不然别人怎么知道」。以前只有对话页里一张卡片：
   * 人在别的页面、或者干脆去看别的窗口了，就完全不知道这边卡着一步。
   * 所以三件事一起做：弹窗（每一条只弹一次，关掉后卡片还在）、系统通知（Electron/浏览器支持时）、
   * 标题角标（最小化或切到别的标签页时也看得见）。
   */
  const announcedApprovals = useRef<Set<string>>(new Set());
  useEffect(() => {
    const fresh = pending.filter(item => !announcedApprovals.current.has(String(item.id)));
    if (!fresh.length) return;
    for (const item of fresh) announcedApprovals.current.add(String(item.id));
    const first = fresh[0];
    // 只有一条就弹出它；多条时弹第一条，其余在对话页的卡片里，标题角标会把数量带出来。
    setModal(current => current ?? { type: "approval", ...first });
    if (settings.approvalSound !== false) playApprovalChime();
    const name = toolTitles[first.tool] || first.tool;
    /**
     * 系统通知：Electron 里就是 Windows 的通知中心，浏览器里是网页通知。
     * 没授权就问一次；被拒也不影响弹窗与角标，所以这里不把它当必需路径。
     */
    void notifyDesktop("NexCode 需要你确认一步操作", `${name}${first.args?.path ? " · " + first.args.path : ""}（${fresh.length} 条待确认）`).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending.map(item => String(item.id)).join(",")]);
  /** 标题角标：切到别的标签页/最小化时，任务栏上也能看出「有几条待确认」。 */
  useEffect(() => {
    const base = "NexCode";
    document.title = approvals.length ? `（${approvals.length} 条待确认）${base}` : base;
    setModal(current => current?.type === "approval" && !approvals.some(item => item.id === current.id) ? null : current);
  }, [approvals]);
  /**
   * 专门盯审批的一条快轮询：原来的 15 秒慢轮询在「别人等着干活」时太迟。
   * 只读 /approvals（很小的一份），5 秒一次，不碰别的接口。
   */
  useEffect(() => {
    const timer = setInterval(() => { void api("/approvals").then(setApprovals).catch(() => {}); }, 5000);
    return () => clearInterval(timer);
  }, []);
  // 工具箱的默认选中项：等注册表到了再选，否则会先把本地工具选上，等注册表到了又不会改。
  // 只在当前选中项已经不在工具箱里时才改选（首次进入、换了版本、来源被停用），
  // 不按「是否等于第一个服务端工具」判断——那样每次回到本页都会把用户刚选的本地工具顶掉。
  useEffect(() => {
    if (page !== "toolbox" || !capabilities.tools) return;
    if (toolboxItems.some(item => item.key === toolName)) return;
    const first = toolboxItems.find(item => item.remote) || toolboxItems[0];
    if (first?.remote) { setToolName(first.key); setToolArgs(defaultArgs(first.remote)); }
    else if (first?.local) { setToolName(first.key); setLocalArgs(defaultLocalArgs(first.local)); }
  }, [capabilities, page]);
  useEffect(() => {
    if (!modal && !command) return;
    const previous = document.activeElement as HTMLElement;
    const panel = document.querySelector<HTMLElement>('[role="dialog"]');
    const focusable = () => Array.from(panel?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea, select, [tabindex="0"]') || []);
    if (!panel?.contains(document.activeElement)) focusable()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const elements = focusable(), first = elements[0], last = elements.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", trap);
    return () => { document.removeEventListener("keydown", trap); previous?.focus(); };
  }, [Boolean(modal), command]);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key === "k") { event.preventDefault(); setCommand(value => !value); } if (event.key === "Escape") { setModal(null); setCommand(false); } };
    window.addEventListener("keydown", listener); return () => window.removeEventListener("keydown", listener);
  }, []);
  /**
   * 进行中轮询。
   *
   * 事件流只推模型与工具自己的事件，而「用量、花费、排队中的运行、子智能体的进展」有一部分只在
   * 服务端变化——用户看到的就是「数字钉住不动」。这里每 2.5 秒拉一次轻量摘要（不带 process），
   * 按 id 合并进现有列表：状态、步数、token、花费、子智能体进度都会在几秒内跟上。
   * 顺带在仪表盘页做一次整页刷新（累计成本、今日花费、趋势图都吃那一份数据）。
   */
  useEffect(() => {
    if (!currentRun || !["running", "queued", "waiting_approval"].includes(currentRun.status)) return;
    let stopped = false;
    const tick = async () => {
      try {
        const rows = await api<Data[]>("/runs/summary");
        if (stopped) return;
        setRuns(previous => previous.map(run => {
          const fresh = rows.find(row => row.id === run.id);
          return fresh ? { ...run, status: fresh.status, steps: fresh.steps, tokens: fresh.tokens, cost: fresh.cost, endedAt: fresh.endedAt, error: fresh.error } : run;
        }).concat(rows.filter(row => !previous.some(run => run.id === row.id))));
        setApprovals(await api("/approvals"));
        if (page === "dashboard") setDashboard(await api("/dashboard/overview"));
      } catch { /* 轮询失败不打扰用户：真正的问题会在别的路径上暴露 */ }
    };
    const timer = setInterval(tick, 2500);
    void tick();
    return () => { stopped = true; clearInterval(timer); };
  }, [currentRun?.id, currentRun?.status, page]);
  useEffect(() => {
    if (!runId) { setEvents([]); setLive(""); setLiveReasoning(""); return; }
    const controller = new AbortController(); let after = 0, timeout: ReturnType<typeof setTimeout> | undefined;
    setEvents([]); setLive(""); setLiveReasoning("");
    const connect = async () => {
      try { await stream(runId, after, controller.signal, event => {
        after = event.id; setEvents(previous => [...previous.filter(item => item.id !== event.id), event]);
        if (event.type === "message.reset") { setLive(""); setLiveReasoning(""); }
        if (event.type === "step.start") { setLive(""); setLiveReasoning(""); }
        if (event.type === "tool.call") setLive("");
        if (event.type === "reasoning.delta") setLiveReasoning(previous => previous + event.data.text);
        // 断点命中即被服务端消费，本地列表要同步移除；否则画布会一直显示一个已经用掉的断点。
        if (event.type === "node.breakpoint") setBreakpoints(current => current.filter(item => item !== event.data.nodeId));
        if (event.type === "message.delta") setLive(previous => previous + event.data.text);
        if (["run.end", "run.error", "run.interrupted", "approval.request", "approval.decided", "run.start", "step.start", "tool.call", "tool.result", "usage.tick", "process.tool", "delegate.start", "delegate.done", "memory.extract.start", "context.compact"].includes(event.type)) {
          void reload().catch(error => setToast(error.message));
          if (event.type === "run.end") {
            setLive("");
            void notifyTaskEnd(String(event.data?.status || currentRun?.status || "completed"), sessionId, runId);
            api(`/sessions/${sessionId}/messages`).then(setMessages).catch(error => setToast(error.message));
            // 结束之后这几处才有最终数字：用量、花费、记忆提炼结果、轨迹，都在这时候补一次。
            void pageData().catch(() => {});
          }
        }
      }); } catch (error) { if (controller.signal.aborted) return; }
      if (!controller.signal.aborted) timeout = setTimeout(connect, 2000);
    }; void connect();
    return () => { controller.abort(); clearTimeout(timeout); };
  }, [runId, sessionId]);
  /**
   * 对话自动下滑。
   *
   * 原来这里只盯 messages 与 live（正文增量），于是在「模型在想、在调工具、还没吐正文」的那几分钟里
   * 内容一直在长，滚动却一动不动——用户看到的词是「不自动下滑」。所以盯的是**可见内容的总量**：
   * 消息条数、正文长度、推理长度、步号、事件条数，任何一项变多都算内容长了。
   */
  const growth = `${messages.length}|${live.length}|${liveReasoning.length}|${liveStep?.seq || 0}|${events.length}`;
  useEffect(() => {
    const node = scrollNode();
    if (!node) return;
    const onScroll = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(node).lineHeight) || 24;
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
      setStickBottom(current => nextStickBottom(distance, lineHeight, current));
    };
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => node.removeEventListener("scroll", onScroll);
  }, [page]);
  // 换会话或回到对话页：直接落到最新一条，这一下不需要问用户想不想跟。
  useEffect(() => {
    setStickBottom(true);
    const node = scrollNode();
    if (node && page === "chat") node.scrollTop = node.scrollHeight;
  }, [sessionId, page, loading]);
  // 内容变多时跟随（用户往上翻过就不跟，交给「回到最新」按钮）。
  useEffect(() => {
    const node = scrollNode();
    if (node && page === "chat" && stickBottom) node.scrollTop = node.scrollHeight;
  }, [growth, stickBottom, page]);
  // 锁屏通知点击后带上 session 参数；会话列表加载完成后直接打开对应对话。
  useEffect(() => {
    const wanted = new URLSearchParams(location.search).get("session");
    if (!wanted || sessions.length === 0) return;
    const found = sessions.find(session => session.id === wanted);
    if (found && found.id !== sessionId) selectSession(found);
    const remaining = new URLSearchParams(location.search);
    remaining.delete("session");
    history.replaceState(null, "", location.pathname + (remaining.size ? `?${remaining}` : ""));
  }, [sessions.length, sessionId]);
  // 安装二维码与一次性配对码是两步操作，后生成的那一张单独显示，避免用户扫错。
  useEffect(() => { if (mobilePair) setMobileInstall(null); }, [mobilePair?.code]);
  useEffect(() => { if (!mobile.enabled) { setMobilePair(null); setMobileInstall(null); } }, [mobile.enabled]);
  async function sendMessage() {
    if ((!input.trim() && !attachments.length && !documents.length) || busy) return;
    if (active && runId && input.trim() && !attachments.length && !documents.length) {
      await act(async () => {
        await api(`/runs/${runId}/steer`, "POST", { message: input });
        setInput("");
        await reload();
        setMessages(await api(`/sessions/${sessionId}/messages`));
        setToast("已加入当前运行；会在当前工具批次结束后生效");
      });
      return;
    }
    if (!providers.some(provider => provider.enabled)) { go("models"); setToast("先接入一个模型；本地模型也可使用，无需默认出网。"); return; }
    /**
     * 默认是本地隐私模式，给远程模型发消息前必须先问一次。
     *
     * 以前是直接发出去、由服务端回一句「隐私模式禁止外部网络」——用户看到的是「模型用不了」。
     * 内置的免费模型恰好是远程端点，所以换一台电脑开箱即用时必然撞上这一条，
     * 而那个开关藏在设置页里。这里把它提前成一次明确点击：问清楚，而不是报错。
     */
    /**
     * Auto 选中的是「服务端会挑的那一个」：界面用同一套口径（已启用 · 0/0 · 会聊天）先算一遍，
     * 用来决定「要不要先问联网同意」「内置端点缺 Key 时该不该拦」。
     * 两边口径不一致的话，会出现「问了联网、其实用的是本机」或者「没问、却发了远程请求」。
     */
    /**
     * 注意：这里**不拦**「看起来没有免费端点」。
     *
     * 界面上的 provider 列表可能还在加载（刚刷新完的那一瞬间是空的），拿它做拦截会把
     * 一次正常的发送误判成「没有免费模型」并跳去模型页——实测踩过：刷新后立刻发图，
     * 图根本没发出去。判断交给服务端：它读的是真实数据，报错也会说清要配什么。
     */
    const freeCandidates = chatProviders.filter(provider => provider.enabled && Number(provider.inputPrice) === 0 && Number(provider.outputPrice) === 0);
    const chosen = providerId === FREE_AUTO ? freeCandidates[0] : providerFor(providerId || "");
    /**
     * 内置免费端点带一把出厂密钥（`packages/core/builtin.ts`，只为开箱即用，可吊销替换），
     * 所以「内置预设」通常开箱就能发；但**用户自己加的**远程端点、以及被吊销过出厂密钥的情况，
     * 发出去只会拿到上游的 401。与其让他对着一个 401 猜，不如当场带到模型页填一次——
     * 填过的密钥写进本机的 .env 文件，之后不用再填。本机端点（Ollama 之类）不需要 key，不拦。
     */
    /**
     * 只拦**内置预设**（`builtin`）：它们必定需要密钥，而用户没填时最需要的是一句「去哪申请」。
     * 用户自己加的端点不拦——很可能是局域网的 Ollama（192.168.x.x），本来就不需要密钥。
     * 判断只看 hasKey：它是服务端算出来的（内存里的密钥 **或** 环境变量真的存在），
     * 比在界面上猜 keyEnv 准——以前多判一个 keyEnv，配了变量名但环境里没有时会放行，发出去撞 401。
     */
    if (chosen?.builtin && !chosen.hasKey) {
      go("models");
      /**
       * 不只是弹一条提示：**直接把它的编辑弹窗打开**，用户一眼就看到该填哪儿。
       * 以前只跳页面 + 一条会自动消失的提示，很容易被理解成「点了发送没反应」。
       */
      open("provider", { ...chosen, apiKey: "" });
      setToast(`「${chosen.name}」还没有 API Key：弹窗里点「去官网申请」拿到自己的 Key，粘进 API Key 保存即可（存在本机 .env 文件里）。`);
      return;
    }
    if (!settings.network && chosen && !isLocalEndpoint(String(chosen.baseUrl || ""))) { open("network"); setToast("这一步需要你明确允许联网；同意后再点一次发送即可。"); return; }
    void requestTaskNotifications();
    await act(deliverMessage);
  }
  /** 真正把这一轮发出去。与「要不要先问联网」分开，是为了让判断只做一次、发送只有一条路径。 */
  async function deliverMessage() {
    // 每轮都带上工作区：新建对话时是用户刚选的，已有对话时是会话上记着的（切会话时会同步进 state）。
    /**
     * 文件先单独上传，/chat 只带 id。
     * 以前把整段 Markdown 塞进 /chat：长文件会把请求体撑大，前端直接报 `Failed to fetch`。
     * 现在每份文件一个小请求；失败时把已经上传的孤儿记录删掉，再让用户重试。
     */
    const fileIds: string[] = [];
    try {
      for (const item of documents) {
        const saved = await api("/files", "POST", {
          name: item.name, mime: item.mime, content: item.content,
          reader: item.reader, ocr: item.ocr, warnings: item.warnings
        });
        fileIds.push(saved.id);
      }
    } catch (error) {
      for (const id of fileIds) await api(`/files/${id}`, "DELETE").catch(() => {});
      throw error;
    }
    const run = await api("/chat", "POST", {
      message: input, sessionId: sessionId || undefined, projectId: projectId || undefined, agentId, providerId: providerId || undefined,
      accessMode, computerMode, ...(workspace ? { workspace } : {}), ...(attachments.length ? { attachments } : {}),
      ...(fileIds.length ? { files: fileIds } : {})
    });
    setSessionId(run.sessionId); setProjectId(String(run.projectId || projectId || "")); setRunId(run.id); setWorkspace(String(run.workspace || "")); setInput(""); setAttachments([]); setDocuments([]); setPage("chat"); await reload(); setMessages(await api(`/sessions/${run.sessionId}/messages`));
  }
  /**
   * 选图片。压完再存进 state，所以预览里看到的就是真正会发出去的那张。
   * 上限先在本机拦一道：等服务端回 413 再报错，用户已经白等了一次上传。
   */
  async function addImages(files: FileList | File[] | null) {
    // 先把 FileList 抄成数组再清 input：清空 value 会把 files 也置空，
    // 直接拿着那个引用去遍历，第二轮就会「一张都读不到」。
    const picked = files ? Array.from(files) : [];
    if (imageRef.current) imageRef.current.value = "";
    if (!picked.length) return;
    /**
     * 超上限与个别文件不合规都只**跳过**，不抛异常。抛出去会中断整个 act，
     * 连已经读进来的那几张一起丢掉——用户挑了半天图、一张不剩，还得重挑一遍。
     * 所以口径是：能加的都加，跳过的逐条说明。
     */
    await act(async () => {
      const next = [...attachments];
      const skipped: string[] = [];
      for (const file of picked) {
        if (next.length >= MAX_ATTACHMENTS) { skipped.push(`${file.name}：一轮最多带 ${MAX_ATTACHMENTS} 张`); continue; }
        if (!IMAGE_MIMES.includes(file.type)) { skipped.push(`${file.name}：只支持 PNG、JPEG、WebP 与 GIF`); continue; }
        if (file.size > MAX_IMAGE_BYTES) { skipped.push(`${file.name}：单张上限 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB`); continue; }
        next.push({ name: file.name, dataUrl: await compressImage(file) });
      }
      setAttachments(next);
      if (skipped.length) {
        const added = next.length - attachments.length;
        const detail = skipped.length > 3 ? `${skipped.slice(0, 2).join("；")}；等共 ${skipped.length} 张` : skipped.join("；");
        setToast(`${added ? `已加入 ${added} 张，` : ""}跳过 ${skipped.length} 张——${detail}`);
      }
    });
  }
  /**
   * 对话里上传文档：在本机先转成 Markdown/纯文本，再把**文本**随消息发给智能体。
   *
   * 思路与 microsoft/markitdown 一致（文档 → Markdown，图片交给视觉），但不在安装包里塞 Python：
   * Word/Excel/PPT 走浏览器原生解压，PDF 走 PDF.js，HTML 走 DOMParser，图片仍走原有识图端点。
   * 原文件不上传；服务端只收转换后的文本，进入上下文时再按上限截断。
   */
  async function addDocuments(files: FileList | File[] | null) {
    const picked = files ? Array.from(files) : [];
    if (fileRef.current) fileRef.current.value = "";
    if (!picked.length) return;
    const images = picked.filter(file => IMAGE_MIMES.includes(file.type));
    if (images.length) await addImages(images);
    const docs = picked.filter(file => !IMAGE_MIMES.includes(file.type));
    if (!docs.length) return;
    await act(async () => {
      const next = [...documents];
      const skipped: string[] = [];
      for (const file of docs) {
        if (next.length >= 6) { skipped.push(`${file.name}：一轮最多 6 份文档`); continue; }
        try {
          const extension = extensionOf(file.name);
          let extracted: { content: string; reader: string; ocr: boolean; warnings: string[] };
          if (extension === "docx" || extension === "xlsx" || extension === "pptx") {
            if (file.size > 20_000_000) throw new Error("Office 文件上限 20 MB");
            extracted = await readDocumentText(file, extension);
          } else if (extension === "pdf") {
            if (file.size > 20_000_000) throw new Error("PDF 上限 20 MB");
            extracted = await readDocumentText(file, extension);
          } else if (/^(md|txt|csv|json|html|js|ts|py|log|yaml|yml)$/.test(extension)) {
            if (file.size > 1_000_000) throw new Error("文本文件上限 1 MB");
            extracted = await readDocumentText(file, extension);
          } else {
            throw new Error("暂不支持这种格式；可上传 Word、Excel、PPT、PDF、HTML、Markdown、CSV、JSON 或纯文本");
          }
          const content = extracted.content;
          if (!content.trim()) throw new Error("没有从文件里抽出可读文字（扫描版 PDF 请改用图片，让识图端点处理）");
          const clipped = content.length > 20_000 ? content.slice(0, 20_000) + "\n\n[文件过长，已截断；完整文件仍保留在本机]" : content;
          if (next.reduce((sum, item) => sum + item.characters, 0) + clipped.length > 60_000) {
            skipped.push(`${file.name}：文档总长度已达 6 万字符上限`);
            continue;
          }
          const mime = extension === "pdf" ? "application/pdf" : extension === "docx" ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : extension === "xlsx" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : extension === "pptx" ? "application/vnd.openxmlformats-officedocument.presentationml.presentation" : extension === "html" ? "text/html" : "text/markdown";
          next.push({ name: file.name, mime, content: clipped, characters: clipped.length, reader: extracted.reader, ocr: extracted.ocr, warnings: extracted.warnings });
        } catch (error) {
          skipped.push(`${file.name}：${(error as Error).message}`);
        }
      }
      setDocuments(next);
      const added = next.length - documents.length;
      setToast(skipped.length
        ? `已加入 ${added} 份，跳过 ${skipped.length} 份——${skipped.join("；")}`
        : `已加入 ${added} 份文件；智能体会读到本机转换出的 Markdown`);
    });
  }
  function selectSession(session: Data) {
    const latest = runs.filter(run => run.sessionId === session.id).sort((a, b) => b.createdAt - a.createdAt)[0];
    setSessionId(session.id); setProjectId(String(session.projectId || "")); setRunId(latest?.id || ""); setPage("chat");
    if (mobileClient) setMobileMenu(false);
    // 打开旧对话时把模型选择恢复成这一轮实际用过的端点。否则右侧明明写着 deepseek-flash，
    // 底部却仍显示「默认模型」，下一次发送就可能在用户不知情时换了模型。
    if (latest?.providerId) chooseProvider(String(latest.providerId));
    // 切到已有对话时，输入框下面的工作区跟着这个会话走——用户不必每次重选。
    setWorkspace(String(session.workspace || ""));
    const savedAccess = (latest?.accessMode || session.accessMode || "ask") as AccessMode;
    setAccessMode(mobileClient
      ? savedAccess === "root" || savedAccess === "full" ? "root" : "workspace"
      : savedAccess === "root" ? "full" : savedAccess);
    setComputerMode(Boolean(latest?.computerMode ?? session.computerMode));
  }
  async function forkAtMessage(message: Data) {
    if (!sessionId || active) return;
    await act(async () => {
      const forked = await api(`/sessions/${sessionId}/fork`, "POST", { messageId: message.id });
      setSessionId(forked.session.id);
      setRunId("");
      setMessages(await api(`/sessions/${forked.session.id}/messages`));
      setInput(String(forked.draft || ""));
      await reload();
      setPage("chat");
      setToast(forked.draft ? "已创建分支；原消息已放回输入框，改完即可发送" : "已从这条回答创建新分支");
    });
  }
  async function regenerateMessage(message: Data) {
    if (active || !message.runId) return;
    await act(async () => {
      const replayed = await api(`/runs/${message.runId}/replay`, "POST", {});
      setRunId(replayed.id);
      await reload();
      setMessages(await api(`/sessions/${sessionId}/messages`));
      setToast("已按原问题重新生成；上方保留旧回答，便于对照");
    });
  }
  async function showDocument(id: string) { await act(async () => { const doc = await api(`/kb/${id}`); open("document", {}, { doc }); }); }
  async function previewFile(id: string) { await act(async () => { const item = await api(`/files/${id}`); open("document", {}, { doc: { title: item.name, content: item.content } }); }); }
  /**
   * 导入资料。文本类直接读；.docx 与 .xlsx 先用浏览器原生的解压流抽出正文再入库——
   * 和工具箱里的文档处理走的是同一段实现（docs.ts），所以两处结果一致。
   * 原文件不上传，只有抽出来的文本进服务端。
   */
  /**
   * 检索测试。
   * 空关键词不去打服务端（那边只会回一句技术味的 400），这里直接给一句能读懂的话；
   * 记下这次真的搜了哪个词，才能把「没有命中」和「还没搜过」在界面上分开。
   */
  async function searchKnowledge() {
    const keyword = query.trim();
    if (!keyword) { setToast("先输入关键词，再点检索测试"); return; }
    setSearched(keyword);
    await act(async () => { setHits(await api("/kb/search", "POST", { query: keyword })); });
  }
  async function importFiles(files: FileList | null) {
    const picked = files ? Array.from(files) : [];
    if (!picked.length) return;
    /**
     * 逐文件处理、逐文件报错。
     *
     * 以前是遇到第一个坏文件就 `throw`：后面的文件不再处理，用户只看到「有一个不行」，
     * 既不知道哪些已经进了库，也没法接着办（文档 9.1 的导入体验要求：批量导入逐文件给出结果与失败原因）。
     * 现在改成「能进的都进，失败的逐条列出来」——一次拖十个文件，不会因为其中一个是 .exe 就白拖。
     */
    await act(async () => {
      let added = 0;
      const failures: string[] = [];
      for (const file of picked) {
        try {
          const extension = extensionOf(file.name);
          let content: string;
          if (extension === "docx" || extension === "xlsx" || extension === "pptx") {
            if (file.size > 20_000_000) throw new Error("Office 文件上限 20 MB");
            content = (await readDocumentText(file, extension)).content;
          } else if (extension === "pdf") {
            if (file.size > 20_000_000) throw new Error("PDF 上限 20 MB");
            content = (await readDocumentText(file, extension)).content;
          } else {
            if (!/\.(md|txt|json|html|js|ts|py|log|yaml|yml)$/i.test(file.name)) throw new Error("还不支持这种格式。可导入 Markdown、纯文本、代码、HTML、Word、Excel、PPT 与 PDF");
            if (file.size > 1_000_000) throw new Error("文本文件上限 1 MB");
            content = await readTextFile(file);
          }
          // 服务端的正文上限是 1 MB，抽出来的文本要按同一口径挡在这里，否则会收到一个更难懂的报错。
          if (content.length > 1_000_000) throw new Error(`抽出的正文有 ${Math.round(content.length / 10000) / 100} 万字符，超过 1 MB 的单篇上限。请先拆分这个文件`);
          await api("/kb/import", "POST", { title: file.name, content });
          added++;
        } catch (error) {
          failures.push(`${file.name}：${(error as Error).message}`);
        }
      }
      setDocs(await api("/kb"));
      if (!failures.length) { setToast(`已导入 ${added} 个文件，重复内容自动去重`); return; }
      const detail = failures.length > 3 ? `${failures.slice(0, 3).join("；")}；等共 ${failures.length} 个失败` : failures.join("；");
      setToast(`${added ? `已导入 ${added} 个，` : ""}${failures.length} 个失败——${detail}`);
    });
  }
  /**
   * 语音输入。录音在浏览器里转成 Blob，转写仍走同一个 ASR 端点。
   * 结果只填进输入框、不自动发送：识别错一个词就直接发出去，比多按一次回车贵得多。
   * 未配置端点时不把入口藏起来，而是引导去配置（文档 R-07：语音按需启用，入口要可见）。
   */
  async function toggleDictation() {
    if (transcribing) return;
    if (recording) { recorderRef.current?.stop(); return; }
    if (!asr.configured) { setToast("语音识别是按需组件，先填一个 ASR 端点"); open("asr", { name: "语音识别", baseUrl: "", model: "", keyEnv: "", apiKey: "", enabled: true }); return; }
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) { setToast("当前浏览器不支持录音，可改用知识库页上传音频文件转写"); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks: Blob[] = [];
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      setPartial("");
      setAnalyser(null);
      /**
       * 实时波形：只把麦克风接到 AnalyserNode，**不接 destination**。
       * 接到扬声器会造成回声（自己的声音从音箱里再进麦克风），也会让用户以为应用在放音。
       */
      const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtor) {
        const context = new AudioCtor();
        await context.resume().catch(() => { /* 浏览器不允许自动播放时，波形退化成一条细线，不影响录音 */ });
        const source = context.createMediaStreamSource(stream);
        const node = context.createAnalyser();
        node.fftSize = 64;
        node.smoothingTimeConstant = 0.75;
        source.connect(node);
        audioContextRef.current = context;
        setAnalyser(node);
      }
      /**
       * 边录边出中间结果：每 12 秒把**已录部分整段**送一次识别。
       * 不切成独立分片发——WebM 分片里只有第一片带 EBML 头，后面每片单独解码基本都失败；
       * 整段重发的代价是重复计费（一分钟录音约 1.5 倍音频量），这一点在界面上写明而不是藏起来。
       */
      let inflight = false;
      const timer = setInterval(() => {
        if (inflight || !chunks.length) return;
        inflight = true;
        void upload("/asr/transcribe", new File([new Blob(chunks, { type: recorder.mimeType || "audio/webm" })], "dictation-part.webm", { type: recorder.mimeType || "audio/webm" }))
          .then(result => { const text = String(result.text || "").trim(); if (text) setPartial(text); })
          // 中间结果失败不打断录音：它不是最终文本，停下来的那次完整转写才是。
          .catch(() => { })
          .finally(() => { inflight = false; });
      }, PARTIAL_MS);
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      let stoppedByError = false;
      const release = () => {
        clearInterval(timer);
        stream.getTracks().forEach(track => track.stop());
        recorderRef.current = null;
        setRecording(false);
        setAnalyser(null);
        void audioContextRef.current?.close().catch(() => {});
        audioContextRef.current = null;
      };
      recorder.onerror = () => {
        stoppedByError = true;
        release();
        setToast("录音中断了，请检查麦克风权限或换一个浏览器再试");
      };
      recorder.onstop = () => {
        release();
        if (stoppedByError) return;
        setTranscribing(true);
        void (async () => {
          try {
            const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
            const result = await upload("/asr/transcribe", new File([blob], "dictation.webm", { type: blob.type }));
            const text = String(result.text || "").trim();
            // 最终结果落地才清中间态：中途失败的那些尝试不该把已经显示出来的文字抹掉。
            setPartial("");
            if (!text) throw new Error("没有识别到内容，请靠近麦克风再说一次");
            setInput(current => current.trim() ? current.trimEnd() + " " + text : text);
            setToast(`已转写 ${Math.round(Number(result.duration) || 0)} 秒语音，确认后再发送`);
          } catch (error) {
            setToast((error as Error).message || "转写失败，请再试一次");
          } finally {
            setTranscribing(false);
          }
        })();
      };
      // 必须带 timeslice：不带的话 MediaRecorder 会把整段憋到 stop 才吐出来，中途一个字节都拿不到。
      recorder.start(PARTIAL_MS);
      setRecording(true);
    } catch (error) {
      setRecording(false);
      setAnalyser(null);
      setToast((error as Error).message || "无法打开麦克风：请检查浏览器权限");
    }
  }
  async function transcribeAudio(file: File) {
    await act(async () => { setTranscript(await upload("/asr/transcribe", file)); setToast(`已转写 ${file.name}`); });
  }
  async function saveTranscript() {
    if (!transcript) return;
    await act(async () => { await api("/kb/import", "POST", { title: `音频转写 ${new Date().toLocaleString("zh-CN")}`, content: transcript.formatted }); setDocs(await api("/kb")); setToast("转写已存入知识库，可检索并引用"); });
  }
  async function updateMemory(item: Data, patch: Data) {
    await api("/memory/" + item.id, "POST", {
      topic: item.topic,
      layer: item.layer,
      content: item.content,
      importance: item.importance,
      pinned: item.pinned,
      status: item.status,
      workspace: item.workspace || workspace,
      ...patch
    });
    await pageData("memory");
  }
  async function submitForm(event: React.FormEvent) {
    event.preventDefault(); await act(async () => {
      const type = modal!.type;
      if (type === "provider") { await api("/providers" + (form.id ? "/" + form.id : ""), "POST", form); await reload(); setToast("模型配置已保存。API Key 仅保存在本次进程内，不写入磁盘。"); }
      if (type === "asr") { await api("/asr", "POST", form); await pageData(); setToast("语音识别端点已保存。API Key 写进本机 .env 文件，重启后自动读回。"); }
      if (type === "agent") { await api("/agents" + (form.id ? "/" + form.id : ""), "POST", form); await reload(); }
      if (type === "memory") { await api("/memory" + (form.id ? "/" + form.id : ""), "POST", { ...form, workspace: form.workspace || workspace }); await pageData(); }
      if (type === "import") { await api("/kb/import", "POST", form); await pageData(); }
      if (type === "mcp") { await api("/mcp/servers", "POST", form); await pageData(); }
      if (type === "flow") {
        const nodes = page === "crew" ? [
          { id: "start", type: "start", label: "任务目标", prompt: "" },
          { id: "research", type: "knowledge", label: "研究员", prompt: "{{input}}" },
          { id: "writer", type: "model", label: "分析员", prompt: "依据上游材料分析任务，输出有来源的结论；资料缺失则明确说明。" },
          { id: "critic", type: "model", label: "评审员", prompt: "独立复核上游结论并给出最终报告，不添加未验证事实。" },
          { id: "end", type: "end", label: "交付结果", prompt: "" }
        ] : [{ id: "start", type: "start", label: "开始", prompt: "" }, { id: "model", type: "model", label: "模型处理", prompt: "围绕以下目标输出结构化结果：{{input}}" }, { id: "end", type: "end", label: "结束", prompt: "" }];
        const saved = await api(page === "crew" ? "/crews" : "/workflows", "POST", { name: form.name, nodes }); setSelectedFlow(saved); setNodeIndex(0); await pageData();
      }
      if (type === "runflow") { const run = await api(`/${page === "crew" ? "crews" : "workflows"}/${selectedFlow!.id}/run`, "POST", { message: form.message, providerId: providerId || undefined, breakpoints: breakpoints.length ? breakpoints : undefined }); setSessionId(run.sessionId); setRunId(run.id); await reload(); }
      if (type === "rename") { const saved = await api(modal!.path, "PUT", { title: form.title }); await reload(); setToast(`已重命名为「${saved.title}」`); }
      setModal(null);
    });
  }
  async function saveFlow() { await act(async () => {
    const value = codeView ? JSON.parse(flowCode) : selectedFlow;
    const saved = await api(`/${page === "crew" ? "crews" : "workflows"}/${selectedFlow!.id}`, "POST", value); setSelectedFlow(saved); await pageData(); setToast(`已保存版本 v${saved.version}`);
  }); }
  const statEvents = events.filter(event => !["message.delta", "message.reset"].includes(event.type));
  const budgetEvent = events.filter(event => event.type === "context.budget").at(-1)?.data;
  /**
   * 审批决定。remember 决定这次批准记住多远：once 只批这一次、run 本对话内不再问、always 写进白名单。
   * 后两档都是用户在卡片上亲手点的，并且都会回一句明确的提示——静默地放宽权限是最不该发生的事。
   */
  const approvalAction = (item: Data, decision: string, remember: "once" | "run" | "always" = "once") => act(async () => {
    await api(`/runs/${item.runId}/approve`, "POST", { approvalId: item.id, decision, remember });
    await reload();
    const name = toolTitles[item.tool] || item.tool;
    if (decision === "approved" && remember === "always") setToast(`已把「${name}」加入白名单：以后在这个工作区里不再逐次确认，可在设置页撤销`);
    else if (decision === "approved" && remember === "run") setToast(`本对话内不再询问「${name}」`);
  });
  /** 审批还剩多久。用每秒刷新的 now，所以这个数字是活的。 */
  const approvalLeft = (item: Data) => {
    if (!Number(item.expiresAt || 0)) return "不限时";
    const left = Math.max(0, Number(item.expiresAt || 0) - now);
    const minutes = Math.floor(left / 60000), seconds = Math.floor((left % 60000) / 1000);
    return minutes > 0 ? `${minutes} 分 ${String(seconds).padStart(2, "0")} 秒` : `${seconds} 秒`;
  };
  const approvalExpired = (item: Data) => Number(item.expiresAt || 0) > 0 && Number(item.expiresAt) < now;
  /**
   * 结束卡住的那一轮：直接取消运行，队列随之放开。
   *
   * 为什么还要留这一条：过期的收尾由服务端每分钟兜底扫描负责（sweepApprovals），
   * 但用户没必要陪着等那一分钟——他看到「已过期」就该有一条立刻能点的路。
   */
  const endRun = (item: Data) => act(async () => {
    await api(`/runs/${item.runId}/interrupt`, "POST", { cancel: true });
    await reload();
    setToast("这一轮已结束，同一对话里排队的消息会接着开始。");
  });
  /**
   * 点开一个文件路径。
   *
   * 失败也把话说在弹窗里（工作区里没这个文件 / 不在工作区内），不吞成一句 toast 就完事——
   * 用户点的是模型给的地址，他需要知道到底哪一步不对。
   */
  async function openFile(runId: string, path: string) {
    setFilePreviewMode("source");
    setFileView({ path, loading: true });
    setModal({ type: "file", runId });
    try { setFileView({ path, ...(await api(`/runs/${runId}/file?path=${encodeURIComponent(path)}`)) }); }
    catch (error) { setFileView({ path, error: (error as Error).message }); }
  }
  function openCitation(cite: Data) {
    if (cite.source !== "xerj") { void showDocument(String(cite.docId)); return; }
    const path = String(cite.path || "");
    if (path && runId) { void openFile(runId, path); return; }
    copyText(`${String(cite.title || "XERJ")}${path ? ` · ${path}` : ""}${cite.line ? `:${cite.line}` : ""}`, "引用位置已复制");
  }
  /** 桌面壳才有这个能力（浏览器里没有「默认程序」这一说）：拿不到桥就不显示这个按钮。 */
  const shellBridge = desktopShell();
  function revealRunFile(event: React.MouseEvent, runId: string, absolute: string) {
    if (!shellBridge?.showItem || !absolute) return;
    event.preventDefault();
    const run = runs.find(item => item.id === runId);
    const boundary = run?.accessMode === "root"
      ? String(status.workspace || "")
      : String(run?.workspace || currentSession?.workspace || status.workspace || "");
    void act(async () => {
      await shellBridge.showItem(absolute, boundary, run?.accessMode === "full");
      setToast("已在文件资源管理器中定位");
    });
  }
  function openBrowser(url: string) {
    if (!/^https?:\/\//i.test(url)) { setToast("内置浏览器只接受 http/https 地址"); return; }
    setBrowserUrl(url); setModal({ type: "browser" });
  }
  function captureQuote() {
    const selected = selectedMessageText();
    setQuoteMenu(selected);
  }
  function messageClick(event: React.MouseEvent<HTMLElement>) {
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[href]");
    const href = link?.getAttribute("href") || "";
    if (!/^https?:\/\//i.test(href)) return;
    event.preventDefault();
    openBrowser(href);
  }
  const revokeRule = (rule: Data) => act(async () => { await api(`/approval-rules/${rule.id}`, "DELETE"); setRules(await api("/approval-rules")); setToast(`已撤销「${toolTitles[rule.tool] || rule.tool}」的自动批准`); });
  /**
   * 保存联网搜索的 Key。留空 = 不动已有那把（界面上留空保存是最常见的误操作，不该因此把 Key 清掉）。
   * 保存后立刻能用的前提是「允许外部网络」也开着——那条开关在下面，两个都亮才会把搜索工具下发给智能体。
   */
  /**
   * 自动获取单价：先联网去官方价目页读当前报价，读不到就回落到内置快照。
   * 拿到的值**只填进输入框**，要不要用由用户点保存决定——单价错了会让预算护栏失效，不能替他决定。
   */
  const fetchPrice = () => act(async () => {
    setPriceLoading(true);
    try {
      const hint = await api("/price-hint", "POST", { model: String(form.model || "").trim() });
      setPriceHint(hint);
      if (hint?.found) { update("inputPrice", Number(hint.input)); update("outputPrice", Number(hint.output)); setToast(`已按${hint.live ? "官方价目页" : "内置快照"}填入单价：输入 ¥${hint.input} / 输出 ¥${hint.output}（${hint.asOf}）`); }
      else setToast(hint?.reason || "没找到这个模型的报价：请手动填写，或把模型标识写成官方文档里的名字");
    } finally { setPriceLoading(false); }
  });
  /**
   * 校正单价：把官方价**写进供应商记录**，不是只回填一次表单。
   * 单个校正用于某个端点；不传 id 就是批量——逐个处理，没有可验证报价的会跳过并如实报出来。
   */
  const correctPrices = (id?: string) => act(async () => {
    if (id) {
      const result = await api(`/providers/${id}/correct-price`, "POST", {});
      await reload();
      setToast(`已按${result.hint.sourceLabel}校正「${result.provider.name}」：输入 ¥${result.hint.input} / 输出 ¥${result.hint.output}`);
    } else {
      const result = await api("/providers/correct-prices", "POST", {});
      await reload();
      setToast(result.note || "单价校正完成");
    }
  });
  const saveSearch = () => act(async () => { const next = await api("/search", "PUT", { apiKey: searchDraft }); setSearch(next); setSearchDraft(""); setToast(next.hasKey ? "联网搜索已配置：智能体现在可以查资料了" : "已保存（还没有填 Key）"); });
  const saveXerj = (enabled = xerj.enabled, clearKey = false) => act(async () => {
    const next = await api("/xerj", "PUT", {
      enabled,
      baseUrl: xerjDraft.baseUrl ?? xerj.baseUrl,
      index: xerjDraft.index ?? xerj.index,
      apiKey: xerjKey,
      clearKey
    });
    setXerj(next); setXerjDraft({}); setXerjKey("");
    setToast(next.enabled ? "XERJ 已启用" : "XERJ 已保存但未启用");
  });
  const testXerjConnection = () => act(async () => {
    const result = await api("/xerj/test", "POST", {});
    setXerj(await api("/xerj"));
    setToast(`XERJ 已连接：${result.indexCount} 个索引`);
  });
  const searchXerjNow = () => act(async () => {
    const rows = await api("/xerj/search", "POST", { query: xerjQuery, mode: xerjMode, count: 8 });
    setXerjHits(rows);
    setXerjSelected(rows[0] || null);
    if (rows.length) window.setTimeout(() => document.querySelector(".xerj-results")?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
    if (!rows.length) setToast("XERJ 没有返回匹配片段");
  });
  if (loading) return <div className="startup"><StartupShader/><img className="brandmark" src="/logo.svg" alt="NexCode"/><h2>NexCode</h2><p>正在连接本地内核…</p></div>;
  /**
   * 旧配对失效（换过电脑、换过数据目录、服务器指纹变了）时，「重新连接」永远过不了指纹校验。
   * 必须给一条「忘掉旧配对、回去扫码」的出口，否则用户只能卸载重装——真的踩过。
   */
  const forgetPairing = () => {
    try {
      for (const key of ["nexcore-mobile-device", "nexcore-mobile-token", "nexcore-mobile-server-key", "nexcore-mobile-server-base"]) localStorage.removeItem(key);
    } catch { /* 隐私模式可能禁用 localStorage */ }
    location.assign("/?scan=1");
  };
  if (fatal) return <div className="startup"><LockKeyhole size={32}/><h2>{mobileStandalone ? "连接电脑" : mobileClient ? "手机与电脑断开了" : "需要本地会话授权"}</h2><p>{mobileStandalone ? "用 NexCode 手机端扫描电脑上生成的连接二维码。" : fatal}</p><p>{mobileStandalone ? "电脑需要保持开机，并在“手机控制”里生成新的连接二维码。" : mobileClient ? "手机里保存的是上一次配对的服务器指纹，和当前电脑对不上。点「重新扫码配对」，再到电脑上生成一张新的连接码扫一下即可。" : "请打开启动命令输出的完整链接（包含一次性令牌）。"}</p>{(mobileStandalone || mobileClient) && <button className="primary" onClick={forgetPairing}><ScanLine size={16}/>重新扫码配对</button>}<button onClick={() => location.reload()}>重新连接</button></div>;
  /**
   * 命令面板的条目（文档 14.6：跳转页面、执行动作、切换智能体与模型，结果按类型分组）。
   * 以前只有页面跳转，而且不含「设置」——一个叫「搜索与命令」的入口只干了一半的事。
   */
  const commands: { group: string; id: string; label: string; icon: LucideIcon; run: () => void }[] = [
    ...allPages.map(([id, label, Icon]) => ({ group: "页面", id: "page:" + id, label, icon: Icon, run: () => go(id) })),
    { group: "页面", id: "page:settings", label: "打开设置", icon: Settings2, run: () => go("settings") },
    { group: "动作", id: "action:new-chat", label: "新建对话", icon: Plus, run: startNewChat },
    { group: "动作", id: "action:new-project", label: "新建项目", icon: Folder, run: () => open("project", { title: "", workspace: "" }) },
    { group: "动作", id: "action:browser", label: "打开内置浏览器", icon: ExternalLink, run: () => { setBrowserUrl(""); setModal({ type: "browser" }); setCommand(false); } },
    { group: "动作", id: "action:export", label: "导出工作数据", icon: Download, run: () => open("export", {}, { path: "/export", name: "nexcore-backup.json" }) },
    { group: "动作", id: "action:theme", label: settings.theme === "light" ? "进入深色工作室" : "进入浅色工作室", icon: settings.theme === "light" ? Moon : Sun, run: toggleTheme },
    { group: "动作", id: "action:branch", label: "从最后一条用户消息创建分支", icon: GitBranch, run: () => { const last = [...messages].reverse().find(message => message.role === "user"); if (last) void forkAtMessage(last); else setToast("当前对话还没有可以分支的用户消息"); } },
    ...agents.map(agent => ({ group: "智能体", id: "agent:" + agent.id, label: `用「${agent.name}」开始对话`, icon: Bot, run: () => { setAgentId(agent.id); setPage("chat"); } })),
    ...selectableChatProviders.map(provider => ({ group: "模型", id: "model:" + provider.id, label: `${provider.name} · ${provider.model}`, icon: Layers, run: () => { setProviderId(provider.id); setPage("chat"); } }))
  ];
  const matchedCommands = commands.filter(item => !commandQuery.trim() || item.label.toLowerCase().includes(commandQuery.trim().toLowerCase()));
  const selectedAgent = agents.find(agent => agent.id === agentId);
  const capabilityNotes = [
    settings.shell ? "命令：逐条审批" : "命令：已关闭",
    settings.network ? "联网：已授权" : "联网：关闭",
    selectedAgent
      ? (selectedAgent.tools || []).includes("builtin_write_file") ? "写文件：可用" : "写文件：当前智能体未获授权"
      : "写文件：默认智能体可用"
  ];
  const selectedAgentLabel = agents.find(agent => agent.id === agentId)?.name || "通用助手";
  const selectedProviderLabel = providerId === FREE_AUTO ? "免费模型Auto"
    : chatProviders.find(provider => provider.id === providerId)?.model || "默认模型";
  const mobilePermissionLabel = accessMode === "root" ? "完全权限" : "部分权限";
  const fileIsHtml = modal?.type === "file" && typeof fileView?.text === "string" && /\.html?$/i.test(String(fileView?.path || fileView?.name || ""));
  const fileWorkspace = String(fileView?.workspace || runs.find(item => item.id === modal?.runId)?.workspace || "");
  const transcriptionPanel = <div className="asr-panel knowledge-asr-panel">
    <div className="knowledge-transcription-head">
      <span><Mic size={14}/><strong>音频转写</strong><small>{asr.configured ? (asr.enabled ? "已启用" : "已停用") : "未配置"}</small></span>
      <div className="button-row">
        <button onClick={() => open("asr", { name: asr.name || "语音识别", baseUrl: asr.baseUrl || "", model: asr.model || "", keyEnv: asr.keyEnv || "", apiKey: "", enabled: asr.configured ? Boolean(asr.enabled) : true, hotwords: asr.hotwords || "" })}>{asr.configured ? "编辑端点" : "配置端点"}</button>
        {asr.configured && <button aria-label="移除语音识别端点" onClick={() => open("delete", {}, { path: "/asr", name: "语音识别端点配置" })}><Trash2 size={13}/></button>}
      </div>
    </div>
    {asr.configured
      ? <label className="asr-drop knowledge-asr-drop"><Mic size={16}/><span><strong>{busy ? "正在转写…" : "上传音频"}</strong><small>mp3、m4a、wav、webm、mp4 · ≤ 25 MB</small></span><input type="file" hidden accept="audio/*,video/mp4,.mp3,.m4a,.wav,.webm" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void transcribeAudio(file); }}/></label>
      : <p>配置 ASR 端点后，可把会议录音转成带时间戳的结构化文本并存入知识库。</p>}
    {transcript && <div className="trial-result"><div><span>{transcript.segments} 段 · {transcript.duration}s · {transcript.model}</span><button onClick={() => act(async () => { await writeClipboardText(transcript.formatted); setToast("已复制到剪贴板"); })}>复制</button></div><pre>{transcript.formatted}</pre><button className="primary" onClick={saveTranscript}><BookOpen size={13}/>存入知识库</button></div>}
  </div>;
  return <div className={`app ${mobileClient ? "mobile-client" : ""} ${compactViewport ? "compact-shell" : ""} ${mobileMenu ? "mobile-menu-open" : ""}`} data-page={page} onTouchStartCapture={startMobileSwipe} onTouchEndCapture={endMobileSwipe}>
    {mobileClient && mobileMenu && <button className="mobile-scrim" aria-label="关闭对话菜单遮罩" onClick={() => setMobileMenu(false)}/>}
    <aside className="sidebar" aria-label={mobileClient ? "电脑上的对话" : undefined} aria-hidden={mobileClient ? !mobileMenu : undefined}>
      {mobileClient ? <div className="mobile-drawer">
        <div className="mobile-drawer-heading"><div className="mobile-drawer-brand"><img src="/logo.svg" alt=""/><span><small>NexCode</small><strong>电脑上的对话</strong></span></div><button aria-label="关闭对话菜单" onClick={() => setMobileMenu(false)}><X size={19}/></button></div>
        <div className="mobile-drawer-actions">
          <button className="mobile-new-task" onClick={startNewChat}><Plus size={18}/><span><strong>新建任务</strong><small>自动创建独立工作目录</small></span></button>
          <button className="mobile-scan-task" onClick={() => location.assign("/?scan=1")}><ScanLine size={18}/><span><strong>扫描电脑连接码</strong><small>重新连接另一台电脑</small></span></button>
        </div>
        {projectTree(true)}
        <div className="mobile-drawer-status"><i className="status-dot"/><span>已连接电脑<small>任务和文件都在电脑工作区执行</small></span></div>
      </div> : <>
      <div className="brand-row">
        <button className="brand" data-tooltip="NexCode · 本地私有" aria-label="返回对话工作台" onClick={() => go("chat")}><img className="brandmark" src="/logo.svg" alt=""/><span>NexCode<small>本地 · 私有</small></span></button>
      </div>
      {/* 新建对话时先问「在哪个文件夹里干活」——用户要求的顺序，也是这个应用最该先确定的一件事。 */}
      <button className="new-chat" data-tooltip="新建对话" aria-label="新建对话" onClick={startNewChat}><Plus size={16}/><span>新建对话</span><kbd>↵</kbd></button>
      <nav aria-label="主导航">
        {mobileClient ? <button className="nav-item selected" onClick={() => go("chat")}><MessageSquare size={17}/><span>当前对话</span></button>
          : navPrimary.map(([id, label, Icon]) => <button key={id} title={label} data-tooltip={label} data-page-target={id} className={`nav-item ${page === id ? "selected" : ""}`} onClick={() => go(id)}><Icon size={17}/><span>{label}</span></button>)}
      </nav>
      {projectTree()}
      <div className="sidebar-bottom"><button data-tooltip="连接手机" data-page-target="mobile" className={`nav-item ${page === "mobile" ? "selected" : ""}`} onClick={() => go("mobile")}><Smartphone size={17}/><span>连接手机</span></button><button data-tooltip="设置" data-page-target="settings" className={`nav-item ${page === "settings" ? "selected" : ""}`} onClick={() => go("settings")}><Settings2 size={17}/><span>设置</span></button><div className="local-status"><i className="status-dot"/><span>本地内核已连接<small>v{status.version}</small></span></div></div>
      </>}
    </aside>
    <div className="body">
      {compactViewport && <MobileTabbar page={page} go={go}/>}
      <header className={`topbar ${mobileClient ? "mobile-topbar" : ""}`}>{mobileClient ? <>
        <button className="mobile-menu-button" aria-label="打开对话菜单" aria-expanded={mobileMenu} onClick={() => setMobileMenu(true)}><Menu size={20}/></button>
        {inbox || <div className="mobile-topbar-title"><strong>{currentSession?.title || "NexCode"}</strong><small>{active ? "电脑正在执行" : "已连接电脑"}</small></div>}
        <button className="theme-toggle" aria-label={settings.theme === "light" ? "切换到深色模式" : "切换到浅色模式"} onClick={toggleTheme}>{settings.theme === "light" ? <Moon size={18}/> : <Sun size={18}/>}</button>
        <button className="mobile-new-chat" aria-label="新建对话" onClick={startNewChat}><Plus size={19}/></button>
      </> : <><div className="breadcrumb"><span>工作空间</span><ChevronRight size={13}/><strong>{titles[page]}</strong></div><div className="top-actions">{inbox}<button className="command-button" onClick={() => setCommand(true)}><Search size={14}/><span>搜索与命令</span><kbd>Ctrl K</kbd></button><span className="top-divider"/><button className="theme-toggle" aria-label={settings.theme === "light" ? "进入深色工作室" : "进入浅色工作室"} title={settings.theme === "light" ? "进入深色工作室" : "进入浅色工作室"} onClick={toggleTheme}>{settings.theme === "light" ? <Moon size={15}/> : <Sun size={15}/>}</button><Badge tone={settings.network ? "warn" : "good"}>{settings.network ? <Zap size={12}/> : <LockKeyhole size={12}/>} {settings.network ? "联网已授权" : "本地隐私模式"}</Badge><button className="avatar" title="个人工作空间" onClick={() => go("settings")}>我</button></div></>}</header>
      <div className={`content-layout ${!mobileClient && ["chat", "crew", "workflow", "traces"].includes(page) ? "with-inspector" : ""} ${!mobileClient && ["chat", "crew", "workflow", "traces"].includes(page) && !inspectorOpen ? "inspector-closed" : ""} ${inspectorResizing ? "is-resizing" : ""}`} style={{ "--inspector-width": `${Math.round(inspectorWidth)}px` } as React.CSSProperties}>
        <main ref={mainRef}>
          {page === "agents" && <nav className="context-jump" aria-label="智能体相关页面"><span>智能体生态</span><button onClick={() => go("workflow")}><Workflow size={14}/>编排画布</button><button onClick={() => go("crew")}><Network size={14}/>协作台</button><button onClick={() => go("market")}><Boxes size={14}/>技能市场</button></nav>}
          {page === "settings" && <nav className="context-jump" aria-label="设置相关页面"><span>连接与能力</span><button onClick={() => go("models")}><Layers size={14}/>接入模型</button><button onClick={() => go("mcp")}><Cable size={14}/>MCP 服务</button><button onClick={() => go("capabilities")}><ListChecks size={14}/>能力目录</button><button onClick={() => open("workspaceCleanup")}><Folder size={14}/>工作区清理</button></nav>}
          {page === "dashboard" && <nav className="context-jump" aria-label="运行分析页面"><span>运行分析</span><button onClick={() => go("traces")}><Activity size={14}/>查看运行轨迹</button></nav>}
          {page === "api" && <ApiStudio status={status} openSettings={() => go("settings")}/>}
          {page === "extensions" && <section className="page extension-center">
            <PageHeader label="扩展能力" detail="模型、技能、MCP、智能体与子智能体只在这里管理。先告诉扩展助手要做什么，它会把复杂配置收进同一条路径。" action={<Badge tone="good"><Boxes size={13}/>{agents.length + market.length + mcps.length} 项已连接</Badge>}/>
            <div className="extension-concierge">
              <div>
                <span className="extension-kicker"><Sparkles size={14}/> 扩展助手</span>
                <h2>你想给工作台增加什么能力？</h2>
                <p>可以直接说“审核当前代码”“添加一个 MCP”“安装技能”或“创建一个子智能体”。常见操作会打开对应配置，其他需求交给主智能体继续处理。</p>
              </div>
              <form onSubmit={event => { event.preventDefault(); askExtension(); }}>
                <input aria-label="扩展助手" value={extensionQuestion} onChange={event => setExtensionQuestion(event.target.value)} placeholder="例如：帮我审核这次代码变更，或者连接一个本地 MCP…"/>
                <button className="primary" type="submit" disabled={!extensionQuestion.trim()}><Send size={15}/>交给扩展助手</button>
              </form>
              <div className="extension-quick">
                {["审核当前代码", "添加 MCP", "安装技能", "创建子智能体"].map(item => <button key={item} onClick={() => askExtension(item)}>{item}</button>)}
              </div>
            </div>
            <div className="extension-grid">
              <button className="extension-card" data-page-target="models" onClick={() => go("models")}><span><Layers size={22}/></span><strong>接入模型</strong><small>{providers.length} 个端点 · 供应商模板与 API</small><ArrowUpRight size={15}/></button>
              <button className="extension-card" data-page-target="agents" onClick={() => go("agents")}><span><Bot size={22}/></span><strong>智能体与子智能体</strong><small>{agents.length} 个角色 · 含 Open Code Review</small><ArrowUpRight size={15}/></button>
              <button className="extension-card" data-page-target="market" onClick={() => go("market")}><span><Boxes size={22}/></span><strong>技能</strong><small>{market.length} 个技能模板与资源包</small><ArrowUpRight size={15}/></button>
              <button className="extension-card" data-page-target="mcp" onClick={() => go("mcp")}><span><Cable size={22}/></span><strong>MCP 与连接器</strong><small>{mcps.length} 个服务 · 工具逐个授权</small><ArrowUpRight size={15}/></button>
              <button className="extension-card" data-page-target="capabilities" onClick={() => go("capabilities")}><span><ListChecks size={22}/></span><strong>能力目录</strong><small>{capabilities.tools?.length || 0} 项工具 · 风险、作用域与健康度</small><ArrowUpRight size={15}/></button>
              <button className="extension-card" data-page-target="knowledge" onClick={() => go("knowledge")}><span><BookOpen size={22}/></span><strong>知识与检索</strong><small>{docs.length} 份资料 · 知识库、XERJ 与记忆</small><ArrowUpRight size={15}/></button>
            </div>
            <p className="extension-footnote"><ShieldCheck size={14}/> 扩展能力只改变可用工具与角色，不会绕过现有的审批、预算、超时和工作区边界。</p>
          </section>}
          {page === "knowledge" && <KnowledgeStudio docs={docs} onImport={() => open("import", { title: "", content: "" })} onFiles={importFiles} onRefresh={() => pageData("knowledge")} onOpenReference={() => go("xerj")} onOpenMemory={() => go("memory")} transcription={transcriptionPanel}/>}
          {page === "chat" && <div className="chat-page" onClickCapture={messageClick} onMouseUp={captureQuote} onMouseDown={event => { if (!(event.target as Element).closest(".selection-quote")) setQuoteMenu(null); }} onContextMenu={event => { const selected = selectedMessageText(); if (!selected) return; event.preventDefault(); quoteSelection(selected.text); }}>
            {mobileClient && messages.length === 0 && <div className="mobile-welcome"><img src="/logo.svg" alt=""/><h1>要电脑做什么？</h1><p>直接说任务。执行过程、工具调用和结果会显示在这里。</p><div><span><i className="status-dot"/>电脑已连接</span><span><LockKeyhole size={12}/>对话内容保存在电脑</span></div></div>}
            {messages.length === 0 ? <div className="welcome atelier-welcome" onPointerMove={trackPointerScene} onPointerLeave={resetPointerScene}>
              <div className="atelier-orbit" aria-hidden="true"><i className="orbit-ring orbit-ring-a"/><i className="orbit-ring orbit-ring-b"/><i className="orbit-ring orbit-ring-c"/><b><img src="/logo.svg" alt=""/></b></div>
              <div className="atelier-copy"><h1><span>NexCode</span><span>今天做点什么？</span></h1><p className="intro">描述任务、添加上下文，或直接调用一个技能开始。</p><div className="welcome-meta"><span><ShieldCheck size={14}/> 只在本机</span><span><GitBranch size={14}/> 每一步可追溯</span></div></div>
              {!providers.length && <button className="setup-banner" onClick={() => go("models")}><span className="setup-mark"><Zap size={18}/></span><span><strong>连接你的第一个模型</strong><small>OpenAI 兼容、Ollama 或本地推理端点</small></span><ArrowUpRight size={20}/></button>}
              <div className="quick-label">选择一个起点 <span>也可以直接写下任务</span></div><div className="prompt-constellation">{[
                ["研究与分析", "从私有资料中找到依据", BookOpen, "请检索我的知识库，整理关键结论，并逐条标注来源。"],
                ["写作与整理", "让零散的想法有条理", FileText, "帮我把以下内容整理成结构清晰的文稿：\n"],
                ["搭建工作流", "将重复的工作串联起来", Workflow, "workflow"],
                ["协作完成任务", "研究、分析，再独立评审", Network, "crew"]
              ].map(([title, detail, Icon, prompt], index) => { const Glyph = Icon as LucideIcon; return <button key={String(title)} className={`quick-action seed-card seed-${index + 1}`} onPointerMove={trackPointerScene} onPointerLeave={resetPointerScene} onClick={() => { if (prompt === "workflow" || prompt === "crew") go(prompt); else { setInput(String(prompt)); inputRef.current?.focus(); } }}><span className="seed-icon"><Glyph size={22}/></span><span className="seed-copy"><strong>{String(title)}</strong><small>{String(detail)}</small></span><ArrowUpRight className="seed-arrow" size={15}/></button>; })}</div>
            </div> : <div className="message-area" ref={listRef}>
              <div className="conversation-title">
                <h2>{currentSession?.title || "当前任务"}</h2>
                <Badge>{currentRun ? statusText[currentRun.status] : "会话记录"}</Badge>
                {currentSession && <button className="text-button delete-chat" onClick={() => open("delete", {}, { path: `/sessions/${currentSession.id}`, name: currentSession.title, workspace: currentSession.workspace || status.workspace })}><Trash2 size={13}/>删除对话</button>}
              </div>
              {messages.map(message => <article className={`message ${message.role}`} key={message.id}>
                <span className={`message-avatar ${message.role === "assistant" ? "ai" : ""}`}>{message.role === "user" ? "我" : <img src="/logo.svg" alt="" className="avatar-mark"/>}</span>
                <div>
                  <div className="message-meta">
                    {message.role === "assistant"
                      ? <><CheckCircle2 size={12}/><span>已处理 {(message.process || []).reduce((sum: number, step: Data) => sum + Number(step.duration || 0), 0) ? durationText((message.process || []).reduce((sum: number, step: Data) => sum + Number(step.duration || 0), 0)) : "不到 1 秒"}</span></>
                      : <><strong>我</strong><time>{time(message.createdAt)}</time></>}
                  </div>
                  {message.role !== "assistant" && <div className="message-text">{message.content}</div>}
                  {message.files?.length > 0 && <div className="message-files">{message.files.map((item: Data) => <button key={item.id} className="file-chip" onClick={() => void previewFile(item.id)}><FileText size={13}/><span>{item.name}</span><small>{Number(item.characters || 0).toLocaleString()} 字符</small></button>)}</div>}
                  {message.attachments?.length > 0 && <div className="message-attachments">{message.attachments.map((id: string) => <AttachmentThumb key={id} id={id}/>)}</div>}
                  {message.citations?.length > 0 && <div className="citations">{citedCitations(message.content, message.citations).map(({ k, cite }) => <button key={`${cite.id}:${k}`} onClick={() => openCitation(cite)}><BookOpen size={12}/>[K{k}] {cite.title}</button>)}</div>}
                  {message.role === "assistant" && message.process?.length > 0 && <TaskDeliverables
                    process={message.process}
                    onOpen={path => void openFile(String(message.runId), path)}
                    onCopy={copyPath}
                    onReveal={shellBridge ? (event, absolute) => revealRunFile(event, String(message.runId), absolute) : undefined}
                  />}
                  <MessageActions
                    role={message.role}
                    busy={Boolean(active)}
                    onCopy={() => copyText(String(message.content || ""))}
                    onEdit={message.role === "user" ? () => void forkAtMessage(message) : undefined}
                    onRegenerate={message.role === "assistant" ? () => void regenerateMessage(message) : undefined}
                  />
                  {message.role === "assistant" && message.process?.length > 0 && <ConversationTimeline
                    process={message.process}
                    content={String(message.content || "")}
                    onCopy={copyPath}
                    onOpenFile={path => void openFile(String(message.runId), path)}
                  />}
                </div>
              </article>)}
{/* 运行结束后过程面板留在最后一轮下面：在电脑上做过什么、每一行怎么判定的，事后要查得到。 */}
              {!live && !thinking && planEvents.length > 0 && currentRun && !["running", "queued", "waiting_approval"].includes(currentRun.status) && <article className="message assistant plan-trail-message"><span className="message-avatar ai"><img src="/logo.svg" alt="" className="avatar-mark"/></span><div><PlanTrail events={planEvents}/></div></article>}
              {(live || thinking) && <article className="message assistant live"><span className="message-avatar ai"><img src="/logo.svg" alt="" className="avatar-mark"/></span><div><div className="message-meta"><strong>{currentRun?.status === "queued" ? "准备中" : currentRun?.status === "waiting_approval" ? "等待确认" : live ? "正在回答" : "正在思考"}</strong><span className="live-label mono">{currentRun && elapsed(now - (currentRun.startedAt || currentRun.createdAt))}</span></div><div className="message-text live-bubble" aria-live="polite"><div className="live-status">{liveStatus}{currentRun?.route && <div className="live-detail route"><b>Auto 路由</b><span>{routeLine(currentRun.route, currentRun.model)}</span></div>}{currentRun?.status === "running" && <span className="thinking-dots" role="status" aria-label="正在处理"><i/><i/><i/></span>}</div>{visionLine && <div className="live-detail vision"><b>图片识别</b><span>{visionLine}</span></div>}{liveStep && <div className="live-step"><b>第 {liveStep.seq} 步</b>{liveStep.plan ? <span className="live-plan">{liveStep.plan}</span> : <span className="muted">这一步没有文字说明，直接调用了工具。</span>}{(liveStep.tools || []).map((tool: Data, index: number) => <div className={`process-tool ${tool.ok ? "" : "bad"}`} key={index}><div className="process-tool-head">{tool.ok ? <Check size={12}/> : <X size={12}/>}<b>{toolTitles[tool.tool] || tool.tool}</b><span className="mono">{tool.duration} ms</span></div>{tool.args ? <small className="mono">{tool.args}</small> : null}<small>{tool.summary}</small>{(tool.files || []).map((file: Data) => <div className="process-file" key={file.path}><FileText size={12}/><span className="mono">{file.path}</span><b className="add">+{file.added}</b><b className="del">-{file.removed}</b></div>)}</div>)}</div>}{planEvents.length > 0 && <PlanTrail events={planEvents}/>}{subagents.length > 0 && <div className="live-detail subagents"><b>小智能体 {subagents.filter(run => ["completed", "failed", "cancelled"].includes(run.status)).length}/{subagents.length}</b>{subagents.map(run => <span className={`subagent-row ${run.status}`} key={run.id}>{run.status === "completed" ? "✓" : run.status === "failed" ? "✗" : "⋯"} {run.title} <small className="mono">{run.status === "completed" ? `${run.steps} 步 · ${(run.tokens || 0).toLocaleString()} tokens` : statusText[run.status]}</small></span>)}</div>}{liveReasoning && thinkingLine(liveReasoning) && <div className="live-detail thinking"><b>思考过程</b><span>{thinkingLine(liveReasoning)}</span>{liveReasoning.length > 90 && <ThinkingDetails label={`展开完整思考（${liveReasoning.length} 字）`} text={liveReasoning}/>}</div>}{live && <div className="live-detail live-markdown" data-streaming={Boolean(active)}><Markdown text={displayedLive} onOpenFile={path => void openFile(String(runId), path)}/><i className="stream-caret" aria-hidden="true"/></div>}{currentRun?.status === "running" && !liveReasoning && !live && <small>模型尚未返回文字；工具调用也可能没有文字输出。</small>}</div></div></article>}{runProcess && <article className="message assistant"><span className="message-avatar ai"><img src="/logo.svg" alt="" className="avatar-mark"/></span><div><ProcessPanel process={runProcess} route={currentRun?.route} model={currentRun?.model} onCopy={copyPath} onOpenFile={path => void openFile(String(runId), path)}/></div></article>}{currentRun?.error && <div className="notice warn"><HelpCircle size={16}/>{currentRun.error}</div>}{pending.filter(item => item.inline === true).map(item => <InlineApprovalCard key={item.id} item={item} onDeny={() => approvalAction(item, "denied")} onApprove={() => approvalAction(item, "approved")}/>)}{pending.filter(item => item.inline !== true).map(item => <div key={item.id} className="approval-card"><ShieldCheck size={20}/><h3>上一轮操作需要确认</h3><p>{toolTitles[item.tool] || item.tool}{item.args?.path ? ` · ${item.args.path}` : ""}</p><details><summary>查看操作详情</summary><pre>{JSON.stringify(item.args, null, 2)}</pre></details><small>{approvalExpired(item) ? "这条审批已经过期：那一轮已按「没有执行任何操作」停止，队列不再被它挡住。要继续就重发一次那条消息，或在检视栏点「恢复」。" : `确认后同一对话中排队的消息才会开始；请先核对操作内容。审批绑定当前内容，不设过期时间，直到你批准、拒绝或终止任务。`}</small>{/* 执行命令这一条不给「记住」的选项：它一劳永逸放行就等于把「审批绑定具体内容」整根拆掉。 */}
{approvalExpired(item)
            // 过期之后批准已经没有意义（审批绑的就是当时那份内容），给一条真能走出去的路。
            ? <div className="button-row"><button className="primary" onClick={() => endRun(item)}>结束这一轮，放开队列</button><button onClick={() => setModal({ ...item, type: "approval" })}>查看详情</button></div>
            : <div className="button-row"><button onClick={() => approvalAction(item, "denied")}>拒绝并停止</button><button className="primary" onClick={() => approvalAction(item, "approved")}>{item.tool === "builtin_run_command" ? "批准这条命令并执行" : "批准此次操作"}</button>{item.tool === "builtin_run_command" ? null : <button onClick={() => approvalAction(item, "approved", "run")}>本对话内自动批准</button>}{item.tool === "builtin_run_command" ? null : <button onClick={() => approvalAction(item, "approved", "always")}>加入白名单</button>}</div>}
{item.tool !== "builtin_run_command" && <small className="approval-hint">「本对话内自动批准」只在这次对话有效，重启即失效；「加入白名单」会记住「这个工具 + 这个工作区」，以后不再逐次确认——它绕过的正是「审批绑定具体内容」，所以能在设置页随时撤销。</small>}</div>)}<div ref={endRef}/></div>}
            {!stickBottom && <button className="to-bottom" onClick={() => { const node = scrollNode(); if (node) node.scrollTop = node.scrollHeight; setStickBottom(true); }}><ArrowDown size={13}/>跳至最新</button>}
            <div className="composer-wrap">
            <div className="mobile-composer-actions" role="toolbar" aria-label="手机输入选项">
              <button type="button" className={`mobile-quick-action ${computerMode ? "on" : ""}`} aria-label={computerMode ? "关闭 Computer Ctrl" : "开启 Computer Ctrl"} aria-pressed={computerMode} disabled={Boolean(active)} onClick={() => { setComputerMode(value => !value); setToast(computerMode ? "Computer Ctrl 已关闭；智能体需要时会先申请" : "Computer Ctrl 已开启；电脑操作仍按批次确认"); }}><Monitor size={18}/><span>电脑</span></button>
              <button type="button" className={`mobile-quick-action ${selectedAgent?.knowledge ? "on" : ""}`} aria-label={selectedAgent?.knowledge ? "关闭知识库回答" : "启用知识库回答"} aria-pressed={Boolean(selectedAgent?.knowledge)} disabled={Boolean(active)} onClick={() => setKnowledgeForAgent(!selectedAgent?.knowledge)}><BookOpen size={18}/><span>知识</span></button>
              <button type="button" className="mobile-quick-action" aria-label="添加图片" onClick={() => imageRef.current?.click()}><ImagePlus size={18}/><span>图片</span></button>
              <button type="button" className="mobile-quick-action" aria-label="上传文件" onClick={() => fileRef.current?.click()}><Paperclip size={18}/><span>文件</span></button>
              <button type="button" className={`mobile-quick-action ${recording ? "on" : ""}`} aria-label={recording ? "停止录音并转写" : transcribing ? "正在转写" : "语音输入"} aria-pressed={recording} disabled={transcribing} onClick={() => void toggleDictation()}>{transcribing ? <RefreshCw size={18}/> : recording ? <Square size={18}/> : <Mic size={18}/>}<span>语音</span></button>
              <button type="button" className="mobile-quick-settings" aria-label="本机设置：智能体、模型和权限" disabled={Boolean(active)} onClick={() => open("assistant-settings")}><Bot size={17}/><span>{selectedAgentLabel} · {selectedProviderLabel} · {mobilePermissionLabel}</span><ChevronRight size={14}/></button>
            </div>
            {recording && <DictationBar analyser={analyser} partial={partial} onStop={() => void toggleDictation()}/>}{transcribing && <div className="dictation-bar transcribing" role="status" aria-live="polite"><span className="dictation-spinner"/><b>正在转写…</b><span className="dictation-text">音频已发送到语音识别端点，完成后会自动填入输入框</span></div>}{/**
              * 工作区那一行：点一下就能选这个对话在哪个文件夹里干活。
              * 放在输入框上方而不是塞进工具栏，是因为它决定的是「文件写到哪里」，比模型与智能体更该被看见。
              */}
            <div className="composer-context-row">
              <button className="workspace-row" onClick={() => { setWorkspaceDraft(workspace || status.workspace || ""); open("workspace"); }}>
                <Folder size={13}/>
                <span>{workspace ? workspace : status.workspace ? `应用默认工作区：${status.workspace}` : "未设置工作区"}</span>
                <small>点这里更换这个对话的工作文件夹</small>
                <ChevronRight size={12}/>
              </button>
              <div className={`access-row ${accessMode}`}>
                <ShieldCheck size={13}/>
                <select aria-label="选择权限模式" value={accessMode} disabled={Boolean(active)} onChange={event => {
                  const next = event.target.value as "ask" | "workspace" | "full";
                  if (next === "full" && !window.confirm("完全权限会让当前对话的所有审批自动通过，并允许修改工作区以外的文件夹。确定只对这一轮任务开启吗？")) { event.target.value = accessMode; return; }
                  setAccessMode(next);
                  setToast(next === "ask" ? "已切换为逐项确认" : next === "workspace" ? "部分权限：审批自动通过，文件限工作区，命令工具停用" : "完全权限：审批自动通过，允许修改其他文件夹");
                }}>
                  <option value="ask">逐项确认</option>
                  <option value="workspace">部分权限 · 仅工作区</option>
                  <option value="full">完全权限 · 可改其他文件夹</option>
                </select>
                <small>{active ? "运行中的权限已锁定" : accessMode === "ask" ? "危险操作会先弹窗确认" : accessMode === "workspace" ? "审批自动通过；文件限工作区，命令工具停用" : "审批自动通过；可访问明确给出的工作区外路径"}</small>
              </div>
            </div>
            <div className="capability-boundary"><ShieldCheck size={12}/><span>{capabilityNotes.join(" · ")}</span></div>
            {skillOpen && <div className="skill-suggest" id="skill-suggestions" role="listbox" aria-label="选择技能">
              <div className="skill-suggest-title">已启用技能 <span>{skillMatches.length}</span></div>
              {skillMatches.length ? <div className="skill-suggest-list">{skillMatches.map((skill, index) => <button type="button" role="option" id={`skill-option-${index}`} aria-selected={index === selectedSkillIndex} className={index === selectedSkillIndex ? "selected" : ""} key={skill.id} onMouseDown={event => event.preventDefault()} onClick={() => chooseSkill(skill)}><span><strong>/{skill.name}</strong><small>{skill.description}</small></span><kbd>↵</kbd></button>)}</div> : <p className="skill-suggest-empty">没有匹配的已启用技能</p>}
            </div>}
            {documents.length > 0 && <div className="file-chips">{documents.map((item, index) => <span className="file-chip" key={item.name + index}><FileText size={13}/><FileName path={item.name}/><small>{item.characters.toLocaleString()} 字符</small><button aria-label={`移除 ${item.name}`} onClick={() => setDocuments(items => items.filter((_, i) => i !== index))}><X size={12}/></button></span>)}</div>}<div className="composer" onDragOver={event => event.preventDefault()} onDrop={event => { const files = Array.from(event.dataTransfer?.files || []); if (!files.length) return; event.preventDefault(); void addDocuments(files); }}>{attachments.length > 0 && <div className="attachment-strip">{attachments.map((item, index) => <span className="attachment-chip" key={item.name + index}><img src={item.dataUrl} alt={item.name}/><button aria-label={`移除图片 ${item.name}`} onClick={() => setAttachments(attachments.filter((_, at) => at !== index))}><X size={11}/></button></span>)}</div>}
              <textarea ref={inputRef} value={input} onPaste={event => { const files = Array.from(event.clipboardData?.files || []).filter(file => IMAGE_MIMES.includes(file.type)); if (!files.length) return; event.preventDefault(); void addImages(files); }} onCompositionStart={trackImeStart} onCompositionEnd={trackImeEnd} onFocus={() => setSkillFocused(true)} onBlur={() => setSkillFocused(false)} onChange={event => { setInput(event.target.value); setCaret(event.target.selectionStart); setSkillDismissed(false); setSkillIndex(0); }} onSelect={event => setCaret(event.currentTarget.selectionStart)} placeholder="描述你的任务，或输入 /技能名 调用已安装技能…" aria-label="任务输入" aria-autocomplete="list" aria-expanded={skillOpen} aria-controls={skillOpen ? "skill-suggestions" : undefined} aria-activedescendant={skillOpen && skillMatches.length ? `skill-option-${selectedSkillIndex}` : undefined} onKeyDown={event => {
                if (event.nativeEvent.isComposing || imeStates.get(event.currentTarget)?.active) return;
                if (event.key === "Enter" && imeEnterBlocked(event)) { event.preventDefault(); return; }
                if (skillOpen && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setSkillDismissed(true); return; }
                if (skillOpen && skillMatches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) { event.preventDefault(); setSkillIndex((selectedSkillIndex + (event.key === "ArrowDown" ? 1 : skillMatches.length - 1)) % skillMatches.length); return; }
                if (skillOpen && skillMatches.length && (event.key === "Enter" || event.key === "Tab") && !event.shiftKey) { event.preventDefault(); chooseSkill(skillMatches[selectedSkillIndex]); return; }
                if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendMessage(); }
              }}/>
              <div className="composer-toolbar">
                <div className="composer-options">
                  <button title="工具箱" aria-label="打开工具箱" data-page-target="toolbox" onClick={() => go("toolbox")}><Wrench size={17}/></button>
                  <button type="button" className={`computer-control-toggle ${computerMode ? "on" : ""}`} title={computerMode ? "Computer Ctrl 已开启：智能体可按需操作本机，每次操作批次仍需确认" : "Computer Ctrl 已关闭：智能体需要时会先向你申请"} aria-label={computerMode ? "关闭 Computer Ctrl" : "开启 Computer Ctrl"} aria-pressed={computerMode} disabled={Boolean(active)} onClick={() => { setComputerMode(value => !value); setToast(computerMode ? "Computer Ctrl 已关闭；智能体需要时会先申请" : "Computer Ctrl 已开启；电脑操作仍按批次确认"); }}><Monitor size={15}/><span>Computer Ctrl</span><i/></button>
                  <button className={`knowledge-toggle-button ${selectedAgent?.knowledge ? "on" : ""}`} type="button" title={selectedAgent?.knowledge ? "已启用知识库：点击关闭" : "已关闭知识库：点击启用"} aria-label={selectedAgent?.knowledge ? "关闭知识库回答" : "启用知识库回答"} aria-pressed={Boolean(selectedAgent?.knowledge)} disabled={Boolean(active)} onClick={() => setKnowledgeForAgent(!selectedAgent?.knowledge)}><BookOpen size={18}/></button>
                  <button title="打开内置浏览器" aria-label="打开内置浏览器" onClick={() => { setBrowserUrl(""); setModal({ type: "browser" }); }}><ExternalLink size={17}/></button>
                  <button title={`添加图片（也可直接粘贴或拖进输入框；最多 ${MAX_ATTACHMENTS} 张，先在本机压缩再发送）`} aria-label="添加图片" onClick={() => imageRef.current?.click()}><ImagePlus size={18}/></button>
                  <input ref={imageRef} type="file" accept={IMAGE_MIMES.join(",")} multiple hidden onChange={event => void addImages(event.target.files)}/>
                  <button title="上传文件给智能体：Word / Excel / PPT / PDF / HTML / Markdown / CSV / JSON / 纯文本；图片交给识图" aria-label="上传文件" onClick={() => fileRef.current?.click()}><Paperclip size={18}/></button>
                  <input ref={fileRef} type="file" multiple hidden accept=".md,.txt,.csv,.json,.html,.docx,.xlsx,.pptx,.pdf,.js,.ts,.py,.log,.yaml,.yml" onChange={event => void addDocuments(event.target.files)}/>
                  <button title={recording ? "停止录音并转写" : transcribing ? "正在转写，请稍候" : asr.configured ? "语音输入：说话转成文字" : "未配置语音识别端点，点击配置"} aria-label={recording ? "停止录音并转写" : transcribing ? "正在转写" : "语音输入"} aria-pressed={recording} className={recording ? "dictate recording" : transcribing ? "dictate transcribing" : "dictate"} disabled={transcribing} onClick={() => void toggleDictation()}>{transcribing ? <RefreshCw size={17}/> : recording ? <Square size={17}/> : <Mic size={18}/>}</button>
                  <span className="vertical-rule"/>
                  <label><Bot size={14}/><select aria-label="选择智能体" value={agentId} onChange={event => chooseAgent(event.target.value)}>{agents.map(agent => <option value={agent.id} key={agent.id}>{agent.name}</option>)}</select></label>
                  <label><Layers size={14}/><select aria-label="选择模型" value={providerId} onChange={event => { if (event.target.value === "__manage-models__") { go("models"); return; } chooseProvider(event.target.value); }}>
  <option value="">{selectableChatProviders.length ? "默认模型" : "选择免费模型Auto"}</option>
  <option value={FREE_AUTO}>免费模型Auto</option>
  {selectableChatProviders.map((provider: Data) => <option key={provider.id} value={provider.id}>{provider.model}</option>)}
  <option value="__manage-models__">管理模型…</option>
                  </select></label>
                  <button className="mobile-assistant-button" aria-label="本机设置：智能体、模型和权限" disabled={Boolean(active)} onClick={() => open("assistant-settings")}>
                    <Bot size={14}/><span>{selectedAgentLabel} · {selectedProviderLabel} · {mobilePermissionLabel}</span><ChevronRight size={12}/>
                  </button>
                </div>
                {active
                  ? <button className="stop-button" aria-label="取消当前任务" title="取消当前任务" onClick={() => act(async () => { await api(`/runs/${runId}/interrupt`, "POST", { cancel: true }); await reload(); setToast("已取消当前任务"); })}><Square size={15}/></button>
                  : <button className="send-button" disabled={(!input.trim() && !attachments.length) || busy} aria-label="发送任务" onClick={sendMessage}><ArrowUp size={19}/></button>}
              </div>
            </div>
            <div className="composer-caption"><span><LockKeyhole size={11}/> 你的会话仅保存在本机；联网模型会接收本轮上下文与所附图片</span><span>Enter 发送 · Shift Enter 换行</span></div></div>
          </div>}
          {/**
            * 模型页的「从这里开始」：内置预设目录（文档 8.2 的第一优先级）+ 本机端口一键探测
            * （文档 8.1「本地推理」一行明确要求「支持一键探测本地端口」）。
            * 刻意做成与下面供应商列表同级的独立块，而不是塞进同一个 section：那条 section 是一整行
            * 1831 字符的 JSX，改它等于整行重写，出错概率远大过收益。
            */}
          {page === "models" && <div className="preset-panel">
            <div className="table-title"><h3><Sparkles size={16}/> 模型预设 <span>{presets.length} 个</span></h3><div className="button-row"><button className="primary" onClick={() => act(async () => { if (!presets.length) setPresets(await api("/providers/presets")); open("providerTemplates"); })}>从模板添加</button><button onClick={() => act(async () => setProbeResults(await api("/providers/probe", "POST", {})))}><Activity size={14}/>{busy ? "探测中…" : "探测本机模型服务"}</button></div></div>
            <p className="muted">预设只带地址与建议的环境变量名，<b>不含密钥、也不填单价</b>：密钥要你自己填，单价得照官网抄一次——单价填成 0 等于预算护栏少算，而你在界面上看不出来。模型名可以先在下面「拉取模型列表」里看一眼对方到底有哪些。</p>
<p className="muted"><b>标着「免费」的几家有长期免费额度</b>（多数不需要信用卡）：照着「去申请 Key」拿一把，单价填 0 / 0 并启用，对话里的「免费模型Auto」就会把它们纳入候选——Auto 会在这些免费端点里挑一个，坏了自动换下一个，不会偷偷用付费模型。</p>
            {probeResults && <div className="probe-result">
              <div className="table-title"><h3>本机探测结果<span>{probeResults.filter((item: Data) => item.reachable).length} 个端口有应答</span></h3></div>
              {probeResults.map((item: Data) => <div className={`probe-row ${item.reachable ? "on" : ""}`} key={item.baseUrl}>
                <i className="status-dot"/>
                <span><strong>{item.name}</strong><small className="mono">{item.baseUrl}</small></span>
                <small>{item.reachable ? (item.models.length ? `发现 ${item.models.length} 个模型：${item.models.slice(0, 3).join("、")}${item.models.length > 3 ? " …" : ""}` : item.note) : "端口没人听"}</small>
                {item.reachable && <button onClick={() => addFromPreset({ name: item.name, baseUrl: item.baseUrl, keyEnv: "", capabilities: ["chat"], sampleModel: item.models[0] || "", docs: "" }, item.models[0] || "")}>用它添加</button>}
              </div>)}
              {!probeResults.some((item: Data) => item.reachable) && <p className="muted">七个常见端口都没有应答。如果你确实起了本地服务，把它的 OpenAI 兼容地址填到下面「拉取模型列表」里试一次。</p>}
            </div>}
            <div className="preset-grid">{presets.map((preset: Data) => <div className={`preset-card ${preset.local ? "local" : ""}`} key={preset.id}>
              <span className="tile-icon">{preset.local ? <Terminal size={18}/> : <Layers size={18}/>}</span>
              <span><strong>{preset.name}{preset.local && <Badge tone="good">本机</Badge>}{preset.free && <Badge tone="good">免费</Badge>}</strong><small className="mono truncate">{preset.baseUrl}</small><small className="muted">{preset.note}</small></span>
              <span className="button-row">
  <button onClick={() => addFromPreset(preset)}>用这个预设添加</button>
  {preset.applyUrl ? <a className="preset-link" href={String(preset.applyUrl)} target="_blank" rel="noreferrer">去申请 Key<ExternalLink size={12}/></a> : null}
  {preset.docs ? <a className="preset-link" href={preset.docs} target="_blank" rel="noreferrer">查单价与模型名<ExternalLink size={12}/></a> : null}
</span>
            </div>)}</div>
            <div className="preset-lookup">
              <div className="table-title"><h3>拉取模型列表<span>不保存也能先看</span></h3></div>
              <div className="preset-lookup-row">
                <input aria-label="临时地址" placeholder="https://api.example.com/v1" value={lookup.baseUrl} onChange={event => setLookup({ ...lookup, baseUrl: event.target.value })}/>
                <input aria-label="临时密钥" type="password" autoComplete="off" placeholder="API Key（只用于这一次请求）" value={lookup.apiKey} onChange={event => setLookup({ ...lookup, apiKey: event.target.value })}/>
                <button disabled={busy || !String(lookup.baseUrl || "").trim()} onClick={() => void fetchModels()}>{busy ? "拉取中…" : "拉取"}</button>
              </div>
              {modelOptions.length > 0 && <><small className="muted">点一个模型名，直接用它打开供应商表单（地址与密钥一起带过去，单价仍需你填）。</small><div className="model-chips">{modelOptions.map(id => <button key={id} className="chip" onClick={() => open("provider", { name: "", baseUrl: lookup.baseUrl, model: id, apiKey: lookup.apiKey || "", keyEnv: "", inputPrice: 0, outputPrice: 0, enabled: true, capabilities: ["chat"] })}>{id}</button>)}</div></>}
            </div>
            {/**
              * 默认模型路由（文档 8.3 第 1 条：显式指定 → 智能体绑定 → 任务类型路由 → 全局默认）。
              * 这两项就是「任务类型路由」那一档：带图提问走哪个模型、出图走哪个模型。
              * 留空表示按能力自动挑。写入时服务端会校验能力，所以这里只列声明了该能力的模型。
              */}
            <div className="preset-lookup">
              <div className="table-title"><h3>默认模型路由<span>带图提问与出图各用哪个</span></h3></div>
              <p className="muted">不设也能用：带图时先在本机做 OCR，自动模式优先 Agnes，再做文字一致性检查；低可信或两路分歧时换第二个视觉模型独立复核。首选端点限流或失败会自动换备用端点。主对话模型只接收限额后的文字证据，不再吞原图。开启本地 CNN 后，再用 torchvision 预训练模型补分类和物体框。</p>
              <div className="settings-inputs">
                <Field label="识图（图像理解）默认模型" hint="只列启用了「图像理解」的模型。留空表示优先 Agnes；文本分歧时会再调一个视觉端点复核。">
                  <label><span className="muted">小模型 · 子智能体用</span><select aria-label="小模型 子智能体用" value={settings.helperProviderId || ""} onChange={event => act(async () => { await api("/settings", "PUT", { helperProviderId: event.target.value }); await reload(); setToast(event.target.value ? "子智能体将用这个端点跑，省你自己的 token" : "子智能体跟随主模型"); })}><option value="">跟随主模型</option>{selectableChatProviders.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select></label>
<select value={settings.visionProvider || ""} onChange={event => act(async () => { await api("/settings", "PUT", { visionProvider: event.target.value }); await reload(); })}>
                    <option value="">自动挑选</option>
                    {providers.filter((provider: Data) => provider.enabled && hasCapability(provider, "vision") && !isBuiltinFree(provider)).map((provider: Data) => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>)}
                  </select>
                </Field>
                <Field label="出图（图像生成）默认模型" hint="只列启用了「图像生成」的模型。留空表示自动挑选。">
                  <select value={settings.imageProvider || ""} onChange={event => act(async () => { await api("/settings", "PUT", { imageProvider: event.target.value }); await reload(); })}>
                    <option value="">自动挑选</option>
                    {providers.filter((provider: Data) => provider.enabled && hasCapability(provider, "image") && !isBuiltinFree(provider)).map((provider: Data) => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>)}
                  </select>
                </Field>
                <Field label="本地 CNN 检测" hint="MobileNetV3 分类 + SSDLite 物体检测，只在本机运行。需要 Python 3、torch、torchvision 和 Pillow；首次启用会下载预训练权重。">
                  <label><input type="checkbox" checked={Boolean(settings.visionDeep)} onChange={event => act(async () => { await api("/settings", "PUT", { visionDeep: event.target.checked }); await reload(); setToast(event.target.checked ? "本地 CNN 已开启：首次识图会下载并缓存预训练权重" : "本地 CNN 已关闭"); })}/> 启用 torchvision 本地视觉</label>
                </Field>
              </div>
            </div>
          </div>}
          {page === "models" && <section className="page"><PageHeader label="接入模型" detail="选择供应商模板或自定义端点。带图识别、出图和对话模型可以分别配置，API Key 只保存在本机。" action={<div className="button-row"><button onClick={() => void correctPrices()}><RefreshCw size={14}/>校正全部单价</button><button className="primary" onClick={() => open("providerTemplates")}><Plus size={15}/>接入模型</button></div>}/>{!chatProviders.length ? <div className="notice warn"><ShieldAlert size={16}/> 还没有可用的对话模型。点「接入模型」选择供应商模板，填写自己的 Key 后启用。之后可在对话里选择「免费模型Auto」或指定模型。{providers.some(provider => provider.builtin) ? " 老版本留下的内置入口已停用，你可以保留它们，也可以在这里删掉。" : ""}</div> : null}<div className="notice"><LockKeyhole size={16}/> 默认不联网。API Key 存在本机的 <code>.env</code> 文件里——**明文，你自己能打开、能编辑、能带走**；程序启动时读进内存，关掉就没了。它不回显、不进导出备份。文件位置见「设置 → 数据目录」下面那一行。</div>
<div className="notice"><LockKeyhole size={16}/> 单价由你填写——<b>免费额度也要填 0 / 0</b>，Auto 才会把它当免费端点。</div>{!providers.length ? <Empty icon={Layers} title="接入你信任的模型" detail="支持统一 Chat Completions 流式协议。不预置密钥，不绑定供应商。" action={<button onClick={() => open("provider", { name: "本地 Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "", apiKey: "", keyEnv: "", inputPrice: 0, outputPrice: 0 })}>配置第一个模型<ArrowUpRight size={15}/></button>}/> : <div className="asset-grid">{providers.map(provider => <div className="asset-card" key={provider.id}><div className="asset-top"><span className="tile-icon"><Layers size={22}/></span><div className="asset-badges"><Badge tone="good">{provider.enabled ? "已启用" : "已停用"}</Badge>{isBuiltinFree(provider) && <span className="free-tag" title="输入与输出单价都是 0/0，Auto 会把它当免费端点">免费</span>}</div></div><h3>{provider.name}</h3><p className="mono">{provider.model}</p><p className="truncate">{provider.baseUrl}</p><div className="asset-details"><span>凭据</span><b>{provider.keySource === "user" ? "已配置：你自己的 Key" : provider.keySource === "builtin" ? "已配置：出厂密钥（可直接用，也能换成你自己的）" : provider.keySource === "env" ? "已配置：环境变量提供" : provider.builtin ? "未设置（老版本内置入口，已停用）" : "未设置"}</b><span>输入 / 输出 · 每百万 token</span><b>¥{provider.inputPrice} / ¥{provider.outputPrice}{provider.priceOfficial ? <em className="price-official">官网价</em> : provider.priceSource ? <em className="price-official model">模型核对</em> : null}</b><span>能力</span><b>{CAPABILITY_OPTIONS.filter(([value]) => (provider.capabilities || ["chat"]).includes(value)).map(([, label]) => label).join(" · ")}</b></div>{provider.priceSource ? <p className="price-source">{provider.priceOfficial ? "官网价" : "模型核对"} · {provider.priceSource}{provider.priceAsOf ? ` · ${provider.priceAsOf}` : ""}{provider.priceUrl ? <a href={provider.priceUrl} target="_blank" rel="noreferrer">核对<ExternalLink size={10}/></a> : null}</p> : provider.capabilities?.includes("image") ? <p className="price-source">按张计费，不按 token 计价</p> : null}<div className="button-row"><button onClick={() => void correctPrices(provider.id)}><RefreshCw size={14}/>校正单价</button><button onClick={() => act(async () => { const result = await api(`/providers/${provider.id}/test`, "POST", {}); open("result", {}, { title: "连通性测试", result }); })}><Activity size={14}/>测试连接</button><button onClick={() => open("provider", { ...provider, apiKey: "" })}>编辑</button>{provider.builtin && !provider.hasKey && provider.consoleUrl ? <button onClick={() => window.open(String(provider.consoleUrl), "_blank")}><ExternalLink size={14}/>去官网申请</button> : null}{provider.builtin && provider.docsUrl ? <button onClick={() => window.open(String(provider.docsUrl), "_blank")}>接入文档</button> : null}<button onClick={() => act(async () => { await api(`/providers/${provider.id}`, "POST", { ...provider, apiKey: "", enabled: !provider.enabled }); await reload(); setToast(provider.enabled ? `已停用「${provider.name}」：不再出现在对话的模型下拉与降级链里` : `已启用「${provider.name}」`); })}>{provider.enabled ? "停用" : "启用"}</button><button className="danger" aria-label={`删除 ${provider.name}`} onClick={() => open("delete", {}, { path: `/providers/${provider.id}`, name: provider.name })}><Trash2 size={14}/>删除</button></div></div>)}</div>}</section>}
          {page === "agents" && <section className="page"><PageHeader label="你的智能体" detail="定义角色、方法与工具权限。让每个智能体各司其职。" action={<button className="primary" onClick={() => open("agent", { name: "", role: "", instructions: "", tools: [], providerId: "", knowledge: true })}><Plus size={15}/>创建智能体</button>}/><div className="asset-grid">{agents.map(agent => <button className="asset-card clickable" key={agent.id} onClick={() => open("agent", agent)}><div className="asset-top"><span className="tile-icon"><Bot size={23}/></span><Badge>{agent.role}</Badge></div><h3>{agent.name}</h3><p>{agent.instructions}</p><div className="agent-tools"><span><Boxes size={13}/>{agent.tools.length} 个工具</span><span><BookOpen size={13}/>{agent.knowledge ? "知识检索" : "独立上下文"}</span></div><div className="card-link">查看与编辑定义<ArrowUpRight size={15}/></div></button>)}</div></section>}
          {page === "memory" && <section className="page"><PageHeader label="长期记忆" detail="只记住你确认的信息。每一条都可查看、修改和撤回。" action={<button className="primary" onClick={() => open("memory", { topic: "", content: "", layer: "L1" })}><Plus size={15}/>添加记忆</button>}/><div className="memory-levels">{[["L0", "原始对话", "会话自动留存"], ["L1", "原子记忆", "偏好与确定事实"], ["L2", "场景记忆", "方法与项目经验"], ["L3", "核心记忆", "稳定画像与规范"]].map(([level, title, detail]) => <div key={level}><span className="mono">{level}</span><strong>{title}</strong><small>{detail}</small><b>{level === "L0" ? sessions.length : memory.filter(item => item.layer === level).length}</b></div>)}</div><div className="notice"><ShieldCheck size={16}/> 记忆会从对话中自动沉淀，也可以手动写入。提炼只用你自己配置的模型在本机完成：只送用户输入与助手最终回复，命中凭据、私钥、手机号、邮箱等内容整条丢弃，知识库已收录的事实和已注入过的记忆都不重复写入。提炼失败只记一条日志，不影响对话结果。</div><div className="settings-block"><h3><SlidersHorizontal size={17}/>提炼与保留</h3><div className="settings-inputs">{[["memoryInterval", "触发间隔（对话轮数）", 1, 100], ["memoryIdleMinutes", "空闲触发（分钟，0=关闭）", 0, 1440], ["memoryMax", "记忆总量上限（条）", 10, 5000], ["memoryTtlDays", "单条保留天数", 1, 3650]].map(([key, label, min, max]) => <Field key={String(key)} label={String(label)}><input type="number" min={Number(min)} max={Number(max)} defaultValue={settings[String(key)]} onBlur={event => {
                  // 被服务端拒绝时要把输入框改回真实值。这个输入是非受控的（defaultValue），
                  // 失败只弹提示的话，框里会一直显示用户填的越界数字，看起来像「设置已经改了」，
                  // 而实际护栏一动没动——那是「界面在说谎」的那一类问题。
                  const field = event.target as HTMLInputElement;
                  if (Number(field.value) === settings[String(key)]) return;
                  void act(async () => {
                    try { await api("/settings", "PUT", { [String(key)]: Number(field.value) }); }
                    catch (error) { field.value = String(settings[String(key)] ?? ""); throw error; }
                    await reload();
                  });
                }}/></Field>)}</div><small>超限时先清过期条目，再按被注入次数与新旧程度淘汰。当前 {memory.filter(item => item.status !== "superseded").length} 条在用，{memory.filter(item => item.status === "superseded").length} 条历史版本。</small><div className="button-row"><button disabled={!latestRun || busy} onClick={() => latestRun && act(async () => { const result = await api(`/runs/${latestRun.id}/memory`, "POST", {}); setToast(result.note); await pageData("memory"); })}><Sparkles size={15}/>立即提炼最近一次对话</button>{!latestRun && <small className="muted">完成一次对话后可用</small>}</div></div>{memory.length ? <div className="memory-list">{memory.map(item => <div className="memory-card" key={item.id}><div><Badge tone={item.status === "superseded" ? "warn" : ""}>{item.layer}</Badge><h3>{item.topic}</h3><span>{item.source} · 置信度 {Number(item.confidence || 0).toFixed(2)} · 已注入 {item.useCount || 0} 次 · {new Date(item.createdAt).toLocaleString()}</span></div><p>{item.content}</p>{item.status === "superseded" && <small className="muted">已被同主题的新条目取代：正文保留供对比，不再参与注入。</small>}<div className="button-row"><button onClick={() => open("memory", item)}>编辑记忆</button><button aria-label="删除记忆" onClick={() => open("delete", {}, { path: `/memory/${item.id}`, name: item.topic })}><Trash2 size={14}/></button></div></div>)}</div> : <Empty icon={Brain} title="记住重要的，不是所有的" detail="保存偏好、项目约定或已经验证的经验，下次对话继续使用。"/>}<div className="table-title"><h3>提炼记录</h3><span className="mono">{memoryLog.length} 次</span></div>{memoryLog.length ? <table><thead><tr><th>时间</th><th>触发方式</th><th>写入</th><th>重复</th><th>淘汰</th><th>结果与跳过原因</th></tr></thead><tbody>{memoryLog.slice(0, 30).map(entry => <tr key={entry.id}><td>{new Date(entry.createdAt).toLocaleString()}</td><td>{entry.trigger}</td><td className="mono">{entry.created}</td><td className="mono">{entry.duplicates}</td><td className="mono">{entry.evicted}</td><td>{entry.entries?.length ? entry.entries.join("、") : entry.note}{entry.skipped?.length > 0 && <details><summary>{entry.skipped.length} 条被跳过</summary><ul>{entry.skipped.map((skip: Data, index: number) => <li key={index}><code>{skip.content}</code> — {skip.reason}</li>)}</ul></details>}</td></tr>)}</tbody></table> : <Empty icon={Brain} title="还没有提炼记录" detail="完成对话后会按设定间隔自动沉淀，也可以手动触发一次。"/>}<div className="table-title"><h3><Trash2 size={16}/>淘汰历史</h3><span className="mono">{memoryTrash.length} 条</span>{memoryTrash.length > 0 && <button onClick={() => act(async () => { if (await api("/memory/trash", "DELETE")) { setMemoryTrash([]); setToast("已清空淘汰历史"); } })}><Trash2 size={13}/>清空历史</button>}</div>{memoryTrash.length ? <div className="memory-list">{memoryTrash.slice(0, 50).map((item: Data) => <div className="memory-card muted" key={item.id}><div><Badge tone="warn">{item.layer}</Badge><h3>{item.topic}</h3><span>{item.reason} · {new Date(item.evictedAt).toLocaleString()} · 原创建于 {new Date(item.createdAt).toLocaleString()}</span></div><p>{item.content}</p><small className="muted">淘汰自 {item.source}（原 useCount {item.useCount || 0} 次）</small></div>)}</div> : <Empty icon={Trash2} title="还没有被淘汰的条目" detail="记忆达到总量上限或保留天数后才会进入这里。淘汰原因与原文都会保留，可追溯到底为什么被清掉。"/>}</section>}
          {page === "market" && <section className="page"><PageHeader label="发现你的下一种能力" detail="内置模板，以及你自己上传的技能包。离线安装，按需载入。" action={<div className="button-row"><input ref={skillRef} type="file" accept=".zip,application/zip" hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void uploadSkill(file); }}/><button className="primary" onClick={() => skillRef.current?.click()}><Upload size={15}/>上传技能包</button><Badge><Boxes size={13}/>本地目录</Badge></div>}/><div className="market-hero"><div><h2>让方法成为可复用的能力。</h2><p>安装一个技能，用 /技能名 在对话中唤起。<br/>只在需要的时候加载，让上下文保持轻量。</p></div><Boxes size={88} strokeWidth={0.7}/></div><div className="search-row"><div className="search-field"><Search size={16}/><input aria-label="搜索技能" value={marketQuery} onChange={event => setMarketQuery(event.target.value)} placeholder="搜索技能名、分类或用途…"/></div></div><div className="tabs">{["全部", ...Array.from(new Set(market.filter((entry: Data) => entry.source === "内置模板").map((entry: Data) => entry.category))), "本地上传", "已安装"].map(item => <button className={category === item ? "active" : ""} onClick={() => setCategory(item)} key={item}>{item}</button>)}</div><div className="asset-grid">{market.filter(item => (category === "全部" || (category === "已安装" ? item.installed : item.category === category)) && (!marketQuery.trim() || `${item.name} ${item.description} ${item.whenToUse || ""} ${item.category}`.toLowerCase().includes(marketQuery.trim().toLowerCase()))).map(item => <div className="asset-card" key={item.id}><div className="asset-top"><span className="tile-icon"><Sparkles size={23}/></span><Badge tone={item.source === "本地上传" ? "good" : ""}>{item.category}</Badge></div><h3>{item.name}</h3><p>{item.description}</p><small className="muted">{item.source === "本地上传" ? `本地上传 · ${item.fileName || "技能包"} · 纯文本，无可执行代码` : `内置模板 · v${item.version} · 无可执行代码`}</small>{item.whenToUse ? <small className="muted">何时使用：{item.whenToUse}</small> : null}{item.filesMissing ? <small className="warn-text">资源文件缺失：记录里有 {item.resources?.length || 0} 个文件，磁盘上找不到技能目录。重新上传这个技能包即可恢复。</small> : null}{item.permissions?.length > 0 ? <small className="muted">声明权限：{item.permissions.join(" · ")}</small> : null}{item.resources?.length > 0 ? <div className="button-row"><small className="muted">资源 {item.resources.length} 个：</small>{item.resources.slice(0, 5).map((resource: Data) => <button type="button" className="chip" key={resource.path} onClick={() => void openResource(item.id, resource.path)}>{String(resource.path).split("/").pop()}</button>)}{item.resources.length > 5 ? <small className="muted">…</small> : null}</div> : null}<div className="button-row spaced">{item.installed ? <><Badge tone={item.enabled ? "good" : ""}>{item.enabled ? "已启用" : "已停用"}</Badge><button onClick={() => act(async () => { await api(`/plugins/${item.id}/toggle`, "POST", {}); await pageData(); })}>{item.enabled ? "停用" : "启用"}</button><button aria-label={`删除 ${item.name}`} onClick={() => open("delete", {}, { path: `/plugins/${encodeURIComponent(item.id)}`, name: item.name })}><Trash2 size={13}/></button></> : <><span className="mono">LOCAL</span><button onClick={() => open("install", {}, { plugin: item })}><Plus size={14}/>安装技能</button></>}</div></div>)}</div><div className="notice">上传的技能包是<b>纯文本</b>：内含的脚本等资源只存下来供查看（装完可以逐个点开），不会被执行。第三方代码插件、远程市场源与签名分发仍未开放。</div></section>}
          {page === "mobile" && <div className="mobile-flow-note"><ScanLine size={18}/><span><strong>两步连接手机</strong><small>先扫“下载二维码”安装 Android 手机端，再用手机软件里的扫描器读取连接码。浏览器直接扫描连接码会被拒绝。</small></span></div>}
          {page === "mobile" && <div className="push-enable-bar"><span><ShieldCheck size={14}/><strong>锁屏通知</strong><small>{window.isSecureContext ? "任务完成、失败和审批等待会推送系统通知；iOS 需先添加到主屏幕。" : "当前是普通局域网 HTTP，Web Push 要求 HTTPS；可通过 Tailscale HTTPS 或反向代理后使用。"}</small></span><button className="primary" disabled={!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window)} onClick={() => void act(enablePushNotifications)}><Smartphone size={14}/>启用锁屏通知</button></div>}
          {page === "settings" && <div className="settings-block"><h3><ShieldCheck size={17}/>安全实际生效</h3><div className="security-check-grid">{[["本地服务鉴权", status.security?.localAuth], ["导出递归脱敏", status.security?.exportRedaction], ["联网目标防护", status.security?.outboundFetchGuard], ["危险操作逐项审批", status.security?.commandApproval]].map(([label, ok]) => <div className={`security-check ${ok ? "ok" : "warn"}`} key={String(label)}>{ok ? <Check size={13}/> : <ShieldAlert size={13}/>}<span>{String(label)}</span><Badge tone={ok ? "good" : "warn"}>{ok ? "已生效" : "需处理"}</Badge></div>)}</div><details><summary>查看生效边界</summary><p className="muted">密钥仍保存在本机 <code>.env</code>，界面不回显；导出会递归脱敏已知凭据格式。联网抓取拒绝本机、内网与保留地址。审批、命令与数据目录状态均读取运行时真实值。</p></details></div>}
          {page === "settings" && <div className="settings-block"><h3><Type size={17}/>阅读字号</h3><div className="two-fields"><Field label="对话正文" hint="12–20 px"><input type="number" min="12" max="20" defaultValue={settings.chatFontSize || 13} onBlur={event => void act(async () => { await api("/settings", "PUT", { chatFontSize: Number(event.target.value) }); await reload(); })}/></Field><Field label="代码与终端" hint="10–18 px"><input type="number" min="10" max="18" defaultValue={settings.codeFontSize || 12} onBlur={event => void act(async () => { await api("/settings", "PUT", { codeFontSize: Number(event.target.value) }); await reload(); })}/></Field></div></div>}
          {page === "settings" && <div className="workspace-root-bar"><span><Folder size={15}/><strong>默认工作区根目录</strong><small className="mono">{status.workspace}</small></span><button onClick={() => { setWorkspaceDraft(String(status.workspace || "")); open("rootWorkspace"); }}>更换根目录</button></div>}
          {page === "settings" && <div className="settings-block memory-mode-block"><h3><Brain size={17}/>记忆读写模式</h3><div className="setting-row"><div><strong>{settings.memoryMode === "off" ? "已关闭" : settings.memoryMode === "read" ? "只读" : "读写"}</strong><p>「只读」会注入已有记忆，但不会自动提炼或写入；「关闭」两者都停止，原记录不会被删除。条目可在「长期记忆」查看、编辑和删除。</p></div><select aria-label="记忆读写模式" value={settings.memoryMode || "write"} onChange={event => void act(async () => { await api("/settings", "PUT", { memoryMode: event.target.value }); await reload(); setToast(event.target.value === "write" ? "记忆已设为读写" : event.target.value === "read" ? "记忆已设为只读" : "记忆已关闭"); })}><option value="write">读写</option><option value="read">只读</option><option value="off">关闭</option></select></div></div>}
          {page === "mobile" && <div className="mobile-install-bar"><span><Download size={14}/><strong>下载 Android 手机端</strong><small>扫描公开下载二维码，安装签名 APK。安装后可扫码或输入完整配对信息。</small></span><button className="primary" onClick={() => void act(async () => { setMobileInstall(await api("/mobile/install")); setToast("用手机扫描二维码下载 APK；安装后再生成连接二维码"); })}><Download size={14}/>生成下载二维码</button></div>}
          {page === "mobile" && mobileInstall && <div className="mobile-install-preview"><img src={String(mobileInstall.qr)} alt="Android 安装包下载二维码"/><div><Badge tone="good">Android 签名安装包</Badge><h3>扫码下载手机端</h3><p>下载完成后安装 APK，允许系统安装未知来源应用。首次打开可选择扫码配对，或粘贴完整配对信息。</p><a href={String(mobileInstall.url)} target="_blank" rel="noreferrer">{String(mobileInstall.url)}<ExternalLink size={12}/></a><small>下载页不包含电脑权限；安装后再回到这里生成一次性连接二维码。</small></div></div>}
          {page === "mobile" && <section className="page"><PageHeader label="手机控制" detail="手机只负责控制与审批，任务、文件、模型与数据仍在这台电脑上。" action={<Badge tone={mobile.enabled ? "good" : "warn"}><Smartphone size={13}/>{mobile.enabled ? "局域网已开启" : "局域网已关闭"}</Badge>}/><div className="notice warn"><ShieldAlert size={17}/><span>只在你信任的家庭或办公 Wi‑Fi 中开启。配对和 API 通过 Noise_XXpsk0 端到端加密；二维码 fragment 里的一次性密钥不会发送给服务器。Web Push 仍需要 HTTPS 安全上下文。</span></div><div className="settings-block"><h3><Smartphone size={17}/>配对与设备</h3><div className="setting-row"><div><strong>允许同一局域网内的手机控制</strong><p>默认关闭。开启后电脑会在独立端口启动受限代理，只暴露会话、消息、任务、文件预览和审批；设置、密钥、模型供应商、MCP 与扩展管理仍只能在电脑端操作。</p><small className="muted">{mobile.urls?.length ? `手机入口：${mobile.urls.join(" 或 ")}` : "尚未检测到局域网地址，请检查 Wi‑Fi 或网线。"}</small></div><button className={`switch ${mobile.enabled ? "on" : ""}`} role="switch" aria-checked={Boolean(mobile.enabled)} aria-label="允许局域网手机控制" onClick={() => act(async () => { const next = await api("/mobile/enable", "POST", { enabled: !mobile.enabled }); setMobile(next); setMobilePair(null); setToast(next.enabled ? "手机控制已开启" : "手机控制已关闭，所有局域网连接已断开"); })}><span/></button></div><div className="button-row"><button className="primary" disabled={!mobile.enabled || !mobile.urls?.length} onClick={() => act(async () => { const pair = await api("/mobile/pairing", "POST", {}); setMobile(pair); setMobilePair(pair); setToast("5 分钟内可扫码或复制配对信息；配对码只能使用一次"); })}><Smartphone size={15}/>生成手机配对码</button><button onClick={() => act(async () => setMobile(await api("/mobile/status")))}><RefreshCw size={14}/>刷新状态</button></div>{mobilePair && <div className="mobile-pair-card"><img src={String(mobilePair.qr)} alt="手机配对二维码"/><div><Badge tone="good">5 分钟内有效</Badge><h3>扫码或复制配对信息</h3><p>手机与电脑连接同一个 Wi‑Fi。可扫描二维码，也可复制完整配对信息发到手机端手动连接。</p><button type="button" className="mobile-pair-copy" onClick={() => copyText(String(mobilePair.pairPayload || mobilePair.pairUrl), "完整配对信息已复制")}><Copy size={13}/>复制配对信息</button><code>{String(mobilePair.code)}</code><small>手机端可以直接输入这 6 位配对码连接（手机和电脑需在同一局域网/热点下），也可以扫码或粘贴完整配对信息。配对码 5 分钟内有效、只能用一次，重新生成会立即作废上一条。</small></div></div>}</div><div className="settings-block"><h3><ShieldCheck size={17}/>已配对设备</h3>{(mobile.devices || []).length ? <div className="mobile-devices">{mobile.devices.map((device: Data) => <div className="mobile-device-row" key={device.id}><span><strong>{device.name}</strong><small>最近在线 {new Date(device.lastSeenAt).toLocaleString()} · 有效期至 {new Date(device.expiresAt).toLocaleDateString()}</small></span><button onClick={() => act(async () => { await api(`/mobile/devices/${device.id}`, "DELETE"); setMobile(await api("/mobile/status")); setToast("设备已撤销；它下一次请求会立即失败"); })}><Trash2 size={13}/>撤销</button></div>)}</div> : <Empty icon={Smartphone} title="还没有配对设备" detail="开启局域网控制并生成配对码，手机扫码或粘贴配对信息后会出现在这里，可随时撤销。"/>}</div></section>}
          {page === "mcp" && <section className="page"><PageHeader label="MCP 服务" detail="发现、授权并调用外部工具。服务、工具和 Agent 授权是三道独立的门。" action={<button className="primary" onClick={() => open("mcp", { name: "", url: "http://127.0.0.1:3000/mcp" })}><Plus size={15}/>添加服务</button>}/><div className="notice"><ShieldCheck size={17}/><span>当前使用 Streamable HTTP 兼容适配器。探测只更新目录，不会自动授权；需要先启用服务，再逐个启用工具，最后在智能体定义中授予该工具。所有 MCP 调用仍走风险审批、超时、回执和健康度统计。</span></div>{mcps.length ? <div className="asset-grid">{mcps.map(item => <div className="asset-card" key={item.id}><div className="asset-top"><span className="tile-icon"><Cable size={23}/></span><Badge tone={item.enabled ? "good" : "warn"}>{item.enabled ? "服务已启用" : "服务已停用"}</Badge></div><h3>{item.name}</h3><p className="mono">{item.url}</p><Badge tone={item.status === "connected" ? "good" : ""}>{item.status === "connected" ? "探测成功" : "未测试"}</Badge><p>{(item.tools || []).filter((tool: Data) => tool.allowed).length} / {(item.tools || []).length} 个工具已授权 · 每个调用仍需审批</p><div className="button-row"><button onClick={() => act(async () => { await api(`/mcp/servers/${item.id}/test`, "POST", {}); await pageData(); setToast("目录已更新；原有工具授权已保留"); })}>重新探测</button><button className={item.enabled ? "" : "primary"} onClick={() => act(async () => { await api(`/mcp/servers/${item.id}`, "POST", { enabled: !item.enabled }); await pageData(); setToast(item.enabled ? "MCP 服务已停用" : "MCP 服务已启用；请继续逐个授权工具"); })}>{item.enabled ? "停用服务" : "启用服务"}</button></div>{(item.tools || []).length > 0 && <details open><summary>工具授权（{(item.tools || []).length}）</summary><div className="mcp-tools">{(item.tools || []).map((tool: Data) => <div className="mcp-tool-row" key={tool.name}><span><strong>{tool.name}</strong><small>{tool.description || "上游未提供说明"}</small></span><button aria-pressed={Boolean(tool.allowed)} className={tool.allowed ? "primary" : ""} disabled={!item.enabled} onClick={() => act(async () => { await api(`/mcp/servers/${item.id}/tools/${encodeURIComponent(String(tool.name))}`, "POST", { allowed: !tool.allowed }); await pageData(); setToast(tool.allowed ? `已收回「${tool.name}」的执行权限` : `已授权「${tool.name}」；还要在智能体定义里勾选它`); })}>{tool.allowed ? "收回" : "授权"}</button></div>)}</div></details>}</div>)}</div> : <Empty icon={Cable} title="连接能力，而非绑定平台" detail="添加本地或已授权的远程 HTTP MCP 服务后，先检查工具目录，再明确授权具体工具。"/>}</section>}
          {(page === "workflow" || page === "crew") && <section className="flow-page"><PageHeader label={page === "crew" ? "多智能体协作台" : "编排画布"} detail={page === "crew" ? "串行交接、独立评审，过程透明可追踪。" : "从小流程开始。每个节点有明确的输入与输出。"} action={<button className="primary" onClick={() => open("flow", { name: page === "crew" ? "研究与评审协作" : "我的工作流" })}><Plus size={15}/>{page === "crew" ? "新建协作" : "新建工作流"}</button>}/>{flows.length > 0 && <div className="flow-selector"><select aria-label="选择工作流" value={selectedFlow?.id || ""} onChange={event => { const flow = flows.find(item => item.id === event.target.value); setSelectedFlow(flow || null); setNodeIndex(0); setCodeView(false); }}><option value="">选择已有{page === "crew" ? "协作组" : "工作流"}</option>{flows.map(flow => <option key={flow.id} value={flow.id}>{flow.name} · v{flow.version}</option>)}</select>{selectedFlow && <><button onClick={() => { setCodeView(value => !value); setFlowCode(JSON.stringify(selectedFlow, null, 2)); }}><Code2 size={14}/>{codeView ? "画布" : "JSON"}</button><button onClick={saveFlow}>保存版本</button><button onClick={() => act(async () => open("versions", {}, { versions: await api(`/${page === "crew" ? "crews" : "workflows"}/${selectedFlow.id}/versions`), flowId: selectedFlow.id, collection: page === "crew" ? "crews" : "workflows" }))}><Clock3 size={14}/>版本</button><button className="primary" onClick={() => open("runflow", { message: "" })}><Play size={14}/>运行</button></>}</div>}{!selectedFlow ? <Empty icon={page === "crew" ? Network : Workflow} title={page === "crew" ? "让任务在专业角色之间流动" : "把重复任务变成一个流程"} detail={page === "crew" ? "内置研究、分析、评审交接链；当前不含并行竞标与自动改派。" : "支持开始、知识检索、模型调用、工具调用、条件闸门、循环迭代、人工审批和结束八种节点。"} action={<button onClick={() => open("flow", { name: page === "crew" ? "研究与评审协作" : "知识问答工作流" })}>从基础模板开始<ArrowUpRight size={15}/></button>}/> : <>{codeView ? <textarea className="code-editor" aria-label="工作流 JSON" value={flowCode} onChange={event => setFlowCode(event.target.value)}/> : <div className={`flow-canvas ${page === "crew" ? "crew-canvas" : ""}`}><div className="canvas-label"><i className="status-dot"/> {page === "crew" ? "协作任务图" : "串行执行图"}<span>点击节点编辑参数</span></div><div className="flow-track">{selectedFlow.nodes.map((node: Data, index: number) => <React.Fragment key={node.id}>{index > 0 && <div className="connector-line"><ChevronRight size={16}/></div>}<button className={`flow-node ${index === nodeIndex ? "chosen" : ""} ${currentRun?.nodeResults?.[node.id] ? "done" : ""}`} onClick={() => setNodeIndex(index)}><span className="node-icon">{node.type === "model" ? <Bot/> : node.type === "knowledge" ? <BookOpen/> : node.type === "approval" ? <ShieldCheck/> : node.type === "tool" ? <Wrench/> : node.type === "condition" ? <GitBranch/> : node.type === "loop" ? <RefreshCw/> : <Circle/>}</span><strong>{node.label}</strong><small>{node.type}</small>{breakpoints.includes(node.id) && <span className="node-break" title="断点：运行到这里之前会暂停"/>}{currentRun?.nodeResults?.[node.id] && <Check size={15} className="node-check"/>}</button></React.Fragment>)}</div><div className="canvas-footer"><span>定义版本 v{selectedFlow.version}</span><Badge>显式顺序 · 每节点检查点</Badge></div></div>}{page === "workflow" && <div className="node-controls"><span>添加节点</span>{[["model", "模型", Bot], ["knowledge", "检索", BookOpen], ["tool", "工具", Wrench], ["condition", "条件", GitBranch], ["loop", "循环", RefreshCw], ["approval", "审批", ShieldCheck]].map(([type, label, Icon]) => { const Glyph = Icon as LucideIcon; return <button key={String(type)} onClick={() => { const nodes = [...selectedFlow.nodes]; nodes.splice(nodes.length - 1, 0, { id: randomId(), type, label, prompt: type === "knowledge" ? "{{input}}" : "请处理：{{previous}}", ...(type === "tool" ? { tool: String((capabilities.flowTools || [])[0] || "") } : {}) }); setSelectedFlow({ ...selectedFlow, nodes }); setNodeIndex(nodes.length - 2); }}><Glyph size={14}/>{String(label)}</button>; })}</div>}<div className="bus"><h3><Activity size={15}/>{page === "crew" ? "协作消息总线" : "运行日志"}<span>{currentRun?.kind === (page === "crew" ? "crew" : "workflow") ? statusText[currentRun.status] : "等待运行"}</span></h3>{events.filter(event => ["node.start", "node.end", "node.loop", "crew.message", "run.error"].includes(event.type)).map(event => <div className="bus-item" key={event.id}><time>{time(event.ts)}</time><i/><strong>{event.data.label || event.data.from || event.type}</strong><span>{event.data.summary || event.data.output?.slice(0, 160) || event.data.message || "开始执行"}{event.data.actor ? ` · ${event.data.actor}` : ""}{event.data.passed === false ? " · 条件未通过，流程停在这里" : ""}</span></div>)}{!events.some(event => event.type === "node.start") && <p className="muted">运行后，节点状态与结果会在这里出现。没有模拟任务数据。</p>}</div></>}</section>}
          {page === "toolbox" && <section className="page">
            <PageHeader label="工具箱" detail="不联网、不写磁盘、不消耗模型额度。服务端工具与智能体调用的是同一份实现；图像与文档处理直接在本页内存里完成，文件不上传。" action={<Badge><Wrench size={13}/>{toolboxItems.length} 个工具</Badge>}/>
            {!builtinEnabled && <div className="notice warn"><ShieldAlert size={16}/><span>内置工具来源已在能力目录里停用。停用是全局开关——工具箱里的服务端工具同样不执行，而不只是把工具从模型面前藏起来。浏览器本地工具不受影响：它们根本不经过服务端。</span><button onClick={() => act(async () => { await api("/tools/sources/builtin", "POST", { enabled: true }); await pageData(); setToast("内置工具已启用"); })}>重新启用</button></div>}
            {builtinEnabled && <div className="notice"><ShieldCheck size={16}/>服务端工具不写磁盘也不发请求，所以不需要审批；生成的口令只显示在本页，不写入运行轨迹与回执。浏览器本地工具在内存里处理你选的文件，页面关闭后产物链接即失效。</div>}
            {!toolOpen && <div className="catalog-toolbar" aria-label="筛选工具">
              <div className="search-field"><Search size={15}/><input aria-label="搜索工具" value={toolQuery} onChange={event => setToolQuery(event.target.value)} placeholder="搜索工具名称或用途…"/></div>
              <div className="catalog-filters">{toolGroups.map(group => <button key={group} className={toolGroup === group ? "selected" : ""} onClick={() => setToolGroup(group)}>{group}<span>{group === "全部" ? toolboxItems.length : toolboxItems.filter(item => item.group === group).length}</span></button>)}</div>
              <small>{filteredTools.length} 个结果 · 点卡片直接打开</small>
            </div>}
            {toolOpen && selected ? <div className="tool-focus">
              <div className="tool-focus-bar">
                <button className="tool-exit" onClick={closeTool}><ArrowLeft size={14}/>退出工具</button>
                <span className="muted mono">{coordinate(toolboxItems.indexOf(selected), toolColumns)} · {selected.group} · {selected.title}</span>
              </div>
                {selectedTool && <div className="tool-panel">
                  <div className="table-title"><h3>{toolTitles[selectedTool.name] || selectedTool.id} <span className="mono">{selectedTool.id}</span></h3><small className="muted">{selectedTool.scope} · {selectedTool.riskLabel} · 超时 {selectedTool.effectiveTimeout} ms{selectedTool.sensitive ? " · 结果不落盘" : ""}</small></div>
                  <form onSubmit={event => { event.preventDefault(); void runTool(); }}>
                    {Object.entries(selectedTool.parameters.properties as Data).map(([key, property]: [string, Data]) => <Field key={key} label={fieldLabel(key)} hint={property.description}>
                      {property.enum
                        ? <select aria-label={fieldLabel(key)} value={toolArgs[key] ?? ""} onChange={event => setToolArgs({ ...toolArgs, [key]: event.target.value })}>{property.enum.map((option: string) => <option key={option} value={option}>{enumLabels[option] || option}</option>)}</select>
                        : key === "text"
                          ? <textarea aria-label={fieldLabel(key)} rows={8} value={toolArgs[key] ?? ""} onChange={event => setToolArgs({ ...toolArgs, [key]: event.target.value })} placeholder="粘贴或输入待处理的文本"/>
                          : <input aria-label={fieldLabel(key)} value={toolArgs[key] ?? ""} onChange={event => setToolArgs({ ...toolArgs, [key]: property.type === "number" ? (event.target.value === "" ? "" : Number(event.target.value)) : event.target.value })}/>}
                    </Field>)}
                    <div className="button-row"><button className="primary" type="submit" disabled={busy || !builtinEnabled}>{busy ? "计算中…" : "运行"}</button><button type="button" onClick={() => { setToolArgs(defaultArgs(selectedTool)); setToolResult(null); }}>清空</button></div>
                  </form>
                  {toolResult && <div className="tool-result">
                    <div className="table-title"><h3>结果</h3><small className="muted">耗时 {toolResult.duration} ms</small></div>
                    {Object.entries(toolResult.result && typeof toolResult.result === "object" ? toolResult.result : { 结果: toolResult.result }).map(([key, value]: [string, any]) => Array.isArray(value) || (typeof value === "string" && value.length > 40)
                      ? <div className="output-block" key={key}><div className="output-head"><span>{fieldLabel(key)}</span><button type="button" onClick={() => void writeClipboardText(Array.isArray(value) ? value.join("\n") : String(value)).then(() => setToast("已复制"), () => setToast("浏览器拒绝了剪贴板访问，请手动选中复制"))}><Copy size={13}/>复制</button></div><pre>{Array.isArray(value) ? value.join("\n") : String(value)}</pre></div>
                      : <div className="output-row" key={key}><span>{fieldLabel(key)}</span><b>{value === "" || value === null || value === undefined ? "—" : String(value)}</b></div>)}
                  </div>}
                </div>}
                {selectedLocal && <div className="tool-panel">
                  <div className="table-title"><h3>{selectedLocal.name} <span className="mono">{selectedLocal.id}</span></h3><small className="muted">浏览器本地 · 文件不上传 · 不进模型工具面</small></div>
                  <form onSubmit={event => { event.preventDefault(); void runLocal(); }}>
                    {selectedLocal.needsFiles !== false && <Field label={selectedLocal.fileLabel} hint={selectedLocal.note}>
                      <input type="file" accept={selectedLocal.accept} multiple={selectedLocal.multiple} onChange={event => { setLocalFiles(Array.from(event.target.files || [])); setLocalResult(null); }}/>
                    </Field>}
                    {selectedLocal.needsFiles === false && <p className="muted tool-note">{selectedLocal.note}</p>}
                    {selectedLocal.options.map(option => <Field key={option.key} label={option.label} hint={option.hint}>
                      {option.type === "select"
                        ? <select aria-label={option.label} value={localArgs[option.key] ?? option.fallback} onChange={event => setLocalArgs({ ...localArgs, [option.key]: event.target.value })}>{(option.options || []).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
                        : option.type === "text"
                          ? <input aria-label={option.label} value={localArgs[option.key] ?? option.fallback} placeholder={String(option.fallback || "")} onChange={event => setLocalArgs({ ...localArgs, [option.key]: event.target.value })}/>
                          : <input type="number" min={option.min} max={option.max} aria-label={option.label} value={localArgs[option.key] ?? option.fallback} onChange={event => setLocalArgs({ ...localArgs, [option.key]: event.target.value === "" ? "" : Number(event.target.value) })}/>}
                    </Field>)}
                    <div className="button-row"><button className="primary" type="submit" disabled={busy || (selectedLocal.needsFiles !== false && !localFiles.length)}>{busy ? "处理中…" : selectedLocal.needsFiles === false ? "读取" : "开始处理"}</button><button type="button" onClick={() => { setLocalArgs(defaultLocalArgs(selectedLocal)); clearLocal(); }}>清空</button>{selectedLocal.needsFiles !== false && !localFiles.length && <small className="muted">先选择文件</small>}</div>
                  </form>
                  {localResult && <div className="tool-result">
                    <div className="table-title"><h3>结果</h3><small className="muted">耗时 {localResult.duration} ms</small></div>
                    {localResult.details.map(([key, value]: [string, string]) => <div className="output-row" key={key}><span>{key}</span><b>{value}</b></div>)}
                    <div className="output-list">{localResult.outputs.map((output: Data) => <a key={output.name} className="output-file" href={output.url} download={output.name}>
                      {output.preview ? <img src={output.url} alt={output.name}/> : <FileText size={22}/>}
                      <span><strong>{output.name}</strong><small>{size(output.bytes)}</small></span>
                      <Download size={14}/>
                    </a>)}</div>
                  </div>}
                </div>}
            </div> : <div className="tool-card-deck">
              {filteredTools.map(item => <button key={item.key} className={`tool-card ${item.local ? "local" : "server"}`} onClick={() => openTool(item)}>
                <span className="tool-card-icon">{item.local ? <Sparkles size={18}/> : <Wrench size={18}/>}</span>
                <span className="tool-card-copy"><strong>{item.title}</strong><span>{item.description}</span></span>
                <span className="tool-card-meta"><b>{item.group}</b><small>{item.local ? "本机内存" : item.remote?.scope || "服务端"}</small><ArrowUpRight size={14}/></span>
              </button>)}
              {!filteredTools.length && <Empty icon={Search} title="没有匹配的工具" detail="换个关键词或切回“全部”分类。" action={<button onClick={() => { setToolQuery(""); setToolGroup("全部"); }}>清除筛选</button>}/>}
            </div>}
          </section>}
          {page === "xerj" && <XerjPageView data={xerj} draft={xerjDraft} apiKey={xerjKey} query={xerjQuery} mode={xerjMode} hits={xerjHits} selected={xerjSelected} busy={busy} onDraft={(key, value) => setXerjDraft(current => ({ ...current, [key]: value }))} onKey={setXerjKey} onSave={(enabled, clearKey) => void saveXerj(enabled, clearKey)} onTest={() => void testXerjConnection()} onQuery={setXerjQuery} onMode={setXerjMode} onSearch={() => void searchXerjNow()} onSelect={setXerjSelected} onCopy={(value) => copyText(value, "片段已复制")}/>}
          {page === "capabilities" && <section className="page"><PageHeader label="能力目录" detail="内置工具、MCP 服务与技能模板聚成同一张注册表，逐条标注来源、作用域、风险、超时与真实使用健康度。" action={<Badge><ListChecks size={13}/>{capabilities.tools?.length || 0} 项能力</Badge>}/><div className="notice"><ShieldCheck size={16}/> 目录读的就是运行时用的那份注册表，所以这里看到的来源、作用域与审批要求与实际执行一致。停用按来源生效、即时可逆：被停用来源的工具既不下发给模型，也不会被执行。</div><div className="source-grid">{capabilities.sources?.map((item: Data) => <div className={`source-card ${item.enabled ? "" : "off"}`} key={item.source}><div className="source-top"><strong>{item.label}</strong><Badge tone={item.enabled ? "good" : "warn"}>{item.enabled ? "已启用" : "已停用"}</Badge></div><small className="muted">{item.note}</small><div className="source-meta"><span><b>{item.count}</b> 个工具</span><span>最近使用 {item.lastUsedAt ? new Date(item.lastUsedAt).toLocaleString("zh-CN") : "从未"}</span></div>{item.count > 0 && <button onClick={() => act(async () => { await api(`/tools/sources/${item.source}`, "POST", { enabled: !item.enabled }); await pageData(); setToast(`${item.label}已${item.enabled ? "停用" : "启用"}`); })}>{item.enabled ? "停用此来源" : "启用此来源"}</button>}</div>)}</div><div className="table-title"><h3>工具注册表 <span>{capabilities.tools?.length || 0}</span></h3><small className="muted">文档 5.3 元数据 + 19.4 目录审计</small></div><table><thead><tr><th>工具标识</th><th>说明与元数据</th><th>作用域</th><th>风险</th><th>健康度</th><th>状态</th></tr></thead><tbody>{capabilities.tools?.map((tool: Data) => <tr key={tool.id} className={tool.enabled ? "" : "row-off"}><td><span className="mono">{tool.id}</span><small className="muted cell-sub">{tool.group} · {tool.sourceLabel}</small></td><td>{tool.description}<small className="tool-meta">超时 {tool.effectiveTimeout} ms · 上限 {tool.timeout.max}{tool.effectiveTimeout !== tool.timeout.ms ? " · 已按设置覆盖" : ""} · {tool.idempotent ? "幂等" : "非幂等"} · {tool.scriptable ? "可脚本调用" : "禁止脚本调用"} · 渲染 {tool.renderer} · {tool.costHint}<br/>返回：{tool.returns}{tool.declared ? "" : "（本地保守默认，非上游声明）"}</small></td><td className="scope-cell">{tool.scope}</td><td><Badge tone={tool.risk >= 2 ? "warn" : "good"}>{tool.riskLabel}</Badge></td><td><small className="health">{tool.health.calls ? `${tool.health.calls} 次 · 失败 ${(tool.health.failureRate * 100).toFixed(0)}% · 均 ${tool.health.avgMs} ms` : "未使用"}</small></td><td>{tool.gated === "shell" && !settings.shell && <Badge tone="warn">需在设置里开启</Badge>}{tool.enabled ? <Badge tone="good">可调用</Badge> : <Badge tone="warn">已停用</Badge>}</td></tr>)}</tbody></table>{!capabilities.tools?.some((tool: Data) => tool.source === "mcp") && <Empty icon={Cable} title="尚未探测到 MCP 工具" detail="添加一个 Streamable HTTP 服务并探测后，工具会以 mcp.服务名.工具名 的形式进入同一张注册表；探测本身不会赋予执行权限。" action={<button onClick={() => go("mcp")}>前往 MCP 服务<ArrowUpRight size={15}/></button>}/>}<div className="table-title"><h3>技能模板 <span>{capabilities.skills?.length || 0}</span></h3><small className="muted">内置文本模板 · 无可执行代码</small></div><div className="asset-grid">{capabilities.skills?.map((item: Data) => <div className="asset-card" key={item.id}><div className="asset-top"><span className="tile-icon"><Sparkles size={22}/></span><Badge>{item.category}</Badge></div><h3>{item.name}</h3><p>{item.description}</p><small className="muted">v{item.version} · 权限：{item.permissions?.join("、") || "无额外权限"}</small><div className="button-row spaced">{item.installed ? <><Badge tone={item.enabled ? "good" : ""}>{item.enabled ? "已启用" : "已停用"}</Badge><button onClick={() => act(async () => { await api(`/plugins/${item.id}/toggle`, "POST", {}); await pageData(); })}>{item.enabled ? "停用" : "启用"}</button></> : <><span className="mono">LOCAL</span><button onClick={() => act(async () => { await api("/plugins/install", "POST", { id: item.id, confirm: true }); await pageData(); setToast(`${item.name} 已安装，可在对话中用 /${item.name} 唤起`); })}><Plus size={14}/>安装</button></>}</div></div>)}</div><div className="table-title"><h3><Mic size={16}/> 语音识别 <span>ASR</span></h3><small className="muted">按需组件 · 不默认内置</small></div><div className="source-card asr-card"><div className="source-top"><strong>{capabilities.asr?.configured ? capabilities.asr.name : "尚未配置端点"}</strong><Badge tone={capabilities.asr?.configured ? (capabilities.asr.enabled ? "good" : "warn") : "warn"}>{capabilities.asr?.configured ? (capabilities.asr.enabled ? "已启用" : "已停用") : "未配置"}</Badge></div><div className="source-meta">{capabilities.asr?.configured ? <><span><b>{capabilities.asr.model}</b> · 凭据{capabilities.asr.hasKey ? "已设置" : "未设置"}</span><span>端点 {capabilities.asr.baseUrl}</span></> : <span>配置后可在两处用：对话输入框按住麦克风说话转文字；知识库页把录音转成带说话人与时间戳的结构化文本入库。</span>}</div><p className="muted">音频原样转发到你填写的端点，本机不保存音频。只做识别，不内置语音合成权重、不提供音色克隆。</p><div className="button-row"><button className="primary" onClick={() => open("asr", { name: capabilities.asr?.name || "语音识别", baseUrl: capabilities.asr?.baseUrl || "", model: capabilities.asr?.model || "", keyEnv: capabilities.asr?.keyEnv || "", apiKey: "", enabled: capabilities.asr?.configured ? Boolean(capabilities.asr.enabled) : true })}>{capabilities.asr?.configured ? "编辑端点" : "配置 ASR 端点"}</button><button onClick={() => go("knowledge")}>去知识库转写音频文件</button></div></div></section>}
          {page === "dashboard" && <section className="page"><PageHeader label="运行洞察" detail="真实运行，真实记录。成本按你配置的模型单价计算。" action={<button onClick={() => act(async () => { download("nexcore-usage.json", await api("/dashboard/overview")); })}><Download size={14}/>导出明细</button>}/><div className="metrics">{[["累计成本", money(dashboard.cost), "COST"], ["运行任务", dashboard.runs || 0, "RUNS"], ["完成率", dashboard.successRate === null || dashboard.successRate === undefined ? "—" : (dashboard.successRate * 100).toFixed(0) + "%", "COMPLETION"], ["平均耗时", dashboard.averageDuration ? (dashboard.averageDuration / 1000).toFixed(1) + " s" : "—", "DURATION"]].map(([label, value, hint]) => <div key={String(label)}><span>{label}<small>{hint}</small></span><strong>{value}</strong></div>)}</div><div className="metrics efficiency-metrics">{[["每成功任务成本", dashboard.costPerSuccess === null || dashboard.costPerSuccess === undefined ? "—" : money(dashboard.costPerSuccess), "COST / SUCCESS"], ["每成功任务 Token", dashboard.tokensPerSuccess === null || dashboard.tokensPerSuccess === undefined ? "—" : Math.round(dashboard.tokensPerSuccess).toLocaleString(), "TOKENS / SUCCESS"], ["每成功任务步骤", dashboard.stepsPerSuccess === null || dashboard.stepsPerSuccess === undefined ? "—" : Number(dashboard.stepsPerSuccess).toFixed(1), "STEPS / SUCCESS"]].map(([label, value, hint]) => <div key={String(label)}><span>{label}<small>{hint}</small></span><strong>{value}</strong></div>)}</div>{dashboard.unpriced && <div className="notice warn">部分运行的模型单价为零，累计成本不等于供应商实际账单。</div>}<div className="chart-panel"><h3>成本与运行趋势<small>按 UTC 日期聚合</small></h3>{dashboard.days?.length ? <div className="bar-chart">{dashboard.days.slice(-14).map((day: Data) => <div key={day.date}><span>{money(day.cost)}</span><div className="bar" style={{ height: Math.max(4, day.cost / Math.max(...dashboard.days.map((item: Data) => item.cost), 0.001) * 140) }}/><small>{day.date.slice(5)}</small><small>{day.runs} 次运行</small></div>)}</div> : <Empty icon={LayoutDashboard} title="等待第一个真实任务" detail="完成一次对话或工作流后，这里会显示运行与用量数据。"/>}</div><div className="table-title"><h3>模型用量明细</h3><span className="mono">{dashboard.tokens || 0} tokens</span></div><table><thead><tr><th>模型</th><th>输入 token</th><th>输出 token</th><th>费用</th><th>计量</th></tr></thead><tbody>{dashboard.usage?.slice(0, 40).map((usage: Data) => <tr key={usage.id}><td>{usage.model}</td><td className="mono">{usage.inputTokens}</td><td className="mono">{usage.outputTokens}</td><td className="mono">{money(usage.cost)}</td><td>{usage.estimated ? "估算" : "供应商返回"}</td></tr>)}</tbody></table></section>}
          {page === "traces" && <section className="page"><PageHeader label="运行轨迹" detail="从结果回到步骤，查看工具、审批与事件日志。" action={<div className="button-row"><button disabled={!runId || busy} onClick={() => act(async () => { const keep = currentRun?.breakpoints?.length ? currentRun.breakpoints : undefined; const replay = await api(`/runs/${runId}/replay`, "POST", { breakpoints: keep }); setSessionId(replay.sessionId); setRunId(replay.id); await reload(); setToast("已按原始输入与当时的定义快照重跑，可在轨迹里逐条对照"); })}><RefreshCw size={14}/>回放</button><button onClick={() => act(async () => { if (!runId) throw new Error("请先选择一条运行记录"); open("export", {}, { path: `/runs/${runId}/journal`, name: `nexcore-trace-${runId}.json` }); })}><Download size={14}/>导出当前轨迹</button></div>}/>{runs.length ? <><div className="run-list">{runs.map(run => <button key={run.id} className={run.id === runId ? "selected" : ""} onClick={() => { setSessionId(run.sessionId); setRunId(run.id); }}><span className="run-icon"><GitBranch size={17}/></span><span><strong>{run.input.slice(0, 70)}</strong><small>{run.model} · {new Date(run.createdAt).toLocaleString()}</small></span><Badge tone={run.status === "completed" ? "good" : run.status === "failed" ? "warn" : ""}>{statusText[run.status]}</Badge><b className="mono">{run.steps} 步</b></button>)}</div>{runId && <div className="trace-list">{statEvents.map(event => <details key={event.id}><summary><time>{time(event.ts)}</time><i/><strong>{event.type}</strong><span>#{event.id}</span></summary><pre>{JSON.stringify(event.data, null, 2)}</pre></details>)}</div>}</> : <Empty icon={Activity} title="每一步，都有记录" detail="发起任务后可查看事件、上下文预算、工具回执与人工审批。"/>}</section>}
          {page === "settings" && <section className="page settings-page"><PageHeader label="设置" detail="本地优先不是一个开关，而是默认的工作方式。"/><div className="settings-block"><h3><LockKeyhole size={17}/>隐私与网络</h3><div className="setting-row"><div><strong>允许在工作区运行命令</strong><p>现在默认开启：智能体可以执行命令来验证自己的活（跑测试、语法检查、构建脚本）。但每条命令仍然要你逐条批准，工作目录固定在工作区内，白名单对它不生效。代价要说清：本机没有系统级沙箱，一条被批准的命令就是以你的身份在本机执行——它能读写工作区以外的文件、也能联网。</p></div><button className={`switch ${settings.shell ? "on" : ""}`} role="switch" aria-checked={Boolean(settings.shell)} aria-label="允许在工作区运行命令" onClick={() => act(async () => { await api("/settings", "PUT", { shell: !settings.shell }); await reload(); setToast(settings.shell ? "已关闭命令执行" : "已开启命令执行：智能体可以在工作区里跑命令了，每条都需要你批准"); })}><span/></button></div><div className="setting-row"><div><strong>联网搜索（Exa）</strong><p>给智能体一个「查一下再写」的能力：查接口的最新用法、版本差异、报错原文。Key 存在本机 <code>.env</code>（明文，可自己编辑），不回显、也不进备份；不填就不下发这两个工具。申请入口：<a href="https://exa.ai" target="_blank" rel="noreferrer">exa.ai</a>（有免费额度）。</p><div className="button-row"><input type="password" aria-label="联网搜索 API Key" placeholder={search.hasKey ? "已配置（留空不改）" : "粘贴你的 Exa API Key"} value={searchDraft} onChange={event => setSearchDraft(event.target.value)}/><button onClick={saveSearch}>保存</button><span className="muted">{search.hasKey ? "已配置" : "未配置"}</span></div></div></div><div className="setting-row"><div><strong>允许外部网络</strong><p>开启后，远程模型与 MCP 探测可以出网。模型会收到本轮上下文。</p></div><button className={`switch ${settings.network ? "on" : ""}`} role="switch" aria-checked={Boolean(settings.network)} aria-label="允许外部网络" onClick={() => settings.network ? act(async () => { await api("/settings", "PUT", { network: false }); await reload(); }) : open("network")}><span/></button></div><div className="setting-row"><div><strong>使用已保存记忆</strong><p>关闭后不向新任务注入已保存记忆，不删除原记录。</p></div><button className={`switch ${settings.memory ? "on" : ""}`} role="switch" aria-checked={Boolean(settings.memory)} aria-label="使用已保存记忆" onClick={() => act(async () => { await api("/settings", "PUT", { memory: !settings.memory }); await reload(); })}><span/></button></div></div><div className="settings-block"><h3><ShieldCheck size={17}/>审批与权限</h3><div className="setting-row"><div><strong>完全权限（所有审批自动通过）</strong><p>打开后智能体不再逐条询问，包括写文件与执行命令。等于把「审批绑定具体内容」这条护栏整体关掉，只在你完全信任当前智能体与工作区时使用；每次自动放行仍会写进轨迹。</p></div><button className={`switch ${settings.fullAccess ? "on" : ""}`} role="switch" aria-checked={Boolean(settings.fullAccess)} aria-label="完全权限" onClick={() => { if (!settings.fullAccess && !window.confirm("完全权限会让所有工具（包括命令执行）自动通过，不再逐条询问。确定打开吗？")) return; void act(async () => { await api("/settings", "PUT", { fullAccess: !settings.fullAccess }); await reload(); setToast(!settings.fullAccess ? "已开启完全权限：所有审批自动通过" : "已关闭完全权限：恢复逐条审批"); }); }}><span/></button></div><div className="setting-row"><div><strong>审批提示音</strong><p>新的待确认操作出现时响一声提示音；浏览器可能要求页面里先有一次交互才能播放。</p></div><button className={`switch ${settings.approvalSound !== false ? "on" : ""}`} role="switch" aria-checked={settings.approvalSound !== false} aria-label="审批提示音" onClick={() => void act(async () => { await api("/settings", "PUT", { approvalSound: settings.approvalSound === false }); await reload(); setToast(settings.approvalSound === false ? "已开启审批提示音" : "已关闭审批提示音"); })}><span/></button></div><div className="setting-row"><div><strong>不再逐次确认的工具</strong><p>白名单里的工具在这个工作区里执行时不会弹审批。它省掉的是「审批绑定具体内容」这条护栏，所以只在你反复确认过同一个动作之后再加；加错了随时能撤销。</p></div></div>{rules.length ? <div className="rule-list">{rules.map(rule => <div className="rule-row" key={rule.id}><code>{toolTitles[rule.tool] || rule.tool}</code><span className="mono">{rule.workspace || "所有工作区"}</span><button onClick={() => revokeRule(rule)}><Trash2 size={13}/>撤销</button></div>)}</div> : <p className="muted">还没有白名单。审批卡片上选「加入白名单」之后会出现在这里。</p>}</div><div className="settings-block"><h3><Monitor size={17}/>电脑控制</h3><div className="setting-row"><div><strong>控制模式</strong><p>智能体操作电脑时，它写的每一行命令都先过安全闸；这里决定过了闸的线能走多远。<b>排练</b>只给判定、一行都不执行，是默认值；<b>后台</b>只通过无障碍树操作；<b>驱动</b>会真的动鼠标和键盘，发送、删除、付款、输入密码、关闭窗口和永久删除每一步仍会逐行向你确认；<b>引导</b>只在屏幕上指给你看。切换立即生效，并记入审计。</p></div><select aria-label="电脑控制模式" value={settings.controlMode || "dry-run"} onChange={event => { const mode = event.target.value as typeof CONTROL_MODES[number]; if (mode === "drive" && !window.confirm("驱动模式下，智能体会真的操作你的鼠标和键盘。\n\n它写的每一行命令仍然先过安全闸；发送、删除、付款、输入密码、关闭窗口和永久删除都会逐行向你确认。\n\n确定切到「驱动」吗？")) return; void act(async () => { await api("/settings", "PUT", { controlMode: mode, confirmDrive: mode === "drive" }); await reload(); setPlanReady(await api("/computer/plan").catch(() => null)); setToast(`电脑控制模式：${CONTROL_MODE_LABELS[mode]}`); }); }}>{CONTROL_MODES.map(mode => <option key={mode} value={mode}>{CONTROL_MODE_LABELS[mode]}</option>)}</select></div><div className="setting-row"><div><strong>决策模型 · 安全闸用</strong><p>只回答「这一步是不是不可撤销的高风险」这类封闭问题；2.5 秒没答上来就换离线判定。留空跟随小模型；两者都没设时只用离线判定，不联网，代价是问得更多。</p></div><select aria-label="决策模型" value={settings.deciderProviderId || ""} onChange={event => act(async () => { await api("/settings", "PUT", { deciderProviderId: event.target.value }); await reload(); setPlanReady(await api("/computer/plan").catch(() => null)); setToast(event.target.value ? "安全闸的风险判定将交给这个端点" : "决策模型跟随小模型；都没设时用离线判定"); })}><option value="">跟随小模型</option>{selectableChatProviders.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select></div>{(planReady?.problems || []).map((problem: Data) => <div className="notice warn" key={String(problem.key)}><HelpCircle size={16}/>{String(problem.message)}</div>)}{planReady && <p className="muted">当前：{String(planReady.modeLabel || planReady.mode)} · 规划模型 {String(planReady.planner || "未配置")} · 风险判定 {String(planReady.decider || "")}</p>}</div><div className="settings-block"><h3><SlidersHorizontal size={17}/>运行护栏</h3><div className="settings-inputs">{[["maxSteps", "单次最大步骤", 1, 100], ["maxToolCalls", "单轮工具调用上限", 1, 32], ["maxConcurrency", "并发运行上限（含子智能体）", 1, 8], ["toolTimeoutMs", "工具超时 ms（0=按各工具声明）", 0, 600000], ["contextWindow", "上下文窗口 token", 4000, 200000], ["outputTokens", "单轮最大输出 token", 128, 16000], ["budget", "单次预算上限 ¥", 0.001, 1000], ["dailyBudget", "单日预算上限 ¥", 0.001, 100000]].map(([key, label, min, max]) => <Field key={String(key)} label={String(label)}><input type="number" min={Number(min)} max={Number(max)} step={key === "budget" || key === "dailyBudget" ? "0.001" : "1"} defaultValue={settings[String(key)]} onBlur={event => {
                  // 被服务端拒绝时要把输入框改回真实值。这个输入是非受控的（defaultValue），
                  // 失败只弹提示的话，框里会一直显示用户填的越界数字，看起来像「设置已经改了」，
                  // 而实际护栏一动没动——那是「界面在说谎」的那一类问题。
                  const field = event.target as HTMLInputElement;
                  if (Number(field.value) === settings[String(key)]) return;
                  void act(async () => {
                    try { await api("/settings", "PUT", { [String(key)]: Number(field.value) }); }
                    catch (error) { field.value = String(settings[String(key)] ?? ""); throw error; }
                    await reload();
                  });
                }}/></Field>)}<Field label="工具下发方式"><select value={settings.toolLoading || "all"} onChange={event => void act(async () => { await api("/settings", "PUT", { toolLoading: event.target.value }); await reload(); })}><option value="all">全部下发</option><option value="lazy">按分组按需加载</option></select></Field></div><small>Token 占用是保守估算；费用护栏依赖你填写的正确单价，无法代替供应商账单。单轮工具调用上限之外的调用不会执行，同一工具连续失败 3 次即熔断。超时是真的会放弃等待：超时结果不进回执（否则幂等工具会一直复用这条超时），并按一次失败计入熔断。它放弃的是等待而不是执行——Node 的文件与计算没有取消机制，超时的工具多半仍在后台跑完。填 0 表示用每个工具自己声明的超时，非 0 时按该工具的上限夹住。按需加载时首轮只给分组索引与一个加载工具，模型要用哪个分组先加载、下一轮生效——省的是上下文，代价是多一轮往返。</small></div><div className="settings-block"><h3><GitBranch size={17}/>模型降级链</h3><p className="muted" style={{ marginTop: -8, marginBottom: 14 }}>主供应商连不上或返回错误时，按顺序改用下一个。只对尚未产生 token 的连接级失败生效；流中断不自动换模型，避免重复计费。</p>{providers.length ? <div className="checkboxes">{[...providers].sort((a, b) => fallback.indexOf(a.id) - fallback.indexOf(b.id)).map(provider => <label key={provider.id}><input type="checkbox" checked={fallback.includes(provider.id)} onChange={event => { const next = event.target.checked ? [...fallback.filter(item => item !== provider.id), provider.id] : fallback.filter(item => item !== provider.id); setPendingChain(next); void act(async () => { try { await api("/settings", "PUT", { fallback: next }); await reload(); } finally { setPendingChain(null); } }); }}/>{provider.name}<small className="muted">{fallback.includes(provider.id) ? `第 ${fallback.indexOf(provider.id) + 1} 顺位` : provider.model}</small></label>)}</div> : <small className="muted">还没有供应商可选，先在模型页接入两个以上端点。</small>}</div><div className="settings-block"><h3><Sun size={17}/>外观与数据</h3><div className="setting-row"><div><strong>主题</strong><p>精密仪器设计语言，浅色与深色共用一套设计变量。</p></div><button onClick={() => act(async () => { await api("/settings", "PUT", { theme: settings.theme === "light" ? "dark" : "light" }); await reload(); })}>{settings.theme === "light" ? <Sun size={15}/> : <Moon size={15}/>} {settings.theme === "light" ? "浅色主题" : "深色主题"}</button></div><Field label="数据目录"><code>{status.dataDir}</code></Field>
<Field label="密钥文件（.env，明文）"><code>{status.keyFile || ""}</code></Field><Field label="专用文件工作区"><code>{status.workspace}</code></Field><button onClick={() => open("export", {}, { path: "/export", name: "nexcore-backup.json" })}><Download size={15}/>导出工作数据</button></div><div className="notice warn"><ShieldCheck size={17}/><span>安全边界：当前为文件能力白名单，不是操作系统沙箱。命令、第三方代码、stdio、自动发消息等能力均关闭；不将普通子进程冒充隔离环境。</span></div></section>}
        </main>
        {["chat", "crew", "workflow", "traces"].includes(page) && inspectorOpen && inspectorResizing && <div className="split-drag-guard" aria-hidden="true"/>}
        {["chat", "crew", "workflow", "traces"].includes(page) && inspectorOpen && <div className="inspector-splitter" role="separator" aria-label="调整检视栏宽度" aria-orientation="vertical" aria-valuemin={180} aria-valuemax={1200} aria-valuenow={Math.round(inspectorWidth)} tabIndex={0} onPointerDown={startInspectorResize} onPointerMove={moveInspectorResize} onPointerUp={endInspectorResize} onPointerCancel={cancelInspectorResize} onDoubleClick={equalizeInspector} onKeyDown={event => {
          if (event.key === "Escape") { event.preventDefault(); cancelInspectorResize(); return; }
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const next = Math.max(180, inspectorWidth + (event.key === "ArrowLeft" ? 24 : -24));
          rememberInspectorWidth(next);
        }}/>}
        {["chat", "crew", "workflow", "traces"].includes(page) && <>{!inspectorOpen && <button className="inspector-rail" onClick={toggleInspector} aria-label="展开检视栏" title="展开检视栏"><PanelRightOpen size={14}/><span>检视栏</span></button>}<aside className={`inspector ${inspectorOpen ? "" : "is-collapsed"}`} aria-hidden={!inspectorOpen}><div className="inspector-heading"><span><SlidersHorizontal size={15}/>检视栏</span><div className="inspector-heading-actions"><Badge>{currentRun ? "实时" : "待命"}</Badge><button className="inspector-toggle" onClick={toggleInspector} aria-label="收起检视栏" title="收起检视栏"><PanelRightClose size={14}/></button></div></div>{selectedFlow && ["workflow", "crew"].includes(page) ? <div className="inspect-section node-editor"><h3>节点参数 <span className="mono">{nodeIndex + 1}</span></h3><Field label="节点名称"><input value={selectedFlow.nodes[nodeIndex]?.label || ""} onChange={event => { const nodes = [...selectedFlow.nodes]; nodes[nodeIndex] = { ...nodes[nodeIndex], label: event.target.value }; setSelectedFlow({ ...selectedFlow, nodes }); }}/></Field><Field label="类型"><code>{selectedFlow.nodes[nodeIndex]?.type}</code></Field>{selectedFlow.nodes[nodeIndex]?.type === "loop" && <Field label="循环几遍" hint="每一遍接着上一遍的结果继续改，不是从头重来；最终输出是最后一遍的结果。每多一遍都是一次真实的模型调用与计费（1–20 遍，默认 3）。"><input type="number" min="1" max="20" value={selectedFlow.nodes[nodeIndex]?.repeat ?? 3} onChange={event => { const nodes = [...selectedFlow.nodes]; nodes[nodeIndex] = { ...nodes[nodeIndex], repeat: Number(event.target.value) }; setSelectedFlow({ ...selectedFlow, nodes }); }}/></Field>}{selectedFlow.nodes[nodeIndex]?.type === "condition" && <Field label="条件" hint="上游文本里出现这个词就继续；留空表示「只要上游非空就继续」。这是闸门不是分支：不通过就停在它这里，后面的节点不执行。"><input value={selectedFlow.nodes[nodeIndex]?.when || ""} placeholder="例如：可以继续" onChange={event => { const nodes = [...selectedFlow.nodes]; nodes[nodeIndex] = { ...nodes[nodeIndex], when: event.target.value }; setSelectedFlow({ ...selectedFlow, nodes }); }}/></Field>}{selectedFlow.nodes[nodeIndex]?.type === "tool" && <Field label="工具" hint="只读工具。上游节点的输出会作为它的第一个字符串参数传进来"><select aria-label="节点工具" value={selectedFlow.nodes[nodeIndex]?.tool || ""} onChange={event => { const nodes = [...selectedFlow.nodes]; nodes[nodeIndex] = { ...nodes[nodeIndex], tool: event.target.value }; setSelectedFlow({ ...selectedFlow, nodes }); }}>{(capabilities.flowTools || []).map((name: string) => <option key={name} value={name}>{toolTitles[name] || name}</option>)}</select></Field>}{selectedFlow.nodes[nodeIndex]?.type === "model" && <Field label="由哪个智能体执行" hint="留空表示用发起这次运行的那个智能体；选中某个智能体后，这一步用它绑定的模型与工具面。"><select aria-label="节点智能体" value={selectedFlow.nodes[nodeIndex]?.agentId || ""} onChange={event => { const nodes = [...selectedFlow.nodes]; nodes[nodeIndex] = { ...nodes[nodeIndex], agentId: event.target.value || undefined }; setSelectedFlow({ ...selectedFlow, nodes }); }}><option value="">跟随本次运行</option>{agents.map((agent: Data) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></Field>}{!["start", "end", "tool", "condition"].includes(selectedFlow.nodes[nodeIndex]?.type) && <Field label="节点指令" hint="{{input}} 原始任务 · {{previous}} 上游结果"><textarea rows={7} value={selectedFlow.nodes[nodeIndex]?.prompt || ""} onChange={event => { const nodes = [...selectedFlow.nodes]; nodes[nodeIndex] = { ...nodes[nodeIndex], prompt: event.target.value }; setSelectedFlow({ ...selectedFlow, nodes }); }}/></Field>}<button onClick={() => open("trial", { input: selectedFlow.name, previous: "", from: nodeIndex }, { nodeIndex, collection: page === "crew" ? "crews" : "workflows", flowId: selectedFlow.id })}><Play size={13}/>试跑此节点</button>{!["start", "end"].includes(selectedFlow.nodes[nodeIndex]?.type) && <button className={breakpoints.includes(selectedFlow.nodes[nodeIndex]?.id) ? "primary" : ""} onClick={() => { const id = selectedFlow.nodes[nodeIndex].id; setBreakpoints(breakpoints.includes(id) ? breakpoints.filter((item: string) => item !== id) : [...breakpoints, id]); }}><Pause size={13}/>{breakpoints.includes(selectedFlow.nodes[nodeIndex]?.id) ? "取消断点" : "在此设断点"}</button>}{nodeIndex > 0 && nodeIndex < selectedFlow.nodes.length - 1 && <button onClick={() => { setSelectedFlow({ ...selectedFlow, nodes: selectedFlow.nodes.filter((_: Data, i: number) => i !== nodeIndex) }); setNodeIndex(0); }}><Trash2 size={13}/>移除此节点</button>}</div> : <div className="inspect-section"><h3>本轮运行<span className={`runtime-dot ${active ? "live" : ""}`}/></h3><div className="runtime-state"><span className="orbit-symbol"><Circle size={40}/><Circle size={24}/><i/></span><strong>{currentRun ? statusText[currentRun.status] : "准备就绪"}</strong><small>{currentRun ? currentRun.model : "等待你的第一个任务"}</small></div><dl><dt>执行步骤</dt><dd>{currentRun?.steps || "—"}<span> 步 · 上限 {settings.maxSteps}</span></dd><dt>Token 用量</dt><dd>{currentRun?.tokens?.toLocaleString() || "—"}</dd><dt>累计成本</dt><dd title={currentRun && unpricedRun(currentRun.providerId) ? "这个端点的单价是 0/0，金额不会增长。在模型供应商页填上真实单价后，新的运行才会计算成本。" : undefined}>{currentRun ? (unpricedRun(currentRun.providerId) ? "未定价" : money(currentRun.cost)) : "—"}</dd><dt>执行模式</dt><dd>{currentRun?.kind === "crew" ? "串行协作" : currentRun?.kind === "workflow" ? "工作流" : "单智能体"}</dd></dl></div>}
          <div className="inspect-section"><h3>上下文预算 <span className="mono">{budgetEvent ? Math.round(budgetEvent.estimatedTokens / budgetEvent.window * 100) + "%" : "0%"}</span></h3><div className="budget-track"><span style={{ width: budgetEvent ? Math.min(100, budgetEvent.estimatedTokens / budgetEvent.window * 100) + "%" : "0%" }}/><i/></div><div className="budget-labels"><span>{budgetEvent?.estimatedTokens || 0} tokens</span><span>{((budgetEvent?.window || settings.contextWindow) / 1000).toFixed(0)}k</span></div></div>
          <div className="inspect-section"><h3>最近步骤 <span>{currentRun ? statEvents.filter(event => ["step.start", "tool.call", "node.start"].includes(event.type)).length : 0}</span></h3>{statEvents.filter(event => ["step.start", "tool.result", "approval.request", "run.error", "node.end"].includes(event.type)).slice(-3).map(event => <div className="mini-step" key={event.id}><i/><span>{event.data.tool || event.data.label || event.data.message?.slice(0, 40) || "模型调用"}<small>{time(event.ts)}</small></span>{event.type === "tool.result" && <Check size={13}/>}</div>)}{!currentRun && <div className="inspect-empty"><ListChecks size={20}/><p>执行过程会在这里展开<br/>步骤、工具与审批一目了然</p></div>}</div>
          {currentRun?.citations?.length ? <div className="inspect-section"><h3>知识引用 <BookOpen size={14}/></h3>{citedCitations(currentRun.output, currentRun.citations).slice(0, 3).map(({ k, cite }) => <button className="citation-row" key={`${cite.id}:${k}`} onClick={() => openCitation(cite)}><span>K{k}</span>{cite.title}<ArrowUpRight size={12}/></button>)}</div> : null}
          {currentRun && <div className="inspect-section button-row">{["interrupted", "failed"].includes(currentRun.status) && <button onClick={() => act(async () => { await api(`/runs/${runId}/recover`, "POST", {}); await reload(); })}><Play size={14}/>恢复</button>}{active && <button onClick={() => act(async () => { await api(`/runs/${runId}/interrupt`, "POST", {}); await reload(); })}><Pause size={14}/>暂停</button>}{["running", "queued", "waiting_approval", "interrupted"].includes(currentRun.status) && <button onClick={() => act(async () => { await api(`/runs/${runId}/interrupt`, "POST", { cancel: true }); await reload(); })}>终止</button>}</div>}
          <div className="inspector-bottom"><ShieldCheck size={17}/><span>能力受限，操作有据<small>{settings.shell ? "无系统级沙箱 · 命令执行已开启（逐条审批）" : "无系统级沙箱 · 命令执行已关闭"}</small></span></div>
        </aside></>}
      </div>
      <footer className="statusbar"><span><i className="status-dot"/> SQLite 已连接 <b>·</b> {status.runtime}</span>{currentRun && <span className="run-usage">{statusText[currentRun.status]} <b>·</b> {currentRun.steps} 步 <b>·</b> {(currentRun.tokens || 0).toLocaleString()} tokens <b>·</b> {unpricedRun(currentRun.providerId) ? "未定价" : money(currentRun.cost)}</span>}<span>{status.auth === "none" && <><ShieldAlert size={11}/><b className="auth-off">本地授权已关闭</b><b>·</b></>}{settings.network ? "允许访问已配置端点" : "出网已关闭"}<b>·</b><span className="mono">NEXCORE / LOCAL FIRST</span></span></footer>
    </div>
    {toast && <div className="toast" role="status"><HelpCircle size={17}/><span>{toast}</span><button aria-label="关闭提示" onClick={() => setToast("")}><X size={15}/></button></div>}
    {quoteMenu && <button className="selection-quote" style={{ left: quoteMenu.left, top: quoteMenu.top }} onMouseDown={event => event.preventDefault()} onClick={() => quoteSelection(quoteMenu.text)}><MessageSquare size={13}/>引用提问</button>}
    {modal && <div className="modal-overlay" onMouseDown={event => { if (event.target === event.currentTarget) setModal(null); }}><section className={`modal ${["document", "versions", "browser", "file", "assistant-settings"].includes(modal.type) ? "wide" : ""} ${modal.type === "assistant-settings" ? "mobile-assistant-settings" : ""}`} role="dialog" aria-modal="true" aria-label="配置与确认"><div className="modal-brand"><img src="/logo.svg" alt=""/><span>NexCode</span></div><button className="modal-close" aria-label="关闭弹窗" onClick={() => setModal(null)}><X size={20}/></button>
      {["provider", "agent", "memory", "import", "mcp", "flow", "runflow", "asr", "rename"].includes(modal.type) && <form onSubmit={submitForm}><h2>{{ provider: "模型供应商", agent: "智能体定义", memory: "保存一条记忆", import: "导入文本资料", mcp: "添加 MCP 服务", flow: page === "crew" ? "新建协作组" : "新建工作流", runflow: "启动任务", asr: "语音识别端点", rename: "重命名对话" }[modal.type as "provider" | "agent" | "memory" | "import" | "mcp" | "flow" | "runflow" | "asr" | "rename"]}</h2>
        {modal.type === "provider" && <><Field label="供应商名称"><input autoFocus required value={form.name} onChange={event => update("name", event.target.value)} placeholder="例如：本地 Ollama"/></Field><Field label="API 基地址" hint="例如 https://api.example.com/v1；本地 HTTP 须用 127.0.0.1"><input required value={form.baseUrl} onChange={event => update("baseUrl", event.target.value)}/></Field><Field label="模型标识"><input required value={form.model} onChange={event => update("model", event.target.value)} placeholder="填写服务提供的真实模型名"/></Field><Field label="API Key（存进本机 .env 文件）" hint="写进本机数据目录下的 .env（明文，你自己可以打开编辑），重启后仍然有效；界面上不回显，导出的备份里也不含它。已有密钥留空则保留。"><input type="password" autoComplete="off" value={form.apiKey || ""} onChange={event => update("apiKey", event.target.value)}/></Field>{form.builtin && (form.consoleUrl || form.docsUrl) ? <div className="field-links">{form.consoleUrl ? <button type="button" className="text-button" onClick={() => window.open(String(form.consoleUrl), "_blank")}><ExternalLink size={13}/>还没有 Key？去官网申请</button> : null}{form.docsUrl ? <button type="button" className="text-button" onClick={() => window.open(String(form.docsUrl), "_blank")}>接入文档</button> : null}</div> : null}<Field label="或使用环境变量" hint="由启动进程的环境提供，例如 NEXCORE_API_KEY"><input value={form.keyEnv || ""} onChange={event => update("keyEnv", event.target.value)}/></Field><div className="button-row"><button type="button" onClick={fetchPrice} disabled={priceLoading || !String(form.model || "").trim()}>{priceLoading ? "正在读取官方价目…" : "自动获取单价"}</button>{priceHint?.found && <small className="muted">来源：{priceHint.sourceLabel} · {priceHint.asOf}{priceHint.live ? " · 刚从官方页面读取" : " · 内置快照"}</small>}</div>
{priceHint?.found && <div className="price-tiers"><small className="muted">{priceHint.note}</small><div className="button-row">{(priceHint.tiers || []).map((tier: Data, index: number) => <button type="button" key={index} onClick={() => { update("inputPrice", Number(tier.input)); update("outputPrice", Number(tier.output)); }}>{tier.label}：¥{tier.input}/¥{tier.output}</button>)}</div></div>}
<div className="two-fields"><Field label="输入单价 ¥ / 百万 token"><input type="number" required min="0" step="0.01" value={form.inputPrice} onChange={event => update("inputPrice", Number(event.target.value))}/></Field><Field label="输出单价 ¥ / 百万 token"><input type="number" required min="0" step="0.01" value={form.outputPrice} onChange={event => update("outputPrice", Number(event.target.value))}/></Field></div><div className="checkboxes">{CAPABILITY_OPTIONS.map(([value, label]) => <label key={value}><input type="checkbox" checked={(form.capabilities || ["chat"]).includes(value)} onChange={event => { const current: string[] = form.capabilities || ["chat"]; const next = event.target.checked ? [...current, value] : current.filter(item => item !== value); update("capabilities", next.length ? next : current); }}/>{label}</label>)}</div><small>能力标签决定这个模型出现在哪些下拉里：勾了「对话」才能当对话模型选，勾了「语音识别」才能在语音端点里直接导入，勾了「图像理解」才会在你带图提问时被挑中。一项都不勾等于哪儿都用不上，所以至少保留一项。嵌入暂不开放——当前没有消费它的入口，开放了只是没人读的字段。</small></>}
        {modal.type === "agent" && <><Field label="名称"><input autoFocus required value={form.name} onChange={event => update("name", event.target.value)}/></Field><Field label="角色"><input required value={form.role} onChange={event => update("role", event.target.value)}/></Field><Field label="执行指令"><textarea required rows={5} value={form.instructions} onChange={event => update("instructions", event.target.value)}/></Field><Field label="绑定模型"><select value={form.providerId || ""} onChange={event => update("providerId", event.target.value)}><option value="">跟随默认模型</option>{selectableChatProviders.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</select></Field>
          <label className="knowledge-toggle"><input type="checkbox" checked={form.knowledge !== false} onChange={event => update("knowledge", event.target.checked)}/><span><strong>自动检索知识库</strong><small>开启后，与问题相关且通过相关性筛选的本地片段会进入上下文；关闭时该智能体只使用当前对话与工作区文件。</small></span></label>
          {/**
            * 工具勾选表照着能力目录（注册表）生成，不再写死四个。
            * 写死的代价很具体：后来新增的上下文压缩、按需加载器、图像生成都不在这个列表里，
            * 用户根本没法把它们授予任何智能体——「注册表里有」和「界面上能勾」是两回事。
            * 排除加载器：它是按需加载模式的求助按钮，由内核自动下发，不由智能体授权。
            */}
          <div className="checkboxes">{(capabilities.tools || []).filter((tool: Data) => tool.source === "builtin" && tool.name !== "builtin_tool_load").map((tool: Data) => <label key={tool.name} title={tool.description}><input type="checkbox" checked={form.tools?.includes(tool.name)} onChange={event => update("tools", event.target.checked ? [...form.tools, tool.name] : form.tools.filter((item: string) => item !== tool.name))}/>{toolTitles[tool.name] || tool.id}<small className="muted"> {tool.riskLabel}</small></label>)}</div>
          {!(capabilities.tools || []).length && <small className="muted">正在读取工具目录…</small>}
        </>}
        {modal.type === "memory" && <><Field label="主题"><input autoFocus required value={form.topic} onChange={event => update("topic", event.target.value)}/></Field><Field label="记忆层"><select value={form.layer} onChange={event => update("layer", event.target.value)}><option value="L1">L1 · 原子事实</option><option value="L2">L2 · 场景经验</option><option value="L3">L3 · 核心规范</option></select></Field><Field label="重要性（0–10）"><input type="number" min="0" max="10" value={form.importance ?? 4} onChange={event => update("importance", Number(event.target.value))}/></Field><Field label="召回状态"><select value={form.status === "suppressed" ? "suppressed" : "active"} onChange={event => update("status", event.target.value)}><option value="active">正常召回</option><option value="suppressed">软遗忘（保留记录，降低召回概率）</option></select></Field><label className="checkbox-row"><input type="checkbox" checked={Boolean(form.pinned)} onChange={event => update("pinned", event.target.checked)}/>固定记忆：不会被随机遗忘，召回时获得稳定加成</label><Field label="确认保存的内容"><textarea required rows={6} value={form.content} onChange={event => update("content", event.target.value)}/></Field><p className="muted">请勿保存密码、密钥或一次性状态。</p></>}
        {modal.type === "import" && <><Field label="文档标题"><input autoFocus required value={form.title} onChange={event => update("title", event.target.value)}/></Field><Field label="正文"><textarea required rows={10} value={form.content} onChange={event => update("content", event.target.value)}/></Field></>}
        {modal.type === "mcp" && <><Field label="服务名称"><input autoFocus required value={form.name} onChange={event => update("name", event.target.value)}/></Field><Field label="Streamable HTTP 端点"><input required value={form.url} onChange={event => update("url", event.target.value)}/></Field></>}
        {modal.type === "flow" && <Field label="名称"><input autoFocus required value={form.name} onChange={event => update("name", event.target.value)}/></Field>}
        {modal.type === "runflow" && <><Field label="本次任务目标"><textarea autoFocus required rows={5} value={form.message} onChange={event => update("message", event.target.value)}/></Field><p className="muted">运行将使用已保存的版本。修改节点后请先保存。</p>{selectedFlow && <div className="breakpoint-picker"><span>断点（可选）：勾选后，运行到这些节点<b>之前</b>会暂停，已完成的前序结果保留在检查点里，可以改完参数再继续。每次命中后自动取消，恢复时不会又停在同一处。</span><div className="checkboxes">{selectedFlow.nodes.filter((node: Data) => !["start", "end"].includes(node.type)).map((node: Data) => <label key={node.id}><input type="checkbox" checked={breakpoints.includes(node.id)} onChange={event => setBreakpoints(event.target.checked ? [...breakpoints, node.id] : breakpoints.filter((id: string) => id !== node.id))}/>{node.label}<small className="mono">{node.type}</small></label>)}</div>{!selectedFlow.nodes.some((node: Data) => !["start", "end"].includes(node.type)) && <small className="muted">这个流程只有开始与结束节点，没有可设断点的位置。</small>}</div>}</>}
        {modal.type === "asr" && <><div className="notice"><LockKeyhole size={16}/> 音频会原样转发到你填写的端点，本机不保存音频。端点须为 HTTPS，或本机 127.0.0.1。不内置语音合成权重，也不提供音色克隆。</div><div className="notice"><Mic size={16}/> <span>国内可直连的免费识别：<b>硅基流动</b>——地址 <code>https://api.siliconflow.cn/v1</code>、模型 <code>FunAudioLLM/SenseVoiceSmall</code>（或 <code>TeleAI/TeleSpeechASR</code>、<code>Qwen/Qwen3-ASR-1.7B</code>），用同一个 Key（需实名）。本机也能做：用 FunASR / SenseVoice 起一个 OpenAI 兼容的转写服务。</span></div><Field label="名称"><input autoFocus required value={form.name} onChange={event => update("name", event.target.value)}/></Field><Field label="API 基地址" hint="转写请求会发往「基地址 + /audio/transcriptions」"><input required value={form.baseUrl} onChange={event => update("baseUrl", event.target.value)} placeholder="https://api.openai.com/v1"/></Field><Field label="模型标识" hint="服务提供的真实 ASR 模型名，例如 whisper-1"><input required value={form.model} onChange={event => update("model", event.target.value)}/></Field><Field label="API Key（存进本机 .env 文件）" hint="写进本机数据目录下的 .env（明文，你自己可以打开编辑），重启后仍然有效；界面上不回显，导出的备份里也不含它。已有密钥留空则保留。"><input type="password" autoComplete="off" value={form.apiKey || ""} onChange={event => update("apiKey", event.target.value)}/></Field>{form.builtin && (form.consoleUrl || form.docsUrl) ? <div className="field-links">{form.consoleUrl ? <button type="button" className="text-button" onClick={() => window.open(String(form.consoleUrl), "_blank")}><ExternalLink size={13}/>还没有 Key？去官网申请</button> : null}{form.docsUrl ? <button type="button" className="text-button" onClick={() => window.open(String(form.docsUrl), "_blank")}>接入文档</button> : null}</div> : null}<Field label="或使用环境变量" hint="例如 NEXCORE_ASR_KEY"><input value={form.keyEnv || ""} onChange={event => update("keyEnv", event.target.value)}/></Field>{audioProviders.length ? <Field label="从已配置模型导入" hint="只列出声明了「语音识别」能力的模型。">
  <select value="" onChange={event => { const picked = providers.find(provider => provider.id === event.target.value); if (!picked) return; update("baseUrl", picked.baseUrl); update("model", picked.model); if (picked.name && !form.name) update("name", picked.name); }}>
    <option value="">选择一个已配置的语音模型…</option>
    {audioProviders.map(provider => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>)}
  </select>
</Field> : <small className="muted">模型页里给某个端点勾上「语音识别」能力后，这里可以直接导入它的地址与模型名。</small>}
<Field label="领域热词（可选）" hint="人名、产品名、缩写等专有名词，逗号或换行分隔。按 OpenAI 兼容的 prompt 字段随音频发出；端点不认这个字段时会被忽略，不会报错。"><textarea value={form.hotwords || ""} onChange={event => update("hotwords", event.target.value)} placeholder="NexCode，MCP，向量检索"/></Field><div className="checkboxes"><label><input type="checkbox" checked={form.enabled !== false} onChange={event => update("enabled", event.target.checked)}/>启用此端点</label></div></>}
        {modal.type === "rename" && <Field label="对话名称" hint="只改列表与标题里显示的名字；消息内容和工作区里的文件都不动。"><input autoFocus required maxLength={80} value={form.title || ""} onChange={event => update("title", event.target.value)}/></Field>}
        <div className="modal-footer"><button type="button" onClick={() => setModal(null)}>取消</button><button className="primary" type="submit" disabled={busy}>{busy ? "处理中…" : modal.type === "runflow" ? "启动运行" : modal.type === "rename" ? "保存名称" : "保存"}</button></div>
      </form>}
      {/*
        审批弹窗：有操作需要确认时**主动弹出来**，不用用户自己盯着对话页。

        与对话页那张卡片的关系：弹窗是「通知」，卡片是「待办」——
        弹窗关掉（「稍后处理」）不等于放弃这次确认，卡片还在那里，队列也还等着。
        执行命令这一条不给「记住」的选项，理由与卡片上一致：一劳永逸放行等于拆掉护栏。
      */}
      {modal.type === "inbox" && <>
        <h2>需要你</h2>
        {approvals.length === 0 && <p className="muted">所有请求都已处理。</p>}
        <div className="approval-list">{approvals.map(item => <button key={item.id} onClick={() => setModal({ ...item, type: "approval" })}>
          <ShieldCheck size={18}/><span><strong>{item.args?.screenShare ? "共享屏幕信息" : item.inline ? "确认电脑操作" : toolTitles[item.tool] || item.tool}</strong><small>{approvalSource(item)} · {time(item.createdAt)}</small></span><ChevronRight size={16}/>
        </button>)}</div>
      </>}
      {modal.type === "approval" && <p className="muted">{approvalSource(modal)} · {time(modal.createdAt)}</p>}
      {modal.type === "approval" && modal.inline === true && <>
        <h2>{modal.args?.screenShare ? "允许向远程模型共享屏幕信息吗？" : "电脑上的这一步需要你确认"}</h2>
        <p className="mono plan-modal-line">{String(modal.args?.line || "")}</p>
        {modal.args?.reason ? <p className="muted">原因：{String(modal.args.reason)}</p> : null}
        <div className="notice warn"><ShieldAlert size={16}/>{modal.args?.screenShare ? "拒绝后将停止本次规划，不会截屏。" : "批准后才会执行。拒绝后规划可以换一条路，拒绝三次后停止。直接下发的命令会立即停止。"}</div>
        <div className="modal-footer">
          <button onClick={() => setModal(null)}>稍后处理</button>
          <button onClick={() => approvalAction(modal, "denied")}>{modal.args?.screenShare ? "拒绝共享" : "拒绝这一行"}</button>
          <button className="primary" onClick={() => approvalAction(modal, "approved")}>{modal.args?.screenShare ? "仅允许本次规划" : "允许这一行"}</button>
        </div>
      </>}
      {modal.type === "approval" && modal.inline !== true && <>
        <h2>有一步操作需要你确认</h2>
        <p>{toolTitles[modal.tool] || modal.tool}{modal.args?.path ? ` · ${modal.args.path}` : ""}</p>
        <div className="notice warn"><ShieldAlert size={16}/> 只批准当前显示的操作。内容变化后需要重新确认。不设过期时间，直到你批准、拒绝或终止任务。</div>
        <details open><summary>操作详情</summary><pre>{JSON.stringify(modal.args, null, 2)}</pre></details>
        <div className="modal-footer">
          <button onClick={() => setModal(null)}>稍后处理</button>
          <button onClick={() => act(async () => { await api(`/runs/${modal.runId}/approve`, "POST", { approvalId: modal.id, decision: "denied" }); setModal(null); await reload(); })}>拒绝并停止</button>
          {modal.tool === "builtin_run_command" ? null : <button onClick={() => act(async () => { await api(`/runs/${modal.runId}/approve`, "POST", { approvalId: modal.id, decision: "approved", remember: "run" }); setModal(null); await reload(); setToast("本对话内不再询问这个工具"); })}>本对话内自动批准</button>}
          <button className="primary" onClick={() => act(async () => { await api(`/runs/${modal.runId}/approve`, "POST", { approvalId: modal.id, decision: "approved" }); setModal(null); await reload(); })}>{modal.tool === "builtin_run_command" ? "批准这条命令并执行" : "批准此次操作"}</button>
        </div>
      </>}
      {modal.type === "file" && <>
        <h2>{fileView?.name || fileView?.path || "文件"}</h2>
        {fileView?.absolute && <p className="mono file-absolute">{String(fileView.absolute)}</p>}
        {fileView?.loading && <p className="muted">正在读取…</p>}
        {fileView?.error && <div className="notice warn"><HelpCircle size={16}/>{String(fileView.error)}</div>}
        {fileView?.binary && <p className="muted">这是二进制文件（{(fileView.bytes / 1024).toFixed(1)} KB），不能在这里预览。</p>}
        {fileIsHtml && <div className="file-view-tabs"><button className={filePreviewMode === "web" ? "active" : ""} onClick={() => setFilePreviewMode("web")}>网页预览</button><button className={filePreviewMode === "source" ? "active" : ""} onClick={() => setFilePreviewMode("source")}>源代码</button></div>}
        {fileIsHtml && filePreviewMode === "web"
          ? <><iframe className="html-preview" title="本地 HTML 预览" sandbox="allow-scripts allow-forms allow-modals" referrerPolicy="no-referrer" srcDoc={String(fileView?.text || "")}/><small className="muted">预览在隔离沙箱中运行。依赖本地相对路径的脚本或样式可能无法加载。</small></>
          : typeof fileView?.text === "string" && <pre className="file-preview">{fileView.text || "（空文件）"}</pre>}
        {fileView?.truncated && <small className="muted">文件较大，这里只显示前 512 KB。</small>}
        <div className="modal-footer">
          <button onClick={() => setModal(null)}>关闭</button>
          <button onClick={() => copyPath(String(fileView?.absolute || fileView?.path || ""))}>复制路径</button>
          {shellBridge && fileView?.absolute && <button onClick={() => act(async () => {
            await shellBridge.showItem(String(fileView.absolute), fileWorkspace, Boolean(fileView.allowExternal));
            setToast("已在文件资源管理器中定位");
          })}><Folder size={14}/>所在位置</button>}
          {shellBridge && fileView?.absolute && <button className="primary" onClick={() => act(async () => {
            await shellBridge.openPath(String(fileView.absolute), fileWorkspace, Boolean(fileView.allowExternal));
            setToast("已交给系统默认程序打开");
          })}>用默认程序打开</button>}
        </div>
      </>}
      {modal.type === "assistant-settings" && <>
        <h2>本机助手设置</h2>
        <div className="mobile-settings-fields">
          <Field label="智能体"><select aria-label="手机智能体" disabled={Boolean(active)} value={agentId} onChange={event => chooseAgent(event.target.value)}>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></Field>
          <Field label="模型"><select aria-label="手机模型" disabled={Boolean(active)} value={providerId} onChange={event => chooseProvider(event.target.value)}>
            <option value="">{selectableChatProviders.length ? "默认模型" : "选择免费模型Auto"}</option>
            <option value={FREE_AUTO}>免费模型Auto</option>
            {selectableChatProviders.map((provider: Data) => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>)}
          </select></Field>
          <Field label="权限" hint="部分权限只能修改当前任务的子工作区；完全权限可修改电脑总工作区内的所有任务目录，但不能离开总工作区。">
            <select aria-label="手机权限" disabled={Boolean(active)} value={accessMode === "root" ? "root" : "workspace"} onChange={event => {
              const next = event.target.value as "workspace" | "root";
              if (next === "root" && !window.confirm("完全权限会自动通过审批，并允许修改电脑总工作区内其他任务的文件。确定开启吗？")) { event.target.value = accessMode; return; }
              setAccessMode(next);
              setToast(next === "root" ? "完全权限：仅限电脑总工作区内" : "部分权限：仅限当前子工作区");
            }}>
              <option value="workspace">部分权限 · 当前子工作区</option>
              <option value="root">完全权限 · 电脑总工作区</option>
            </select>
          </Field>
        </div>
        <div className="clipboard-actions" aria-label="文本输入剪贴板">
          <button onClick={() => void inputClipboard("copy")}><Copy size={13}/>复制</button>
          <button onClick={() => void inputClipboard("cut")}><Pencil size={13}/>剪切</button>
          <button onClick={() => void inputClipboard("paste")}><FileText size={13}/>粘贴</button>
        </div>
        <button className="notification-enable" onClick={() => void requestTaskNotifications(true).then(() => setToast("已请求系统通知权限；任务在后台结束时会提醒"))}><Bell size={14}/>开启完成通知</button>
        <button className="notification-enable" onClick={() => { setBrowserUrl(""); setModal({ type: "browser" }); }}><ExternalLink size={14}/>打开内置浏览器</button>
        {active && <div className="notice warn"><ShieldAlert size={16}/>任务运行中，模型、智能体和权限已锁定；结束后可修改。</div>}
        <div className="modal-footer"><button className="primary" onClick={() => setModal(null)}>完成</button></div>
      </>}
      {modal.type === "browser" && <>
        <h2>内置浏览器</h2>
        <form className="browser-bar" onSubmit={event => { event.preventDefault(); const next = browserUrl.trim(); if (!/^https?:\/\//i.test(next)) { setToast("请输入 http:// 或 https:// 地址"); return; } setBrowserUrl(next); }}>
          <input autoFocus aria-label="网页地址" value={browserUrl} onChange={event => setBrowserUrl(event.target.value)} placeholder="https://example.com"/>
          <button type="submit">打开</button>
        </form>
        {browserUrl ? <>
          {shellBridge
            ? React.createElement("webview", { key: browserUrl, className: "browser-frame", src: browserUrl })
            : <iframe className="browser-frame" title="内置浏览器网页" src={browserUrl} sandbox="allow-scripts allow-forms allow-popups allow-downloads" referrerPolicy="no-referrer"/>}
          <small className="muted">{shellBridge ? "应用内浏览器使用独立浏览进程，不受网站 iframe 限制。" : "网页模式受网站 X-Frame-Options 限制；页面空白时请用系统浏览器。"}</small>
        </> : <div className="browser-empty"><ExternalLink size={28}/><p>输入网址，或直接点对话里的网页链接。</p></div>}
        <div className="modal-footer">
          <button onClick={() => setModal(null)}>关闭</button>
          {browserUrl && <button onClick={() => { try { const next = new URL(browserUrl); if (["http:", "https:"].includes(next.protocol)) window.open(next.href, "_blank", "noopener,noreferrer"); } catch { setToast("网址格式不正确"); } }}>用系统浏览器打开<ExternalLink size={13}/></button>}
        </div>
      </>}
      {modal.type === "network" && <><h2>允许访问外部网络？</h2><p>远程模型会收到系统指令、历史对话、选中的知识片段和记忆。MCP 探测会访问你配置的端点。</p><div className="notice warn">关闭后将中断正在进行的远程模型请求，不影响本地模型与知识检索。</div><div className="modal-footer"><button onClick={() => setModal(null)}>保持离线</button><button className="primary" onClick={() => act(async () => { await api("/settings", "PUT", { network: true }); await reload(); setModal(null); })}>明确允许联网</button></div></>}
      {modal.type === "document" && <><h2>{modal.doc.title}</h2><Badge tone="good">本地原文 · {modal.doc.chunks} 个片段</Badge><pre className="document-content">{modal.doc.content}</pre></>}
      {modal.type === "result" && <><h2>{modal.title}</h2><pre>{JSON.stringify(modal.result, null, 2)}</pre></>}
      {modal.type === "install" && <><h2>安装 {modal.plugin.name}</h2><p>{modal.plugin.description}</p><Field label="请求的权限"><code>{modal.plugin.permissions.join(", ") || "无额外权限"}</code></Field><Field label="完整技能内容"><pre>{modal.plugin.body}</pre></Field><p className="muted">仅安装内置文本模板，无脚本、无网络、无第三方代码。</p><div className="modal-footer"><button onClick={() => setModal(null)}>取消</button><button className="primary" onClick={() => act(async () => { await api("/plugins/install", "POST", { id: modal.plugin.id, confirm: true }); await pageData(); setModal(null); })}>确认安装</button></div></>}
      {modal.type === "delete" && <div className="delete-confirm">
        <h2>{deleteRuns.length ? "还有没结束的任务" : deletePath.startsWith("/projects/") ? "删除项目？" : "删除本地记录？"}</h2>
        <p>{deletePath.startsWith("/projects/") ? `项目「${modal.name}」下的对话、运行记录、事件与工具回执都会一起删掉。项目工作区默认保留；需要连文件夹一起删除时，请勾选下面选项。` : deletePath.startsWith("/sessions/") ? "这个对话的消息、运行记录、事件与工具回执都会一起删掉。工作区默认保留；需要连文件夹一起删除时，请勾选下面选项。" : deletePath.startsWith("/providers/") ? "会从模型列表里移除这个端点，并清掉内存里保存的 API Key。已经产生的对话与用量记录不受影响。" : "将从应用数据库移除「" + modal.name + "」。这不会删除原始导入文件，但应用记录无法撤销。"}</p>
        {deleteRuns.length > 0 && <div className="notice warn"><ShieldAlert size={16}/>{deleteRuns.length} 个运行停在「{deleteRuns.map(run => statusText[run.status]).join("、")}」。继续删除会先强制结束它们，这些任务不会再有结果。</div>}
        {(deletePath.startsWith("/sessions/") || deletePath.startsWith("/projects/")) && <label className="delete-workspace">
          <input type="checkbox" checked={Boolean(modal.deleteWorkspace)} onChange={event => setModal({ ...modal, deleteWorkspace: event.target.checked })}/>
          <span>同时删除工作区文件夹及其中全部文件（不可恢复）<small className="mono">{modal.workspace || currentSession?.workspace || status.workspace}</small></span>
        </label>}
        <div className="modal-footer"><button onClick={() => setModal(null)}>取消</button><button className="danger" onClick={() => act(async () => { const deleteWorkspace = Boolean(modal.deleteWorkspace); const deletingProject = modal.path === `/projects/${projectId}`; const result = await api(modal.path, "DELETE", { force: deleteRuns.length > 0, deleteWorkspace }); if (modal.path.startsWith("/projects/")) await desktopShell()?.closeProjectWindows(String(modal.path.slice("/projects/".length))); if (result.workspaceDeleted) setToast(`记录与工作区已删除：${result.workspacePath}`); else if (result.workspaceReason) setToast(`记录已删除；工作区保留：${result.workspaceReason}`); if (modal.path === `/sessions/${sessionId}` || deletingProject) { setSessionId(""); setProjectId(""); setRunId(""); setMessages([]); setEvents([]); setLive(""); if (deletingProject) setWorkspace(""); } setModal(null); await Promise.all([reload(), pageData()]); })}>{deleteRuns.length ? "强制结束并删除" : "确认删除"}</button></div>
      </div>}
      {modal.type === "export" && <><h2>导出前请确认内容</h2><p>导出不包含 API Key，但会包含对话、知识引用、工具参数与产物。分享前请检查其中的私人信息。</p><div className="modal-footer"><button onClick={() => setModal(null)}>取消</button><button className="primary" onClick={() => act(async () => { download(modal.name, await api(modal.path)); setModal(null); })}>确认导出</button></div></>}
      {modal.type === "versions" && <><h2>版本历史</h2><p>每次保存或回滚都会生成一个不可变快照。选择一个版本，可以看到它与当前定义的差异；回滚不会删除任何历史，只会生成一个新的当前版本。</p>{modal.versions.length ? <div className="run-list">{modal.versions.map((item: Data, index: number) => <button key={item.id} className={versionDetail?.id === item.id ? "selected" : ""} onClick={() => act(async () => setVersionDetail(await api(`/${modal.collection}/${modal.flowId}/versions/${item.id}`)))}><span className="run-icon"><Clock3 size={16}/></span><span><strong>{item.name}</strong><small>{item.nodes} 个节点 · {new Date(item.createdAt).toLocaleString()}</small></span>{index === 0 ? <Badge tone="good">当前</Badge> : <b className="mono">v{item.version}</b>}</button>)}</div> : <Empty icon={Clock3} title="尚无版本快照" detail="保存一次工作流后，这里会出现可回滚的历史版本。"/>}{versionDetail && <div className="version-diff"><div className="table-title"><h3>v{versionDetail.definition.version} 相对当前定义<span>{versionDetail.diff.length} 处差异</span></h3></div>{versionDetail.diff.length ? <ul>{versionDetail.diff.map((change: Data, index: number) => <li key={index}><b className={change.kind}>{{ renamed: "重命名", added: "新增", removed: "删除", changed: "修改", reordered: "顺序" }[change.kind as string] || change.kind}</b><span>{change.label}</span><small>{change.detail}</small></li>)}</ul> : <p className="muted">该版本与当前定义完全一致。</p>}<div className="modal-footer"><button onClick={() => setModal(null)}>关闭</button><button className="primary" disabled={busy || versionDetail.diff.length === 0} onClick={() => act(async () => { const saved = await api(`/${modal.collection}/${modal.flowId}/restore`, "POST", { versionId: versionDetail.id }); setSelectedFlow(saved); await pageData(); setModal(null); setToast(`已回滚到 v${versionDetail.definition.version}，并生成新的当前版本 v${saved.version}`); })}>回滚到此版本</button></div></div>}</>}
      {modal.type === "trial" && <><h2>单步试跑 · {selectedFlow?.nodes[modal.nodeIndex]?.label || "节点"}</h2><p>不建会话、不写运行记录、不落检查点，失败不会污染正式轨迹。模型节点会产生真实费用并计入用量，同时受单日预算约束。</p><Field label={"样本输入（对应 {{input}}）"}><textarea rows={4} value={form.input || ""} onChange={event => update("input", event.target.value)}/></Field>{modal.nodeIndex > 0 && <Field label="起点" hint="默认只跑这一个节点；改成更早的节点，就从那里一路串行跑过来，省去手工搬运上游结果"><select aria-label="试跑起点" value={Number(form.from ?? modal.nodeIndex)} onChange={event => update("from", Number(event.target.value))}>{selectedFlow?.nodes.slice(0, modal.nodeIndex + 1).map((node: Data, index: number) => <option key={node.id} value={index}>{index === modal.nodeIndex ? `只跑这一个（第 ${index + 1} 个节点）` : `从第 ${index + 1} 个「${node.label}」开始`}</option>)}</select></Field>}{Number(form.from ?? modal.nodeIndex) === modal.nodeIndex && selectedFlow?.nodes[modal.nodeIndex]?.type !== "start" && <Field label={"上游结果（对应 {{previous}}）"}><textarea rows={4} value={form.previous || ""} onChange={event => update("previous", event.target.value)}/></Field>}{trialResult?.stopped && <p className="trial-stopped">{trialResult.stopped}</p>}{trialResult && trialResult.steps?.length && trialResult.steps.length > 1 ? <div className="trial-result"><div className="table-title"><h3>逐节点结果<span>{trialResult.steps.length} 个节点 · 合计 {trialResult.duration} ms · {trialResult.tokens} tokens · {money(trialResult.cost)}</span></h3></div>{trialResult.steps.map((step: Data, index: number) => <div className="trial-step" key={index}><div className="table-title"><h4>{index + 1}. {step.label}<small>{step.type} · {step.duration} ms · {step.tokens} tokens · {money(step.cost)}</small></h4></div><pre>{step.output || "（空输出）"}</pre></div>)}</div> : null}{trialResult && <div className="trial-result"><div className="table-title"><h3>{trialResult.steps?.length > 1 ? "终点输出" : "节点输出"}<span>{trialResult.duration} ms · {trialResult.tokens} tokens · {money(trialResult.cost)}</span></h3></div><pre>{trialResult.output || "（空输出）"}</pre></div>}<div className="modal-footer"><button onClick={() => setModal(null)}>关闭</button><button className="primary" disabled={busy || !String(form.input || "").trim()} onClick={() => act(async () => setTrialResult(await api(`/${modal.collection}/${modal.flowId}/nodes/${modal.nodeIndex}/trial`, "POST", { input: form.input, previous: form.previous, from: Number(form.from ?? modal.nodeIndex) })))}>{busy ? "运行中…" : "运行此节点"}</button></div></>}
      {modal.type === "resource" && resourceView && <>
        <h2>{String(resourceView.path).split("/").pop()}</h2>
        <p className="muted mono">{resourceView.path}</p>
        {resourceView.binary ? <p className="muted">二进制资源 · {size(resourceView.bytes)}。文件保持原样，没有执行。</p> : <pre className="document-content">{resourceView.text}{resourceView.truncated ? "\n…预览到此，下载可查看完整文件。" : ""}</pre>}
        <p className="muted">这是技能包里的资源文件，按需读取显示。它<b>不会自动进上下文</b>——要让模型看到，需要你把内容贴给它，或把这个文件放进对话的工作区。</p>
        <div className="modal-footer">{!resourceView.binary && <button onClick={() => void writeClipboardText(String(resourceView.text)).then(() => setToast("已复制"), () => setToast("浏览器拒绝了剪贴板访问，请手动选中复制"))}>复制预览</button>}<button onClick={() => void downloadResource(String(resourceView.pluginId), resourceView.path)}><Download size={14}/>下载完整文件</button><button className="primary" onClick={() => { setModal(null); setResourceView(null); }}>关闭</button></div>
      </>}
      {modal.type === "skill" && skillPreview && <>
        <h2>安装技能「{skillPreview.preview.name}」？</h2>
        <p>{skillPreview.preview.description}</p>
        {skillPreview.preview.whenToUse ? <Field label="什么时候用它"><code>{skillPreview.preview.whenToUse}</code></Field> : null}
        <div className="asset-details">
          <span>来源文件</span><b>{skillPreview.preview.fileName || "（未命名）"}</b>
          <span>版本 · 作者</span><b>{skillPreview.preview.version || "未声明"} · {skillPreview.preview.author || "未声明"}</b>
          <span>正文大小</span><b>{size(skillPreview.preview.bodyBytes)}</b>
          <span>声明的工具</span><b>{skillPreview.preview.tools?.length ? skillPreview.preview.tools.join(" · ") : "无"}</b>
          <span>声明的权限</span><b>{skillPreview.preview.permissions?.length ? skillPreview.preview.permissions.join(" · ") : "无"}</b>
          <span>资源文件</span><b>{skillPreview.preview.resources?.length ? `${skillPreview.preview.resources.length} 个 · ${skillPreview.preview.resources.slice(0, 8).map((item: Data) => item.path).join("、")}${skillPreview.preview.resources.length > 8 ? " 等" : ""}` : "无"}</b>
        </div>
        {(skillPreview.preview.warnings?.length || skillPreview.skipped?.length) ? <div className="notice warn"><ShieldAlert size={16}/><span>{[...(skillPreview.preview.warnings || []), ...(skillPreview.skipped?.length ? [`已跳过 ${skillPreview.skipped.length} 个系统条目：${skillPreview.skipped.slice(0, 3).join("、")}`] : [])].join("；")}</span></div> : null}
        <details><summary>看一眼前 600 字正文</summary><pre>{skillPreview.preview.bodyPreview}</pre></details>
        <p className="muted">用 /{skillPreview.preview.name} 唤起正文。资源文件原样保存，可按需查看或下载；其中的脚本不会自动执行。</p>
        <div className="modal-footer"><button onClick={() => { setModal(null); setSkillPreview(null); }}>取消</button><button className="primary" disabled={busy} onClick={() => void installUploadedSkill()}>{busy ? "安装中…" : "确认安装"}</button></div>
      </>}
      {modal.type === "project" && <>
        <h2>新建项目</h2>
        <p>同一项目的多个对话和窗口会共享一个工作区、项目文件和长期记忆。</p>
        <Field label="项目名称"><input autoFocus value={form.title || ""} onChange={event => update("title", event.target.value)} placeholder="例如：NexCode 2.6 发布" maxLength={80}/></Field>
        <Field label="项目工作区（可选）"><input value={form.workspace || ""} onChange={event => update("workspace", event.target.value)} placeholder="留空自动创建；也可以填写已有文件夹"/><small>同一项目的所有窗口都会使用这个文件夹。</small></Field>
        <div className="modal-footer"><button onClick={() => setModal(null)}>取消</button><button className="primary" disabled={busy || !String(form.title || "").trim()} onClick={() => void act(createProject)}><Plus size={14}/>创建并开始</button></div>
      </>}
      {modal.type === "rootWorkspace" && <>
        <h2>默认工作区根目录</h2>
        <p>每个新对话会在这个目录下自动创建独立子目录。已有对话继续使用原来的工作区，不会被搬家。</p>
        <WorkspacePicker value={workspaceDraft} onChange={setWorkspaceDraft} defaultPath={status.workspace || ""} recent={[...new Set(sessions.map(session => String(session.workspace || "")).filter(Boolean))]} onCancel={() => setModal(null)} onConfirm={async path => {
          const result = await api("/workspace-root", "PUT", { workspace: path });
          setStatus({ ...status, workspace: result.workspace });
          setModal(null);
          setToast(`默认工作区根目录已改为 ${result.workspace}`);
        }}/>
      </>}
      {modal.type === "workspace" && <>
        <h2>这个对话在哪个文件夹里干活？</h2>
        <p>文件和项目记忆保存在所选目录。这个对话会一直沿用该目录。</p>
        <WorkspacePicker value={workspaceDraft} onChange={setWorkspaceDraft} defaultPath={status.workspace || ""} recent={[...new Set(sessions.map(session => String(session.workspace || "")).filter(Boolean))]} onCancel={() => setModal(null)} onConfirm={async path => { if (!modal.newChat && sessionId) await api(`/sessions/${sessionId}`, "PUT", { workspace: path }); else { setSessionId(""); setRunId(""); setMessages([]); setEvents([]); setLive(""); go("chat"); } setWorkspace(path); setModal(null); setToast(path ? `工作区已设为 ${path}` : "已选择应用默认工作区"); }}/>
      </>}
      {modal.type === "workspaceCleanup" && <WorkspaceCleanup onClose={() => setModal(null)} onToast={setToast} onChanged={() => Promise.all([reload(), pageData()])}/>}
      {modal.type === "providerTemplates" && <ProviderTemplatePicker presets={presets} onClose={() => setModal(null)} onPick={preset => { setModal(null); addFromPreset(preset); }} onCustom={() => { setModal(null); open("provider", { name: "", baseUrl: "http://127.0.0.1:11434/v1", model: "", apiKey: "", keyEnv: "", inputPrice: 0, outputPrice: 0, enabled: true, capabilities: ["chat"] }); }}/>}
    </section></div>}
    {command && <div className="modal-overlay" onMouseDown={event => { if (event.target === event.currentTarget) setCommand(false); }}><div className="command-modal" role="dialog" aria-label="命令面板" aria-modal="true"><div className="modal-brand command-brand"><img src="/logo.svg" alt=""/><span>NexCode</span></div><div className="command-search"><Search size={19}/><input autoFocus placeholder="搜索页面、动作、智能体与模型…" value={commandQuery} onChange={event => setCommandQuery(event.target.value)}/><kbd>Esc</kbd></div>{[...new Set(matchedCommands.map(item => item.group))].map(group => <div className="command-group" key={group}><div className="nav-label">{group}</div>{matchedCommands.filter(item => item.group === group).map(item => <button key={item.id} onClick={() => { item.run(); setCommand(false); setCommandQuery(""); }}><item.icon size={17}/>{item.label}<ArrowUpRight size={14}/></button>)}</div>)}</div></div>}
  </div>;
}
function ProviderTemplatePicker({ presets, onPick, onCustom, onClose }: { presets: Data[]; onPick: (preset: Data) => void; onCustom: () => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const filtered = presets.filter(preset => {
    const text = `${preset.name} ${preset.baseUrl} ${preset.note || ""}`.toLowerCase();
    return !query.trim() || text.includes(query.trim().toLowerCase());
  });
  const groups = [
    ["免费额度", filtered.filter(preset => preset.free && !preset.local)],
    ["云端服务", filtered.filter(preset => !preset.free && !preset.local)],
    ["本机服务", filtered.filter(preset => preset.local)]
  ] as const;
  return <div className="provider-template-picker">
    <h2>选择模型供应商</h2>
    <p>选中模板后会自动填好接口地址、环境变量名和示例模型。API Key 与单价仍由你确认，不会预置任何凭据。</p>
    <div className="search-field"><Search size={15}/><input autoFocus aria-label="搜索供应商模板" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索供应商、地址或用途"/></div>
    <div className="provider-template-results">
      {groups.map(([label, items]) => items.length ? <section key={label} className="provider-template-group">
        <div className="table-title"><h3>{label}</h3><span>{items.length}</span></div>
        <div className="provider-template-grid">{items.map(preset => <button key={preset.id} className="provider-template-card" onClick={() => onPick(preset)}>
          <span className="tile-icon">{preset.local ? <Terminal size={17}/> : <Layers size={17}/>}</span>
          <span><strong>{preset.name}</strong><small className="mono">{preset.sampleModel || preset.baseUrl}</small><small>{preset.note}</small></span>
          <ChevronRight size={15}/>
        </button>)}</div>
      </section> : null)}
      {!filtered.length && <p className="inspect-note">没有匹配的模板。可以换个关键词，或使用自定义端点。</p>}
    </div>
    <div className="modal-footer"><button onClick={onClose}>取消</button><button onClick={onCustom}>自定义端点</button></div>
  </div>;
}

function WorkspaceCleanup({ onClose, onToast, onChanged }: { onClose: () => void; onToast: (message: string) => void; onChanged: () => Promise<unknown> }) {
  const [inventory, setInventory] = useState<Data | null>(null);
  const [busy, setBusy] = useState("");
  const load = async () => setInventory(await api("/workspaces"));
  useEffect(() => { void load().catch(error => onToast(error instanceof Error ? error.message : String(error))); }, []);
  const items: Data[] = inventory?.items || [];
  const active = items.filter(item => item.kind === "active");
  const orphan = items.filter(item => item.kind === "orphan");
  async function clean(item: Data, mode: "initialize" | "delete") {
    const message = mode === "initialize"
      ? `清空「${item.name}」中的全部文件，并重建为空目录？对话记录会保留。`
      : `永久删除「${item.name}」目录及其中全部文件？这一步不可恢复。`;
    if (!window.confirm(message)) return;
    setBusy(item.path);
    try {
      await api("/workspaces/cleanup", "POST", { path: item.path, mode, confirm: true });
      onToast(mode === "initialize" ? `已初始化「${item.name}」` : `已删除「${item.name}」`);
      await Promise.all([load(), onChanged()]);
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  }
  async function cleanAllOrphans() {
    const targets = orphan.filter(item => item.canDelete);
    if (!targets.length || !window.confirm(`永久删除 ${targets.length} 个已删除对话留下的工作区及其全部文件？这一步不可恢复。`)) return;
    setBusy("__all__");
    try {
      for (const item of targets) await api("/workspaces/cleanup", "POST", { path: item.path, mode: "delete", confirm: true });
      onToast(`已清理 ${targets.length} 个残留工作区`);
      await Promise.all([load(), onChanged()]);
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  }
  const card = (item: Data, deleted: boolean) => <article className="workspace-cleanup-item" key={item.path}>
    <div><strong>{item.name}</strong><code>{item.path}</code></div>
    <div className="workspace-cleanup-meta">
      <Badge tone={deleted ? "warn" : "good"}>{deleted ? "已删除对话的残留" : `${item.sessions.length} 个对话在用`}</Badge>
      {item.locked && <span>任务执行中，暂不可清理</span>}
    </div>
    {!deleted && item.sessions.length > 0 && <small>{item.sessions.map((session: Data) => session.title).join("、")}</small>}
    <div className="button-row">
      <button disabled={Boolean(busy) || !item.canInitialize} onClick={() => void clean(item, "initialize")}>{busy === item.path ? "处理中…" : "清空并初始化"}</button>
      {deleted && <button className="danger" disabled={Boolean(busy) || !item.canDelete} onClick={() => void clean(item, "delete")}>删除目录</button>}
    </div>
  </article>;
  return <div className="workspace-cleanup">
    <h2>工作区清理</h2>
    <p>清空只删除文件夹里的文件，不动对话记录；删除目录只用于已经没有对话引用的残留项目。应用根目录和系统目录始终受保护。</p>
    <div className="workspace-cleanup-root"><Folder size={15}/><span>默认根目录<code>{inventory?.root || "读取中…"}</code></span></div>
    {!inventory ? <div className="workspace-cleanup-loading">正在读取工作区…</div> : <>
      <section className="workspace-cleanup-group"><div className="table-title"><h3>正在使用</h3><span>{active.length}</span></div>{active.length ? active.map(item => card(item, false)) : <p className="inspect-note">没有正在使用的项目工作区。</p>}</section>
      <section className="workspace-cleanup-group"><div className="table-title"><h3>已删除对话的残留</h3><div className="workspace-cleanup-actions"><span>{orphan.length}</span>{orphan.some(item => item.canDelete) && <button className="text-button danger" disabled={Boolean(busy)} onClick={() => void cleanAllOrphans()}>{busy === "__all__" ? "正在清理…" : "删除全部残留"}</button>}</div></div>{orphan.length ? orphan.map(item => card(item, true)) : <p className="inspect-note">没有发现残留工作区。</p>}</section>
    </>}
    <div className="modal-footer"><button className="primary" onClick={onClose}>完成</button></div>
  </div>;
}

function PageHeader({ label, detail, action }: { label: string; detail: string; action?: React.ReactNode }) { return <div className="page-header"><div><h1>{label}</h1><p>{detail}</p></div>{action}</div>; }
const nativeApp = Boolean((window as Window & { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.());
const pairedMobile = (() => {
  try { return localStorage.getItem("nexcore-mobile-device") === "1" && Boolean(localStorage.getItem("nexcore-mobile-token")); }
  catch { return false; }
})();
const showScanner = new URLSearchParams(location.search).get("scan") === "1" || (nativeApp && !pairedMobile);
createRoot(document.getElementById("root")!).render(showScanner ? <PairScanner/> : <App/>);
