import type { Provider } from "./types.ts";

export type ContextWindowSource = "user" | "official" | "metadata" | "fallback";

export type ModelContextHint = {
  contextWindow: number;
  source: Exclude<ContextWindowSource, "fallback">;
  sourceLabel: string;
  sourceUrl: string;
  asOf: string;
};
export type ResolvedModelContext = Omit<ModelContextHint, "source"> & { source: ContextWindowSource };

/**
 * 已知模型的官方窗口快照。运行时只把这些数字当兜底；供应商 `/models`
 * 返回 `context_window` 时，以接口元数据为准。
 */
const CONTEXT_SNAPSHOT: Record<string, ModelContextHint> = {
  // DeepSeek 当前目录的两个模型都是 1M。deepseek-chat/reasoner 是旧客户端里
  // 常见的兼容名；这里只同步窗口，不擅自改用户的模型标识。
  "deepseek-chat": {
    contextWindow: 1_048_576, source: "official", sourceLabel: "DeepSeek 官方模型目录（兼容旧名）",
    sourceUrl: "https://api-docs.deepseek.com/api/list-models.md", asOf: "2026-11-12"
  },
  "deepseek-reasoner": {
    contextWindow: 1_048_576, source: "official", sourceLabel: "DeepSeek 官方模型目录（兼容旧名）",
    sourceUrl: "https://api-docs.deepseek.com/api/list-models.md", asOf: "2026-11-12"
  },
  "deepseek-flash": {
    contextWindow: 1_048_576, source: "official", sourceLabel: "DeepSeek 官方模型目录",
    sourceUrl: "https://api-docs.deepseek.com/api/list-models.md", asOf: "2026-11-12"
  },
  "deepseek-v4-flash": {
    contextWindow: 1_048_576, source: "official", sourceLabel: "DeepSeek 官方模型目录（旧名）",
    sourceUrl: "https://api-docs.deepseek.com/api/list-models.md", asOf: "2026-11-12"
  },
  "deepseek-v4-flash-vision-exp": {
    contextWindow: 1_048_576, source: "official", sourceLabel: "DeepSeek 官方模型目录（旧名）",
    sourceUrl: "https://api-docs.deepseek.com/api/list-models.md", asOf: "2026-11-12"
  },
  "deepseek-v4-pro": {
    contextWindow: 1_048_576, source: "official", sourceLabel: "DeepSeek 官方模型目录",
    sourceUrl: "https://api-docs.deepseek.com/api/list-models.md", asOf: "2026-11-12"
  },
  "agnes-3.0-flash": {
    contextWindow: 512_000, source: "official", sourceLabel: "Agnes 官方模型文档",
    sourceUrl: "https://www.agnes-ai.cn/doc/quick-start", asOf: "2026-10-17"
  },
  "agnes-2.5-flash": {
    contextWindow: 16_000, source: "official", sourceLabel: "Agnes 官方模型文档",
    sourceUrl: "https://www.agnes-ai.cn/doc/quick-start", asOf: "2026-10-17"
  },
  "agnes-2.5-pro": {
    contextWindow: 1_000_000, source: "official", sourceLabel: "Agnes 官方模型文档",
    sourceUrl: "https://www.agnes-ai.cn/doc/quick-start", asOf: "2026-10-17"
  },
  "thudm/glm-4-9b-0414": {
    contextWindow: 131_072, source: "official", sourceLabel: "硅基流动模型目录",
    sourceUrl: "https://siliconflow.cn/pricing", asOf: "2026-10-17"
  },
  "thudm/glm-z1-9b-0414": {
    contextWindow: 131_072, source: "official", sourceLabel: "硅基流动模型目录",
    sourceUrl: "https://siliconflow.cn/pricing", asOf: "2026-10-17"
  }
};

function modelKey(model: string) {
  return String(model || "").trim().toLowerCase();
}

