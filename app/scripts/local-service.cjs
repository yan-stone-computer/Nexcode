/**
 * 本地服务的启动原语，给两个入口共用：
 * - apps/desktop/main.cjs —— Electron 壳，自己起服务、自己收服务
 * - scripts/web.mjs —— 只用浏览器看页面，起完服务就撒手
 *
 * 抽出来是因为「已经在跑就别再起第二个」这条约束对两边都成立，
 * 各写一份迟早会漏掉其中一份，然后就会出现两个服务抢同一个端口。
 */
const { spawn } = require("node:child_process");
const { createHmac, randomBytes, timingSafeEqual } = require("node:crypto");
const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, openSync } = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.NEXCORE_PORT) || 4320;
const PID_FILE = path.join(ROOT, "data", ".server.pid");

/**
 * 用户数据目录。打包后的桌面端用的是 `app.getPath("userData")`，Electron 按产品名算出的就是
 * 这里这个位置；浏览器入口如果不显式指过去，它就会退回项目里的 `data/`。
 *
 * 以前正是这么分裂的：两个入口抢同一个 4320 端口，谁先起来谁的服务就占住端口，
 * 于是**先开桌面端还是先开浏览器版，看到的会话是两份不同的历史**。同一份程序不该有两份记忆。
 * 数据目录只在 NEXCORE_DATA_DIR 明确指定时才另算。
 */
function userDataDir() {
  const home = require("node:os").homedir();
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "nexcorework");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "nexcorework");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), "nexcorework");
}

function serviceDataDir(dataDir) {
  return dataDir || path.join(ROOT, "data");
}

/** 每个用户数据目录一份随机会话令牌，浏览器与本地服务共用，不再默认关闭鉴权。 */
function sessionTokenFor(dataDir) {
  const dir = serviceDataDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.key");
  try {
    const saved = readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(saved)) return saved;
  } catch { /* 首次启动 */ }
  const token = randomBytes(32).toString("hex");
  writeFileSync(file, token, { mode: 0o600 });
  return token;
}

function workspaceRoot() {
  if (process.env.NEXCORE_WORKSPACE_ROOT) return process.env.NEXCORE_WORKSPACE_ROOT;
  try {
    const saved = readFileSync(path.join(userDataDir(), "settings.ini"), "utf8");
    const match = /^\s*root\s*=\s*(.+)\s*$/mi.exec(saved);
    const candidate = match?.[1]?.trim();
    // 旧安装包可能把盘符根目录写进配置；它既不能当工作区，也不能随会话清理。
    // 读到这种历史值时自动回落到正常的 Workspaces 子目录。
    if (candidate && path.resolve(candidate) !== path.parse(path.resolve(candidate)).root) return candidate;
  } catch { /* 首次安装还没有配置文件 */ }
  if (process.platform === "win32" && existsSync("D:\\")) return "D:\\NexCode\\Workspaces";
  return path.join(userDataDir(), "Workspaces");
}

/** 在 PATH 里挨个目录找 node，找不到返回 null。纯 fs 检查，不另起进程。 */
function findNodeOnPath() {
  const name = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 决定用哪个可执行文件去跑服务，以及要不要额外注入环境变量。
 *
 * 这里有两个坑叠在一起：
 * 1. Electron 里 `process.execPath` 是 electron.exe，直接拿它跑 server.ts 起不来——
 *    必须同时设上 ELECTRON_RUN_AS_NODE=1 才会退化成一个纯 Node CLI。
 * 2. 但反过来看，那个「起不来的可执行文件」里其实**自带 Node v24**（支持类型剥离），
 *    也就是说机器上根本不装 Node 也能跑。这正是「双击就能用」想要的。
 *
 * 所以顺序是：显式指定 → 普通 Node 用自己的 execPath → Electron 始终用自带运行时。
 * 打包版不能采用 PATH 上的 node：用户机器上可能有旧版、损坏安装或被安全软件替换的文件，
 * 最终只会表现为端口等待 60 秒，而不是明确报出运行时错误。
 */
function nodeLaunch() {
  if (process.env.NEXCORE_NODE) return { command: process.env.NEXCORE_NODE, extra: {} };
  if (!process.versions.electron) return { command: process.execPath, extra: {} };
  return { command: process.execPath, extra: { ELECTRON_RUN_AS_NODE: "1" } };
}

function childEnv(extra = {}) {
  return { ...process.env, NEXCORE_NO_AUTH: "0", NEXCORE_PORT: String(PORT), NEXCORE_WORKSPACE_ROOT: workspaceRoot(), ...extra };
}

/** 端口上是否已经有服务在跑。 */
function listening(port = PORT) {
  return new Promise(resolve => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(false); });
  });
}

/**
 * 端口上那个服务是不是「我们这个程序，而且界面文件还在」。
 *
 * 只看端口通不通是不够的：**残留服务**也会占着端口。它的程序目录被删掉或移走之后
 * （装到一半换了目录、把便携版解压目录删了、旧版本卸载了），进程还活着，却连首页都打不开。
 * 复用它的入口只能把用户丢在一页「页面尚未构建或文件不存在」上——真实踩过一次。
 */
