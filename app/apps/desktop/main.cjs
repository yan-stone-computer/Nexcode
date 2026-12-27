/**
 * NexcoreWork 桌面壳（Electron 主进程）。
 *
 * 壳只做四件事：起本地服务、等端口、把服务里的网页装进一个自己的窗口、退出时收掉服务。
 * 业务逻辑一行都不在这里重写——全部在 packages/core 里，所以网页版和桌面版永远是同一套功能。
 *
 * 为什么需要它：网页版要么先手动起服务再开浏览器，要么在浏览器里多一个标签页，
 * 任务栏上跟浏览器混在一起。壳要的是「双击图标 → 一个属于 NexcoreWork 自己的窗口」。
 * 只要浏览器就够的话用 `npm run web`，那条路不需要 Electron。
 *
 * 「起服务 / 等端口 / 补构建」这三件事与 scripts/web.mjs 共用 scripts/local-service.cjs，
 * 免得两边各写一份「已经在跑就别再起」的判断。NEXCORE_NO_AUTH=1 也由那边统一注入。
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const electronModule = require("electron");
/**
 * ELECTRON_RUN_AS_NODE=1 会让 electron 以纯 Node 模式运行，此时 require("electron") 返回的不是
 * API 而是可执行文件路径，图形界面根本起不来（进程名还显示成 Node）。有些终端环境和工具链会
 * 顺手设上这个变量，所以这里自己纠正一次：清掉它，再用 electron 可执行文件重新跑一遍本文件。
 * 用 spawnSync 是为了让日志直通、退出码透传，感觉上跟直接启动完全一样。
 */
if (typeof electronModule === "string") {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // 重启时要给 Electron 一个**应用目录**，不能给入口文件：给它文件虽然有时也能跑，但打包之后
  // 那个目录（resources/app/apps/desktop）下并没有 package.json，Electron 会当成无效应用退出，
  // 表现为「双击没反应」。往上一级就对了——开发时是项目根，打包时是 resources/app，两边都有 package.json。
  const relaunched = spawnSync(electronModule, [path.resolve(__dirname, "..", "..")], { env, stdio: "inherit" });
  process.exit(relaunched.status ?? 0);
}
const { app, BrowserWindow, Menu, Notification, Tray, shell, ipcMain, screen, dialog } = electronModule;
/**
 * Must stay identical to build.appId. A shared or stale AUMID lets another
 * Start Menu shortcut (notably Electron.lnk) supply the taskbar/toast name
 * and icon, so Windows shows Electron even when the window icon is ours.
 */
// Windows 已把旧 AUMID 永久缓存成 Electron；换一个稳定品牌身份绕过这份系统缓存。
// build.appId 仍保持原值，安装/升级目录和卸载身份不变。
const APP_ID = "cn.nexcore.work.NexcoreWork.Desktop.Branded";

// Windows caches taskbar and notification identity from the first launch of this process.
// These two values must be set before app-ready; doing it later leaves "Electron" cached.
const userData = app.getPath("userData");
app.setName("NexCode");
// Package metadata changes the default path, so installed copies use the original profile.
app.setPath("userData", app.isPackaged ? path.join(app.getPath("appData"), "NexcoreWork") : userData);
app.setAppUserModelId(APP_ID);

/**
 * 两种运行模式，共用同一份代码、同一个数据目录：
 * - 桌面模式（默认）：一个属于 NexcoreWork 自己的窗口，关窗即收服务
 * - 浏览器模式：起服务、交给系统默认浏览器、自己退出，服务留在后台
 *
 * 触发方式两种，任选其一：
 * - 命令行加 `--web`
 * - 或者把 exe 复制/硬链接一份改成带 "web" 的名字（打包时会顺便做这件事）
 *
 * 为什么要认文件名：双击 exe 是拿不到命令行参数的，而「桌面上两个图标、两种模式」
 * 对用户来说才是最直观的。
 */
const WEB_MODE =
  process.argv.includes("--web") ||
  /web/i.test(path.basename(process.execPath, path.extname(process.execPath)));

