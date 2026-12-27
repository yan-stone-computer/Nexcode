import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer as createProbe } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";

const root = resolve(import.meta.dirname, "..");
const pageServer = createServer((_req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "X-Frame-Options": "DENY"
  });
  res.end("<!doctype html><title>Embedded Browser Test</title><main id='proof'>BUILT_IN_BROWSER_OK</main>");
});
await new Promise(resolve => pageServer.listen(0, "127.0.0.1", resolve));
const pagePort = pageServer.address().port;

const modelServer = createServer(async (req, res) => {
  if (req.url === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "blackbox-test" }] }));
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw || "{}");
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const extracting = messages.some(message => String(message.content || "").startsWith("你是记忆提炼器"));
  const lastUser = [...messages].reverse().find(message => message.role === "user")?.content || "";
  const content = extracting
    ? JSON.stringify([{
      topic: "项目共享代号",
      layer: "L3",
      content: "当前项目所有窗口统一使用共享代号 PROJECT-MEM-BLACKBOX",
      confidence: 0.99,
      importance: 9,
      pinned: true
    }])
    : String(lastUser).includes("刚才约定的共享代号")
      ? "PROJECT-MEM-BLACKBOX"
      : "READY";
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write("data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n");
  res.write("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 20 } }) + "\n\n");
  res.end("data: [DONE]\n\n");
});
await new Promise(resolve => modelServer.listen(0, "127.0.0.1", resolve));
const modelPort = modelServer.address().port;

