import { AppError, type Provider, type Settings } from "./types.ts";
import { endpoint, secrets, upstreamReason } from "./provider.ts";

/**
 * 图像生成（文生图 / 图生图 / 多图合成）。
 *
 * 接口形状来自官方文档 https://wiki.agnes-ai.cn/zh-Hans/docs/agnes-image-25-flash ，
 * 全项目唯一一处用 `/images/generations` 而不是 `/chat/completions` 的地方——
 * 图像生成模型不做对话，把它塞进 chat 通道只会得到一句「不支持」。
 *
 * 两个容易踩的坑，文档专门用 Warning 标出来，这里照做：
 * 1. `response_format` **不能放顶层**，必须放进 `extra_body`；
 * 2. 图生图不需要 `tags: ["img2img"]`，只要在 `extra_body.image` 里给参考图。
 */

/** 输出尺寸档位。也兼容 1024x768 这类精确写法，但不受支持的尺寸会被上游标准化，不如直接用档位。 */
export const IMAGE_SIZES = ["1K", "2K", "3K", "4K"] as const;
/** 宽高比，与档位式 size 配合使用。 */
export const IMAGE_RATIOS = ["1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9"] as const;
/**
 * 一张请求里最多带几张参考图。上游对第 4 张起的输入参考图按刊例价收 ¥0.02/张（现价 ¥0），
 * 也就是说「多带几张」在推广期不额外花钱，但推广结束后会。上限与对话里的图片附件对齐（4 张），
 * 让用户只需要记一个数。
 */
export const MAX_REFERENCE_IMAGES = 4;

export type ImageRequest = {
  prompt: string;
  size: string;
  ratio: string;
  /** 参考图：公网 https URL 或 data URL。为空就是纯文生图。 */
  images?: string[];
};

export type ImageResult = { bytes: Uint8Array; mime: string; prompt: string };

/** 从字节头认图片类型。上游只保证给回一张图，不保证 content-type 一定对，所以看魔数。 */
function mimeOf(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return "image/png";
}

/**
 * 向图像模型要一张图。
 *
 * 固定请求 `b64_json` 而不是 `url`：URL 指向的是上游对象存储，本产品是本地优先的，
 * 拿回来的图必须落进本地库才能算「我的产物」——存一个上游链接，等它过期或被清理，
 * 用户回头翻对话就只剩一张裂图。代价是一次请求要搬 1～4 MB 的 base64，值得。
 *
 * 超时给 300 秒：官方文档写明生成一张可能需要数秒到数十秒，建议客户端超时 60–360 秒。
 */
export async function generateImage(provider: Provider, settings: Settings, request: ImageRequest, signal: AbortSignal): Promise<ImageResult> {
  const url = endpoint(provider, settings.network);
  const images = request.images || [];
  if (images.length > MAX_REFERENCE_IMAGES) throw new AppError("INVALID_INPUT", `参考图最多 ${MAX_REFERENCE_IMAGES} 张`);
  const key = secrets.get(provider.id) || (provider.keyEnv ? process.env[provider.keyEnv] : "") || "";
  const response = await fetch(url.href.replace(/\/$/, "") + "/images/generations", {
    method: "POST",
    // 密钥的取法与对话完全一致：内存里的那一份优先，其次才是环境变量。图像生成没有自己的凭据体系。
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
    body: JSON.stringify({
      model: provider.model,
      prompt: request.prompt,
      size: request.size,
      ratio: request.ratio,
      extra_body: { response_format: "b64_json", ...(images.length ? { image: images } : {}) }
    })
  });
  if (!response.ok) throw new AppError("PROVIDER_HTTP", `图像生成失败：HTTP ${response.status}${(await upstreamReason(response)) || "。请检查模型名、API Key、尺寸档位与服务额度"}`, 502);
  const data = await response.json() as { data?: { b64_json?: string | null; url?: string | null }[] };
  const first = data.data?.[0];
  if (first?.b64_json) {
    const bytes = new Uint8Array(Buffer.from(first.b64_json, "base64"));
    if (!bytes.length) throw new AppError("EMPTY_RESPONSE", "图像接口返回了空的图片数据", 502);
    return { bytes, mime: mimeOf(bytes), prompt: request.prompt };
  }
  // 理论上固定要 b64 就不会走到这里；真走到说明上游没照约定返回。此时用 URL 兜一次，
  // 而不是直接报错——图已经在那边生成好了（费用也已产生），拿回来比要求用户重画一次划算。
  if (first?.url) {
    const image = await fetch(first.url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]) });
    if (!image.ok) throw new AppError("UPSTREAM_IMAGE", `图像已生成但取回失败：HTTP ${image.status}`, 502);
    const bytes = new Uint8Array(await image.arrayBuffer());
    return { bytes, mime: image.headers.get("content-type") || mimeOf(bytes), prompt: request.prompt };
  }
  throw new AppError("EMPTY_RESPONSE", "图像接口既没有返回图片数据也没有返回图片地址", 502);
}
