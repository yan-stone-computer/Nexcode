import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = join(root, "tests", ".tmp");
mkdirSync(tempRoot, { recursive: true });
for (const stale of readdirSync(tempRoot, { withFileTypes: true })) {
  if (!stale.isDirectory() || !stale.name.startsWith("shell-auth-")) continue;
  try { rmSync(join(tempRoot, stale.name), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); } catch {}
}
const temp = mkdtempSync(join(tempRoot, "shell-auth-"));
const portProbe = createServer();
await new Promise((ok, fail) => portProbe.once("error", fail).listen(0, "127.0.0.1", ok));
const port = portProbe.address().port;
await new Promise(ok => portProbe.close(ok));

const executable = join(root, "release-pkg", "setup", "win-unpacked", "NexCode.exe");
const child = spawn(executable, [`--user-data-dir=${join(temp, "profile")}`], {
  env: { ...process.env, NEXCORE_PORT: String(port), NEXCORE_DATA_DIR: join(temp, "data") },
  windowsHide: true,
  stdio: "ignore"
});
try {
  let status = 0;
  for (let attempt = 0; attempt < 80 && child.exitCode === null; attempt++) {
    try {
      status = (await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(800) })).status;
      if (status) break;
    } catch {}
    await new Promise(ok => setTimeout(ok, 250));
  }
  if (status !== 401) throw new Error(`packaged API auth smoke expected 401, got ${status}`);
  const ui = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
  if (!ui.ok) throw new Error(`packaged UI returned ${ui.status}`);
  console.log(`[shell] 安装版鉴权 smoke 通过：未授权 API=${status}，界面=${ui.status}`);
} finally {
  spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  await new Promise(ok => setTimeout(ok, 800));
  const resolved = resolve(temp);
  if (resolved.startsWith(resolve(tempRoot))) {
    try { rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
    catch { console.warn(`[shell] 鉴权 smoke 已通过；临时目录稍后由 clean:stale 清理：${resolved}`); }
  }
}