/**
 * 数据目录：两种模式**必须**算出同一个值，否则就会出现「桌面端建的会话，浏览器端看不到」。
 * 打包运行时应用目录是只读的（装到 Program Files 连写权限都没有），所以落到系统用户数据目录；
 * 开发时保持项目里的 data/ 不动，免得换了地方找不到已有数据。
 * app.getPath("userData") 对两种模式沿用同一个历史数据目录——互通就靠这一点。
 */
const dataDirFor = () => (app.isPackaged ? app.getPath("userData") : undefined);

/**
 * 打包出来的 exe 是 Windows 图形子系统程序，没有控制台——console.log 会直接蒸发，
 * 双击没反应时连原因都看不到。所以把日志同时写一份到用户数据目录，每次启动重写
 * （不留历史，免得日志文件无限变长）。开发模式下控制台就在眼前，不落盘。
 */
(function logToFile() {
  if (!app.isPackaged) return;
  const file = path.join(app.getPath("userData"), "nexcore-shell.log");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `--- ${new Date().toISOString()} 启动 ---\n`);
  } catch {
    return; // 连日志都写不了就别拦着启动
  }
  const write = (...args) => {
    try { fs.appendFileSync(file, args.map(a => (a && a.stack) || String(a)).join(" ") + "\n"); } catch { }
  };
  console.log = write;
  console.error = write;
  // 记下来再退出，否则默认行为会把异常连同原因一起丢掉。
  process.on("uncaughtException", error => { write("未捕获异常：", error); process.exit(1); });
  process.on("unhandledRejection", error => { write("未处理的 Promise 拒绝：", error); process.exit(1); });
})();

const { PORT, ensureBuilt, ensureService, waitForPort, workspaceRoot } = require(path.join(__dirname, "..", "..", "scripts", "local-service.cjs"));

/** 实际端口由 ensureService 挑（4320 被别的残留服务占着时会往后让），所以地址是算出来的。 */
const home = (port, token = "") => `http://127.0.0.1:${port}/${token ? `#token=${token}` : ""}`;
const ICON_PNG = path.join(__dirname, "icon.png");
const ICON_ICO = path.join(__dirname, "icon.ico");
// 窗口、托盘和通知统一用 PNG。ICO 只负责 EXE、快捷方式与安装器资源，
// 避免 Electron 在部分 Windows 版本上退回进程默认图标。
const ICON = fs.existsSync(ICON_PNG) ? ICON_PNG : ICON_ICO;

// 在没有可用 GPU 的环境里（远程会话、部分虚拟机与受限宿主），Electron 的 GPU 子进程会反复
// 崩溃并以「GPU process isn't usable」直接退出，整个应用跟着没。这是本地 Web 界面，
// 软件渲染完全够用，所以把 GPU 相关的东西都关掉、并让它跑在主进程内——换取「能起来」。
// 这些开关必须在 app 就绪之前设置。
app.disableHardwareAcceleration();
// in-process-gpu 是关键：GPU 跑在主进程内就不会有「GPU 子进程崩溃 → 整个应用退出」这回事。
// 只关 GPU 与 GPU 合成，不关软件光栅化——关掉 SwiftShader 就没有渲染后端了，窗口会一片空白。
for (const flag of ["disable-gpu", "disable-gpu-compositing", "disable-gpu-sandbox", "in-process-gpu"]) app.commandLine.appendSwitch(flag);

let server = null;
let tray = null;
let mainWindow = null;
const auxiliaryWindows = new Set();
let quitting = false;

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return tray;
  tray = new Tray(ICON);
  tray.setToolTip("NexCode");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开 NexCode", click: showMainWindow },
    { label: "打开工作区文件夹", click: () => { void openWorkspaceFolder(); } },
    { type: "separator" },
    { label: "退出 NexCode", click: () => { quitting = true; app.quit(); } }
  ]));
  tray.on("click", showMainWindow);
  tray.on("double-click", showMainWindow);
  console.log("[shell] 系统托盘已就绪");
  return tray;
}

function openWorkspaceFolder() {
  const directory = workspaceRoot();
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
  return shell.openPath(directory);
}

