import Noise from "noise-handshake";
import NoiseCipher from "noise-handshake/cipher.js";
import { crypto_hash_sha256 } from "sodium-javascript/crypto_hash_sha256.js";

type Pending = {
  controller?: ReadableStreamDefaultController<Uint8Array>;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
  resolved: boolean;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const toBytes = (value: Uint8Array | ArrayBuffer) => value instanceof Uint8Array ? value : new Uint8Array(value);
const toBase64 = (value: Uint8Array) => {
  let binary = "";
  for (let offset = 0; offset < value.length; offset += 0x8000) binary += String.fromCharCode(...value.subarray(offset, offset + 0x8000));
  return btoa(binary);
};
const fromBase64 = (value: string) => {
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
};
const fromBase64Url = (value: string) => fromBase64(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4));
const toBase64Url = (value: Uint8Array) => toBase64(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function fingerprintPublicKey(publicKey: Uint8Array) {
  const hash = new Uint8Array(32);
  crypto_hash_sha256(hash, publicKey, publicKey.length);
  return toBase64Url(hash.subarray(0, 16));
}
/**
 * 电脑端只给 6 位配对码时，手机用同一个派生函数得到 Noise PSK（与电脑端 server.ts 的
 * pairingPskFromCode 必须逐字节一致）。仍走 XXpsk0，所以配对消息和令牌都不明文传输。
 */
export function pairingPskFromCode(code: string) {
  const message = encoder.encode(`nexcore-pair:${String(code).trim()}`);
  const hash = new Uint8Array(32);
  crypto_hash_sha256(hash, message, message.length);
  return hash;
}
function socketUrl(mode: string, params: Record<string, string>, base: string) {
  const url = new URL("/secure", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("mode", mode);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}
function nextMessage(ws: WebSocket, timeout = 12000): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => cleanup(new Error("加密握手超时")), timeout);
    const cleanup = (error?: Error) => {
      clearTimeout(timer);
      ws.removeEventListener("message", message);
      ws.removeEventListener("close", closed);
      ws.removeEventListener("error", failed);
      if (error) reject(error);
    };
    const message = (event: MessageEvent) => { cleanup(); resolve(new Uint8Array(event.data as ArrayBuffer)); };
    const closed = () => cleanup(new Error("加密连接已关闭"));
    const failed = () => cleanup(new Error("加密连接失败"));
    ws.addEventListener("message", message, { once: true });
    ws.addEventListener("close", closed, { once: true });
    ws.addEventListener("error", failed, { once: true });
  });
}
function opened(ws: WebSocket) {
  return new Promise<void>((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) { resolve(); return; }
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("无法建立加密 WebSocket")), { once: true });
  });
}
function sendBinary(ws: WebSocket, value: Uint8Array) {
  ws.send(value);
}

class SecureTransport {
  private ws: WebSocket;
  private sendCipher: NoiseCipher;
  private receiveCipher: NoiseCipher;
  private requests = new Map<string, Pending>();
  private sequence = 0;
  private closed = false;
  private heartbeat: ReturnType<typeof setInterval>;

  constructor(ws: WebSocket, sendKey: Uint8Array, receiveKey: Uint8Array, sendCipher?: NoiseCipher, receiveCipher?: NoiseCipher) {
    this.ws = ws;
    this.sendCipher = sendCipher || new NoiseCipher(sendKey);
    this.receiveCipher = receiveCipher || new NoiseCipher(receiveKey);
    ws.binaryType = "arraybuffer";
    this.heartbeat = setInterval(() => {
      if (!this.closed && this.ws.readyState === WebSocket.OPEN) sendBinary(this.ws, this.sendCipher.encrypt(encoder.encode(JSON.stringify({ type: "ping", at: Date.now() }))));
    }, 20_000);
    ws.addEventListener("message", event => this.onMessage(new Uint8Array(event.data as ArrayBuffer)));
    ws.addEventListener("close", () => {
      this.closed = true;
      clearInterval(this.heartbeat);
      for (const pending of this.requests.values()) {
        if (pending.resolved) pending.controller?.error(new Error("加密连接已断开"));
        else pending.reject(new Error("加密连接已断开"));
      }
      this.requests.clear();
    });
  }

  sendJson(value: unknown) {
    if (this.closed) throw new Error("加密连接已断开");
    sendBinary(this.ws, this.sendCipher.encrypt(encoder.encode(JSON.stringify(value))));
  }

  private onMessage(data: Uint8Array) {
    const frame = JSON.parse(decoder.decode(this.receiveCipher.decrypt(data))) as Record<string, any>;
    const pending = this.requests.get(String(frame.id || ""));
    if (!pending) return;
    if (frame.type === "response" && !pending.resolved) {
      pending.resolved = true;
      pending.resolve(new Response(new ReadableStream<Uint8Array>({ start: controller => { pending.controller = controller; } }), {
        status: Number(frame.status) || 200,
        headers: frame.headers || {}
      }));
    } else if (frame.type === "response.chunk") pending.controller?.enqueue(fromBase64(String(frame.data || "")));
    else if (frame.type === "response.end") { pending.controller?.close(); this.requests.delete(String(frame.id)); }
    else if (frame.type === "response.error") {
      const error = new Error(String(frame.message || "加密请求失败"));
      if (pending.resolved) pending.controller?.error(error); else pending.reject(error);
      this.requests.delete(String(frame.id));
    }
  }

