import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const PACKAGED = process.argv.includes("--packaged");
const ELECTRON = PACKAGED
  ? join(ROOT, "release-pkg", "setup", "win-unpacked", "NexCode.exe")
  : join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const SERVICE = PACKAGED
  ? join(ROOT, "release-pkg", "setup", "win-unpacked", "resources", "app", "scripts", "local-service.cjs")
  : join(ROOT, "scripts", "local-service.cjs");
const require = createRequire(import.meta.url);
const packageMetadata = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

test("Windows 品牌 AUMID 独立且稳定", () => {
  const mainSource = readFileSync(join(ROOT, "apps", "desktop", "main.cjs"), "utf8");
  const appId = mainSource.match(/const APP_ID = "([^"]+)"/)?.[1];
  assert.equal(appId, "cn.nexcore.work.NexcoreWork.Desktop.Branded", "品牌 AUMID 必须固定，避免复用 Windows 已缓存的 Electron 身份");
  assert.ok(packageMetadata.build?.appId, "打包 appId 仍需保留，用于安装与升级");
});

test(`${PACKAGED ? "已安装包" : "Electron"}启动服务时不采用 PATH 上的外部 Node`, { skip: process.platform !== "win32" }, () => {
  assert.equal(existsSync(ELECTRON), true, PACKAGED ? "缺少已打包的 NexCode.exe" : "缺少 Electron 运行时");
  assert.equal(existsSync(SERVICE), true, "缺少 local-service.cjs");
  const temp = mkdtempSync(join(tmpdir(), "nexcore-startup-runtime-"));
  const fakeBin = join(temp, "fake-bin");
  const probe = join(temp, "probe.cjs");
  const output = join(temp, "result.json");
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, "node.exe"), "");
  writeFileSync(probe, `
const { writeFileSync } = require("node:fs");
const service = require(${JSON.stringify(SERVICE)});
writeFileSync(${JSON.stringify(output)}, JSON.stringify({
  versions: process.versions,
  launch: service.nodeLaunch()
}));
`, "utf8");

  try {
    const run = spawnSync(ELECTRON, [probe], {
      cwd: ROOT,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        PATH: `${fakeBin}${delimiter}${process.env.PATH || ""}`,
        NEXCORE_NODE: ""
      },
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const result = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(result.launch.command, ELECTRON, "打包运行时不应执行外部 node.exe");
    assert.equal(result.launch.extra.ELECTRON_RUN_AS_NODE, "1");
    assert.match(result.versions.node, /^24\./);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("服务子进程提前退出时立即报告退出码", async () => {
  const service = require(SERVICE);
  const probe = createServer();
  await new Promise((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  const child = spawn(process.execPath, ["-e", "console.error('runtime probe failed'); process.exit(23)"], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  const started = Date.now();
  await assert.rejects(
    service.waitForPort(5000, port, child),
    /退出码 23[\s\S]*runtime probe failed/
  );
  assert.ok(Date.now() - started < 1500, "子进程退出后不应继续等满超时");
});
