import { AppError } from "./types.ts";
import type { Citation } from "./types.ts";
import type { Store } from "./store.ts";
import { secrets } from "./provider.ts";

export type XerjConfig = {
  enabled: boolean;
  baseUrl: string;
  index: string;
  lastTestAt?: number;
  lastTestError?: string;
};

export type XerjView = XerjConfig & {
  configured: boolean;
  hasKey: boolean;
};

const DEFAULTS: XerjConfig = {
  enabled: false,
  baseUrl: "http://127.0.0.1:9200",
  index: "ax-*"
};

export function normalizeXerjBaseUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw new AppError("INVALID_XERJ_URL", "XERJ 地址必须是完整的 HTTP URL", 400);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new AppError("INVALID_XERJ_URL", "XERJ 地址不可包含凭据、查询参数或片段", 400);
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new AppError("XERJ_LOCAL_ONLY", "当前只允许连接本机 XERJ，地址须使用 http://127.0.0.1 或 http://[::1]", 400);
  }
  return url.toString().replace(/\/+$/, "");
}

export function normalizeXerjIndex(value: unknown): string {
  const index = String(value || "").trim();
  if (!index || index.length > 100 || !/^[a-zA-Z0-9_.*,\-]+$/.test(index) || index.includes("..")) {
    throw new AppError("INVALID_XERJ_INDEX", "XERJ 索引名只能包含字母、数字、点、星号、逗号和连字符", 400);
  }
  return index;
}

export function readXerjConfig(store: Store): XerjConfig {
  const saved = store.get<Partial<XerjConfig>>("xerj", "config");
  return {
    enabled: saved?.enabled === true,
    baseUrl: typeof saved?.baseUrl === "string" ? saved.baseUrl : DEFAULTS.baseUrl,
    index: typeof saved?.index === "string" ? saved.index : DEFAULTS.index,
    ...(typeof saved?.lastTestAt === "number" ? { lastTestAt: saved.lastTestAt } : {}),
    ...(typeof saved?.lastTestError === "string" && saved.lastTestError ? { lastTestError: saved.lastTestError } : {})
  };
}

export function xerjKey(): string {
  return secrets.get("xerj") || String(process.env.XERJ_API_KEY || "");
}

export function xerjView(store: Store): XerjView {
  const config = readXerjConfig(store);
  return { ...config, configured: Boolean(store.get("xerj", "config")), hasKey: Boolean(xerjKey()) };
}

export function xerjReady(store: Store): boolean {
  const config = readXerjConfig(store);
  return config.enabled && Boolean(config.baseUrl) && Boolean(config.index);
}

function headers(): Record<string, string> {
  const key = xerjKey();
  return { Accept: "application/json", ...(key ? { Authorization: `ApiKey ${key}` } : {}) };
}

async function request(config: XerjConfig, path: string): Promise<Response> {
  const base = normalizeXerjBaseUrl(config.baseUrl);
  const response = await fetch(base + path, { headers: headers(), signal: AbortSignal.timeout(20_000) });
  if (response.ok) return response;
  const detail = (await response.text().catch(() => "")).slice(0, 300);
  if (response.status === 401 || response.status === 403) {
    throw new AppError("XERJ_UNAUTHORIZED", "XERJ 拒绝了请求：检查 API Key，或确认本机节点已启动", 502);
  }
  throw new AppError("XERJ_HTTP", `XERJ 返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`, 502);
}

export async function testXerj(store: Store) {
  const config = readXerjConfig(store);
  try {
    const response = await request(config, "/_cat/indices?format=json");
    const rows = await response.json() as Record<string, unknown>[];
    const indices = rows.map(row => String(row.index || row.i || "")).filter(Boolean).slice(0, 30);
    store.put("xerj", { id: "config", ...config, lastTestAt: Date.now(), lastTestError: "" });
    return { ok: true, indexCount: rows.length, indices };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.put("xerj", { id: "config", ...config, lastTestAt: Date.now(), lastTestError: message });
    throw error;
  }
}

function passage(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function exactPassage(value: unknown): string {
  return passage(value).trim().replace(/\r\n?/g, "\n").slice(0, 1600);
}

function line(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function citationFromHit(hit: Record<string, unknown>, fallbackTitle: string): Citation | null {
  const source = (hit._source && typeof hit._source === "object" ? hit._source : {}) as Record<string, unknown>;
  const path = String(source.ax_path || source.path || source.file || source.file_path || source.url || "");
  const text = passage(source.text || source.content || source.code || source.body || source.passage || source.value);
  if (!text) return null;
  const title = String(source.title || path.split(/[\\/]/).pop() || fallbackTitle);
  return {
    id: `xerj:${String(hit._index || "index")}:${String(hit._id || title)}`,
    docId: `xerj:${path || title}`,
    title,
    text: exactPassage(text),
    position: line(source.start_line || source.line || source.lineno),
    score: Number(hit._score) || 0,
    source: "xerj",
    index: String(hit._index || ""),
    path,
    line: line(source.start_line || source.line || source.lineno)
  };
}

export async function searchXerj(store: Store, args: { query?: unknown; mode?: unknown; count?: unknown; index?: unknown }): Promise<Citation[]> {
  if (!xerjReady(store)) throw new AppError("XERJ_DISABLED", "XERJ 未启用：先在「参考检索」页配置并启用本地节点", 403);
  const config = readXerjConfig(store);
  const query = String(args.query || "").trim();
  if (!query) throw new AppError("INVALID_ARGUMENTS", "query 不能为空", 400);
  const count = Math.min(10, Math.max(1, Number(args.count) || 6));
  const mode = args.mode === "hub" ? "hub" : "local";

  if (mode === "hub") {
    const response = await request(config, `/_hub/v1/search?q=${encodeURIComponent(query)}&k=${count}`);
    const payload = await response.json() as { corpora?: Record<string, unknown>[] };
    return (payload.corpora || []).flatMap((row) => {
      const hit = (row.best_hit && typeof row.best_hit === "object" ? row.best_hit : null) as Record<string, unknown> | null;
      if (!hit) return [];
      const file = String(hit.file || "");
      const text = passage(hit.text || hit.value);
      if (!text) return [];
      return [{
        id: `xerj-hub:${String(row.slug || "corpus")}:${file}:${line(hit.line)}`,
        docId: `xerj-hub:${String(row.slug || "corpus")}:${file}`,
        title: `${String(row.slug || "corpus")} / ${file.split(/[\\/]/).pop() || file}`,
        text: exactPassage(text),
        position: line(hit.line),
        score: Number(row.best_score) || Number(hit.score) || 0,
        source: "xerj" as const,
        index: String(row.slug || ""),
        path: file,
        line: line(hit.line),
        license: String(row.licence_spdx || ""),
        licenseWarning: typeof hit.licence_warning === "string" ? hit.licence_warning : undefined
      }];
    }).slice(0, count);
  }

  const index = normalizeXerjIndex(args.index || config.index);
  const response = await request(config, `/${index}/_search?q=${encodeURIComponent(query)}&size=${count}`);
  const payload = await response.json() as { hits?: { hits?: Record<string, unknown>[] } };
  return (payload.hits?.hits || []).map((hit, position) => citationFromHit(hit, `passage ${position + 1}`)).filter((item): item is Citation => Boolean(item)).slice(0, count);
}