function validWindow(value: unknown): number {
  const number = typeof value === "string"
    ? (() => {
        const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*([km])?$/i);
        if (!match) return NaN;
        const scale = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
        return Number(match[1]) * scale;
      })()
    : Number(value);
  return Number.isFinite(number) && number >= 2_000 && number <= 20_000_000 ? Math.round(number) : 0;
}

export function snapshotModelContext(model: string): ModelContextHint | null {
  const found = CONTEXT_SNAPSHOT[modelKey(model)];
  return found ? { ...found } : null;
}

/**
 * 读取 OpenAI 兼容 `/models` 响应里常见的窗口字段。不同供应商字段名不同，
 * 但这里只认明确的窗口键，绝不把 `max_output_tokens` 之类误当成总窗口。
 */
export function parseModelContext(payload: unknown, model: string): ModelContextHint | null {
  const body = payload as {
    data?: unknown[];
    models?: unknown[];
    [key: string]: unknown;
  } | null;
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const wanted = modelKey(model);
  const row = rows.find(item => item && typeof item === "object" && modelKey(String((item as Record<string, unknown>).id || (item as Record<string, unknown>).model || "")) === wanted);
  if (!row || typeof row !== "object") return null;

  const allowed = /^(context_window|context_length|contextwindow|contextlength|max_context_length|maxcontextlength|max_input_tokens|maxinputtokens|max_model_len|maxmodellen)$/i;
  const queue: { value: unknown; depth: number }[] = [{ value: row, depth: 0 }];
  while (queue.length) {
    const current = queue.shift()!;
    if (!current.value || typeof current.value !== "object" || current.depth > 3) continue;
    for (const [key, value] of Object.entries(current.value as Record<string, unknown>)) {
      const leaf = key.split(".").at(-1) || key;
      if (allowed.test(leaf)) {
        const contextWindow = validWindow(value);
        if (contextWindow) return {
          contextWindow,
          source: "metadata",
          sourceLabel: "供应商 /models 元数据",
          sourceUrl: "",
          asOf: new Date().toISOString().slice(0, 10)
        };
      }
      if (value && typeof value === "object" && !Array.isArray(value)) queue.push({ value, depth: current.depth + 1 });
    }
  }
  return null;
}

export function resolveModelContext(provider: Provider, fallback: number): ResolvedModelContext {
  if (provider.contextWindowSource === "user") {
    const contextWindow = validWindow(provider.contextWindow);
    if (contextWindow) return {
      contextWindow, source: "user", sourceLabel: "手动覆盖",
      sourceUrl: provider.contextWindowSourceUrl || "", asOf: provider.contextWindowAsOf || ""
    };
  }
  if (provider.contextWindowSource === "official" || provider.contextWindowSource === "metadata") {
    const contextWindow = validWindow(provider.contextWindow);
    if (contextWindow) return {
      contextWindow, source: provider.contextWindowSource,
      sourceLabel: provider.contextWindowSourceLabel || "供应商元数据",
      sourceUrl: provider.contextWindowSourceUrl || "", asOf: provider.contextWindowAsOf || ""
    };
  }
  const snapshot = snapshotModelContext(provider.model);
  if (snapshot) return snapshot;
  const declared = validWindow(provider.contextWindow);
  if (declared) return {
    contextWindow: declared, source: "metadata", sourceLabel: "已保存的模型窗口",
    sourceUrl: provider.contextWindowSourceUrl || "", asOf: provider.contextWindowAsOf || ""
  };
  return {
    contextWindow: validWindow(fallback) || 65_536,
    source: "fallback", sourceLabel: "全局兜底", sourceUrl: "", asOf: ""
  };
}

export function withModelContext(provider: Provider, fallback: number): Provider {
  const context = resolveModelContext(provider, fallback);
  return {
    ...provider,
    contextWindow: context.contextWindow,
    contextWindowSource: context.source,
    contextWindowSourceLabel: context.sourceLabel,
    contextWindowSourceUrl: context.sourceUrl,
    contextWindowAsOf: context.asOf
  };
}