function configureTaskbarTasks() {
  if (process.platform !== "win32") return;
  const taskIcon = fs.existsSync(ICON) ? ICON : process.execPath;
  app.setUserTasks([{
    program: process.execPath,
    arguments: "--open-workspace",
    iconPath: taskIcon,
    iconIndex: 0,
    title: "打开工作区文件夹",
    description: "在文件资源管理器中打开 NexCode 的工作区"
  }]);
}

function ensureAppIdentity() {
  if (process.platform !== "win32") return true;
  const key = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_ID}`;
  const reg = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
  const values = [
    ["DisplayName", "REG_SZ", "NexCode"],
    ["IconUri", "REG_SZ", process.execPath],
    ["IconBackgroundColor", "REG_SZ", "0"],
    ["ShowInSettings", "REG_DWORD", "1"]
  ];
  let ok = true;
  for (const [name, type, value] of values) {
    const result = spawnSync(reg, ["add", key, "/v", name, "/t", type, "/d", value, "/f"], { windowsHide: true, stdio: "ignore" });
    if (result.status !== 0) {
      ok = false;
      console.error(`[shell] 应用身份注册失败：${name}（${result.status ?? result.error?.message ?? "unknown"}）`);
    }
  }
  return ok;
}

/**
 * Windows toast identity is resolved through a Start Menu shortcut carrying the AUMID.
 * Portable builds otherwise fall back to Electron's own shortcut/name.
 */
function ensureAppShortcut() {
  if (process.platform !== "win32") return false;
  if (!app.isPackaged && !process.env.NEXCORE_APP_SHORTCUT_DIR) return false;
  const directories = process.env.NEXCORE_APP_SHORTCUT_DIR
    ? [process.env.NEXCORE_APP_SHORTCUT_DIR]
    : [path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs"), app.getPath("desktop")];
  let ok = true;
  for (const directory of directories) {
    fs.mkdirSync(directory, { recursive: true });
    const shortcut = path.join(directory, "NexCode.lnk");
    // 更新旧快捷方式时 Windows 会丢掉 AppUserModelId；必须整条替换，否则任务栏和通知继续显示 Electron。
    const written = shell.writeShortcutLink(shortcut, fs.existsSync(shortcut) ? "replace" : "create", {
      target: process.execPath,
      cwd: path.dirname(process.execPath),
      description: "NexCode",
      icon: app.isPackaged ? process.execPath : ICON_ICO,
      iconIndex: 0,
      appUserModelId: APP_ID
    });
    if (!written) console.error(`[shell] 品牌快捷方式写入失败：${shortcut}`);
    ok = ok && written;
  }
  return ok;
}

async function boot() {
  if (await ensureBuilt()) console.log("[shell] dist 缺失，先构建前端");
  const { port, token, reused, started } = await ensureService({ dataDir: dataDirFor() });
  if (reused) console.log(`[shell] 复用已经在跑的服务（${port}）`);
  else { server = started; console.log(`[shell] 启动本地服务（${port}）`); }
  await waitForPort(60000, port, started);
  console.log("[shell] 服务就绪，加载页面");
  return { port, token };
}

/** 启动中与失败都用一个内联页面展示，比弹原生对话框更容易把原因说全。 */
function statusPage(title, line, hint) {
  const mark = fs.readFileSync(ICON_PNG).toString("base64");
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>NexCode · ${title}</title><style>
    :root{color-scheme:dark}
    body{margin:0;height:100vh;display:grid;place-items:center;background:#17181a;color:#f6f6f4;
         font-family:"HarmonyOS Sans SC","Microsoft YaHei",system-ui,sans-serif}
    main{text-align:center;padding:40px}
    .brand{display:flex;align-items:center;justify-content:center;gap:9px;font-size:19px;font-weight:700;letter-spacing:-.4px}
    .brand img{width:34px;height:34px}
    h1{margin:18px 0 8px;font-size:19px;font-weight:600}
    p{margin:0;color:#d0d0d1;font-size:13px;line-height:1.7}
    small{display:block;margin-top:14px;color:#b9babf;font-size:12px;line-height:1.7}
  </style></head><body><main><div class="brand"><img src="data:image/png;base64,${mark}" alt="">NexCode</div><h1>${title}</h1><p>${line}</p>${hint ? `<small>${hint}</small>` : ""}</main></body></html>`;
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

