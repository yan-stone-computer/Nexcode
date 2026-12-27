/**
 * 用系统默认浏览器打开 NexcoreWork 的网页版。
 *
 * 与 Electron 壳（npm run desktop）的分工：
 * - desktop：给你一个属于 NexcoreWork 自己的窗口（自己的进程名与任务栏图标），关窗即收服务
 * - web：把页面丢进你平时用的那个浏览器，起完服务就退出，服务留在后台
 *
 * 什么时候用 web：只想看一眼、想用浏览器插件（翻译/划词/密码管理器）、
 * 或者想开多个标签页对着看。想要「像个正经软件」就用 desktop。
 *
 * node scripts/web.mjs --stop 可以把后台服务停掉。
 */
import { spawn } from "node:child_process";
import service from "./local-service.cjs";

const { ensureBuilt, ensureService, waitForPort, stopServer, userDataDir } = service;

if (process.argv.includes("--stop")) {
  console.log("[web] " + stopServer());
  process.exit(0);
}

/** 交给系统去决定用哪个浏览器：Windows 走 start，macOS 走 open，Linux 走 xdg-open。 */
function openBrowser(url) {
  const [command, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin" ? ["open", [url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  // 打不开也不该让整个命令失败——地址已经打印出来了，用户自己点一下就行。
  child.once("error", () => { });
  child.unref();
}

if (await ensureBuilt()) console.log("[web] dist 缺失，已补一次构建");

// 与桌面端同一个数据目录（见 local-service.cjs 的 userDataDir()），也共用同一套「能不能复用」的判断：
// 换哪个入口打开，看到的都是同一份会话；端口上是个打不开界面的残留服务时也不会傻等着复用。
const { port, token, reused, started } = await ensureService({ dataDir: userDataDir(), detached: true });
console.log(reused ? `[web] 复用已经在跑的服务（${port}）` : `[web] 已启动本地服务（后台，${port}）`);

await waitForPort(60000, port, started);
const page = `http://127.0.0.1:${port}/#token=${token}`;
console.log(`[web] 服务就绪：${page}`);
openBrowser(page);
console.log("[web] 已交给系统默认浏览器。停服务：node scripts/web.mjs --stop");
