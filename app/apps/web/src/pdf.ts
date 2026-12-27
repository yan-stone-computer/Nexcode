/**
 * PDF 处理：需要第三方解析器的一块（另一块是抽文字的 pdftext，用 PDF.js）。
 *
 * 为什么这里不自己写：PDF 解析要对内容流、字体编码、对象流、交叉引用流与增量更新全部正确。
 * 只对简单文件有效的实现比不做更糟——用户会以为它可靠。所以合并、拆分、旋转这类**改动既有
 * PDF 结构**的操作交给 pdf-lib（MIT）。
 *
 * 这个模块由 main.tsx 动态 import：只有真正用到 PDF 工具时才下载，主包与首屏不受影响。
 * 注意「图片合成 PDF」没有走这里——那件事从零写一个写出器就够了，不需要为了它引依赖。
 */
import { PDFDocument, degrees } from "pdf-lib";

/** 加密的 PDF 直接按可读内容处理：工具只做页面搬运，不解密也不改写受保护的内容。 */
const load = (bytes: Uint8Array) => PDFDocument.load(bytes, { ignoreEncryption: true });

const pageSize = (doc: PDFDocument) => {
  const page = doc.getPage(0);
  return page ? `${page.getWidth().toFixed(0)}×${page.getHeight().toFixed(0)} pt` : "—";
};

/** 合并多个 PDF，按传入顺序追加页面。 */
export async function mergePdf(sources: { bytes: Uint8Array; name: string }[]) {
  const out = await PDFDocument.create();
  const details: [string, string][] = [];
  for (const source of sources) {
    const doc = await load(source.bytes);
    // 必须走 copyPages：它会把源文档的页面深拷贝过来并重编号对象，
    // 直接把源文档的 page 交给 addPage 会引用到另一个文档的对象表里。
    for (const page of await out.copyPages(doc, doc.getPageIndices())) out.addPage(page);
    details.push([source.name, `${doc.getPageCount()} 页 · 首页 ${pageSize(doc)}`]);
  }
  details.unshift(["合并结果", `${sources.length} 个文件 → ${out.getPageCount()} 页`]);
  return { bytes: await out.save(), pages: out.getPageCount(), details };
}

/**
 * 解析 "1-3,5,7-9" 这样的页码范围，返回 1 起算、去重且保持书写顺序的页码。
 * 越界与写错一律报错，不静默截断——用户按「第 12 页」去翻却拿到 10 页，比直接报错难查得多。
 */
export function parseRanges(spec: string, total: number) {
  const pages: number[] = [];
  for (const part of spec.split(/[,，;；\s]+/).filter(Boolean)) {
    const match = /^(\d+)(?:\s*[-–~至]\s*(\d+))?$/.exec(part);
    if (!match) throw new Error(`页码「${part}」看不懂，用 1-3,5,7-9 这种写法。`);
    const from = Number(match[1]), to = match[2] ? Number(match[2]) : from;
    if (from < 1 || to > total) throw new Error(`页码「${part}」超出范围：这份 PDF 共 ${total} 页。`);
    if (from > to) throw new Error(`页码「${part}」的起止反了。`);
    for (let page = from; page <= to; page++) if (!pages.includes(page)) pages.push(page);
  }
  if (!pages.length) throw new Error("没有选中任何页面，请填写页码或留空表示全部。");
  return pages;
}

/** 按选中的页码导出一个新 PDF（1 起算）。 */
export async function extractPdfPages(bytes: Uint8Array, spec: string) {
  const doc = await load(bytes);
  const total = doc.getPageCount();
  const pages = spec.trim() ? parseRanges(spec, total) : doc.getPageIndices().map(index => index + 1);
  const out = await PDFDocument.create();
  for (const page of await out.copyPages(doc, pages.map(page => page - 1))) out.addPage(page);
  return {
    bytes: await out.save(), pages,
    details: [
      ["原文档", `${total} 页`],
      ["导出", `${pages.length} 页（第 ${pages.join("、")} 页）`],
      ["尺寸", `${pageSize(doc)}（保持原尺寸，不缩放）`]
    ] as [string, string][]
  };
}

/** 每页导出一个独立 PDF。一次加载、一次遍历，不逐页重新解析整份文档。 */
export async function splitPdf(bytes: Uint8Array, spec: string) {
  const doc = await load(bytes);
  const total = doc.getPageCount();
  const pages = spec.trim() ? parseRanges(spec, total) : doc.getPageIndices().map(index => index + 1);
  const parts: { name: string; bytes: Uint8Array }[] = [];
  for (const number of pages) {
    const out = await PDFDocument.create();
    for (const page of await out.copyPages(doc, [number - 1])) out.addPage(page);
    parts.push({ name: `第${String(number).padStart(3, "0")}页.pdf`, bytes: await out.save() });
  }
  return { parts, total, pages };
}

/** 旋转页面。spec 留空表示全部页。角度按顺时针叠加到页面现有的旋转角上。 */
export async function rotatePdf(bytes: Uint8Array, spec: string, angle: number) {
  const doc = await load(bytes);
  const total = doc.getPageCount();
  const pages = spec.trim() ? parseRanges(spec, total) : doc.getPageIndices().map(index => index + 1);
  for (const number of pages) {
    const page = doc.getPage(number - 1);
    // 叠加而不是覆盖：页面本来就带 /Rotate 时直接覆盖会把它已有的方向弄丢。
    page.setRotation(degrees((((page.getRotation().angle + angle) % 360) + 360) % 360));
  }
  return {
    bytes: await doc.save(), pages,
    details: [
      ["文档", `${total} 页`],
      ["旋转", `${pages.length} 页 · 顺时针 ${angle}°`],
      ["页码", pages.length === total ? "全部页" : `第 ${pages.join("、")} 页`]
    ] as [string, string][]
  };
}
