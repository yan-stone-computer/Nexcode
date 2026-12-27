import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import QRCode from "qrcode";
import { chromium } from "playwright-core";
import { createApplication } from "../packages/core/server.ts";

const app = createApplication({ dataDir: mkdtempSync(join(tmpdir(), "nexcore-mobile-pair-error-")), builtins: false });
await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
const port = app.server.address().port;
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});

try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, permissions: ["clipboard-read", "clipboard-write"] });
  await page.goto(`http://127.0.0.1:${port}/?scan=1`, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "扫描电脑连接码" }).waitFor();
  const payload = `NEXCORE-PAIR:1:${Buffer.from(JSON.stringify({
    base: "http://127.0.0.1:1",
    code: "123456",
    spk: "unreachable-server",
    psk: randomBytes(32).toString("base64url")
  })).toString("base64url")}`;
  await page.getByRole("button", { name: "输入配对码", exact: true }).click();
  await page.getByRole("heading", { name: "输入配对码链接" }).waitFor();
  const manual = page.locator(".scanner-manual textarea");
  await page.evaluate(() => navigator.clipboard.writeText("NEXCORE-PAIR:1:clipboard-test"));
  await page.getByRole("button", { name: "粘贴", exact: true }).click();
  assert.equal(await manual.inputValue(), "NEXCORE-PAIR:1:clipboard-test");
  await page.getByRole("button", { name: "复制", exact: true }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "NEXCORE-PAIR:1:clipboard-test");
  await manual.fill("123456");
  await page.getByRole("button", { name: "连接电脑", exact: true }).click();
  const manualError = page.locator(".scanner-error");
  await manualError.waitFor();
  assert.match(await manualError.innerText(), /6 位数字/);
  await manual.fill(payload);
  await page.getByRole("button", { name: "连接电脑", exact: true }).click();
  await page.waitForFunction(() => document.querySelector(".scanner-error")?.textContent?.includes("同一个 Wi-Fi"), null, { timeout: 12000 });
  await page.getByRole("button", { name: "扫码配对", exact: true }).click();
  await page.getByRole("heading", { name: "扫描电脑连接码" }).waitFor();

  const image = await QRCode.toBuffer(payload, { type: "png", width: 420, margin: 2, errorCorrectionLevel: "M" });
  await page.locator(".scanner-card input[type=file]").last().setInputFiles({
    name: "pair.png",
    mimeType: "image/png",
    buffer: image
  });

  const error = page.locator(".scanner-error");
  await error.waitFor({ timeout: 12000 });
  assert.match(await error.innerText(), /同一个 Wi-Fi/);
  assert.match(await error.innerText(), /Windows 防火墙/);
  assert.match(await page.locator(".scanner-status").innerText(), /连接失败/);
  assert.equal(await page.locator(".scanner-camera video").count(), 1);
  console.log(JSON.stringify({ passed: true, error: await error.innerText() }));
} finally {
  await browser.close();
  await app.close();
}
