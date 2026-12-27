import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createApplication } from "../packages/core/server.ts";

const mock = createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (url.pathname === "/_cat/indices") return res.end(JSON.stringify([{ index: "ax-demo" }]));
  if (url.pathname === "/ax-*/_search") {
    return res.end(JSON.stringify({
      hits: {
        hits: [{
          _index: "ax-demo",
          _id: "src/card.ts:42",
          _score: 12.5,
          _source: { ax_path: "src/card.ts", start_line: 42, code: "export function dragCard() {}" }
        }]
      }
    }));
  }
  if (url.pathname === "/_hub/v1/search") {
    return res.end(JSON.stringify({
      corpora: [{
        slug: "demo-corpus",
        best_score: 9,
        licence_spdx: "MIT",
        best_hit: { file: "src/draw.ts", line: 8, text: "export function draw() {}" }
      }]
    }));
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ error: "not found" }));
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
const mockPort = mock.address().port;

const app = createApplication({ dataDir: mkdtempSync(join(tmpdir(), "nexcore-xerj-ui-")), builtins: false });
await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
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
  await page.getByRole("button", { name: /搜索与命令/ }).click();
  await page.getByPlaceholder(/搜索页面/).fill("参考检索");
  await page.getByRole("button", { name: "参考检索", exact: true }).click();
  await page.getByRole("heading", { name: "参考检索", exact: true }).waitFor();
  await page.getByLabel("节点地址").fill(`http://127.0.0.1:${mockPort}`);
  await page.getByLabel("索引范围").fill("ax-*");
  await page.getByRole("button", { name: "保存配置", exact: true }).click();
  await page.getByRole("button", { name: "测试连接", exact: true }).click();
  await page.getByRole("button", { name: "启用检索", exact: true }).click();
  await page.getByLabel("XERJ 检索").fill("drag inertia");
  await page.getByRole("button", { name: "检索参考", exact: true }).click();
  await page.locator(".xerj-book").first().waitFor();
  await page.waitForTimeout(500);
  assert.match(await page.locator(".xerj-passage").innerText(), /dragCard/);
  await page.screenshot({ path: join(process.cwd(), "outputs", "xerj-reference-shelf.png") });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, screenshot: join(process.cwd(), "outputs", "xerj-reference-shelf.png") }));
} finally {
  await browser.close();
  await app.close();
  await new Promise((resolve) => mock.close(resolve));
}
