import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";
import jsQR from "jsqr";

const [imagePath, expected] = process.argv.slice(2);
if (!imagePath || !expected) {
  throw new Error("usage: node scripts/verify-download-qr.mjs <png> <expected-url>");
}

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});
try {
  const page = await browser.newPage();
  const source = `data:image/png;base64,${readFileSync(imagePath).toString("base64")}`;
  const image = await page.evaluate(async source => {
    const element = new Image();
    element.src = source;
    await element.decode();
    const canvas = document.createElement("canvas");
    canvas.width = element.naturalWidth;
    canvas.height = element.naturalHeight;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(element, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    return { pixels: Array.from(pixels.data), width: canvas.width, height: canvas.height };
  }, source);
  const decoded = jsQR(Uint8ClampedArray.from(image.pixels), image.width, image.height);
  assert.ok(decoded, "QR code could not be decoded");
  assert.equal(decoded.data, expected);
  console.log(decoded.data);
} finally {
  await browser.close();
}
