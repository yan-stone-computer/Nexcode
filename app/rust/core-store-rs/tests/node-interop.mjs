import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Store } from "../../../packages/core/store.ts";

const crateDirectory = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(crateDirectory, "../..");
const manifestPath = join(crateDirectory, "Cargo.toml");
const seed = JSON.parse(
  readFileSync(join(crateDirectory, "assets", "seed.json"), "utf8"),
);
const directory = mkdtempSync(join(tmpdir(), "nexcore-store-interop-"));

try {
  const nodeStore = new Store(directory);
  const { createdAt, updatedAt, ...freshSettings } = nodeStore.settings();
  assert.deepEqual(freshSettings, seed.settings);
  assert.deepEqual(
    nodeStore
      .list("agents")
      .map(({ createdAt, updatedAt, ...agent }) => agent)
      .sort((left, right) => left.id.localeCompare(right.id)),
    [...seed.agents].sort((left, right) => left.id.localeCompare(right.id)),
  );
  assert.deepEqual(
    nodeStore
      .list("meta")
      .map(({ id }) => id)
      .sort(),
    [...seed.metaIds].sort(),
  );
  const settings = nodeStore.require("settings", "app");
  nodeStore.put("settings", {
    ...settings,
    id: "app",
    maxToolCalls: 17,
    contextWindow: 131072,
    helperProviderId: "provider-custom",
  });
  nodeStore.put("providers", {
    id: "provider-custom",
    name: "Interop Provider",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "interop-model",
    inputPrice: 1,
    outputPrice: 2,
    builtin: false,
  });
  nodeStore.put("agents", {
    id: "agent-interop",
    name: "互操作智能体",
    role: "跨语言验证",
    instructions: "保持自定义",
    tools: ["builtin_read_file"],
    providerId: "",
    knowledge: false,
  });
  nodeStore.put("interop_probe", { id: "node-item", value: "node→rust" });
  nodeStore.event("node-run", "message.delta", { source: "node" });

  const document = nodeStore.importDocument(
    "跨语言知识",
    "Node 写入的知识库内容，包含标识符 interop_token_123。",
  );
  nodeStore.updateDocument(
    document.id,
    document.title,
    "Node 写入后由 updateDocument 更新的知识库内容。",
    1,
    "Node",
  );

  nodeStore.put("memory", {
    id: "memory-node",
    workspace: "interop",
    topic: "跨语言记忆",
    content: "Rust SQLite 兼容",
    status: "active",
    layer: "L2",
    pinned: true,
  });
  const now = Date.now();
  nodeStore.replaceMemoryGraph(
    "memory-node",
    [
      {
        id: "entity-interop",
        workspace: "interop",
        type: "concept",
        name: "跨语言",
        canonicalName: "跨语言",
        importance: 0.9,
        lastSeenAt: now,
      },
    ],
    [
      {
        id: "edge-interop",
        workspace: "interop",
        sourceNode: "entity-interop",
        relation: "mentions",
        targetNode: "entity-target",
        confidence: 0.8,
        validFrom: now,
        sourceMemoryId: "memory-node",
      },
    ],
  );
  nodeStore.putRecallLog({
    id: "recall-interop",
    runId: "node-run",
    sessionId: "session-interop",
    workspace: "interop",
    query: "跨语言",
    candidateCount: 1,
    selected: [],
    omitted: [],
    createdAt: now,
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
    env: {
      ...process.env,
      NEXCORE_INTEROP_DB: directory,
      NEXCORE_INTEROP_DOC_ID: document.id,
    },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: true,
  });
  if (rust.status !== 0) {
    throw new Error(
      `Rust interop test failed\n${rust.stdout ?? ""}\n${rust.stderr ?? ""}`,
    );
  }

  const reopened = new Store(directory);
  assert.equal(reopened.settings().maxToolCalls, 19);
  assert.equal(reopened.settings().contextWindow, 131072);
  assert.equal(reopened.settings().helperProviderId, "provider-custom");
  assert.equal(reopened.require("agents", "agent-interop").instructions, "保持自定义");
  assert.equal(reopened.list("agents").length, 12);
  assert.equal(reopened.list("meta").length, 27);
  assert.equal(reopened.require("interop_probe", "node-item").value, "node→rust");
  assert.equal(reopened.require("interop_probe", "rust-item").value, "rust→node");
  assert.equal(reopened.trace("node-run", 0).length, 1);
  assert.equal(reopened.trace("rust-run", 0)[0].data.source, "rust");
  assert.equal(reopened.search("跨语言知识", 6, false).length, 1);
  assert.equal(reopened.search("rust_token_456", 6, false).length, 1);
  assert.equal(reopened.memories().length, 2);
  assert.equal(reopened.memoryNodes("interop").length, 1);
  assert.equal(reopened.memoryEdges("interop").length, 1);
  assert.equal(reopened.recallLogs(10, "interop").length, 1);
  reopened.close();

  rmSync(directory, { recursive: true, force: true });
  console.log("Node ↔ Rust SQLite interop: passed");
} catch (error) {
  console.error(`Interop database kept for inspection: ${directory}`);
  throw error;
}