  async request(path: string, init: RequestInit = {}) {
    const id = `${Date.now().toString(36)}-${++this.sequence}`;
    const target = new URL(path, location.href);
    const source = new Request(target, init);
    const body = new Uint8Array(await source.arrayBuffer());
    const headers: Record<string, string> = {};
    source.headers.forEach((value, key) => {
      if (["content-type", "accept", "range", "idempotency-key", "last-event-id"].includes(key.toLowerCase())) headers[key] = value;
    });
    const responsePromise = new Promise<Response>((resolve, reject) => {
      const fail = () => reject(new Error("加密连接被关闭"));
      if (this.closed) { fail(); return; }
      this.requests.set(id, { resolve, reject, resolved: false });
      this.sendJson({ type: "request", id, method: source.method, path: `${target.pathname}${target.search}`, headers, length: body.length });
      for (let offset = 0; offset < body.length; offset += 30000) this.sendJson({ type: "request.chunk", id, data: toBase64(body.subarray(offset, offset + 30000)) });
      this.sendJson({ type: "request.end", id });
    });
    return responsePromise;
  }

  close() { this.ws.close(); }
  isClosed() { return this.closed; }
}

let singleton: SecureTransport | null = null;
let connecting: Promise<SecureTransport> | null = null;
const DEVICE_FLAG = "nexcore-mobile-device";
const DEVICE_TOKEN = "nexcore-mobile-token";
const SERVER_KEY = "nexcore-mobile-server-key";
const SERVER_BASE = "nexcore-mobile-server-base";

function serverBase() {
  return localStorage.getItem(SERVER_BASE) || location.origin;
}
function openSocket(mode: string, params: Record<string, string>, base = serverBase()) {
  const ws = new WebSocket(socketUrl(mode, params, base));
  ws.binaryType = "arraybuffer";
  return ws;
}

async function handshake(ws: WebSocket, psk?: Uint8Array, expectedFingerprint = "") {
  await opened(ws);
  const noise = new Noise(psk ? "XXpsk0" : "XX", true, undefined, psk ? { psk } : {});
  noise.initialise(new Uint8Array());
  const reply = nextMessage(ws);
  sendBinary(ws, toBytes(noise.send()));
  noise.recv(await reply);
  sendBinary(ws, toBytes(noise.send()));
  if (!noise.complete) throw new Error("Noise 握手未完成");
  const actual = fingerprintPublicKey(toBytes(noise.rs!));
  if (expectedFingerprint && actual !== expectedFingerprint) throw new Error("服务器身份指纹不匹配，可能被中间人劫持");
  return { sendKey: toBytes(noise.tx), receiveKey: toBytes(noise.rx), actual };
}

export function hasMobileDevice() {
  try { return localStorage.getItem(DEVICE_FLAG) === "1" && Boolean(localStorage.getItem(DEVICE_TOKEN)); } catch { return false; }
}

export async function securePair(code: string, expectedFingerprint: string, psk: Uint8Array, name: string, base = location.origin) {
  const ws = openSocket("pair", { pair: code }, base);
  let keys: Awaited<ReturnType<typeof handshake>>;
  try {
    keys = await handshake(ws, psk, expectedFingerprint);
  } catch (cause) {
    ws.close();
    const reason = cause instanceof Error ? cause.message : String(cause);
    if (reason.includes("指纹")) throw cause;
    let host = base;
    try { host = new URL(base).host; } catch {}
    throw new Error(`无法连接电脑 ${host}。请确认手机和电脑连接同一个 Wi-Fi，并允许 Windows 防火墙访问 NexCode。`);
  }
  const send = new NoiseCipher(keys.sendKey);
  const receive = new NoiseCipher(keys.receiveKey);
  ws.binaryType = "arraybuffer";
  const pairedReply = nextMessage(ws);
  sendBinary(ws, send.encrypt(encoder.encode(JSON.stringify({ type: "pair", name }))));
  const paired = JSON.parse(decoder.decode(receive.decrypt(await pairedReply))) as Record<string, any>;
  if (paired.type !== "paired" || typeof paired.token !== "string") throw new Error("配对响应无效");
  localStorage.setItem(DEVICE_FLAG, "1");
  localStorage.setItem(DEVICE_TOKEN, paired.token);
  localStorage.setItem(SERVER_KEY, expectedFingerprint);
  localStorage.setItem(SERVER_BASE, base);
  singleton = new SecureTransport(ws, keys.sendKey, keys.receiveKey, send, receive);
  return paired;
}

