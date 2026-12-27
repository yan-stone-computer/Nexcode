import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const unpacked = resolve(process.argv[2] ?? join(root, "release-pkg", "setup", "win-unpacked"));
const executable = join(unpacked, "NexCode.exe");
const appDir = join(unpacked, "resources", "app");
const packageMetadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const expectedVersion = packageMetadata.version;
const expectedMobileVersion = packageMetadata.nexcoreMobileVersion || expectedVersion;
const probe = createServer();
await new Promise((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-packaged-"));
let logs = "";
const child = spawn(executable, ["--experimental-strip-types", "packages/core/server.ts"], {
  cwd: appDir,
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    NEXCORE_NO_AUTH: "1",
    NEXCORE_PORT: String(port),
    NEXCORE_DATA_DIR: dataDir
  },
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"]
});
child.stdout.on("data", chunk => { logs += chunk; });
child.stderr.on("data", chunk => { logs += chunk; });

try {
  let status = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(500) });
      if (response.ok) { status = await response.json(); break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (!status?.data?.features?.sqlite) throw new Error("安装包内的本地服务没有启动成功\n" + logs);
  if (status.data.version !== expectedVersion) throw new Error(`安装包版本不一致：${status.data.version} != ${expectedVersion}`);
  const providers = await (await fetch(`http://127.0.0.1:${port}/api/providers`, { signal: AbortSignal.timeout(2000) })).json();
  const builtins = (providers.data || []).filter(provider => provider.builtin);
  if (!builtins.length) throw new Error("安装包缺少内置模型端点模板");
  const [installPage, manifest] = await Promise.all([
    fetch(`http://127.0.0.1:${port}/install.html`, { signal: AbortSignal.timeout(2000) }),
    fetch(`http://127.0.0.1:${port}/manifest.webmanifest`, { signal: AbortSignal.timeout(2000) })
  ]);
  const pwa = await manifest.json();
  if (!installPage.ok || !pwa.icons?.some(icon => icon.sizes === "512x512" && icon.purpose === "maskable"))
    throw new Error("安装包缺少扫码安装页或 PWA 图标");
  console.log(`[package] 安装包运行验收通过：v${status.data.version} / SQLite / ${status.data.features.mobile} / 免费模型 ${builtins.length} 个`);
  const mobileInstallResponse = await fetch(`http://127.0.0.1:${port}/api/mobile/install`, { signal: AbortSignal.timeout(2000) });
  if (!mobileInstallResponse.ok) throw new Error(`Packaged mobile install endpoint returned ${mobileInstallResponse.status}`);
  const mobileInstall = (await mobileInstallResponse.json()).data;
  const latestApk = `https://yan-stone-computer.github.io/nexcorework-site/downloads/NexcoreWork-Mobile-${expectedMobileVersion}-debug.apk`;
  if (mobileInstall?.url !== latestApk) throw new Error(`Packaged QR points to the wrong Android build: ${mobileInstall?.url}`);
  if (!mobileInstall.qr?.startsWith("data:image/png;base64,")) throw new Error("Packaged Android install QR is not a PNG data URL");
} finally {
  child.kill();
  await new Promise(resolve => setTimeout(resolve, 300));
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
}
