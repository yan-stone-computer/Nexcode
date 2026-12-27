import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const NSIS_CACHE = join(process.env.LOCALAPPDATA || "", "electron-builder", "Cache");

function findMakensis(dir) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const candidate = join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === "makensis.exe") return candidate;
    if (entry.isDirectory()) {
      const nested = findMakensis(candidate);
      if (nested) return nested;
    }
  }
  return null;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForStopped(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (isRunning(pid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return !isRunning(pid);
}

test("升级安装器只终止自己的应用进程并清除旧卸载入口", { skip: process.platform !== "win32" }, async () => {
  const makensis = process.env.MAKENSIS || findMakensis(NSIS_CACHE);
  assert.ok(makensis, "需要 electron-builder 缓存的 makensis.exe");

  const runId = `NexcoreWorkInstallerSmoke-${process.pid}`;
  const temp = mkdtempSync(join(tmpdir(), "nexcore-installer-smoke-"));
  const appName = `${runId}.exe`;
  const webName = `${runId}Web.exe`;
  const ping = join(process.env.SystemRoot || "C:\\Windows", "System32", "ping.exe");
  const appExe = join(temp, appName);
  const webExe = join(temp, webName);
  const smokeExe = join(temp, "installer-smoke.exe");
  const script = join(temp, "installer-smoke.nsi");
  const registryKey = `Software\\NexcoreWork\\InstallerSmoke\\${process.pid}`;
  const children = [];

  copyFileSync(ping, appExe);
  copyFileSync(ping, webExe);

  try {
    for (const exe of [appExe, webExe]) {
      children.push(spawn(exe, ["-t", "127.0.0.1"], { windowsHide: true, stdio: "ignore" }));
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(children.map(child => isRunning(child.pid)), [true, true]);

    for (const value of ["UninstallString", "QuietUninstallString"]) {
      const result = spawnSync("reg.exe", [
        "add", `HKCU\\${registryKey}`, "/v", value, "/t", "REG_SZ",
        "/d", `"${join(temp, "stale-uninstaller.exe")}" /currentuser`, "/f"
      ], { encoding: "utf8", windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
    }

    const includePath = join(ROOT, "build", "installer.nsh").replaceAll("\\", "\\\\");
    writeFileSync(script, `Unicode true
RequestExecutionLevel user
SilentInstall silent
AutoCloseWindow true
Name "Installer smoke"
InstallDir "${temp.replaceAll("\\", "\\\\")}"
!include "LogicLib.nsh"
!define APP_EXECUTABLE_FILENAME "${appName}"
!define APP_WEB_EXECUTABLE_FILENAME "${webName}"
!define UNINSTALL_REGISTRY_KEY "${registryKey}"
!include "${includePath}"
OutFile "${smokeExe.replaceAll("\\", "\\\\")}"
Section
  SetShellVarContext current
  !insertmacro customCheckAppRunning
SectionEnd
`, "utf8");

    const compile = spawnSync(makensis, [script], { cwd: temp, encoding: "utf8", windowsHide: true });
    assert.equal(compile.status, 0, `${compile.stdout}\n${compile.stderr}`);
    const run = spawnSync(smokeExe, ["/S"], { cwd: temp, encoding: "utf8", windowsHide: true, timeout: 15000 });
    assert.notEqual(run.status, null, "安装器在 15 秒内没有退出");
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);

    assert.equal(await waitForStopped(children[0].pid), true, `安装器没有终止 ${basename(appExe)}`);
    assert.equal(await waitForStopped(children[1].pid), true, `安装器没有终止 ${basename(webExe)}`);
    for (const value of ["UninstallString", "QuietUninstallString"]) {
      const query = spawnSync("reg.exe", ["query", `HKCU\\${registryKey}`, "/v", value], { encoding: "utf8", windowsHide: true });
      assert.notEqual(query.status, 0, `旧卸载入口 ${value} 没有被清除`);
    }
  } finally {
    for (const child of children) {
      if (!isRunning(child.pid)) continue;
      spawnSync("taskkill.exe", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true, stdio: "ignore" });
    }
    spawnSync("reg.exe", ["delete", `HKCU\\${registryKey}`, "/f"], { windowsHide: true, stdio: "ignore" });
    rmSync(temp, { recursive: true, force: true });
  }
});
