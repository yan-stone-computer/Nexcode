import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createApplication } from "../packages/core/server.ts";

let sawComputerGroup = false;
const mock = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  sawComputerGroup ||= JSON.stringify(body.tools || []).includes("电脑控制");
  const sawTool = body.messages.some(message => message.role === "tool");
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (!sawTool) {
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: "我先检查一下工作区。" } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: "timeline-load", function: { name: "builtin_tool_load", arguments: JSON.stringify({ group: "工作区文件" }) } }] }, finish_reason: "tool_calls" }]
    }) + '\n\n');
  } else {
    await new Promise(resolve => setTimeout(resolve, 800));
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: "检查完成，工作区可以使用。" } }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 20 } }) + '\n\n');
  }
  res.end("data: [DONE]\n\n");
});
await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));

const app = createApplication({ dataDir: mkdtempSync(join(tmpdir(), "timeline-ui-")), builtins: false });
await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
app.store.put("providers", {
  id: "timeline", name: "Timeline", baseUrl: `http://127.0.0.1:${mock.address().port}/v1`,
  model: "timeline", keyEnv: "", inputPrice: 0, outputPrice: 0, enabled: true, capabilities: ["chat"]
});
app.store.put("settings", { ...(app.store.get("settings", "app") || {}), id: "app", network: true, memory: false, memoryMode: "off" });

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#token=${app.launchToken}`, { waitUntil: "networkidle" });
  const computer = page.getByRole("button", { name: "开启 Computer Ctrl" });
  await computer.waitFor();
  assert.equal(await computer.getAttribute("aria-pressed"), "false");
  await computer.click();
  assert.equal(await page.getByRole("button", { name: "关闭 Computer Ctrl" }).getAttribute("aria-pressed"), "true");
  await page.getByLabel("任务输入").fill("列一下工作区里的文件");
  await page.getByRole("button", { name: "发送任务", exact: true }).click();

  const live = page.locator(".message.assistant .conversation-timeline").last();
  await live.waitFor({ timeout: 15000 });
  await live.locator(".timeline-tool").waitFor({ timeout: 15000 });
  await page.locator(".timeline-text").filter({ hasText: "检查完成" }).last().waitFor({ timeout: 15000 });
  const liveText = await page.locator(".message.assistant .conversation-timeline").last().innerText();
  assert.ok(liveText.indexOf("我先检查一下工作区") < liveText.indexOf("工作区文件"), "工具应当排在第一段说明之后");
  assert.ok(liveText.indexOf("工作区文件") < liveText.indexOf("检查完成"), "最终说明应当排在工具之后");

  const final = page.locator(".message.assistant:not(.live) .conversation-timeline").last();
  await final.waitFor({ timeout: 15000 });
  const finalText = await final.innerText();
  assert.ok(finalText.indexOf("我先检查一下工作区") < finalText.indexOf("工作区文件"), "历史记录必须保留步骤顺序");
  assert.ok(finalText.indexOf("工作区文件") < finalText.indexOf("检查完成"), "历史记录必须保留工具后的说明");
  assert.equal(sawComputerGroup, true, "胶囊开启后工具索引必须提供电脑控制分组");
  await page.locator(".toast").evaluateAll(nodes => nodes.forEach(node => node.remove()));
  await page.screenshot({ path: join(process.cwd(), "outputs", "conversation-timeline.png") });
  console.log(JSON.stringify({ passed: true, screenshot: join(process.cwd(), "outputs", "conversation-timeline.png") }));
} finally {
  await browser.close();
  await app.close();
  await new Promise(resolve => mock.close(resolve));
}
