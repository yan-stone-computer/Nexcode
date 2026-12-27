import { build } from "vite";
import { fileURLToPath } from "node:url";
await build({ root: fileURLToPath(new URL("../apps/web", import.meta.url)), build: { outDir: fileURLToPath(new URL("../dist", import.meta.url)), emptyOutDir: true }, server: { host: "127.0.0.1" } });
