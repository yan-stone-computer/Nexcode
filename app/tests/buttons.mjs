import { chromium } from "playwright-core";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApplication, ROOT } from "../packages/core/server.ts";
/**
 * 全按钮实点审计。
 *
 * 为什么要有这个脚本：用户反复报「很多按钮点不开」，而「点不开」恰恰是端到端测试最容易漏的一类问题——
 * 断言只覆盖写下来的路径，没人写过的按钮连碰都没碰过。命中测试（elementFromPoint）只能证明按钮没被遮住，
 * 证明不了点下去有没有反应；这个脚本反过来做：**真的点下去，再问一句「界面上有任何变化吗」**。
 *
 * 判定口径：点击前后比较页面上的可观察状态——弹窗数量、提示条文字、URL、正文长度、可见文本集合。
 * 全都没有变化就记为「点了没反应」，连同所在页面打印出来。
 * 有副作用的按钮（删除、清空、保存、发送、安装、切换……）一律不点：审计的职责是找坏按钮，
 * 不是替用户改数据。
 *
 * 用法：
 *   node tests/buttons.mjs                     # 起一个临时数据目录的应用，审这一版代码
 *   node tests/buttons.mjs --url http://127.0.0.1:4320/   # 审一个已经在跑的实例（同样只点无副作用按钮）
 */
const args = process.argv.slice(2);
const target = args.includes("--url") ? args[args.indexOf("--url") + 1] : "";
/** 有副作用的按钮不点：写库、花钱、删数据、改配置。 */
const SKIP = /删除|清空|重置|注销|移除|退出|停止|终止|卸载|新建|创建|保存|发送|试跑|运行|执行|提炼|拉取|导入|上传|安装|启用|停用|切换|断开|开始|生成|继续|确认|恢复默认|下载|导出|备份|刷新|重试/;
/**
 * 允许「点了什么都不变」的按钮：它们的目标就是当前所在的位置。
 * 顶栏那个「我」是去设置——审计是从设置页开始点它的，于是它当然什么都不变，而它是好的。
 */
const NOOP_OK = new Set(["我"]);

let base = target;
let app = null;
/** 起临时实例时带上启动令牌：服务默认要求鉴权，不带就只能停在登录遮罩上，什么都点不到。 */
let entry = base;
if (!base) {
  const runRoot = join(ROOT, "outputs", ".tmp");
  mkdirSync(runRoot, { recursive: true });
  app = createApplication({ dataDir: mkdtempSync(join(runRoot, "buttons-")) });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  base = `http://127.0.0.1:${app.server.address().port}/`;
  entry = `${base}#token=${app.launchToken}`;
}

