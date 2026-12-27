import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const executablePath = process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const output = "tests/.tmp/shader-smoke";
await mkdir(output, { recursive: true });

const types = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".json": "application/json",
  ".jpg": "image/jpeg",
  ".mjs": "text/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp"
};
const servers = [];
async function staticSite(directory) {
  const root = resolve(directory);
  const server = createServer(async (request, response) => {
    try {
      let file = resolve(root, "." + decodeURIComponent(new URL(request.url, "http://local").pathname));
      if (file !== root && !file.startsWith(root + sep)) throw new Error("outside root");
      if ((await stat(file)).isDirectory()) file = resolve(file, "index.html");
      response.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
      response.end(await readFile(file));
    } catch {
      response.writeHead(404);
      response.end("Not found");
    }
  });
  await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}/`;
}

const projectUrl = process.env.PROJECT_SITE_URL || await staticSite("../nexcorework-site");
const appUrl = await staticSite("dist");
const browser = await chromium.launch({ executablePath, headless: true });
const errors = [];

async function inspect(name, url, viewport, reducedMotion = "no-preference") {
  const context = await browser.newContext({ viewport, reducedMotion });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(`${name}: ${error.message}`));
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  const state = await page.evaluate(() => ({
    canvases: document.querySelectorAll("canvas").length,
    heroCanvases: document.querySelectorAll(".hero-shader canvas").length,
    paperCanvases: document.querySelectorAll("#paperSurface canvas").length,
    heroState: document.documentElement.dataset.heroShader || "",
    paperState: document.documentElement.dataset.paperShader || "",
    paperError: document.documentElement.dataset.paperShaderError || "",
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    heroImageLoaded: Boolean(document.querySelector(".hero-atmosphere img")?.naturalWidth)
  }));
  await page.screenshot({ path: `${output}/${name}.png`, fullPage: false });
  await context.close();
  return state;
}

async function inspectStartup() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  let releaseStatus;
  const statusGate = new Promise(resolve => { releaseStatus = resolve; });
  await page.route("**/api/**", async route => {
    if (new URL(route.request().url()).pathname === "/api/status") await statusGate;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, data: [] }) });
  });
  await page.goto(appUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".startup");
  await page.waitForTimeout(1000);
  const state = await page.evaluate(() => ({
    canvases: document.querySelectorAll(".startup-atmosphere canvas").length,
    hasFallback: Boolean(document.querySelector(".startup .brandmark")),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth
  }));
  await page.screenshot({ path: `${output}/startup-desktop.png` });
  releaseStatus();
  await context.close();
  return state;
}

async function inspectProjectFallback() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.route("**/assets/vendor/paper-shaders.js*", route => route.abort());
  await page.goto(projectUrl, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(700);
  const state = await page.evaluate(() => ({
    heroCanvases: document.querySelectorAll(".hero-shader canvas").length,
    heroState: document.documentElement.dataset.heroShader || "",
    heroImageLoaded: Boolean(document.querySelector(".hero-atmosphere img")?.naturalWidth)
  }));
  await page.screenshot({ path: `${output}/project-fallback.png` });
  await context.close();
  return state;
}

try {
  const desktop = await inspect("project-desktop", projectUrl, { width: 1440, height: 900 });
  const mobile = await inspect("project-mobile", projectUrl, { width: 390, height: 844 });
  const reduced = await inspect("project-reduced", projectUrl, { width: 1440, height: 900 }, "reduce");
  const startup = await inspectStartup();
  const fallback = await inspectProjectFallback();

  console.log(JSON.stringify({ desktop, mobile, reduced, startup, fallback, errors }, null, 2));
  for (const state of [desktop, mobile]) assert.ok(state.overflow <= 1, `页面出现横向溢出：${state.overflow}px`);
  assert.equal(desktop.heroCanvases, 1);
  assert.equal(mobile.heroCanvases, 1);
  assert.equal(desktop.heroState, "on");
  assert.equal(mobile.heroState, "on");
  assert.equal(desktop.heroImageLoaded, true);
  assert.equal(mobile.heroImageLoaded, true);
  assert.equal(reduced.heroCanvases, 0);
  assert.equal(reduced.heroState, "off");
  assert.equal(reduced.heroImageLoaded, true);
  assert.equal(startup.canvases, 1);
  assert.equal(startup.hasFallback, true);
  assert.ok(startup.overflow <= 1);
  assert.equal(fallback.heroCanvases, 0);
  assert.equal(fallback.heroState, "off");
  assert.equal(fallback.heroImageLoaded, true);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await Promise.all(servers.map(server => new Promise(resolveClose => server.close(resolveClose))));
}
