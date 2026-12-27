export class ApiError extends Error { code: string; constructor(code: string, message: string) { super(message); this.code = code; } }
/** 普通局域网 HTTP 没有 randomUUID；getRandomValues 仍可用，返回十六进制随机 ID。 */
export function randomId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
}
// localStorage 而不是 sessionStorage：服务端的会话令牌现在是持久的，
// 用 sessionStorage 会让「关掉标签页再打开」白掉一次登录，与持久会话自相矛盾。
let token = localStorage.getItem("nexcore-token") || "";
const mobileTransport = () => {
  try { return localStorage.getItem("nexcore-mobile-device") === "1"; } catch { return false; }
};
async function transportFetch(path: string, init: RequestInit = {}) {
  if (mobileTransport()) return (await import("./secure")).secureFetch(path, init);
  return fetch(path, init);
}
export async function bootstrap() {
  const pair = new URLSearchParams(location.search).get("pair");
  if (pair) {
    if (new URLSearchParams(location.search).get("scan") === "app") {
      throw new ApiError("MOBILE_SCAN_REQUIRED", "请先安装 NexCode 手机端，再用软件内的“扫描电脑连接码”读取二维码");
    }
    const psk = new URLSearchParams(location.hash.slice(1)).get("psk");
    const spk = new URLSearchParams(location.search).get("spk") || "";
    if (!psk) throw new ApiError("PAIR_DENIED", "配对链接缺少一次性噪声密钥，请重新生成二维码");
    const secure = await import("./secure");
    const paired = await secure.securePair(pair, spk, Uint8Array.from(atob(psk.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - psk.length % 4) % 4)), char => char.charCodeAt(0)), /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? "手机" : "浏览器设备");
    token = String(paired.token);
    localStorage.setItem("nexcore-token", token);
    const remaining = new URLSearchParams(location.search);
    remaining.delete("pair");
    remaining.delete("spk");
    remaining.delete("scan");
    history.replaceState(null, "", location.pathname + (remaining.size ? `?${remaining}` : ""));
  }
  const launch = new URLSearchParams(location.hash.slice(1)).get("token");
  if (launch) {
    history.replaceState(null, "", location.pathname);
    const response = await fetch("/api/bootstrap", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: launch }) });
    const result = await response.json();
    if (!result.ok) { if (!token) throw new ApiError(result.error.code, result.error.message); }
    else { token = result.data.token; localStorage.setItem("nexcore-token", token); }
  }
}
export async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await transportFetch("/api" + path, { method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, ...(method === "POST" && path === "/chat" ? { "Idempotency-Key": randomId() } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const result = await response.json();
  if (!result.ok) throw new ApiError(result.error?.code || "UNKNOWN", result.error?.message || "请求失败");
  return result.data;
}
/** 音频转写走 multipart，不能复用 JSON 的 api()。 */
export async function upload<T = any>(path: string, file: File): Promise<T> {
  const form = new FormData();
  form.append("file", file);
  const response = await transportFetch("/api" + path, { method: "POST", headers: { Authorization: "Bearer " + token }, body: form });
  const result = await response.json();
  if (!result.ok) throw new ApiError(result.error?.code || "UNKNOWN", result.error?.message || "请求失败");
  return result.data;
}
/**
 * 带鉴权取回二进制并转成 object URL。
 * 为什么不能直接 <img src="/api/attachments/xxx">：接口要 Authorization 头，而 <img> 发不出
 * 自定义请求头，那样只会得到一张 401 的裂图。所以只能 fetch 回来再交给 <img>。
 * 调用方负责在卸载时 URL.revokeObjectURL —— 不撤的话长对话会一直攒着已经看不到的图片。
 */
export async function blobUrl(path: string): Promise<string> {
  const response = await transportFetch("/api" + path, { headers: { Authorization: "Bearer " + token } });
  if (!response.ok) throw new ApiError("FILE_READ", "文件读取失败");
  return URL.createObjectURL(await response.blob());
}
export async function stream(runId: string, after: number, signal: AbortSignal, receive: (event: any) => void) {  const response = await transportFetch(`/api/runs/${runId}/stream?after=${after}`, { headers: { Authorization: "Bearer " + token }, signal });
  if (!response.ok || !response.body) throw new Error("运行事件连接失败");
  const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, index); buffer = buffer.slice(index + 2);
        const data = frame.split("\n").find(line => line.startsWith("data: "))?.slice(6);
        if (data) receive(JSON.parse(data));
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}
export function download(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = name; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
