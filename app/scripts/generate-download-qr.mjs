import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import QRCode from "qrcode";

const [url, output] = process.argv.slice(2);
if (!url || !output) {
  throw new Error("usage: node scripts/generate-download-qr.mjs <url> <png>");
}
mkdirSync(dirname(output), { recursive: true });
await QRCode.toFile(output, url, {
  width: 512,
  margin: 4,
  errorCorrectionLevel: "M",
  color: { dark: "#0A2E33", light: "#FFFFFF" }
});
console.log(url);
