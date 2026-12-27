import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createComputer } from "../packages/ctrlcomputer/src/index.js";

const root = resolve(import.meta.dirname, "..");
const output = resolve(process.argv.find((value) => value.startsWith("--out="))?.slice(6)
  || `${root}/tests/.tmp/software-launch-audit.json`);
const unsafe = /(uninstall|卸载|remove|repair|修复|update|更新|setup|installer|安装程序|add .*components|deployment wizard|verifier|安全|security|defender|antivirus|病毒|防火墙|驱动|driver|registry|注册表|terminal|powershell|command prompt|cmd|系统配置|计算机管理|设备管理器|磁盘管理|服务|任务计划|控制面板|windows 安全|设置$)/i;
const commonNames = new Set([
  "Bandizip",
  "ChatGPT",
  "Claude",
  "Everything",
  "Google Chrome",
  "LibreOffice",
  "Microsoft Edge",
  "Obsidian",
  "Outlook",
  "PotPlayer 64 bit",
  "QQ",
  "Visual Studio Code",
  "WPS Office",
  "微信",
  "微信开发者工具",
  "记事本",
  "计算器"
]);
const doNotKill = new Set([
  "explorer.exe",
  "runtimebroker.exe",
  "applicationframehost.exe",
  "dllhost.exe",
  "shellexperiencehost.exe",
  "searchhost.exe",
  "startmenuexperiencehost.exe",
  "textinputhost.exe",
  "ctfmon.exe",
  "audiodg.exe",
  "consent.exe",
  "searchprotocolhost.exe",
  "tabtip.exe",
  "uv.exe",
  "uvx.exe",
  "python.exe",
  "windows-mcp.exe",
  "node.exe",
  "tasklist.exe",
  "conhost.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "xpdagent.exe"
]);

function taskList() {
  const result = spawnSync("tasklist", ["/FO", "CSV", "/NH"], {
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 4_000_000
  });
  const rows = [];
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)"/.exec(line);
    if (match) rows.push({ name: match[1], pid: Number(match[2]) });
  }
  return rows;
}

function closeNewProcesses(pids) {
  for (const pid of pids) {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore"
    });
  }
}

function persist(state) {
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

const computer = await createComputer({
  allowHeaded: true,
  windowsMcp: { timeoutMs: 60000 }
});
const state = {
  startedAt: new Date().toISOString(),
  finishedAt: null,
  output,
  total: 0,
  safe: 0,
  excluded: 0,
  passed: 0,
  alreadyRunning: 0,
  failed: 0,
  results: []
};

try {
  const catalog = await computer.observe({
    view: "software",
    maxItems: 500,
    delta: false
  });
  const entries = catalog.items;
  state.total = entries.length;
  state.excluded = entries.filter((item) => unsafe.test(`${item.name} ${item.appId}`)).length;
  const safe = entries.filter((item) => commonNames.has(item.name) && !unsafe.test(`${item.name} ${item.appId}`));
  state.safe = safe.length;

  for (const item of entries.filter((entry) => commonNames.has(entry.name) && unsafe.test(`${entry.name} ${entry.appId}`))) {
    state.results.push({
      name: item.name,
      appId: item.appId,
      status: "excluded",
      reason: "system, uninstall, security, terminal, or elevated-maintenance entry"
    });
  }

  for (let index = 0; index < safe.length; index += 1) {
    const app = safe[index];
    const beforeProcesses = taskList();
    const beforePids = new Set(beforeProcesses.map((item) => item.pid));
    const itemStart = Date.now();
    let route;
    let error;
    try {
      const opened = await computer.act({
        action: "open_app",
        app: app.launchName,
        appId: app.appId
      });
      route = opened.receipt?.route;
    } catch (cause) {
      error = {
        code: cause?.code || "ERROR",
        message: cause instanceof Error ? cause.message : String(cause)
      };
    }

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 900));
    const newProcesses = taskList().filter((process) => !beforePids.has(process.pid));
    const closeable = newProcesses
      .filter((process) => !doNotKill.has(process.name.toLowerCase()))
      .map((process) => process.pid);

    const passed = !error && newProcesses.length > 0;
    if (passed) state.passed += 1;
    else state.failed += 1;

    state.results.push({
      name: app.name,
      appId: app.appId,
      status: passed
        ? "passed"
        : error
          ? "failed"
          : "no-new-process",
      route,
      error,
      elapsedMs: Date.now() - itemStart,
      newProcesses: newProcesses.map((process) => ({ name: process.name, pid: process.pid }))
    });
    if (closeable.length) closeNewProcesses(closeable);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
    persist(state);
    process.stdout.write(`${index + 1}/${safe.length} ${app.name}: ${state.results.at(-1).status}\n`);
  }
} finally {
  state.finishedAt = new Date().toISOString();
  persist(state);
  await computer.close().catch(() => {});
}
