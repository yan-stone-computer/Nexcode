import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createApplication } from "../packages/core/server.ts";

const app = createApplication({ dataDir: mkdtempSync(join(tmpdir(), "nexcore-kb-agent-")), builtins: false });
app.store.importDocument("高俊杰资料", "高俊杰是一名从事大模型应用开发的工程师。");
const reviewer = app.store.require("agents", "builtin-agent-reviewer");
app.store.put("agents", { ...reviewer, knowledge: false });
await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
const port = app.server.address().port;
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(`http://127.0.0.1:${port}/#token=${app.launchToken}`, { waitUntil: "networkidle" });
  await page.locator(".composer-options label select").first().selectOption("builtin-agent-reviewer");
  const knowledgeButton = page.locator(".composer-options .knowledge-toggle-button");
  await knowledgeButton.waitFor();
  assert.equal(await knowledgeButton.getAttribute("aria-pressed"), "false");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole("button", { name: "启用知识库回答" }).waitFor();
  await page.screenshot({ path: join(process.cwd(), "outputs", "knowledge-mobile-warning.png") });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await knowledgeButton.click();
  await page.waitForFunction(() => document.querySelector(".knowledge-toggle-button")?.getAttribute("aria-pressed") === "true");
  assert.equal(app.store.get("agents", "builtin-agent-reviewer").knowledge, true);
  assert.equal(await knowledgeButton.getAttribute("aria-pressed"), "true");
  await knowledgeButton.click();
  await page.waitForFunction(() => document.querySelector(".knowledge-toggle-button")?.getAttribute("aria-pressed") === "false");
  assert.equal(app.store.get("agents", "builtin-agent-reviewer").knowledge, false);
  await knowledgeButton.click();
  await page.waitForFunction(() => document.querySelector(".knowledge-toggle-button")?.getAttribute("aria-pressed") === "true");
  assert.equal(app.store.get("agents", "builtin-agent-reviewer").knowledge, true);

  await page.locator('.sidebar [data-page-target="extensions"]').click();
  await page.locator('[data-page-target="agents"]').click();
  await page.getByRole("button", { name: /代码审核员/ }).click();
  const toggle = page.getByLabel("自动检索知识库");
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), true);
  console.log(JSON.stringify({ passed: true, knowledgeNotice: true, editorToggle: true }));
} finally {
  await browser.close();
  await app.close();
}
