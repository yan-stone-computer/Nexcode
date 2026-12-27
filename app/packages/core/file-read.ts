export type FileReadOutput = {
  filename: string;
  markdown: string;
  ocr: boolean;
  engine: string;
  warnings: string[];
  truncated: boolean;
  bytes: number;
};

export class FileReadError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status = 502) {
    super(message);
    this.name = "FileReadError";
    this.code = code;
    this.status = status;
  }
}

export function fileReadBase(): URL {
  const raw = process.env.NEXCORE_FILE_READ_URL || "http://127.0.0.1:8765";
  let base: URL;
  try { base = new URL(raw); }
  catch { throw new FileReadError("NEXCORE_FILE_READ_URL 不是有效地址", "FILE_READ_URL", 500); }
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(base.hostname) || !["http:", "https:"].includes(base.protocol)) {
    throw new FileReadError("NexcoreFileRead 只允许连接本机回环地址", "FILE_READ_URL", 403);
  }
  return base;
}

export async function fileReadStatus() {
  const base = fileReadBase();
  try {
    const response = await fetch(new URL("/api/health", base), { signal: AbortSignal.timeout(1200) });
    const payload = await response.json() as Record<string, unknown>;
    return {
      available: response.ok && payload.ok === true,
      url: base.origin,
      engine: String(payload.service || "NexcoreFileRead"),
      version: String(payload.version || "")
    };
  } catch {
    return { available: false, url: base.origin, engine: "NexcoreFileRead", version: "" };
  }
}

/** Local-only bridge shared by uploads, knowledge import and builtin_read_file. */
export async function convertWithNexcoreFileRead(file: Blob, fileName: string): Promise<FileReadOutput> {
  const base = fileReadBase();
  if (file.size > 100 * 1024 * 1024) throw new FileReadError("单个文档不得超过 100 MB", "PAYLOAD_TOO_LARGE", 413);
  const upstream = new FormData();
  upstream.append("file", file, fileName || "document");
  let response: Response;
  try {
    response = await fetch(new URL("/api/convert", base), {
      method: "POST",
      body: upstream,
      signal: AbortSignal.timeout(120_000)
    });
  } catch {
    throw new FileReadError("NexcoreFileRead 未启动，已回退到浏览器内置文档解析", "FILE_READ_UNAVAILABLE", 503);
  }
  if (!response.ok) throw new FileReadError(`NexcoreFileRead 返回 ${response.status}`, "FILE_READ_HTTP", 502);
  const payload = await response.json() as Record<string, unknown>;
  const markdown = typeof payload.markdown === "string" ? payload.markdown : "";
  if (!markdown.trim()) throw new FileReadError("NexcoreFileRead 没有抽到可读内容", "FILE_READ_EMPTY", 422);
  return {
    filename: String(payload.filename || fileName),
    markdown: markdown.slice(0, 2_000_000),
    ocr: payload.ocr === true,
    engine: String(payload.engine || "nexcore-file-read"),
    warnings: Array.isArray(payload.warnings) ? payload.warnings.map(String).slice(0, 20) : [],
    truncated: markdown.length > 2_000_000,
    bytes: file.size
  };
}
