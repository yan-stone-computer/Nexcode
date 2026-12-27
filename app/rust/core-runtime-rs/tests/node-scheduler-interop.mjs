import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Runtime } from "../../../packages/core/runtime.ts";
import { Store } from "../../../packages/core/store.ts";

const crateDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(crateDirectory, "../..");
const manifestPath = join(crateDirectory, "Cargo.toml");
const directory = mkdtempSync(join(tmpdir(), "nexcore-scheduler-interop-"));
const workspace = join(directory, "workspace");

try {
  mkdirSync(workspace, { recursive: true });
  const store = new Store(directory);
  const runtime = new Runtime(store, workspace);
  for (const [id, sessionId, createdAt, status] of [
    ["a", "s1", 1, "queued"],
    ["b", "s1", 2, "queued"],
    ["c", "s2", 3, "queued"],
    ["d", "s3", 4, "queued"],
    ["e", "s4", 5, "queued"],
  ]) {
    store.put("runs", {
      id,
      sessionId,
      createdAt,
      status,
      model: "test-model",
      steps: 0,
      startedAt: 0,
      pending: [],
    });
  }
  const started = [];
  runtime.execute = async (id) => {
    started.push(id);
    return new Promise(() => {});
  };
  runtime.active.set("d", new AbortController());
  runtime.pump();
  writeFileSync(
    join(directory, "scheduler-baseline.json"),
    JSON.stringify({ selected: started }),
  );
  runtime.active.clear();
  runtime.shutdown();
  store.close();

  const rustup =
    process.env.RUSTUP ?? join(homedir(), ".cargo", "bin", "rustup.exe");
  assert.ok(existsSync(rustup), `rustup not found at ${rustup}`);
  const vcvars =
    process.env.NEXCORE_VCVARS ??
    "D:\\CodeEditor\\VisualStudio\\product\\VC\\Auxiliary\\Build\\vcvars64.bat";
  const cargoTest = `"${rustup}" run stable-x86_64-pc-windows-msvc cargo test --manifest-path "${manifestPath}" scheduler::tests::scheduler_interop_with_node -- --ignored --exact`;
  const command = existsSync(vcvars)
    ? `"${vcvars}" >nul && ${cargoTest}`
    : cargoTest;
  const rust = spawnSync(command, {
    cwd: repositoryRoot,
    env: { ...process.env, NEXCORE_SCHEDULER_INTEROP_DB: directory },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: true,
  });
  if (rust.status !== 0) {
    throw new Error(
      `Rust scheduler interop test failed\n${rust.stdout ?? ""}\n${rust.stderr ?? ""}`,
    );
  }

  rmSync(directory, { recursive: true, force: true });
  console.log("Node ↔ Rust scheduler interop: passed");
} catch (error) {
  console.error(`Scheduler interop database kept for inspection: ${directory}`);
  throw error;
}
