import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createApplication } from "../packages/core/server.ts";
import { listenSafe } from "./listen.ts";

const upstream = createServer(async (req, res) => {
  if (req.url === "/v1/models") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "parallel-test", context_window: 131072 }] }));
    return;
  }
  for await (const _chunk of req) { /* consume body */ }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  setTimeout(() => {
    if (res.destroyed) return;
    res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "并行任务完成。" } }] }) + "\n\n");
    res.write("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  }, 2500);
});
await listenSafe(upstream);

const app = createApplication({ dataDir: mkdtempSync(join(tmpdir(), "nexcore-parallel-ui-")), builtins: false, autoSessionWorkspace: false });
await listenSafe(app.server);
app.store.put("providers", {
  id: "parallel-provider",
  name: "并行测试模型",
  baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
  model: "parallel-test",
  keyEnv: "",
  inputPrice: 0,
  outputPrice: 0,
  capabilities: ["chat"],
  enabled: true
});
app.store.put("agents", { ...app.store.require("agents", "assistant"), knowledge: false });
app.store.importDocument("并行测试资料", "这是用于验证提示条不再遮挡输入区的本地资料。");
const port = app.server.address().port;
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`http://127.0.0.1:${port}/#token=${app.launchToken}`, { waitUntil: "domcontentloaded" });
  assert.equal(await page.locator(".rail-toggle").count(), 0, "左侧边栏不再显示折叠按钮");
  assert.equal(await page.locator(".knowledge-off-notice").count(), 0, "知识库关闭时不再显示阻断式黄色提示");
  await page.getByLabel("选择模型").selectOption("parallel-provider");
  await page.getByLabel("任务输入").fill("第一个并行任务");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await page.locator(".stop-button").waitFor({ timeout: 10000 });

  await page.getByRole("button", { name: "新建对话", exact: true }).click();
  assert.equal(await page.getByText("先停止当前任务，再新建对话", { exact: true }).count(), 0, "运行中新建对话不应再被拦截");
  await page.getByRole("heading", { name: /NexCode.*今天做点什么/ }).waitFor({ timeout: 5000 });

  await page.getByLabel("任务输入").fill("第二个并行任务");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && !app.store.list("runs").some(run => run.input === "第二个并行任务")) {
    await page.waitForTimeout(50);
  }

  const first = app.store.list("runs").find(run => run.input === "第一个并行任务");
  const second = app.store.list("runs").find(run => run.input === "第二个并行任务");
  assert.ok(first && second, "两个任务都应创建独立运行");
  assert.notEqual(first.sessionId, second.sessionId, "并行任务必须落在不同会话");
  console.log("[parallel-ui] 运行中成功切换到新对话，并创建了第二个独立任务");
} finally {
  await browser.close();
  await app.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
}
