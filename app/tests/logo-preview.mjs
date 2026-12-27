import { chromium } from "playwright-core";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const svg = readFileSync(join(ROOT, "apps/web/public/logo.svg"), "utf8").replace(/<svg /, '<svg width="100%" height="100%" ');
const sizes = [128, 64, 32, 20, 16];
const cell = (bg, fg) => sizes.map(size => `<div style="display:flex;flex-direction:column;align-items:center;gap:8px">
  <div style="width:${size}px;height:${size}px">${svg}</div>
  <span style="font:11px ui-monospace,monospace;color:${fg}">${size}px</span></div>`).join("");

const html = `<!doctype html><html><body style="margin:0;font-family:system-ui">
<div style="display:flex;gap:40px;align-items:center;justify-content:center;height:300px;background:#ffffff">${cell("#fff", "#333")}</div>
<div style="display:flex;gap:40px;align-items:center;justify-content:center;height:300px;background:#0f1419">${cell("#0f1419", "#aaa")}</div>
<div style="display:flex;gap:60px;align-items:center;justify-content:center;height:300px;background:#f4f6f8">
  <div style="width:220px;height:220px">${svg}</div>
  <div style="display:flex;align-items:center;gap:12px;font-size:26px;font-weight:650;letter-spacing:-.6px;color:#1a1f24">
    <div style="width:44px;height:44px">${svg}</div><span>启核<span style="font-weight:400">NexcoreWork</span></span>
  </div>
</div>
</body></html>`;

mkdirSync(join(ROOT, "tests/.tmp"), { recursive: true });
const file = join(ROOT, "tests/.tmp/logo-preview.html");
writeFileSync(file, html);
const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
const page = await browser.newPage({ viewport: { width: 900, height: 900 }, deviceScaleFactor: 2 });
await page.goto("file:///" + file.replaceAll("\\", "/"));
await page.screenshot({ path: join(ROOT, "outputs/logo-preview.png"), fullPage: true });
await browser.close();
console.log("ok");
