import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelCapability, Provider } from "./types.ts";
import { snapshotPrice } from "./pricing.ts";

/**
 * 内置端点：让「装上就能用」成立的那一层。
 *
 * 现在内置的是两家、六个免费入口：
 *   - 硅基流动（国内直连）：`THUDM/GLM-4-9B-0414`、`THUDM/GLM-Z1-9B-0414` 两个免费对话，
 *     以及免费语音识别 `FunAudioLLM/SenseVoiceSmall`；
 *   - Agnes AI（国内直连）：`agnes-3.0-flash`（对话 + 看图，512K）、`agnes-2.5-flash`（更快、16K）、
 *     `agnes-image-2.5-flash`（图像生成）。这三个就是「多模态助手」技能里那套模型，
 *     现在都进「免费模型Auto」的候选——不是全塞给对话，而是按任务挑：看图用会看图的、出图用画图的、
 *     查最新信息用会调工具的、普通闲聊用最快的。
 *
 * 免费端点的 Key 来自构建时注入的本地密钥文件，并由首次启动迁移到用户数据目录的 `.env`。
 * 密钥文件不进入 Git；用户可在 `.env` 覆盖自己的 Key。公开安装包仍可被提取这把共享 Key，
 * 因此它只能用于免费额度和低权限模型；以后若扩大用量，应改为服务端受控代理。
 */
export const SILICONFLOW_BASE_URL = "https://api.siliconflow.cn/v1";
export const SILICONFLOW_KEY_ENV = "SILICONFLOW_API_KEY";

export const AGNES_BASE_URL = "https://api.agnes-ai.cn/v1";
export const AGNES_KEY_ENV = "AGNES_API_KEY";

type BuiltinKeys = { siliconflow?: string; agnes?: string };
function loadBuiltinKeys(): BuiltinKeys {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    String(process.env.NEXCORE_BUILTIN_KEYS_FILE || ""),
    join(here, "..", "..", "apps", "desktop", "builtin-keys.json")
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as BuiltinKeys;
      if (parsed && typeof parsed === "object") return parsed;
    } catch { /* 开发环境或用户自行构建时允许没有注入密钥 */ }
  }
  return {};
}

export function configuredBuiltinKeys() {
  const keys = loadBuiltinKeys();
  return {
    siliconflow: process.env.NEXCORE_BUILTIN_SILICONFLOW_KEY || keys.siliconflow || "",
    agnes: process.env.NEXCORE_BUILTIN_AGNES_KEY || keys.agnes || ""
  };
}

type Spec = {
  id: string;
  name: string;
  baseUrl: string;
  keyEnv: string;
  model: string;
  capabilities: ModelCapability[];
  contextWindow?: number;
  consoleUrl: string;
  docsUrl: string;
  note: string;
};

export const BUILTIN_SPECS: Spec[] = [
  {
    id: "builtin-siliconflow-z1",
    name: "内置 · 硅基流动 GLM-Z1-9B",
    baseUrl: SILICONFLOW_BASE_URL,
    keyEnv: SILICONFLOW_KEY_ENV,
    model: "THUDM/GLM-Z1-9B-0414",
    capabilities: ["chat"],
    contextWindow: 131072,
    consoleUrl: "https://cloud.siliconflow.cn/me/account/ak",
    docsUrl: "https://siliconflow.cn/pricing",
    note: "硅基流动的免费推理模型（国内直连，需实名）。想让它多想一想时用它；单价 0/0，同样进 Auto 候选。实测 5.9s 才给出工具调用，普通闲聊不会优先选它。"
  },
  {
    id: "builtin-siliconflow-glm4",
    name: "内置 · 硅基流动 GLM-4-9B",
    baseUrl: SILICONFLOW_BASE_URL,
    keyEnv: SILICONFLOW_KEY_ENV,
    model: "THUDM/GLM-4-9B-0414",
    capabilities: ["chat"],
    contextWindow: 131072,
    consoleUrl: "https://cloud.siliconflow.cn/me/account/ak",
    docsUrl: "https://siliconflow.cn/pricing",
    note: "硅基流动的免费对话模型（国内直连，需实名）。响应快、适合日常对话；实测工具调用 1.4s。单价 0/0，会被「免费模型Auto」纳入候选。"
  },
  {
    id: "builtin-agnes-3-flash",
    name: "内置 · Agnes 3.0 Flash（对话 + 看图）",
    baseUrl: AGNES_BASE_URL,
    keyEnv: AGNES_KEY_ENV,
    model: "agnes-3.0-flash",
    capabilities: ["chat", "vision"],
    contextWindow: 512000,
    consoleUrl: "https://www.agnes-ai.cn/",
    docsUrl: "https://www.agnes-ai.cn/doc/quick-start",
    note: "免费模型里综合最好：512K 上下文、支持图像输入、会调工具（实测 1.3s）。现价 ¥0（原价输入 ¥0.35 / 输出 ¥1.00 每百万 token），推广结束后照官网改单价。"
  },
  {
    id: "builtin-agnes-2-5-flash",
    name: "内置 · Agnes 2.5 Flash",
    baseUrl: AGNES_BASE_URL,
    keyEnv: AGNES_KEY_ENV,
    model: "agnes-2.5-flash",
    capabilities: ["chat", "vision"],
    contextWindow: 16000,
    consoleUrl: "https://www.agnes-ai.cn/",
    docsUrl: "https://www.agnes-ai.cn/doc/quick-start",
    note: "上一代通用模型，也免费、也支持图像与工具调用（实测 2.0s），但上下文只有 16K。Auto 会在短任务里把它当备选，长文不会选它。"
  },
  {
    id: "builtin-agnes-image-2-5-flash",
    name: "内置 · Agnes Image 2.5 Flash（出图）",
    baseUrl: AGNES_BASE_URL,
    keyEnv: AGNES_KEY_ENV,
    model: "agnes-image-2.5-flash",
    capabilities: ["image"],
    consoleUrl: "https://www.agnes-ai.cn/",
    docsUrl: "https://www.agnes-ai.cn/doc/quick-start",
    note: "默认的图像生成模型：文生图、图生图与多图合成，1K / 2K / 3K / 4K 档位配 1:1、16:9 等宽高比。官网现价全档位 ¥0（刊例价 1K ¥0.07/张起，推广结束请照官网改单价）。"
  }
];