const probe = createProbe();
await new Promise((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
const servicePort = probe.address().port;
await new Promise(resolve => probe.close(resolve));

const temp = mkdtempSync(join(tmpdir(), "nexcore-electron-browser-"));
const electronApp = await electron.launch({
  executablePath: join(root, "node_modules", "electron", "dist", "electron.exe"),
  args: [join(root, "apps", "desktop", "main.cjs"), `--user-data-dir=${temp}`],
  env: {
    ...process.env,
    NEXCORE_NO_AUTH: "1",
    NEXCORE_PORT: String(servicePort),
    NEXCORE_DATA_DIR: join(temp, "data"),
    NEXCORE_APP_SHORTCUT_DIR: join(temp, "start-menu")
  }
});

try {
  const page = await electronApp.firstWindow();
  await page.getByLabel("任务输入").waitFor({ timeout: 30000 });
  const windowLayout = await electronApp.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    const workArea = screen.getDisplayMatching(win.getBounds()).workAreaSize;
    return { bounds: win.getBounds(), workArea };
  });
  const expectedWidth = Math.min(1180, Math.max(Math.min(900, windowLayout.workArea.width), Math.floor(windowLayout.workArea.width * 0.72)));
  const expectedHeight = Math.min(760, Math.max(Math.min(620, windowLayout.workArea.height), Math.floor(windowLayout.workArea.height * 0.78)));
  assert.ok(Math.abs(windowLayout.bounds.width - expectedWidth) <= 4, "初始宽度应接近 Codex 的中等窗口，不占满大屏");
  assert.ok(Math.abs(windowLayout.bounds.height - expectedHeight) <= 4, "初始高度应按工作区收缩，并保留桌面边界");
  assert.equal(existsSync(join(temp, "start-menu", "NexCode.lnk")), true, "必须注册带品牌 AUMID 的 Start Menu 快捷方式");
  const identity = await electronApp.evaluate(({ app }) => ({ name: app.getName() }));
  assert.equal(identity.name, "NexCode", `桌面应用名不能继续显示 Electron：${JSON.stringify(identity)}`);
  const shortcut = await electronApp.evaluate(({ shell }, file) => shell.readShortcutLink(file), join(temp, "start-menu", "NexCode.lnk"));
  assert.equal(shortcut.appUserModelId, "cn.nexcore.work.NexcoreWork.Desktop.Branded", "Start Menu 快捷方式必须携带 NexcoreWork 的桌面 AUMID");
  assert.match(shortcut.icon, /icon\.ico$/i, "通知和任务栏快捷方式必须指向品牌图标");
  assert.match(shortcut.description, /NexCode/, "通知中心显示名必须是 NexCode");
  assert.equal(await page.evaluate(() => typeof window.nexcoreShell?.openPath), "function", "桌面壳必须暴露文件打开桥");
  assert.equal(await page.evaluate(() => typeof window.nexcoreShell?.showItem), "function", "桌面壳必须暴露文件定位桥");
  assert.equal(await page.evaluate(() => typeof window.nexcoreShell?.notify), "function", "桌面通知必须走带品牌图标的原生桥");
  assert.equal(await page.evaluate(() => typeof window.nexcoreShell?.openWindow), "function", "桌面壳必须暴露项目多窗口桥");
  await page.locator('.sidebar [data-page-target="extensions"]').click();
  await page.locator('.extension-card[data-page-target="models"]').click();
  await page.locator(".page .page-header button.primary").first().click();
  await page.getByRole("button", { name: "自定义端点", exact: true }).click();
  const providerDialog = page.getByRole("dialog");
  await providerDialog.getByLabel("供应商名称").fill("黑盒测试模型");
  await providerDialog.getByLabel("API 基地址", { exact: false }).fill(`http://127.0.0.1:${modelPort}/v1`);
  await providerDialog.getByLabel("模型标识", { exact: true }).fill("blackbox-test");
  await providerDialog.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("heading", { name: "黑盒测试模型" }).waitFor();
  await page.locator('.sidebar [data-page-target="chat"]').click();
  await page.locator(".project-create-row").click();
  const createProjectDialog = page.getByRole("dialog");
  await createProjectDialog.getByRole("heading", { name: "新建项目" }).waitFor();
  await createProjectDialog.getByPlaceholder("例如：NexCode 2.6 发布").fill("多窗口测试项目");
  await createProjectDialog.getByRole("button", { name: "创建并开始", exact: true }).click();
  const projectGroup = page.locator(".project-group", { hasText: "多窗口测试项目" }).first();
  await projectGroup.waitFor();
  const projectWorkspace = await projectGroup.locator(".project-main").getAttribute("title");
  const modelSelect = page.getByLabel("选择模型");
  const blackboxOption = modelSelect.locator("option").filter({ hasText: "blackbox-test" });
  await blackboxOption.waitFor({ state: "attached" });
  await modelSelect.selectOption(await blackboxOption.getAttribute("value"));
  await page.getByLabel("任务输入").fill("请把这条长期约定记到当前项目里：共享代号是 PROJECT-MEM-BLACKBOX。这是整个项目所有窗口都要遵守的约定。");
  await page.getByRole("button", { name: "发送任务" }).click();
  await page.locator(".message.assistant").filter({ hasText: "READY" }).last().waitFor({ timeout: 30000 });
  await page.locator(".command-button").click();
  await page.locator(".command-search input").fill("长期记忆");
  await page.locator(".command-group button").filter({ hasText: "长期记忆" }).first().click();
  await page.getByRole("heading", { name: "长期记忆", exact: true }).waitFor();
  await page.getByRole("button", { name: "立即提炼最近一次对话" }).click();
  await page.locator(".memory-card").filter({ hasText: "PROJECT-MEM-BLACKBOX" }).waitFor({ timeout: 30000 });
  await projectGroup.getByRole("button", { name: "在新窗口打开项目：多窗口测试项目" }).click();
  await new Promise(resolve => setTimeout(resolve, 1200));
  const auxiliary = electronApp.windows().find(item => item !== page && item.url().includes("project="));
  assert.ok(auxiliary, "新项目窗口没有出现");
  await auxiliary.getByLabel("任务输入").waitFor({ timeout: 30000 });
  assert.match(auxiliary.url(), /\?project=/, "新窗口必须携带项目身份");
  await auxiliary.waitForTimeout(500);
  assert.equal(String(await auxiliary.locator(".workspace-row span").first().textContent()).trim(), projectWorkspace, "项目新窗口必须继承共享工作区");
  const auxiliaryModel = auxiliary.getByLabel("选择模型");
  const auxiliaryBlackbox = auxiliaryModel.locator("option").filter({ hasText: "blackbox-test" });
  await auxiliaryBlackbox.waitFor({ state: "attached" });
  await auxiliaryModel.selectOption(await auxiliaryBlackbox.getAttribute("value"));
  await auxiliary.getByLabel("任务输入").fill("继续这个项目：刚才约定的共享代号是什么？只回答代号。");
  await auxiliary.getByRole("button", { name: "发送任务" }).click();
  await auxiliary.locator(".message.assistant").filter({ hasText: "PROJECT-MEM-BLACKBOX" }).last().waitFor({ timeout: 30000 });
  const windowCount = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(item => !item.isDestroyed()).length);
  assert.ok(windowCount >= 2, "项目窗口必须和主窗口同时存在");
  await page.locator(".project-create-row").click();
  const disposableDialog = page.getByRole("dialog");
  await disposableDialog.getByRole("heading", { name: "新建项目" }).waitFor();
  await disposableDialog.getByPlaceholder("例如：NexCode 2.6 发布").fill("待删除项目");
  await disposableDialog.getByRole("button", { name: "创建并开始", exact: true }).click();
  const disposableGroup = page.locator(".project-group", { hasText: "待删除项目" }).first();
  await disposableGroup.waitFor();
  const disposableWorkspace = await disposableGroup.locator(".project-main").getAttribute("title");
  await disposableGroup.getByRole("button", { name: "删除项目：待删除项目" }).click();
  const projectDeleteDialog = page.getByRole("dialog");
  await projectDeleteDialog.getByRole("heading", { name: "删除项目？" }).waitFor();
  assert.match(await projectDeleteDialog.innerText(), /项目工作区默认保留/);
  await projectDeleteDialog.getByRole("button", { name: "确认删除", exact: true }).click();
  await page.waitForTimeout(500);
  assert.equal(await page.locator(".project-group", { hasText: "待删除项目" }).count(), 0, "删除后项目应从侧边栏消失");
  assert.equal(existsSync(disposableWorkspace), true, "删除项目默认保留共享工作区");
  await page.getByRole("button", { name: "打开内置浏览器" }).click();
  const dialog = page.getByRole("dialog", { name: "配置与确认" });
  await dialog.getByPlaceholder("https://example.com").fill(`http://127.0.0.1:${pagePort}/`);
  await dialog.getByRole("button", { name: "打开", exact: true }).click();
  const webview = page.locator("webview");
  await webview.waitFor({ timeout: 10000 });
  const proof = await webview.evaluate(async node => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        if (String(node.getURL()).startsWith("http://127.0.0.1:")) {
          return await node.executeJavaScript("document.body.innerText");
        }
      } catch { }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("webview load timeout");
  });
  assert.match(proof, /BUILT_IN_BROWSER_OK/, "内置浏览器必须能在拒绝 iframe 的站点上加载正文");
  console.log("[electron-browser] X-Frame-Options:DENY 页面已在应用内加载");
} finally {
  await electronApp.close();
  await new Promise(resolve => modelServer.close(resolve));
  await new Promise(resolve => pageServer.close(resolve));
}
