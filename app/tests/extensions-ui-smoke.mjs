import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createApplication } from "../packages/core/server.ts";

const app = createApplication({ dataDir: mkdtempSync(join(tmpdir(), "nexcore-extensions-ui-")), builtins: false });
await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
const port = app.server.address().port;
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}/#token=${app.launchToken}`, { waitUntil: "networkidle" });
  await page.locator('[data-page-target="extensions"]').click();
  await page.getByRole("heading", { name: "扩展能力", exact: true }).waitFor();
  assert.equal(await page.locator(".extension-card").count(), 6);
  assert.match(await page.locator(".extension-card").filter({ hasText: "Open Code Review" }).innerText(), /Open Code Review/);
  await page.screenshot({ path: join(process.cwd(), "outputs", "extensions-center.png"), fullPage: true });
  await page.getByLabel("扩展助手").fill("添加一个 MCP");
  await page.getByRole("button", { name: "交给扩展助手" }).click();
  await page.getByRole("heading", { name: "MCP 服务", exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, screenshot: join(process.cwd(), "outputs", "extensions-center.png") }));
} finally {
  await browser.close();
  await app.close();
}
