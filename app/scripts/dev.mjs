import { build } from "vite";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const watcher = await build({ root: fileURLToPath(new URL("../apps/web", import.meta.url)), build: { outDir: fileURLToPath(new URL("../dist", import.meta.url)), emptyOutDir: true, watch: {} } });
let child;
watcher.on("event", event => {
  if (event.code === "END" && !child) child = spawn(process.execPath, ["--watch", "--experimental-strip-types", "packages/core/server.ts"], { cwd: root, stdio: "inherit", env: process.env });
});
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => { child?.kill(); await watcher.close(); process.exit(0); });
