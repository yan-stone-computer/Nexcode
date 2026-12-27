import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createApplication } from "../packages/core/server.ts";

const pages = [
  ["chat", "对话工作台"],
  ["extensions", "扩展能力"],
  ["knowledge", "知识库"],
  ["dashboard", "运行洞察"],
  ["traces", "运行轨迹"],
  ["api", "API 管理"],
  ["toolbox", "工具箱"],
  ["workflow", "编排画布"],
  ["crew", "协作台"],
  ["models", "接入模型"],
  ["agents", "智能体"],
  ["market", "技能市场"],
  ["mcp", "MCP 服务"],
  ["xerj", "参考检索"],
  ["memory", "长期记忆"],
  ["mobile", "手机控制"],
  ["capabilities", "能力目录"],
  ["settings", "打开设置"]
];

const root = process.cwd();
const output = join(root, "outputs", "page-audit");
mkdirSync(output, { recursive: true });
const app = createApplication({
  dataDir: mkdtempSync(join(tmpdir(), "nexcore-page-audit-")),
  builtins: false
});
await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
const port = app.server.address().port;
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});

async function openPage(page, label) {
  await page.locator(".command-button").click();
  await page.locator(".command-search input").waitFor();
  await page.locator(".command-search input").fill(label);
  await page.locator(".command-group button").filter({ hasText: label }).first().click();
  await page.waitForTimeout(180);
}

async function inspect(page, id, size) {
  const metrics = await page.evaluate(() => {
    const visible = element => {
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };
    const first = selector => [...document.querySelectorAll(selector)].find(visible) || null;
    const title = first(".page-header h1, .api-doc-head h1, .knowledge-title, .knowledge-empty h1, .extension-concierge h2, .welcome h1");
    const pageBox = first("main > .page, .api-workspace, .knowledge-editor");
    const cards = [...document.querySelectorAll(".asset-card, .settings-block, .tool-card, .source-card, .extension-card")]
      .filter(visible)
      .slice(0, 8)
      .map(element => {
        const style = getComputedStyle(element);
        return { shadow: style.boxShadow, radius: style.borderRadius, height: element.getBoundingClientRect().height };
      });
    return {
      title: title?.textContent?.trim() || "",
      titleSize: title ? Number.parseFloat(getComputedStyle(title).fontSize) : 0,
      pageWidth: pageBox?.getBoundingClientRect().width || 0,
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth,
      cards
    };
  });
  assert.ok(metrics.title, `${id} ${size}: page is missing a visible title`);
  assert.equal(metrics.overflow <= 1, true, `${id} ${size}: horizontal overflow ${metrics.overflow}px`);
  assert.ok(metrics.titleSize <= (["chat", "knowledge"].includes(id) ? 52 : 34), `${id} ${size}: title is ${metrics.titleSize}px`);
  if (size === "desktop") {
    assert.ok(metrics.pageWidth <= 1121, `${id}: content is ${metrics.pageWidth}px wide`);
  }
  for (const card of metrics.cards) {
    assert.ok(card.shadow === "none" || card.shadow === "", `${id} ${size}: card shadow remains (${card.shadow})`);
  }
  const shot = join(output, `${id}-${size}.png`);
  await page.screenshot({ path: shot });
  return { id, size, ...metrics, screenshot: shot };
}

try {
  const results = [];
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  await desktop.goto(`http://127.0.0.1:${port}/#token=${app.launchToken}`, { waitUntil: "networkidle" });
  for (const [id, label] of pages) {
    await openPage(desktop, label);
    await desktop.locator(`.app[data-page="${id}"]`).waitFor();
    results.push(await inspect(desktop, id, "desktop"));
  }

  await desktop.setViewportSize({ width: 390, height: 844 });
  await desktop.locator(".mobile-tabbar").waitFor();
  for (const [id, label] of pages) {
    await desktop.setViewportSize({ width: 1440, height: 1000 });
    await openPage(desktop, label);
    await desktop.locator(`.app[data-page="${id}"]`).waitFor();
    await desktop.setViewportSize({ width: 390, height: 844 });
    await desktop.locator(".mobile-tabbar").waitFor();
    results.push(await inspect(desktop, id, "mobile"));
  }

  writeFileSync(join(output, "metrics.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ passed: true, pages: pages.length, screenshots: results.length, output }));
} finally {
  await browser.close();
  await app.close();
}
