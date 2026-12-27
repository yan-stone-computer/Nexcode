import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Attachment } from "./types.ts";
import { safeRequest } from "./network.ts";
import { decodeProcessText } from "./encoding.ts";

const runFile = (file: string, args: string[], options: { signal?: AbortSignal; timeout?: number; maxBuffer?: number; windowsHide?: boolean }) =>
  new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(file, args, { ...options, encoding: "buffer" }, (error, stdout, stderr) => {
      const decodedErr = decodeProcessText(stderr);
      if (error) reject(Object.assign(error, { stderr: decodedErr }));
      else resolve({ stdout: decodeProcessText(stdout), stderr: decodedErr });
    });
  });
const OCR_SCRIPT = fileURLToPath(new URL("./windows-ocr.ps1", import.meta.url));

export type OcrLine = { text: string; left: number; top: number; right: number; bottom: number };
export type OcrResult = {
  ok: boolean;
  text: string;
  language?: string;
  lines?: OcrLine[];
  engine: string;
  error?: string;
  truncated?: boolean;
  /** 规则质量分，不是模型置信概率；只用来阻止乱码被当成逐字原文。 */
  quality?: number;
  trusted?: boolean;
};

export type DeepVisionResult = {
  ok: boolean;
  engine: string;
  device?: string;
  image?: { width: number; height: number };
  quality?: { brightness: number; contrast: number };
  classification?: { label: string; score: number }[];
  detections?: {
    label: string;
    score: number;
    box: { x1: number; y1: number; x2: number; y2: number };
  }[];
  error?: string;
};