/** 免费语音识别：ASR 是单独一份配置（不是模型供应商），所以只装一条。 */
export const BUILTIN_ASR = {
  id: "asr" as const,
  name: "内置 · 硅基流动 SenseVoice（免费）",
  baseUrl: SILICONFLOW_BASE_URL,
  model: "FunAudioLLM/SenseVoiceSmall",
  keyEnv: SILICONFLOW_KEY_ENV,
  enabled: true,
  hotwords: ""
};

/**
 * 只依赖 Store 的读写两个方法，避免 builtin 与 store 互相 import。
 *
 * 种子是**只增不减**的：同 id 已存在就一个字段都不动——用户改过的名字、单价、开关、
 * 甚至删掉的条目都不会被程序塞回来。老库要重新启用这批免费端点，走 server.ts 的一次性迁移。
 */
type MinimalStore = {
  get: (collection: string, id: string) => unknown;
  put: (collection: string, data: Record<string, unknown> & { id?: string }) => unknown;
  list: (collection: string) => { id: string }[];
};

export function installBuiltins(store: MinimalStore): string[] {
  const installed: string[] = [];
  for (const spec of BUILTIN_SPECS) {
    if (store.get("providers", spec.id)) continue;
    // 内置端点的价格来自官方价目页快照（见 pricing.ts）；快照里没有的（图像模型按张计费）保持 0/0，
    // 并且不写 priceOfficial——没有可验证的 token 报价就不冒充「官网价」。
    const price = snapshotPrice(spec.model);
    store.put("providers", {
      id: spec.id,
      name: spec.name,
      baseUrl: spec.baseUrl,
      model: spec.model,
      capabilities: [...spec.capabilities],
      inputPrice: price?.input ?? 0,
      outputPrice: price?.output ?? 0,
      contextWindow: spec.contextWindow,
      ...(spec.contextWindow ? {
        contextWindowSource: "official" as const,
        contextWindowSourceLabel: "内置官方模型快照",
        contextWindowSourceUrl: spec.docsUrl,
        contextWindowAsOf: "2026-10-17"
      } : {}),
      keyEnv: spec.keyEnv,
      builtin: true,
      note: spec.note,
      consoleUrl: spec.consoleUrl,
      docsUrl: spec.docsUrl,
      ...(price ? { priceSource: price.sourceLabel, priceAsOf: price.asOf, priceUrl: price.source, priceNote: price.note, priceOfficial: true } : {}),
      enabled: true
    } as Provider);
    installed.push(spec.id);
  }
  // ASR：已经有配置就不覆盖——用户可能已经接了自己的端点。
  if (!store.get("asr", BUILTIN_ASR.id)) {
    store.put("asr", { ...BUILTIN_ASR });
    installed.push("asr");
  }
  return installed;
}
