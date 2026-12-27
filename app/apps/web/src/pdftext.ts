// PDF 抽文字：全项目第二处、也是最后一处引第三方解析器的地方。
// 之前一直不做，是因为这件事手写必错：内容流里的字体编码（WinAnsi、Identity-H）、ToUnicode CMap、
// 对象流与增量更新，任何一处猜错，抽出来的就是一堆看起来很像文字的乱码——
// 而它会直接进知识库索引，一个「只对简单 PDF 有效」的解析器比不做更糟。
// 所以这里用 PDF.js（Mozilla 的权威实现，Apache 2.0），和 pdf-lib 一样按需动态加载。
import * as pdfjs from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

// 解析放进 worker：大文件在页面线程上解析会把界面冻住，用户会以为崩溃了。
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export type PdfText = { text: string; format: "markdown"; details: [string, string][]; pages: number };

type Item = { str: string; transform: number[]; width: number; height: number; hasEOL?: boolean };

const isItem = (item: unknown): item is Item =>
  Boolean(item) && typeof item === "object" && typeof (item as { str?: unknown }).str === "string";

/**
 * 把一页的文字项拼成行。两处都要照顾：
 * - 换行：优先用 PDF.js 给的 hasEOL，没有就按 y 坐标是否跳变来断行；
 * - 空格：只在**横向空隙明显大于字号**时补一个，且绝不补在行首。
 *   绝大多数 PDF 的 str 里自带空格，中文排版则一个空格都不该有——
 *   无脑加空格会把中文拆散，无脑不加会让某些英文排版粘成一团，只能取这个折中。
 */
function joinItems(items: unknown[]): string {
  const lines: string[] = [];
  let line = "", last: Item | null = null;
  for (const raw of items) {
    if (!isItem(raw)) continue;
    const item = raw;
    if (last && Math.abs(item.transform[5] - last.transform[5]) > 2) { if (line.trim()) lines.push(line.trim()); line = ""; }
    else if (last) {
      const gap = item.transform[4] - (last.transform[4] + last.width);
      if (gap > 0.3 * Math.max(last.height, item.height, 1) && line && !line.endsWith(" ") && !item.str.startsWith(" ")) line += " ";
    }
    line += item.str;
    last = item;
    if (item.hasEOL) { if (line.trim()) lines.push(line.trim()); line = ""; last = null; }
  }
  if (line.trim()) lines.push(line.trim());
  return lines.join("\n");
}

export async function pdfToText(bytes: Uint8Array, fileName: string): Promise<PdfText> {
  // destroy 在加载任务上而不在文档代理上：worker 是任务开出来的，销毁也得由任务收。
  const task = pdfjs.getDocument({ data: bytes, disableAutoFetch: true });
  const doc = await task.promise;
  try {
    const pages = doc.numPages;
    const blocks: string[] = [];
    const empty: number[] = [];
    let characters = 0;
    for (let index = 1; index <= pages; index++) {
      const page = await doc.getPage(index);
      const content = await page.getTextContent();
      const text = joinItems(content.items as unknown[]);
      page.cleanup();
      if (!text.trim()) { empty.push(index); continue; }
      characters += text.replace(/\s/g, "").length;
      blocks.push(`## 第 ${index} 页\n\n${text}`);
    }
    if (!blocks.length) {
      throw new Error(`${fileName}：${pages} 页里没有抽到任何文字。这通常是扫描件或纯图片 PDF——它只有图像、没有文本层，本项目不做 OCR，也没有把页面交给视觉模型识别的路子。`);
    }
    const details: [string, string][] = [
      ["页数", `${pages} 页`],
      ["抽到文字", `${blocks.length} 页 · ${characters} 个非空白字符`],
      ["字符编码", "由 PDF.js 按字体自带的 ToUnicode 映射解出"]
    ];
    // 没有文本层的页要逐页列出来：安静地少几页会被当成漏抽，用户会拿它去当完整全文用。
    if (empty.length) details.push(["无文本层", `第 ${empty.join("、")} 页（可能是图片页或扫描件，未做 OCR）`]);
    return { text: blocks.join("\n\n") + "\n", format: "markdown", details, pages };
  } finally { await task.destroy(); }
}