async function servingUI(port = PORT, token = "") {
  /**
   * 一定要把响应体读掉。只取 status 不读 body，响应流会悬在 undici 里、套接字不回连接池；
   * 健康检查每个入口启动时都要跑一次，长期下来就是一堆没人管的连接。
   * （实测还表现为：带这种悬空响应的进程在 `--test-force-exit` 下退出时，
   *   Windows 上会撞 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`。）
   */
  const ask = async (path, authenticated = true) => {
    // connection: close —— 这是一次性的健康探测，不需要复用连接，也不该在连接池里留一条空闲套接字。
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(3000),
      headers: { connection: "close", ...(authenticated && token ? { Authorization: `Bearer ${token}` } : {}) }
    });
    const text = await response.text();
    return { ok: response.ok, text };
  };
  try {
    if (!token) return false;
    const nonce = randomBytes(32).toString("hex");
    const announce = await ask(`/api/announce?nonce=${nonce}`, false);
    if (!announce.ok) return false;
    const identity = JSON.parse(announce.text)?.data;
    const expected = createHmac("sha256", token).update(`nexcore-announce:${nonce}`).digest();
    const supplied = Buffer.from(String(identity?.proof || ""), "hex");
    if (identity?.nonce !== nonce || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return false;
    const api = await ask("/api/status");
    if (!api.ok) return false;
    let payload;
    try { payload = JSON.parse(api.text); } catch { return false; }
    if (!payload || payload.ok !== true || !payload.data || !payload.data.version) return false;
    return (await ask("/")).ok;
  } catch { return false; }
}

/**
 * 挑一个可用端口，从 NEXCORE_PORT（默认 4320）往后找：
 * 空闲的用它；被健康的同类服务占着的也用它（那就是复用）；被占着又打不开界面就跳到下一个。
 * 宁可换端口，也不复用一个打不开界面的服务。
 */
async function pickPort(token = "") {
  for (let port = PORT; port < PORT + 10; port++) {
    if (!(await listening(port))) return port;
    if (await servingUI(port, token)) return port;
    console.log(`[service] ${port} 上是个打不开界面的残留服务，跳过它`);
  }
  throw new Error(`${PORT}–${PORT + 9} 全被占用，而且没有一个能打开界面`);
}

/**
 * 桌面端与浏览器端共用的启动判断：端口上已经有能用的服务就复用，否则起一个。
 * 以前两边各写一遍「在跑就复用、否则起一个」，都少了「它到底能不能用」这一问。
 */
async function ensureService({ dataDir = undefined, detached = false } = {}) {
  const token = sessionTokenFor(dataDir);
  const port = await pickPort(token);
  if (await servingUI(port, token)) return { port, token, reused: true, started: null };
  return { port, token, reused: false, started: startServer({ dataDir, detached, port, token }) };
}

/** 等到端口真的能连上为止。连不上就退回去重试，直到超时。 */
function waitForPort(timeoutMs, port = PORT, child = null) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket = null;
    let exitDetail = "";
    let streamCount = 0;
    const output = [];
    const streamListeners = [];
    const finishExit = () => {
      if (!exitDetail || streamCount > 0) return;
      const detail = output.join("").trim();
      finish(new Error(`本地服务进程已退出（${exitDetail}）${detail ? `\n${detail.slice(-4000)}` : ""}`));
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (socket) socket.destroy();
      child?.off("exit", onExit);
      child?.off("error", onError);
      for (const [stream, event, listener] of streamListeners) stream.off(event, listener);
      child?.stdout?.resume();
      child?.stderr?.resume();
      if (error) reject(error);
      else resolve();
    };
    const onExit = (code, signal) => {
      exitDetail = code === null ? `信号 ${signal || "未知"}` : `退出码 ${code}`;
      finishExit();
    };
    const onError = error => finish(new Error(`本地服务进程启动失败：${error && error.message || error}`));
    for (const [stream, label] of [[child?.stdout, "stdout"], [child?.stderr, "stderr"]]) {
      if (!stream) continue;
      if (stream.readableEnded) {
        const buffered = stream.read();
        if (buffered) output.push(String(buffered));
        continue;
      }
      streamCount++;
      const onData = chunk => {
        output.push(String(chunk));
        if (output.join("").length > 8000) output.splice(0, output.length - 1);
      };
      const onEnd = () => {
        streamCount--;
        finishExit();
      };
      stream.on("data", onData);
      stream.once("end", onEnd);
      streamListeners.push([stream, "data", onData], [stream, "end", onEnd]);
    }
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      onExit(child.exitCode, child.signalCode);
      return;
    }
    child?.once("exit", onExit);
    child?.once("error", onError);
    const attempt = () => {
      if (settled) return;
      socket = net.connect(port, "127.0.0.1");
      const settle = ok => {
        socket.destroy();
        if (ok) return finish();
        if (Date.now() > deadline) return finish(new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒，${port} 端口仍然没有响应`));
        setTimeout(attempt, 400);
      };
      socket.once("connect", () => settle(true));
      socket.once("error", () => settle(false));
    };
    attempt();
  });
}

/** 跑一次就结束的命令（用来补构建）。 */
function runToCompletion(args) {
  return new Promise((resolve, reject) => {
    const { command, extra } = nodeLaunch();
    const child = spawn(command, args, { cwd: ROOT, env: childEnv(extra), stdio: "ignore" });
    child.once("exit", code => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} 退出码 ${code}`))));
    child.once("error", reject);
  });
}