const browser = await chromium.launch({
  executablePath: process.env.BROWSER_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  headless: true
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
// 外链按钮（官网、文档）会开新标签页：审计里让它开，然后立刻关掉。
context.on("page", page => { if (page !== context.pages()[0]) page.close().catch(() => {}); });
const page = await context.newPage();
const problems = [], consoleErrors = [], pageErrors = [], failedRequests = [];
let popups = 0, fileChooser = 0;
page.on("pageerror", error => pageErrors.push(error.message));
page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
page.on("response", response => { if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.request().method()} ${response.url()}`); });
/** 开新标签页（「去官网申请」「接入文档」这类外链）与文件选择器都算「按下去有反应」，只是反应不在这张页面上。 */
context.on("page", () => { popups++; });
page.on("filechooser", chooser => { fileChooser++; chooser.setFiles([]).catch(() => {}); });

/**
 * 探针必须在 goto 之前装好。
 *
 * addInitScript 只对「之后新建的文档」生效：装在 goto 后面，这一页里的 window.open 与
 * MutationObserver 全是原生的，什么都记不到——第一版审计因此把「接入文档」连续三次误判成死按钮
 * （实际它每次都确实调了 window.open，只是内置端点那条链接要 302 一次，新标签页事件晚到一秒多）。
 */
await page.addInitScript(() => {
  /**
   * 外链按钮要按「它有没有真的调 window.open」来判，而不是按「浏览器有没有多出一个标签页」。
   *
   * 实测差别很大：内置端点的接入文档 `…/doc/quick-start` 会 302 到 `…/zh-Hans/docs/overview`，
   * 新标签页的事件比点击晚到一秒多，按标签页数就会把好按钮判成坏按钮。用页面自己记账就没有这个不确定性，
   * 而且记录的是 URL 本身——「点了没反应」与「开到了错误地址」是两种不同的故障，能分开报。
   */
  const original = window.open.bind(window);
  window.__opened = [];
  window.open = (url, ...rest) => { try { window.__opened.push(String(url)); } catch { } return original(url, ...rest); };
  window.__toastSeen = 0;
  /**
   * 提示条出现次数之外还要记「内容变了几次」：同一条错误连点两次，界面上是**同一个**提示条节点
   * 换了文字，按节点数就看不见第二次。characterData 也监听，才能把「换个说法又说一遍」算成一次反应。
   */
  window.__toastTicks = 0;
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === 1 && (node.classList?.contains("toast") || node.querySelector?.(".toast"))) window.__toastSeen++;
      }
      const target = record.target?.nodeType === 3 ? record.target.parentElement : record.target;
      if (target?.closest?.(".toast") || target?.classList?.contains("toast")) window.__toastTicks++;
    }
  // 观察 document 而不是 documentElement：探针在文档刚建立时就跑了，那时 <html> 还不存在，
  // 观察它会直接抛「parameter 1 is not of type 'Node'」——而这条异常会被当成页面故障报出去。
  }).observe(document, { childList: true, subtree: true, characterData: true });
});
await page.goto(entry, { waitUntil: "domcontentloaded" });
await page.locator("aside.sidebar").waitFor({ timeout: 20000 });
/**
 * 状态快照：点击前后各取一次。
 * textLength 与 textHash 一起用——只比长度会漏掉「等长但换了内容」，只比哈希会把滚动加载也算成变化。
 */
const snapshot = () => page.evaluate(() => {
  const text = (document.querySelector("main")?.innerText || "").replace(/\s+/g, " ").trim();
  let hash = 0;
  for (let index = 0; index < text.length; index++) hash = (hash * 31 + text.charCodeAt(index)) | 0;
  return {
    dialogs: document.querySelectorAll('[role="dialog"]').length,
    toasts: [...document.querySelectorAll(".toast")].map(node => node.textContent || "").join("|"),
    textLength: text.length,
    textHash: hash,
    url: location.href,
    overlays: document.querySelectorAll(".modal-overlay, .sheet, .menu").length,
    toastSeen: window.__toastSeen || 0,
    toastTicks: window.__toastTicks || 0,
    opened: (window.__opened || []).slice()
  };
});
const changed = (before, after) => before.dialogs !== after.dialogs || before.toasts !== after.toasts || before.textLength !== after.textLength || before.textHash !== after.textHash || before.url !== after.url || before.overlays !== after.overlays || before.toastSeen !== after.toastSeen || before.toastTicks !== after.toastTicks || before.opened.length !== after.opened.length;
/**
 * 「测试连接」这类按钮，在没填 Key 的端点上**本来就该**失败：服务端回 400 并把原因写在提示里，
 * 这是正确行为而不是故障。所以点它之前先登记一次豁免，只豁免登记过的那一条，别的 4xx 照样报。
 */
let expectedBadResponses = 0;
const allowExpectedFailure = () => {
  expectedBadResponses++;
  const index = failedRequests.findIndex(item => /^4\d\d /.test(item));
  if (index >= 0) failedRequests.splice(index, 1);
  const noisy = consoleErrors.findIndex(item => /status of 4\d\d/.test(item));
  if (noisy >= 0) consoleErrors.splice(noisy, 1);
};
/** 关掉点开的弹窗：Escape 是用户真会按的路径，同时也验证它关得掉。 */
const closeAll = async () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!await page.locator('[role="dialog"]:visible').count()) return;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
  }
};

const navNames = await page.locator("aside.sidebar button").evaluateAll(nodes => nodes.map(node => (node.textContent || "").trim()).filter(Boolean));
const report = [];
let clicked = 0, inert = 0;
for (const nav of navNames) {
  const navButton = page.locator("aside.sidebar button", { hasText: nav }).first();
  if (!await navButton.count()) continue;
  await navButton.click({ timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(300);
  /**
   * 侧边栏里有的按钮自己会开弹窗（「新建对话」选工作目录就是）。先把它关掉再往下点——
   * 否则整页都被弹窗遮着，后面每个按钮都会「点了没反应」，而真正的原因只有一个。
   * 上一版审计就踩了这个坑：四个「坏按钮」里三个是被同一个弹窗盖住的。
   */
  await closeAll();
  const labels = await page.evaluate(skip => {
    const pattern = new RegExp(skip);
    return [...document.querySelectorAll("main button, .inspector button, body > div button")]
      .filter(node => node.closest("aside.sidebar") === null)
      .filter(node => node.offsetParent !== null && !node.disabled && node.getAttribute("aria-disabled") !== "true")
      .map((node, index) => ({ index, label: (node.textContent || node.getAttribute("aria-label") || node.title || "").trim().slice(0, 40) }))
      .filter(item => item.label && !pattern.test(item.label));
  }, SKIP.source);
  for (const { label } of labels) {
    /**
     * 必须按**可访问名精确匹配**。用 hasText 是子串匹配：找「我」会命中任何文字里带「我」的按钮
     * （上一版审计就因此把头像按钮认错成了别的按钮，报出一条假故障）。匹配不到就跳过并记一笔，
     * 不拿一个近似元素去点。
     */
    /**
     * 每个按钮都从这一页的干净状态开始点。
     *
     * 不这样做就会产生假故障：上一轮里某个按钮已经把人带到「设置」，接着点顶栏的「我」
     * （它也是去设置）自然「什么都没发生」——而它其实是好的。审计的每条结论都要能复现，
     * 复现的前提是每次的起点一样。
     */
    await navButton.click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(120);
    await closeAll();
    // 上一条提示还挂着的话先关掉：同样的错误再报一次，内容一模一样，
    // 留着它就会让「第二次点击确实又报了一次」看起来像「什么都没发生」。
    if (await page.locator(".toast").count()) await page.getByRole("button", { name: "关闭提示" }).click({ timeout: 2000 }).catch(() => {});
    const button = page.getByRole("button", { name: label, exact: true }).first();
    if (!await button.count() || !await button.isVisible().catch(() => false)) continue;
    // 进下一页之前先确认没有残留弹窗遮着：被遮住的点击是假故障，不该混进结论里。
    if (await page.locator('[role="dialog"]:visible').count()) await closeAll();
    // 已经选中的筛选标签点下去本来就该「没有变化」，不算故障。
    const active = await button.evaluate(node => node.classList.contains("active") || node.getAttribute("aria-pressed") === "true").catch(() => false);
    if (active) { report.push({ nav, label, skipped: "已经是选中状态" }); continue; }
    if (NOOP_OK.has(label)) { report.push({ nav, label, skipped: "目标就是当前页面，无变化属正常" }); continue; }
    const before = await snapshot();
    const popupsBefore = popups, choosersBefore = fileChooser;
    clicked++;
    await button.click({ timeout: 4000 }).catch(error => problems.push(`${nav} · 「${label}」点击本身失败：${error.message.split("\n")[0]}`));
    await page.waitForTimeout(260);
    if (/测试连接/.test(label)) allowExpectedFailure();
    let after = await snapshot();
    let sideEffect = popups > popupsBefore || fileChooser > choosersBefore;
    /**
     * 判定「没反应」之前再宽限一会儿。
     *
     * 外链要等真实重定向回来才算数：内置端点的接入文档是 `…/doc/quick-start`，它会 302 到
     * `…/zh-Hans/docs/overview`，新标签页那个事件比点击晚到一截。等得太短就会把好按钮判成坏按钮——
     * 这一版审计的第一轮就这么误报过一次「接入文档点了没反应」，实际它开得好好的。
     */
    if (!changed(before, after) && !sideEffect) {
      await page.waitForTimeout(1200);
      after = await snapshot();
      sideEffect = popups > popupsBefore || fileChooser > choosersBefore;
    }
    if (!changed(before, after) && !sideEffect) { inert++; problems.push(`${nav} · 「${label}」点了没有任何反应`); report.push({ nav, label, inert: true }); }
    else report.push({ nav, label, effect: { dialogs: after.dialogs - before.dialogs, text: after.textLength - before.textLength, toast: after.toasts !== before.toasts } });
    await closeAll();
    await page.waitForTimeout(80);
  }
}

const output = { target: base, pages: navNames.length, clicked, inert, problems, consoleErrors, pageErrors, failedRequests, detail: report };
mkdirSync(join(ROOT, "outputs"), { recursive: true });
writeFileSync(join(ROOT, "outputs/buttons-audit.json"), JSON.stringify(output, null, 2));
console.log(`审计完成：通了 ${navNames.length} 个页面、点了 ${clicked} 个按钮，${inert} 个点了没反应`);
for (const problem of problems) console.log("  ✗ " + problem);
for (const error of pageErrors) console.log("  页面异常：" + error);
for (const error of consoleErrors.slice(0, 10)) console.log("  控制台错误：" + error);
for (const request of [...new Set(failedRequests)].slice(0, 10)) console.log("  请求失败：" + request);
console.log("明细：outputs/buttons-audit.json");

await context.close();
await browser.close();
app?.close();
process.exit(problems.length || pageErrors.length ? 1 : 0);
