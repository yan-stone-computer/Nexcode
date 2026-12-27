import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { chromium } from "playwright-core";

const site = normalize(join(import.meta.dirname, "../../website"));
const output = normalize(join(process.cwd(), "outputs"));
mkdirSync(output, { recursive: true });

const mime = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml"
};

const server = createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const file = normalize(join(site, relative));
  if (!file.startsWith(site) || !existsSync(file)) {
    res.writeHead(404).end("Not found");
    return;
  }
  res.writeHead(200, { "Content-Type": mime[extname(file)] || "application/octet-stream" });
  createReadStream(file).pipe(res);
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
  await page.locator(".product-card").first().waitFor();
  assert.equal(await page.locator(".product-card").count(), 5, "首屏应展示全部 5 个产品");
  await page.locator(".product-card img").first().evaluate((image) => image.decode());
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(output, "nexcore-chromatic-desktop.png") });

  const firstCard = page.locator(".product-card").first();
  await firstCard.click();
  assert.equal(await firstCard.getAttribute("aria-pressed"), "true", "点击卡片后应翻到信息面");
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(output, "nexcore-card-flip.png") });
  await firstCard.click();
  assert.equal(await firstCard.getAttribute("aria-pressed"), "false", "再次点击应翻回正面");
  await page.waitForTimeout(600);

  const firstProduct = await page.locator("#showcaseTitle").innerText();
  const firstSite = await firstCard.getAttribute("data-site");
  const cardBox = await firstCard.boundingBox();
  assert.ok(cardBox);
  await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
  await page.mouse.down();
  for (let step = 1; step <= 6; step += 1) {
    await page.mouse.move(cardBox.x + cardBox.width / 2 - step * 20, cardBox.y + cardBox.height / 2);
    await page.waitForTimeout(20);
  }
  await page.mouse.up();
  await page.waitForTimeout(820);
  assert.notEqual(await page.locator("#showcaseTitle").innerText(), firstProduct, "拖动后产品名称要同步");
  assert.notEqual(await page.locator(".product-card").first().getAttribute("data-site"), firstSite, "拖动后产品链接要同步");

  await page.evaluate(() => {
    const cover = document.querySelector(".cover");
    window.scrollTo(0, (cover.offsetHeight - innerHeight) * 0.82);
  });
  await page.waitForTimeout(850);
  assert.ok(Number(await page.locator("#coverStage").evaluate((node) => getComputedStyle(node).getPropertyValue("--p"))) > 0.7);
  await page.screenshot({ path: join(output, "nexcore-chromatic-expanded.png") });

  await page.locator("#themeToggle").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  await page.waitForTimeout(500);
  await page.evaluate(() => document.activeElement.blur());
  await page.screenshot({ path: join(output, "nexcore-chromatic-dark.png") });
  await page.locator("#themeToggle").click();

  await page.locator("#products").scrollIntoViewIfNeeded();
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(output, "nexcore-products.png") });
  await page.locator(".prod").nth(1).hover();
  await page.waitForTimeout(250);
  assert.equal(await page.locator(".product-peek").evaluate((node) => node.classList.contains("is-visible")), true);
  await page.screenshot({ path: join(output, "nexcore-product-peek.png") });
  await page.mouse.move(2, 2);

  await page.locator("#articles").scrollIntoViewIfNeeded();
  await page.locator(".article").first().waitFor({ timeout: 10000 });
  assert.equal(await page.locator(".book-spine").count(), 12, "整面书架应一次展示全部文章");
  await page.screenshot({ path: join(output, "nexcore-bookshelf.png") });
  await page.locator(".book-spine").first().click();
  await page.locator("#bookOverlay.is-open").waitFor();
  assert.ok((await page.locator("#bookPreviewTitle").innerText()).length > 0, "书本封面应显示完整标题");
  await page.screenshot({ path: join(output, "nexcore-book-preview.png") });
  await page.getByRole("button", { name: "开始阅读" }).click();
  await page.locator("#articleModal:not([hidden])").waitFor({ timeout: 5000 });
  await page.locator("#articleModal img[src*='assets/architecture']").first().waitFor();
  await page.locator("#articleModal .modal-x").click();

  await page.locator('.book-spine[title*="从零写一个"]').click();
  await page.locator("#bookOverlay.is-open").waitFor();
  await page.getByRole("button", { name: "开始阅读" }).click();
  await page.locator("#articleModal:not([hidden])").waitFor({ timeout: 5000 });
  assert.equal(await page.locator("#amDiagram").isVisible(), true, "无内嵌图的文章应自动补全架构图");
  assert.match(await page.locator("#amDiagram img").getAttribute("src"), /skill-package-architecture\.svg$/);
  await page.locator("#amDiagram img").evaluate((image) => image.decode());
  await page.screenshot({ path: join(output, "nexcore-article-diagram.png") });
  await page.locator("#articleModal .modal-x").click();

  assert.equal(await page.locator("#directions").count(), 0, "技术方向章节应移除");
  assert.equal(await page.locator("#architecture").count(), 0, "架构章节应移除");

  await page.locator(".contact-line").scrollIntoViewIfNeeded();
  await page.waitForTimeout(850);
  assert.equal(await page.locator('img[src*="group-qr"]').count(), 0, "联系区不再展示二维码图片");
  assert.match(await page.locator(".contact-group").innerText(), /370626514/);
  await page.getByRole("button", { name: /复制交流群/ }).click();
  await page.locator(".contact-group small").filter({ hasText: "群号已复制" }).waitFor();
  await page.screenshot({ path: join(output, "nexcore-contact.png") });
  await page.locator(".contact-group").scrollIntoViewIfNeeded();
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(output, "nexcore-contact-group.png") });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(350);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(output, "nexcore-chromatic-mobile.png") });
  await page.locator("#articles").scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(output, "nexcore-bookshelf-mobile.png") });
  await page.locator(".book-spine").first().click();
  await page.locator("#bookOverlay.is-open").waitFor();
  await page.screenshot({ path: join(output, "nexcore-book-preview-mobile.png") });
  await page.locator(".book-close").click();
  await page.waitForTimeout(300);
  await page.evaluate(() => scrollTo(0, 0));
  await page.getByRole("button", { name: "展开导航" }).click();
  assert.equal(await page.getByRole("button", { name: "展开导航" }).getAttribute("aria-expanded"), "true");
  assert.equal(await page.locator("#navLinks").isVisible(), true);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload({ waitUntil: "networkidle" });
  assert.equal(await page.locator("#coverStage").evaluate((node) => getComputedStyle(node).getPropertyValue("--p").trim()), "0");
  assert.ok(await page.locator(".cover-head h1").isVisible());
  assert.deepEqual(errors, [], `控制台或页面出现错误：${errors.join(" | ")}`);

  console.log(JSON.stringify({
    passed: true,
    checks: [
      "五个产品卡片完整渲染",
      "点击卡片翻转产品信息",
      "拖动卡片切换产品并同步链接",
      "滚动驱动阶梯展开",
      "键盘可切换明暗主题",
      "文章列表正常加载",
      "书架取书动画与阅读入口",
      "产品列表悬浮预览",
      "技术方向与架构章节已移除",
      "移动导航可展开",
      "390px 无横向溢出",
      "减少动态偏好回落为静态首屏"
    ],
    screenshots: [
      join(output, "nexcore-chromatic-desktop.png"),
      join(output, "nexcore-card-flip.png"),
      join(output, "nexcore-chromatic-expanded.png"),
      join(output, "nexcore-chromatic-dark.png"),
      join(output, "nexcore-products.png"),
      join(output, "nexcore-product-peek.png"),
      join(output, "nexcore-bookshelf.png"),
      join(output, "nexcore-book-preview.png"),
      join(output, "nexcore-article-diagram.png"),
      join(output, "nexcore-contact.png"),
      join(output, "nexcore-contact-group.png"),
      join(output, "nexcore-chromatic-mobile.png"),
      join(output, "nexcore-bookshelf-mobile.png"),
      join(output, "nexcore-book-preview-mobile.png")
    ]
  }, null, 2));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