function initialWindowSize() {
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  return {
    width: Math.min(1180, Math.max(Math.min(900, workArea.width), Math.floor(workArea.width * 0.72))),
    height: Math.min(760, Math.max(Math.min(620, workArea.height), Math.floor(workArea.height * 0.78))),
    minWidth: 900,
    minHeight: 620
  };
}

function createWindow(primary = true, targetUrl = "") {
  console.log(`[shell] 创建${primary ? "主" : "项目"}窗口${targetUrl ? `：${targetUrl}` : ""}`);
  const size = initialWindowSize();
  const win = new BrowserWindow({
    title: "NexCode",
    ...size,
    center: true,
    icon: ICON,
    backgroundColor: "#17181a",
    show: false,
    autoHideMenuBar: true,
    // preload 只暴露一个窄接口：用系统默认程序打开工作区里的文件（见 preload.cjs）。
    webPreferences: { nodeIntegration: false, contextIsolation: true, webviewTag: true, preload: path.join(__dirname, "preload.cjs") }
  });
  // 这是应用自己的窗口，不需要浏览器那套菜单栏。
  Menu.setApplicationMenu(null);
  if (process.platform === "win32") {
    win.setAppDetails({
      appId: APP_ID,
      appIconPath: process.execPath,
      appIconIndex: 0,
      appDisplayName: "NexCode",
      relaunchCommand: `"${process.execPath}"`,
      relaunchDisplayName: "NexCode"
    });
  }
  win.loadURL(targetUrl || statusPage("正在启动", "正在启动本地服务…", "首次启动会先构建前端，请稍候"));
  win.once("ready-to-show", () => { console.log("[shell] 窗口就绪，显示"); win.show(); win.focus(); });
  win.webContents.once("did-finish-load", () => console.log(`[shell] ${primary ? "主" : "项目"}窗口页面加载完成`));
  // 打包之后窗口一片空白或者一闪就没，是最难猜的故障，所以把这三种「没了」的原因都记下来。
  win.once("closed", () => console.log(`[shell] ${primary ? "主" : "项目"}窗口被关闭`));
  win.webContents.once("did-fail-load", (_, code, description) => console.error(`[shell] 页面加载失败：${code} ${description}`));
  win.webContents.on("render-process-gone", (_, details) => console.error(`[shell] 渲染进程没了：${details.reason}`));
  /**
   * 外链交给系统浏览器，不要在壳里再叠一个窗口。
   *
   * 只配这一条还不够：**没有 target 的链接**（或者被当成普通 <a> 的那种）会让窗口本身
   * 导航到站外——应用界面就此消失，用户看到的是「软件没了」。所以再加一道 will-navigate：
   * 目标不是本机服务就拦下来、交给系统浏览器。附件预览用的是 blob: 地址，
   * 交给系统浏览器打不开，那种仍然允许在壳里开新窗口。
   */
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) { void shell.openExternal(url); return { action: "deny" }; }
    return { action: "allow" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    let sameService = true;
    try { sameService = new URL(url).host === new URL(win.webContents.getURL()).host; } catch { sameService = true; }
    if (sameService) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
  /**
   * 应用内浏览器用 Chromium 的 guest WebContents，而不是 iframe：
   * 很多正常网站会发送 X-Frame-Options: DENY，iframe 里只能得到一片空白。
   * guest 必须继续隔离，不能继承桌面壳的 preload 或 Node 能力。
   */
  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    if (!/^https?:\/\//i.test(String(params.src || ""))) event.preventDefault();
  });
  win.webContents.on("did-attach-webview", (_event, guest) => {
    guest.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void guest.loadURL(url);
      return { action: "deny" };
    });
  });
  win.on("close", event => {
    if (quitting || !primary) return;
    event.preventDefault();
    win.hide();
    console.log("[shell] 窗口已隐藏到系统托盘");
  });
  if (primary) mainWindow = win;
  else {
    auxiliaryWindows.add(win);
    win.once("closed", () => auxiliaryWindows.delete(win));
  }
  return win;
}