/**
 * 只输入电脑上显示的短配对码完成配对（不需要扫二维码/粘贴完整载荷）。
 * 地址由调用方给（remember 的地址或热点网关）。走后同一条 XXpsk0 加密通道，
 * 服务器指纹在握手后由本机记录（首次信任），不依赖二维码里的 spk。
 */
export async function pairByCode(code: string, name: string, base: string) {
  const cleaned = String(code || "").trim().toUpperCase();
  const ws = openSocket("pair", { pair: cleaned, psk: "code" }, base);
  let keys: Awaited<ReturnType<typeof handshake>>;
  try {
    keys = await handshake(ws, pairingPskFromCode(cleaned), "");
  } catch {
    ws.close();
    let host = base;
    try { host = new URL(base).host; } catch {}
    throw new Error(`无法连接电脑 ${host}，或配对码不正确/已过期。请确认手机和电脑在同一个网络，并在电脑端重新生成配对码。`);
  }
  const send = new NoiseCipher(keys.sendKey);
  const receive = new NoiseCipher(keys.receiveKey);
  ws.binaryType = "arraybuffer";
  const pairedReply = nextMessage(ws);
  sendBinary(ws, send.encrypt(encoder.encode(JSON.stringify({ type: "pair", name }))));
  const paired = JSON.parse(decoder.decode(receive.decrypt(await pairedReply))) as Record<string, any>;
  if (paired.type !== "paired" || typeof paired.token !== "string") throw new Error("配对响应无效");
  localStorage.setItem(DEVICE_FLAG, "1");
  localStorage.setItem(DEVICE_TOKEN, paired.token);
  localStorage.setItem(SERVER_KEY, keys.actual);
  localStorage.setItem(SERVER_BASE, base);
  singleton = new SecureTransport(ws, keys.sendKey, keys.receiveKey, send, receive);
  return paired;
}

export async function pairFromScannedCode(value: string, name: string) {
  const payload = String(value || "").trim();
  const prefix = "NEXCORE-PAIR:1:";
  if (!payload.startsWith(prefix)) throw new Error("Invalid NexCode pairing code");
  let decoded: { base?: string; code?: string; spk?: string; psk?: string };
  try {
    decoded = JSON.parse(decoder.decode(fromBase64Url(payload.slice(prefix.length))));
  } catch {
    throw new Error("Corrupt NexCode pairing code");
  }
  let origin: URL;
  try { origin = new URL(String(decoded.base || "")); }
  catch { throw new Error("Invalid NexCode server address"); }
  const code = String(decoded.code || "");
  const fingerprint = String(decoded.spk || "");
  const psk = String(decoded.psk || "");
  if (!["http:", "https:"].includes(origin.protocol) || !code || !fingerprint || !psk) {
    throw new Error("Invalid NexCode pairing code");
  }
  await securePair(code, fingerprint, fromBase64Url(psk), name, origin.origin);
  return origin;
}

async function legacyPairFromScannedUrl(value: string, name: string) {
  const url = new URL(value);
  const code = url.searchParams.get("pair") || "";
  const expectedFingerprint = url.searchParams.get("spk") || "";
  const pskText = new URLSearchParams(url.hash.slice(1)).get("psk") || "";
  if (!code || !expectedFingerprint || !pskText) throw new Error("这不是 NexCode 电脑端生成的连接二维码");
  await securePair(code, expectedFingerprint, fromBase64Url(pskText), name, url.origin);
  return url;
}

export async function pairFromPairingCode(value: string, name: string) {
  const input = String(value || "").trim();
  if (!input) throw new Error("请粘贴电脑端复制的配对信息");
  if (input.startsWith("NEXCORE-PAIR:1:")) return pairFromScannedCode(input, name);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("配对信息不完整。请粘贴电脑端“复制配对信息”的整段内容，而不是只输入 6 位数字。");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("配对链接必须是电脑端生成的有效链接");
  }
  return legacyPairFromScannedUrl(url.toString(), name);
}

export async function secureFetch(path: string, init: RequestInit = {}) {
  if (!singleton || singleton.isClosed()) {
    if (!connecting) {
      connecting = (async () => {
        const expected = localStorage.getItem(SERVER_KEY) || "";
        const token = localStorage.getItem(DEVICE_TOKEN) || "";
        if (!expected || !token) throw new Error("设备尚未完成 Noise 配对");
        const ws = openSocket("device", {}, serverBase());
        const keys = await handshake(ws, undefined, expected);
        const send = new NoiseCipher(keys.sendKey);
        const receive = new NoiseCipher(keys.receiveKey);
        ws.binaryType = "arraybuffer";
        const readyReply = nextMessage(ws);
        sendBinary(ws, send.encrypt(encoder.encode(JSON.stringify({ type: "auth", token }))));
        const ready = JSON.parse(decoder.decode(receive.decrypt(await readyReply))) as Record<string, any>;
        if (ready.type !== "ready") throw new Error("设备认证失败");
        return new SecureTransport(ws, keys.sendKey, keys.receiveKey, send, receive);
      })().finally(() => { connecting = null; });
    }
    singleton = await connecting;
  }
  return singleton.request(path, init);
}
