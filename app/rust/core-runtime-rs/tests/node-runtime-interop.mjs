import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Runtime } from "../../../packages/core/runtime.ts";
import { Store } from "../../../packages/core/store.ts";

const crateDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(crateDirectory, "../..");
const manifestPath = join(crateDirectory, "Cargo.toml");
const directory = mkdtempSync(join(tmpdir(), "nexcore-runtime-interop-"));

try {
  const nodeStore = new Store(directory);
  const nodeWorkspace = join(directory, "node-workspace");
  mkdirSync(nodeWorkspace, { recursive: true });
  nodeStore.put("providers", {
    id: "provider-local",
    name: "Local",
    model: "test-model",
    baseUrl: "http://127.0.0.1:9/v1",
    keyEnv: "",
    enabled: true,
    capabilities: ["chat"],
    inputPrice: 1,
    outputPrice: 1,
  });
  const nodeRuntime = new Runtime(nodeStore, nodeWorkspace, {
    autoSessionWorkspace: true,
  });
  const nodeCreated = nodeRuntime.create({
    message: "跨语言基线运行",
    providerId: "provider-local",
  });
  nodeRuntime.shutdown();

  const fingerprintInput = {
    message: "跨语言基线运行",
    providerId: "provider-local",
  };
  const canonical = Object.fromEntries(
    Object.keys(fingerprintInput)
      .sort()
      .map((key) => [key, fingerprintInput[key]]),
  );
  const expectedFingerprint = createHash("sha256")
    .update(`chat${JSON.stringify(canonical)}`)
    .digest("hex");
  writeFileSync(
    join(directory, "baseline.json"),
    JSON.stringify({
      workspace: nodeCreated.workspace,
      route: nodeCreated.route,
      routeNote: nodeCreated.routeNote,
      executionMode: nodeCreated.executionMode,
      provider: nodeCreated.provider,
      fingerprintInput,
      expectedFingerprint,
    }),
  );
  nodeStore.put("runs", {
    id: "approval-run",
    status: "queued",
    workspace: nodeCreated.workspace,
    accessMode: "ask",
    startedAt: 0,
    steps: 0,
    pending: [],
  });

  for (const [id, status, startedAt, steps, pending] of [
    ["node-pending", "queued", 0, 0, []],
    ["node-running", "running", 10, 4, []],
    ["node-waiting", "waiting_approval", 20, 2, []],
  ]) {
    nodeStore.put("runs", { id, status, startedAt, steps, pending });
  }
  nodeStore.put("approvals", {
    id: "node-expired",
    runId: "node-waiting",
    tool: "builtin_write_file",
    decision: "pending",
    expiresAt: 1_790_000,
    createdAt: 1_680_000,
  });
  nodeStore.put("approvals", {
    id: "node-open",
    runId: "node-waiting",
    tool: "builtin_write_file",
    decision: "pending",
    expiresAt: 0,
    createdAt: 1_680_000,
  });
  nodeStore.close();

  const rustup =
    process.env.RUSTUP ?? join(homedir(), ".cargo", "bin", "rustup.exe");
  assert.ok(existsSync(rustup), `rustup not found at ${rustup}`);
  const vcvars =
    process.env.NEXCORE_VCVARS ??
    "D:\\CodeEditor\\VisualStudio\\product\\VC\\Auxiliary\\Build\\vcvars64.bat";
  const cargoTest = `"${rustup}" run stable-x86_64-pc-windows-msvc cargo test --manifest-path "${manifestPath}" tests::interop_with_node_database -- --ignored --exact`;
  const command = existsSync(vcvars)
    ? `"${vcvars}" >nul && ${cargoTest}`
    : cargoTest;
  const rust = spawnSync(command, {
    cwd: repositoryRoot,
    env: { ...process.env, NEXCORE_RUNTIME_INTEROP_DB: directory },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: true,
  });
  if (rust.status !== 0) {
    throw new Error(
      `Rust runtime interop test failed\n${rust.stdout ?? ""}\n${rust.stderr ?? ""}`,
    );
  }

  const reopened = new Store(directory);
  assert.equal(reopened.require("runs", "node-pending").status, "queued");
  assert.equal(reopened.require("runs", "node-running").status, "interrupted");
  assert.equal(reopened.require("runs", "node-waiting").status, "interrupted");
  assert.equal(reopened.require("approvals", "node-expired").decision, "expired");
  assert.equal(reopened.require("approvals", "node-open").decision, "pending");
  assert.equal(reopened.trace("node-running", 0)[0].data.reason, "process_restart");
  assert.equal(reopened.trace("node-waiting", 0)[0].type, "approval.expired");
  const request = reopened.require("requests", "rust-create");
  const rustRun = reopened.require("runs", request.runId);
  const baseline = JSON.parse(readFileSync(join(directory, "baseline.json"), "utf8"));
  assert.equal(request.fingerprint, baseline.expectedFingerprint);
  assert.equal(rustRun.status, "queued");
  assert.equal(rustRun.input, "跨语言基线运行");
  assert.equal(rustRun.workspace, baseline.workspace);
  assert.equal(rustRun.executionMode, baseline.executionMode);
  assert.equal(rustRun.accessMode, "ask");
  assert.equal(rustRun.kind, "chat");
  assert.deepEqual(rustRun.route, baseline.route);
  assert.equal(rustRun.routeNote, baseline.routeNote);
  assert.equal(rustRun.providerId, "provider-local");
  assert.equal(rustRun.model, "test-model");
  assert.deepEqual(rustRun.checkpoint, []);
  assert.deepEqual(rustRun.pending, []);
  assert.ok(
    reopened
      .list("messages")
      .some((message) => message.runId === rustRun.id && message.content === "跨语言基线运行"),
  );
  const approval = reopened
    .list("approvals")
    .find((item) => item.runId === "approval-run" && item.tool === "builtin_write_file");
  assert.equal(approval.decision, "approved");
  assert.equal(reopened.require("runs", "approval-run").status, "queued");
  assert.equal(reopened.list("approval_rules").length, 1);
  assert.equal(
    reopened.trace("approval-run", 0).find((event) => event.type === "approval.rule").data.scope,
    "always",
  );
  reopened.close();

  rmSync(directory, { recursive: true, force: true });
  console.log("Node ↔ Rust runtime recovery interop: passed");
} catch (error) {
  console.error(`Runtime interop database kept for inspection: ${directory}`);
  throw error;
}
