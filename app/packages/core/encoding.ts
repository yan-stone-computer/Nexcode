/**
 * 文本输入并不总是 UTF-8：Windows 记事本、旧 CSV、PowerShell 本地代码页都可能给 GB18030。
 * 先严格尝试 UTF-8，失败再按 GB18030 解码；带 BOM 的 UTF-16 直接按声明解码。
 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes.subarray(3));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}

export const decodeProcessText = (value: string | Uint8Array): string =>
  typeof value === "string" ? value : decodeText(value);
