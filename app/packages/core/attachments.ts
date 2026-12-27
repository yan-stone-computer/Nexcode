import { AppError, type Attachment, type ContentPart } from "./types.ts";

/**
 * 图片附件的收发规则，只此一处。
 *
 * 为什么要有这个文件：图片有两种完全不同的来源，而它们对供应商来说不是一回事——
 *
 * - **公网 URL**：官方文档明确写的输入形式（"公开可访问的图像 URL"）。原样转发，最稳。
 * - **本地图片 → data URL**：体验上唯一说得通的做法（截图/拖进来就能问），但文档没承诺支持。
 *   很多 OpenAI 兼容网关认，也有不认的。我们两条都发，认不认由对面说了算；不认的时候
 *   由 provider.ts 把它翻译成一句能照做的提示，而不是一个笼统的 400。
 *
 * 「数据不出本机」这条默认承诺在这里被有意放宽了：用户主动附了一张图，就等于同意这张图
 * 跟着本轮上下文一起发给模型。界面上要写清楚这一点，不能靠用户自己猜。
 */
export const MAX_ATTACHMENTS = 4;
/** 单张图片解码后的字节上限。客户端会先把长边压到 1600px，正常截图远低于这个数。 */
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
/** 一轮里所有图片的合计上限，防止一次拖进来四张原图把内存和上游请求都撑爆。 */
export const MAX_TOTAL_BYTES = 12 * 1024 * 1024;

/** 支持的图像类型。界面上的 accept 与校验读的是同一份，免得出现「选得进来、传上去被拒」。 */
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** 只认 base64 的 data URL：非 base64 形式（比如 data:image/svg+xml,<svg…>）各网关支持不一，不赌。 */
const DATA_URL = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/;

export type IncomingAttachment = { name: string; mime: string; bytes: number; dataUrl: string };

/** 公网图片链接。必须是 https：http 既可能被供应商拒绝，也会被我们自己的端点校验挡下。 */
export function remoteImage(value: string): boolean {
  if (!/^https:\/\//i.test(value)) return false;
  try { new URL(value); } catch { return false; }
  return true;
}

/**
 * 校验前端传来的附件列表。接受两种写法：
 * - `"https://…"` 字符串 —— 公网图片链接
 * - `{ name, dataUrl }` —— 本地图片（前端已压过尺寸）
 *
 * 校验失败一律是 400 并说清哪一条不合格：图片是用户手动挑的，含糊的报错只会让人反复重试。
 */
export function parseAttachments(value: unknown): IncomingAttachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new AppError("INVALID_INPUT", "图片附件须为数组");
  if (value.length > MAX_ATTACHMENTS) throw new AppError("INVALID_INPUT", `一次最多附 ${MAX_ATTACHMENTS} 张图片`);
  let total = 0;
  return value.map((item, index) => {
    const at = `第 ${index + 1} 张图片`;
    if (typeof item === "string") {
      if (!remoteImage(item)) throw new AppError("INVALID_INPUT", `${at}：公网图片链接必须以 https:// 开头`);
      if (item.length > 2048) throw new AppError("INVALID_INPUT", `${at}：链接过长`);
      return { name: "远程图片", mime: "image/*", bytes: 0, dataUrl: item };
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new AppError("INVALID_INPUT", `${at}：格式不正确`);
    const record = item as Record<string, unknown>;
    const dataUrl = typeof record.dataUrl === "string" ? record.dataUrl : "";
    const matched = DATA_URL.exec(dataUrl);
    if (!matched) throw new AppError("INVALID_INPUT", `${at}：只支持 PNG、JPEG、WebP、GIF 的 base64 图片`);
    const mime = matched[1].toLowerCase();
    if (!IMAGE_MIMES.includes(mime)) throw new AppError("INVALID_INPUT", `${at}：不支持 ${mime}，请换成 PNG、JPEG、WebP 或 GIF`);
    // base64 每 4 个字符还原 3 个字节；先把字节数算出来再判上限，避免先解码再发现超限。
    const bytes = Math.floor(matched[2].length / 4) * 3;
    if (bytes > MAX_IMAGE_BYTES) throw new AppError("PAYLOAD_TOO_LARGE", `${at}：超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB，请先压缩`, 413);
    total += bytes;
    if (total > MAX_TOTAL_BYTES) throw new AppError("PAYLOAD_TOO_LARGE", `图片合计超过 ${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)} MB`, 413);
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim().slice(0, 120) : "图片";
    return { name, mime, bytes, dataUrl };
  });
}

/**
 * 把文本 + 附件拼成一条用户消息。
 *
 * 没有附件时**返回原字符串**，不是只含一段 text 的数组：纯文本消息是本产品里唯一的历史形态，
 * 让它继续走字符串分支，上下文治理、压缩、记忆提炼那些按 `typeof content === "string"` 判断的
 * 地方就不用跟着改，也不会有「同一句话两种表示」这种隐性差异。
 */
export function userContent(text: string, attachments: Attachment[]): string | ContentPart[] {
  if (!attachments.length) return text;
  return [
    { type: "text", text },
    ...attachments.map(item => ({ type: "image_url" as const, image_url: { url: item.dataUrl } }))
  ];
}

/** 消息里有没有 data URL 形式的图片（用来把供应商的 400 翻译成能照做的提示）。 */
export function hasInlineImage(messages: { content: unknown }[]): boolean {
  return messages.some(message =>
    Array.isArray(message.content) &&
    message.content.some(part => (part as ContentPart)?.type === "image_url" && String((part as { image_url?: { url?: string } }).image_url?.url || "").startsWith("data:"))
  );
}