const projectWindows = new Map();

function rememberProjectWindow(projectId, win) {
  if (!projectId) return;
  const windows = projectWindows.get(projectId) || new Set();
  windows.add(win);
  projectWindows.set(projectId, windows);
  win.once("closed", () => {
    windows.delete(win);
    if (!windows.size) projectWindows.delete(projectId);
  });
}

/**
 * 「用默认程序打开文件」这一个小能力。
 *
 * 两道校验缺一不可：界面已经按运行的工作区筛过一遍，这里再按调用方给的工作区筛一遍——
 * 路径来自模型输出（不可信），而 openPath 一旦放行就是「以你的身份打开一个文件」，
 * 所以宁可多查一次。相对路径一律拒绝：只接受工作区内的绝对路径。
 */
function checkedWorkspacePath(payload) {
  const absolute = String(payload?.absolute || "");
  const workspace = String(payload?.workspace || "");
  if (!absolute) throw new Error("缺少文件路径");
  if (!path.isAbsolute(absolute)) throw new Error("只接受绝对路径");
  if (payload?.allowExternal === true) {
    if (path.parse(absolute).root === path.resolve(absolute)) throw new Error("不能把磁盘根目录作为文件路径");
    if (path.relative(path.parse(absolute).root, path.resolve(absolute)).split(path.sep).some(part => /^\.|^(secrets|node_modules|credentials)$/i.test(part))) {
      throw new Error("隐藏文件、凭据目录和设备路径不可访问");
    }
    if (!fs.existsSync(absolute)) throw new Error("这个文件已经不在原来的位置了");
    return path.resolve(absolute);
  }
  if (!workspace) throw new Error("缺少工作区");
  if (!path.isAbsolute(workspace)) throw new Error("工作区必须是绝对路径");
  const rel = path.relative(path.resolve(workspace), path.resolve(absolute));
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("只允许打开工作区内的文件");
  if (!fs.existsSync(absolute)) throw new Error("这个文件已经不在原来的位置了");
  return absolute;
}

ipcMain.handle("shell:open-path", async (_event, payload) => {
  const absolute = checkedWorkspacePath(payload);
  const message = await shell.openPath(absolute);
  // openPath 用返回的字符串报错（空串才是成功），别把失败当成功吞掉。
  if (message) throw new Error(message);
  return true;
});

ipcMain.handle("shell:show-item", async (_event, payload) => {
  shell.showItemInFolder(checkedWorkspacePath(payload));
  return true;
});

ipcMain.handle("shell:notify", (_event, payload) => {
  if (!Notification.isSupported()) return false;
  const notification = new Notification({
    title: String(payload?.title || "NexCode").slice(0, 120),
    body: String(payload?.body || "").slice(0, 500),
    icon: ICON
  });
  notification.on("click", showMainWindow);
  notification.show();
  return true;
});

ipcMain.handle("shell:pick-folder", async event => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(owner || undefined, {
    title: "NexCode · 选择工作文件夹",
    buttonLabel: "选择文件夹",
    properties: ["openDirectory", "createDirectory"]
  });
  return { path: result.canceled ? "" : (result.filePaths[0] || ""), canceled: result.canceled };
});