/** dist 是服务提供前端的来源，没构建过就直接开会是白屏，所以先补一次。 */
async function ensureBuilt() {
  if (existsSync(path.join(ROOT, "dist", "index.html"))) return false;
  await runToCompletion(["scripts/build.mjs"]);
  return true;
}

/**
 * 起服务。detached=true 时服务会脱离父进程独立存活（浏览器入口用完就退出，不能把服务带走）；
 * detached=false 时由调用方持有句柄、负责在退出时收掉（Electron 壳就是这种）。
 */
function startServer({ detached = false, dataDir = undefined, port = PORT, token = "" } = {}) {
  const { command, extra } = nodeLaunch();
  /**
   * detached 起的服务必须留日志。
   *
   * 原来这里是 `stdio: "ignore"`：服务在后台崩掉时，用户只看到「页面打不开」，
   * 而唯一的证据被丢进了 null。实测踩过一次——服务起来过又死了，完全查不出原因，
   * 只能靠手动前台重跑才排除掉代码问题。所以后台模式把 stdout/stderr 追加到
   * `<数据目录>/server.log`（追加而不是覆盖：崩一次留一条，比只看最后一次有用）。
   */
  let stdio = detached ? "ignore" : ["ignore", "pipe", "pipe"];
  if (detached) {
    try {
      const dir = dataDir || path.join(ROOT, "data");
      mkdirSync(dir, { recursive: true });
      const fd = openSync(path.join(dir, "server.log"), "a");
      stdio = ["ignore", fd, fd];
    } catch { stdio = "ignore"; } // 日志都开不了就别拦着启动
  }
  // 数据目录默认就是项目里的 data/（server.ts 的兜底）。打包运行时应用代码是只读的，
  // 所以由调用方显式指一个可写的地方（Electron 下用 app.getPath("userData")）。
  const child = spawn(command, ["--experimental-strip-types", "packages/core/server.ts"], {
    cwd: ROOT,
    env: childEnv({
      ...extra,
      NEXCORE_PORT: String(port),
      NEXCORE_SESSION_TOKEN: token || sessionTokenFor(dataDir),
      NEXCORE_LAUNCH_TOKEN: token || sessionTokenFor(dataDir),
      ...(dataDir ? { NEXCORE_DATA_DIR: dataDir } : {})
    }),
    stdio,
    detached,
    windowsHide: true
  });
  if (!detached) {
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on("data", chunk => {
        const line = String(chunk).trimEnd();
        if (line) console.error(`[service] ${line}`);
      });
    }
  }
  // 以前这里是空处理器：spawn 不起来（命令不存在、没权限）时错误被悄悄吃掉，
  // 外面只能看到「等端口超时」，完全说不出为什么。所以把原因打出来。
  // 它仍然不会炸掉调用方——waitForPort 那边照样会超时并给出失败页面。
  child.once("error", error => console.error(`[service] 起不来：${command} —— ${error && error.message}`));
  if (detached) {
    mkdirSync(path.dirname(PID_FILE), { recursive: true });
    if (child.pid) writeFileSync(PID_FILE, String(child.pid));
    child.unref();
  }
  return child;
}

/** 停掉 detached 起的那个服务。按 PID 文件来，不去按名字杀 node——那会误伤别的程序。 */
function stopServer() {
  if (!existsSync(PID_FILE)) return "没有记录到后台服务（PID 文件不存在）";
  const pid = Number(readFileSync(PID_FILE, "utf8").trim());
  rmSync(PID_FILE, { force: true });
  if (!Number.isInteger(pid) || pid <= 0) return "PID 文件内容不对，已清掉";
  try {
    process.kill(pid);
    return `已停掉后台服务（PID ${pid}）`;
  } catch (error) {
    // 进程早就没了是常态，不算失败。
    return error && error.code === "ESRCH" ? `PID ${pid} 已经不在了` : `停不掉 PID ${pid}：${error && error.message}`;
  }
}

module.exports = { ROOT, PORT, PID_FILE, userDataDir, serviceDataDir, sessionTokenFor, workspaceRoot, findNodeOnPath, nodeLaunch, childEnv, listening, servingUI, pickPort, ensureService, waitForPort, ensureBuilt, startServer, stopServer };
