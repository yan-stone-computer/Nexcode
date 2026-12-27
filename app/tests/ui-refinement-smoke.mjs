import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createApplication } from "../packages/core/server.ts";

const app = createApplication({ dataDir: mkdtempSync(join(tmpdir(), "nexcore-ui-refinement-")), builtins: false });
await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
const port = app.server.address().port;
app.store.importDocument("智能体记忆设计规范", "# 智能体记忆规范\n\n长期记忆只保存稳定、可复用的事实。\n\n```ts\nconst recall = memory.filter(item => item.status === \"active\");\n```\n");
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}/#token=${app.launchToken}`, { waitUntil: "networkidle" });

  assert.equal(await page.locator(".app").getAttribute("data-page"), "chat");
  assert.ok(await page.locator(".nav-item[data-tooltip]").count() >= 4, "桌面导航必须保留悬停名称");
  assert.ok((await page.locator(".sidebar").boundingBox()).width >= 240, "桌面侧栏采用 WorkBuddy 式宽导航");
  assert.equal(await page.locator(".sidebar .nav-more").count(), 0, "侧栏不应保留多余的“更多”行");
  assert.equal(await page.locator(".sidebar nav").evaluate(element => getComputedStyle(element).overflowX), "hidden", "侧栏不应出现横向滚动条");
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent-solid").trim()), "#0d0d0d", "主要交互应使用 Codex 式中性色");
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent-dark").trim()), "#006f9f", "Logo 青色只保留在强调与链接");
  assert.equal(await page.locator('.nav-more-list [data-page-target="toolbox"]').count(), 0, "工具箱不应继续占用侧栏");
  assert.equal(await page.locator('.composer-options [aria-label="打开工具箱"]').count(), 1, "工具箱应进入对话输入区");
  assert.equal(await page.locator('.sidebar-bottom [data-page-target="mobile"]').count(), 1, "连接手机应固定在左下角");
  assert.equal(await page.locator(".inspector").isHidden(), true, "桌面默认先收起检视栏，降低首屏信息密度");
  await page.waitForTimeout(350);
  const simplifiedScreenshot = join(process.cwd(), "outputs", "ui-chat-simplified.png");
  await page.screenshot({ path: simplifiedScreenshot });
  await page.locator(".inspector-rail").click();
  await page.locator(".inspector").waitFor();
  await page.getByRole("button", { name: "搜索与命令" }).click();
  await page.locator(".command-search input").fill("API 管理");
  await page.locator(".command-group button").filter({ hasText: "API 管理" }).first().click();
  await page.locator(".api-studio").waitFor();
  await page.getByRole("button", { name: "发送请求" }).click();
  await page.locator(".api-logs > div").first().waitFor();
  assert.match(await page.locator(".api-console pre").first().innerText(), /version|auth|workspace/i);
  await page.waitForTimeout(350);
  const apiScreenshot = join(process.cwd(), "outputs", "ui-api-terminal.png");
  await page.screenshot({ path: apiScreenshot });
  await page.locator('[data-page-target="knowledge"]').click();
  await page.locator(".knowledge-studio").waitFor();
  await page.locator(".knowledge-textarea").waitFor();
  await page.locator(".knowledge-title").fill("智能体记忆设计规范 v2");
  await page.getByRole("button", { name: "保存版本" }).click();
  await page.locator(".knowledge-notice.ok").waitFor();
  assert.match(await page.locator(".knowledge-notice.ok").innerText(), /版本 2/);
  await page.waitForTimeout(350);
  const knowledgeScreenshot = join(process.cwd(), "outputs", "ui-knowledge-nordic.png");
  await page.screenshot({ path: knowledgeScreenshot });
  await page.locator('[data-page-target="chat"]').click();
  await page.waitForTimeout(350);

  await page.locator('[data-page-target="extensions"]').click();
  await page.locator('[data-page-target="agents"]').click();
  await page.locator(".app[data-page=\"agents\"] .asset-card").first().waitFor();
  assert.equal(await page.locator('.nav-more-list [data-page-target="workflow"]').count(), 0, "编排入口应从侧栏移入智能体上下文");
  assert.equal(await page.getByRole("button", { name: "编排画布" }).count(), 1);
  await page.waitForTimeout(350);
  const agentScreenshot = join(process.cwd(), "outputs", "ui-agent-card-deck.png");
  await page.screenshot({ path: agentScreenshot });
  await page.locator('[data-page-target="chat"]').click();
  await page.waitForTimeout(350);
  await page.getByRole("button", { name: "打开工具箱" }).click();
  await page.locator(".tool-card").first().waitFor();
  await page.getByRole("textbox", { name: "搜索工具" }).fill("PDF");
  assert.ok(await page.locator(".tool-card").count() >= 2);
  await page.waitForTimeout(350);
  const toolScreenshot = join(process.cwd(), "outputs", "ui-tool-card-deck.png");
  await page.screenshot({ path: toolScreenshot });
  await page.getByRole("textbox", { name: "搜索工具" }).fill("");
  await page.locator('[data-page-target="chat"]').click();
  await page.waitForTimeout(350);

  const input = page.locator("textarea[aria-label]").first();
  await input.waitFor();
  const immediateEnterPrevented = await input.evaluate(element => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "candidate" }));
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "candidate" }));
    return !element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  });
  assert.equal(immediateEnterPrevented, true);
  const seed = page.locator(".seed-card").first();
  await seed.waitFor();
  const seedBox = await seed.boundingBox();
  assert.ok(seedBox);
  await seed.dispatchEvent("pointermove", { clientX: seedBox.x + seedBox.width * .72, clientY: seedBox.y + seedBox.height * .34, pointerType: "mouse" });
  const pointerX = await seed.evaluate(element => element.style.getPropertyValue("--pointer-x"));
  assert.match(pointerX, /%$/);

  const splitter = page.locator(".inspector-splitter");
  await splitter.waitFor();
  await splitter.dblclick();
  await page.waitForTimeout(100);
  const mainWidth = (await page.locator(".content-layout > main").boundingBox()).width;
  const inspectorWidth = (await page.locator(".inspector").boundingBox()).width;
  assert.ok(mainWidth > inspectorWidth && inspectorWidth >= 220 && inspectorWidth <= 280);

  const handle = await splitter.boundingBox();
  assert.ok(handle);
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 300);
  await page.mouse.down();
  await page.mouse.move(10, handle.y + 300, { steps: 3 });
  await page.mouse.up();
  await page.locator(".inspector").waitFor({ state: "hidden" });
  await page.keyboard.press("Escape");
  await page.locator(".inspector").waitFor({ state: "visible" });

  const lightScreenshot = join(process.cwd(), "outputs", "ui-refinement-light.png");
  await page.screenshot({ path: lightScreenshot });
  await page.locator(".theme-toggle").click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  const dark = await page.evaluate(() => ({
    weight: getComputedStyle(document.body).fontWeight,
    surface: getComputedStyle(document.documentElement).getPropertyValue("--bg-base").trim(),
    hairline: getComputedStyle(document.documentElement).getPropertyValue("--hairline").trim()
  }));
  assert.equal(dark.weight, "350");
  assert.equal(dark.surface, "#212121");
  assert.equal(dark.hairline, ".5px");
  assert.deepEqual(errors, []);

  const screenshot = join(process.cwd(), "outputs", "ui-refinement-dark.png");
  await page.screenshot({ path: screenshot });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".mobile-tabbar").waitFor();
  assert.equal(await page.locator(".mobile-tabbar button").count(), 4);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.locator(".topbar").evaluate(element => getComputedStyle(element).backdropFilter), "none", "Codex 式顶栏保持实色，不用装饰性毛玻璃");
  await page.locator(".mobile-tabbar button").nth(1).click();
  await page.locator(".knowledge-studio").waitFor();
  await page.waitForTimeout(350);
  const mobileScreenshot = join(process.cwd(), "outputs", "ui-refinement-mobile-glass.png");
  await page.screenshot({ path: mobileScreenshot });
  await page.locator(".mobile-tabbar button").nth(2).click();
  await page.locator(".app[data-page=\"agents\"] .asset-card").first().waitFor();
  await page.waitForTimeout(350);
  const mobileAgentScreenshot = join(process.cwd(), "outputs", "ui-mobile-agent-cards.png");
  await page.screenshot({ path: mobileAgentScreenshot });
  await page.locator(".mobile-tabbar button").nth(0).click();
  await page.locator('.app[data-page="chat"]').waitFor();
  const mobileComposerActions = page.getByRole("toolbar", { name: "手机输入选项" });
  await mobileComposerActions.waitFor();
  assert.equal(await mobileComposerActions.getByRole("button").count(), 6, "手机输入区保留五个高频操作和一个设置入口");
  await page.waitForTimeout(350);
  const mobileToolScreenshot = join(process.cwd(), "outputs", "ui-mobile-tool-cards.png");
  await page.screenshot({ path: mobileToolScreenshot });
  console.log(JSON.stringify({ passed: true, immediateEnterPrevented, halfSplit: [Math.round(mainWidth), Math.round(inspectorWidth)], dark, simplifiedScreenshot, lightScreenshot, screenshot, apiScreenshot, knowledgeScreenshot, agentScreenshot, toolScreenshot, mobileScreenshot, mobileAgentScreenshot, mobileToolScreenshot }));
} finally {
  await browser.close();
  await app.close();
}