ipcMain.handle("shell:open-window", (_event, payload) => {
  const base = mainWindow?.webContents.getURL();
  if (!base || !/^https?:\/\//i.test(base)) return false;
  const target = new URL(base);
  target.search = "";
  const projectId = String(payload?.projectId || "").trim();
  const sessionId = String(payload?.sessionId || "").trim();
  if (projectId) target.searchParams.set("project", projectId);
  if (sessionId) target.searchParams.set("session", sessionId);
  console.log(`[shell] 请求打开项目窗口 project=${projectId || "-"} session=${sessionId || "-"}`);
  rememberProjectWindow(projectId, createWindow(false, target.toString()));
  return true;
});

ipcMain.handle("shell:close-project-windows", (_event, payload) => {
  const projectId = String(payload?.projectId || "").trim();
  if (!projectId) return 0;
  const windows = [...(projectWindows.get(projectId) || [])];
  for (const win of windows) if (!win.isDestroyed()) win.close();
  projectWindows.delete(projectId);
  return windows.length;
});

if (WEB_MODE) {
  // 浏览器模式：**不能**参与单实例锁——桌面端很可能正开着，抢不到锁只会让这个图标
  // 「点了没反应」。服务那边本来就有「端口上已经有人在跑就复用」的判断，
  // 所以两个入口同时开着也不会打架，它们连的是同一个服务、同一个数据库。
  app.whenReady().then(async () => {
    try {
      if (await ensureBuilt()) console.log("[web] dist 缺失，先构建前端");
      // detached：这个进程马上就退出了，服务不能跟着一起死。
      const { port, token, reused, started } = await ensureService({ dataDir: dataDirFor(), detached: true });
      console.log(reused ? `[web] 复用已经在跑的服务（${port}）` : `[web] 启动本地服务（后台，${port}）`);
      await waitForPort(60000, port, started);
      console.log(`[web] 服务就绪：${home(port, token)}`);
      // 调不起浏览器不算启动失败——服务已经在跑了，地址也写进日志了。
      try { await shell.openExternal(home(port, token)); console.log("[web] 已交给系统默认浏览器"); }
      catch { console.error(`[web] 打不开默认浏览器，请手动访问 ${home(port, token)}`); }
    } catch (error) {
      console.error(`[web] 启动失败：${(error && error.message) || error}`);
    }
    // 这里必须是 exit 而不是 quit。quit 是「优雅退出」：先关窗口、再走 before-quit/will-quit。
    // 而浏览器模式**从头到尾没有创建过窗口**，Windows 上实测 quit 之后进程会留在任务管理器里
    // 变成一个没有窗口的僵尸（日志已经写到「已交给系统默认浏览器」，进程却还在）。
    // exit(0) 是硬退出，不走那套流程。这里也确实没有任何需要优雅处理的东西：
    // 服务是 detached 起的、故意留着；没有窗口、没有托盘、没有待写的文件。
    app.exit(0);
    // 兜底：app.exit() 走的是 Electron 自己的退出路径，个别环境里未必真能落地。
    // 这行走的是 Node 的退出路径，不依赖 Electron 的消息循环。正常情况下上面那行
    // 就已经把进程结束了，**这行永远执行不到**——真执行到了说明上面没退成，日志会留下证据。
    console.log("[web] app.exit(0) 没能结束进程，改用 process.exit(0)");
    process.exit(0);
  });
  // 没有窗口，也没有要收的服务（服务是 detached 的，故意留着）。
} else if (!app.requestSingleInstanceLock()) {
  // 单实例：再点一次图标时把已经开着的窗口叫到前台，而不是再起一个壳。
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine) => {
    showMainWindow();
    if (commandLine.includes("--open-workspace")) {
      void openWorkspaceFolder().then(error => { if (error) console.error(`[shell] 打开工作区失败：${error}`); });
    }
  });
  app.whenReady().then(async () => {
    configureTaskbarTasks();
    ensureAppIdentity();
    ensureAppShortcut();
    if (process.argv.includes("--open-workspace")) {
      const error = await openWorkspaceFolder();
      if (error) console.error(`[shell] 打开工作区失败：${error}`);
    }
    const win = createWindow(true);
    createTray();
    try {
      const { port, token } = await boot();
      win.loadURL(home(port, token));
    } catch (error) {
      const logFile = app.isPackaged ? path.join(app.getPath("userData"), "nexcore-shell.log") : "启动终端";
      win.loadURL(statusPage(
        "启动失败",
        String((error && error.message) || error),
        `版本 ${app.getVersion()} · 详细日志：${logFile}`
      ));
    }
  });
  app.on("activate", showMainWindow);
  app.on("window-all-closed", () => {
    if (process.platform === "darwin" || tray) return;
    app.quit();
  });
  // 只收自己起的那个服务；复用了别人的服务就不要去动它。
  app.on("before-quit", () => {
    quitting = true;
    if (server) { server.kill(); server = null; }
    if (tray) { tray.destroy(); tray = null; }
  });
}