function cleanOcrText(value: string) {
  return value
    .replace(/([\p{Script=Han}])\s+(?=[\p{Script=Han}])/gu, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Windows 的某种语言包能“识别成功”却整段吐乱码，ok=true 不代表文字可信。 */
export function ocrQuality(value: string) {
  const text = value.trim();
  const visible = [...text].filter(character => !/\s/u.test(character));
  if (!visible.length) return { quality: 0, trusted: false };
  const useful = visible.filter(character => /[\p{L}\p{N}]/u.test(character)).length;
  const corrupt = visible.filter(character => /[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(character)).length;
  const spacedLetters = (text.match(/(?:^|\s)[A-Za-z](?=\s|$)/g) || []).length;
  const quality = Math.max(0, Math.min(1,
    useful / visible.length - corrupt / visible.length * 2 - spacedLetters / visible.length
  ));
  return {
    quality: Math.round(quality * 100) / 100,
    trusted: corrupt === 0 && quality >= 0.62
  };
}

function transcriptOf(value: string) {
  return /<transcript>([\s\S]*?)<\/transcript>/i.exec(value)?.[1]?.trim() || "";
}

function textGrams(value: string) {
  const normalized = value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  if (!normalized) return new Set<string>();
  if (normalized.length < 2) return new Set([normalized]);
  return new Set(Array.from({ length: normalized.length - 1 }, (_, index) => normalized.slice(index, index + 2)));
}

/** 视觉模型按约定给出 transcript 时，用字符二元组重合度检查两路文字是否真的一致。 */
export function visionAgreement(ocr: string, visual: string) {
  const transcript = transcriptOf(visual);
  if (!transcript) return undefined;
  const left = textGrams(ocr), right = textGrams(transcript);
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const gram of left) if (right.has(gram)) overlap++;
  return Math.round(overlap * 2 / (left.size + right.size) * 100) / 100;
}

async function imageFile(attachment: Attachment, directory: string) {
  if (/^https:\/\//i.test(attachment.dataUrl)) {
    const response = await safeRequest(attachment.dataUrl, { timeoutMs: 20_000, maxBytes: 12 * 1024 * 1024 });
    if (response.status < 200 || response.status >= 300) throw new Error(`OCR 取图失败：HTTP ${response.status}`);
    const path = join(directory, "remote" + (extname(new URL(attachment.dataUrl).pathname) || ".png"));
    await writeFile(path, response.body);
    return path;
  }
  const matched = /^data:([^;,]*);base64,(.*)$/s.exec(attachment.dataUrl);
  if (!matched) throw new Error("OCR 只支持 data URL 或 https 图片");
  const extension = matched[1].includes("jpeg") ? ".jpg" : matched[1].includes("webp") ? ".webp" : matched[1].includes("gif") ? ".gif" : ".png";
  const path = join(directory, attachment.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 80) + extension);
  await writeFile(path, Buffer.from(matched[2], "base64"));
  return path;
}

const DEEP_VISION_SCRIPT = fileURLToPath(new URL("./deep-vision.py", import.meta.url));

/** MobileNetV3 分类 + SSDLite 检测；模型和像素都留在本机，失败只丢这一层证据。 */
export async function deepVision(attachment: Attachment, signal: AbortSignal): Promise<DeepVisionResult> {
  const directory = await mkdtemp(join(tmpdir(), "nexcore-cnn-"));
  const python = process.env.NEXCORE_VISION_PYTHON || (process.platform === "win32" ? "python" : "python3");
  try {
    const path = await imageFile(attachment, directory);
    const { stdout } = await runFile(python, [
      DEEP_VISION_SCRIPT, path,
      "--device", process.env.NEXCORE_VISION_DEVICE || "cpu",
      "--min-score", "0.35"
    ], {
      signal, timeout: 300_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true
    });
    // torchvision 首次下载权重时也会往 stdout 写进度，真正的结果在最后一段 JSON 里。
    const payload = String(stdout).split(/[\r\n]+/).reverse().find(line => line.trim().startsWith("{")) || String(stdout).trim();
    return JSON.parse(payload) as DeepVisionResult;
  } catch (error) {
    return {
      ok: false,
      engine: "torchvision MobileNetV3 + SSDLite",
      error: error instanceof Error ? error.message.slice(0, 500) : String(error)
    };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 本地 OCR 只负责“图里实际印了什么”，不负责推断场景。
 * Windows 自带 OCR 零依赖；其他平台若装了开源 Tesseract CLI 也走同一结果形状。
 */
export async function localOcr(attachment: Attachment, signal: AbortSignal): Promise<OcrResult> {
  if (attachment.bytes > 0 && attachment.bytes < 1024) {
    return { ok: true, text: "", engine: "本地 OCR", error: "图片小于 1 KB，跳过文字识别", quality: 0, trusted: false };
  }
  const directory = await mkdtemp(join(tmpdir(), "nexcore-ocr-"));
  try {
    const path = await imageFile(attachment, directory);
    if (process.platform === "win32") {
      const { stdout } = await runFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", OCR_SCRIPT, "-Path", path], {
        signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true
      });
      const parsed = JSON.parse(String(stdout).trim()) as { text?: string; language?: string; lines?: OcrLine[] };
      const text = cleanOcrText(String(parsed.text || ""));
      return {
        ok: true, text: text.slice(0, 12_000), truncated: text.length > 12_000,
        language: parsed.language, lines: Array.isArray(parsed.lines) ? parsed.lines.slice(0, 300) : [],
        engine: `Windows OCR${parsed.language ? " · " + parsed.language : ""}`,
        ...ocrQuality(text)
      };
    }
    const { stdout } = await runFile("tesseract", [path, "stdout", "-l", "chi_sim+eng", "--psm", "6"], {
      signal, timeout: 45_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true
    });
    const text = cleanOcrText(String(stdout));
    return { ok: true, text: text.slice(0, 12_000), truncated: text.length > 12_000, engine: "Tesseract OCR", ...ocrQuality(text) };
  } catch (error) {
    return { ok: false, text: "", engine: process.platform === "win32" ? "Windows OCR" : "Tesseract OCR", error: error instanceof Error ? error.message.slice(0, 300) : String(error), quality: 0, trusted: false };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

/** 两块证据不揉成一个看似确定的答案：OCR 原文优先，视觉模型补充场景，冲突显式保留。 */
export function visionEvidence(index: number, ocr: OcrResult, visual: string, fallback?: string, deep?: DeepVisionResult | null) {
  const parts = [`### 图 ${index + 1}`];
  const scored = ocr.quality === undefined ? ocrQuality(ocr.text) : { quality: ocr.quality, trusted: Boolean(ocr.trusted) };
  const agreement = visionAgreement(ocr.text, visual);
  const corroborated = scored.trusted && (agreement === undefined || agreement >= 0.42);
  if (ocr.ok) {
    parts.push(corroborated
      ? `本地 OCR（${ocr.engine}）识别的可见文字：\n${ocr.text ? "```text\n" + ocr.text + "\n```" : "（未检测到可读文字）"}`
      : `本地 OCR（${ocr.engine}）${agreement !== undefined && agreement < 0.42 ? `与视觉转录明显不一致（文字重合度 ${Math.round(agreement * 100)}%）` : `低可信度（规则评分 ${Math.round(scored.quality * 100)}%）`}，仅作原始参考，不得当作逐字原文：\n${ocr.text ? "```text\n" + ocr.text + "\n```" : "（未检测到可读文字）"}`);
  } else {
    parts.push(`本地 OCR 不可用：${ocr.error || "未知原因"}`);
  }
  if (visual.trim()) parts.push(`视觉模型独立观察：\n${visual.trim()}`);
  else parts.push(`视觉模型本轮未给出可用结果${fallback ? `：${fallback}` : ""}`);
  if (deep?.ok) {
    const classification = (deep.classification || []).slice(0, 5)
      .map(item => `- ${item.label}：${(item.score * 100).toFixed(1)}%`).join("\n");
    const detections = (deep.detections || []).slice(0, 20)
      .map(item => `- ${item.label}：${(item.score * 100).toFixed(1)}%，框 [${item.box.x1}, ${item.box.y1}, ${item.box.x2}, ${item.box.y2}]`).join("\n");
    parts.push([
      `本地 CNN 辅助观察（${deep.engine}${deep.device ? " · " + deep.device : ""}）：`,
      deep.image ? `- 尺寸：${deep.image.width} × ${deep.image.height}` : "",
      deep.quality ? `- 亮度 / 对比度：${deep.quality.brightness} / ${deep.quality.contrast}` : "",
      classification ? `- 分类候选：\n${classification}` : "",
      detections ? `- 检测对象及像素框：\n${detections}` : "- 没有目标通过置信度阈值"
    ].filter(Boolean).join("\n"));
  } else if (deep) {
    parts.push(`本地 CNN 本轮不可用：${deep.error || "没有返回结果"}`);
  }
  parts.push(corroborated
    ? "交叉核对规则：图中实际文字以 OCR 原文为准；视觉模型用于补充主体、布局与语义。两者冲突时不要自行抹平，回答中要标明哪部分是 OCR、哪部分是模型判断。"
    : `交叉核对规则：本地 OCR 与视觉转录未形成可靠一致，${visual.trim() ? (scored.trusted ? "以视觉模型的独立文字转录为线索" : "以视觉模型的独立文字转录为主") : "本轮没有可靠的逐字转录"}；乱码或明显分歧只能说明“无法确认”，不能当成原文。回答中要标明文字来自视觉模型，并保留不确定项。`);
  if (deep?.ok) parts.push("本地 CNN 的类别分与检测框是辅助证据，不是事实概率；不要仅凭低分候选补写看不见的内容。");
  return parts.join("\n\n");
}
