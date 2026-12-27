import { copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const projectVendor = resolve(root, "..", "nexcorework-site", "assets", "vendor");
const totalSiteVendor = resolve(root, "..", "Nexcore", "assets", "vendor");
const source = `${root}node_modules/@paper-design/shaders`;

await mkdir(projectVendor, { recursive: true });
await build({
  entryPoints: [`${root}scripts/paper-shaders-entry.js`],
  outfile: `${projectVendor}/paper-shaders.js`,
  bundle: true,
  format: "iife",
  globalName: "PaperShaders",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  legalComments: "inline"
});

const targets = [projectVendor, ...(existsSync(resolve(root, "..", "Nexcore")) ? [totalSiteVendor] : [])];
for (const target of targets) {
  await mkdir(target, { recursive: true });
  if (target !== projectVendor) await copyFile(`${projectVendor}/paper-shaders.js`, `${target}/paper-shaders.js`);
  await copyFile(`${source}/LICENSE`, `${target}/LICENSE`);
  await copyFile(`${source}/NOTICE`, `${target}/NOTICE`);
}
