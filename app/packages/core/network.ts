import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { AppError } from "./types.ts";

const MAX_REDIRECTS = 5;

function ipv4Parts(address: string): number[] | null {
  const parts = address.split(".").map(Number);
  return parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

function ipv6Bytes(address: string): number[] | null {
  const value = address.toLowerCase().split("%")[0];
  if (isIP(value) !== 6) return null;
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) => {
    if (!part) return [] as string[];
    const items = part.split(":");
    const last = items.at(-1);
    if (last?.includes(".")) {
      const v4 = ipv4Parts(last);
      if (!v4) return [];
      items.splice(-1, 1, ((v4[0] << 8) | v4[1]).toString(16), ((v4[2] << 8) | v4[3]).toString(16));
    }
    return items;
  };
  const left = groups(halves[0]);
  const right = halves.length === 2 ? groups(halves[1]) : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const all = [...left, ...Array(missing).fill("0"), ...right];
  if (all.length !== 8) return null;
  const bytes: number[] = [];
  for (const group of all) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const parsed = Number.parseInt(group, 16);
    bytes.push(parsed >> 8, parsed & 0xff);
  }
  return bytes;
}

/** Reject every destination that is not clearly public unicast. */
export function blockedAddress(address: string): boolean {
  const value = String(address || "").toLowerCase().split("%")[0];
  if (isIP(value) === 4) {
    const parts = ipv4Parts(value)!;
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51) ||
      (a === 203 && b === 0) ||
      a >= 224;
  }
  if (isIP(value) === 6) {
    const bytes = ipv6Bytes(value);
    if (!bytes) return true;
    const embedded = (offset: number) => bytes.slice(offset, offset + 4).join(".");
    const zeroThrough = (offset: number) => bytes.slice(0, offset).every(byte => byte === 0);
    if (zeroThrough(12)) return true; // ::/128, ::1 and deprecated IPv4-compatible ::/96
    if (zeroThrough(10) && bytes[10] === 0xff && bytes[11] === 0xff) return blockedAddress(embedded(12));
    if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) return blockedAddress(embedded(12));
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return blockedAddress(embedded(2));
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0) return true; // Teredo
    if (bytes[0] === 0x01 && bytes[1] === 0 && bytes.slice(2, 12).every(byte => byte === 0)) return true; // 100::/64
    if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true; // fec0::/10
    if (bytes[0] === 0xff) return true; // ff00::/8
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // documentation
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 2) return true; // benchmarking
    if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && (bytes[3] === 0x10 || bytes[3] === 0x20)) return true; // ORCHID
    return false;
  }
  return true;
}

function checkedLookup(allowPrivate: boolean) {
  return (hostname: string, _options: unknown, callback: (error: NodeJS.ErrnoException | null, address?: string, family?: number) => void) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) return callback(error);
      if (!addresses.length) return callback(new AppError("DNS_EMPTY", `域名没有可用地址：${hostname}`, 502));
      if (!allowPrivate && addresses.some(item => blockedAddress(item.address))) {
        return callback(new AppError("PRIVATE_ADDRESS_DENIED", "远程请求不允许访问本机、内网或保留地址", 403));
      }
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

export type SafeResponse = { url: string; status: number; headers: IncomingHttpHeaders; body: Buffer };

async function requestOnce(url: URL, options: { timeoutMs: number; maxBytes: number; allowPrivate: boolean }, redirects: number): Promise<SafeResponse & { location?: string }> {
  if (!["http:", "https:"].includes(url.protocol)) throw new AppError("INVALID_URL", "只允许 http/https 地址");
  if (url.username || url.password) throw new AppError("INVALID_URL", "地址不能内嵌凭据");
  if (!options.allowPrivate && isIP(url.hostname) && blockedAddress(url.hostname)) {
    throw new AppError("PRIVATE_ADDRESS_DENIED", "远程请求不允许访问本机、内网或保留地址", 403);
  }
  return new Promise<SafeResponse & { location?: string }>((resolve, reject) => {
    let settled = false;
    const finish = (error: unknown, value?: SafeResponse & { location?: string }) => {
      if (settled) return;
      settled = true;
      if (error) reject(error); else resolve(value!);
    };
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "GET",
      agent: false,
      lookup: checkedLookup(options.allowPrivate) as never,
      headers: {
        "User-Agent": "NexcoreWork/0.1 (+local assistant)",
        "Accept-Encoding": "identity"
      },
      timeout: options.timeoutMs
    }, response => {
      const status = response.statusCode || 0;
      const location = status >= 300 && status < 400 && response.headers.location
        ? new URL(response.headers.location, url).toString()
        : undefined;
      if (location) {
        response.resume();
        finish(null, { url: url.toString(), status, headers: response.headers, body: Buffer.alloc(0), location });
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("data", chunk => {
        const bytes = Buffer.from(chunk);
        length += bytes.length;
        if (length > options.maxBytes) {
          response.destroy();
          finish(new AppError("REMOTE_TOO_LARGE", `远程响应超过 ${options.maxBytes} 字节上限`, 413));
          return;
        }
        chunks.push(bytes);
      });
      response.once("end", () => finish(null, { url: url.toString(), status, headers: response.headers, body: Buffer.concat(chunks) }));
      response.once("error", finish);
    });
    request.once("timeout", () => request.destroy(new AppError("REMOTE_TIMEOUT", "远程请求超时", 504)));
    request.once("error", finish);
    request.end();
  }).then(async result => {
    if (!result.location) return result;
    if (redirects >= MAX_REDIRECTS) throw new AppError("TOO_MANY_REDIRECTS", "远程地址重定向次数过多", 502);
    return requestOnce(new URL(result.location), options, redirects + 1);
  });
}

export async function safeRequest(input: string | URL, options: { timeoutMs?: number; maxBytes?: number; allowPrivate?: boolean } = {}): Promise<SafeResponse> {
  const url = input instanceof URL ? input : new URL(String(input));
  return requestOnce(url, {
    timeoutMs: Math.max(1000, Number(options.timeoutMs) || 30_000),
    maxBytes: Math.max(1024, Number(options.maxBytes) || 12 * 1024 * 1024),
    allowPrivate: options.allowPrivate === true
  }, 0);
}

export async function safeText(input: string | URL, options: { timeoutMs?: number; maxBytes?: number; allowPrivate?: boolean } = {}) {
  const response = await safeRequest(input, options);
  return { ...response, text: response.body.toString("utf8") };
}
