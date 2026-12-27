import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../../packages/core/store.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-state-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-state-workspace-"));
const port = await freePort();
const store = new Store(dataDir);
store.put("mcp_servers", {
  id: "mcp-seed",
  name: "Seed MCP",
  url: "https://mcp.example.test/mcp",
  enabled: true,
  status: "connected",
  tools: [{
    name: "echo",
    description: "Echo text",
    allowed: true,
    inputSchema: {
      type: "object",
      properties: { text: { type: "string", description: "Text" } },
      required: ["text"],
    },
  }],
});
const app = spawn(resolve("rust/app/target/debug/nexcorework.exe"), [], {
  cwd: resolve("."),
  env: {
    ...process.env,
    PORT: String(port),
    NEXCORE_DATA_DIR: dataDir,
    NEXCORE_WORKSPACE_ROOT: workspace,
    NEXCORE_NO_AUTH: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
app.stdout.on("data", chunk => { output += chunk; });
app.stderr.on("data", chunk => { output += chunk; });
try {
  await waitForStatus();
  const imported = await request("/api/kb/import", "POST", {
    title: "验收规范",
    content: "项目代号 ORION-42。发布前必须检查签名，产物路径 dist/app.exe。",
  });
  assert.ok(imported.id);
  assert.equal(imported.version, 1);

  const listed = await request("/api/kb");
  assert.equal(listed.length, 1);
  assert.equal(Object.hasOwn(listed[0], "content"), false);

  const found = await request("/api/kb/search", "POST", { query: "ORION-42" });
  assert.ok(found.length >= 1);
  assert.match(found[0].text, /ORION-42/);

  const updated = await request(`/api/kb/${imported.id}`, "PUT", {
    title: "验收规范 v2",
    content: "项目代号 ORION-42。发布前必须检查签名与哈希，产物路径 dist/app.exe。",
    baseVersion: 1,
  });
  assert.equal(updated.version, 2);
  const versions = await request(`/api/kb/${imported.id}/versions`);
  assert.equal(versions.length, 1);
  await request(`/api/kb/${imported.id}`, "DELETE");
  await expectStatus(`/api/kb/${imported.id}`, "GET", 404);

  const memory = await request("/api/memory", "POST", {
    topic: "发布约束",
    layer: "L3",
    content: "发布前必须遵守签名检查约束，产物 dist/app.exe。",
    workspace,
    importance: 9,
  });
  assert.ok(memory.id);
  assert.equal(memory.pinned, true);
  const graph = await request(`/api/memory/graph?workspace=${encodeURIComponent(workspace)}`);
  assert.ok(graph.nodes.length >= 2);
  assert.ok(graph.edges.length >= 1);
  const recall = await request("/api/memory/recall");
  assert.ok(Array.isArray(recall));
  const memories = await request("/api/memory");
  assert.ok(memories.some(item => item.id === memory.id));
  await request(`/api/memory/${memory.id}`, "DELETE");
  const afterDelete = await request("/api/memory");
  assert.equal(afterDelete.some(item => item.id === memory.id), false);

  const catalog = await request("/api/tools/catalog");
  assert.equal(catalog.length, 35);
  assert.equal(catalog.find(item => item.name === "builtin_json").toolbox, true);
  assert.ok(catalog.some(item => item.source === "mcp" && item.enabled === true));
  const disabled = await request("/api/tools/sources/builtin", "POST", { enabled: false });
  assert.equal(disabled.enabled, false);
  const disabledCatalog = await request("/api/tools/catalog");
  assert.ok(disabledCatalog.filter(item => item.source === "builtin").every(item => item.enabled === false));
  await request("/api/tools/sources/builtin", "POST", { enabled: true });

  const createdMcp = await request("/api/mcp/servers", "POST", {
    name: "本地 MCP",
    url: "http://127.0.0.1:4319/mcp",
  });
  assert.equal(createdMcp.status, "not_tested");
  const enabledMcp = await request(`/api/mcp/servers/${createdMcp.id}`, "POST", {
    enabled: true,
  });
  assert.equal(enabledMcp.enabled, true);
  const mcpServers = await request("/api/mcp/servers");
  assert.ok(mcpServers.some(item => item.id === createdMcp.id));

  const marketplace = await request("/api/marketplace/plugins");
  assert.equal(marketplace.length, 68);
  const skillFiles = [{
    path: "demo/SKILL.md",
    text: [
      "---",
      "name: 发布检查",
      "description: 检查发布产物与签名",
      "when_to_use: 发布前",
      "version: 1.0.0",
      "tools: [builtin_read_file]",
      "permissions: [fs:read:workspace]",
      "---",
      "先检查产物，再报告证据。",
    ].join("\n"),
  }, {
    path: "demo/references/check.md",
    text: "检查 dist/app.exe 和签名。",
  }];
  const preview = await request("/api/plugins/upload", "POST", {
    fileName: "demo.zip",
    files: skillFiles,
    dryRun: true,
  });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.name, "发布检查");
  const uploaded = await request("/api/plugins/upload", "POST", {
    fileName: "demo.zip",
    files: skillFiles,
  });
  assert.equal(uploaded.installed, true);
  const plugins = await request("/api/plugins");
  assert.ok(plugins.some(item => item.id === uploaded.id && item.filesMissing === false));
  const resource = await request(
    `/api/plugins/${uploaded.id}/resource?path=${encodeURIComponent("demo/references/check.md")}`,
  );
  assert.match(resource.text, /dist\/app\.exe/);
  const toggled = await request(`/api/plugins/${uploaded.id}/toggle`, "POST", {});
  assert.equal(toggled.enabled, false);
  await request(`/api/plugins/${uploaded.id}`, "DELETE");

  const workflow = await request("/api/workflows", "POST", {
    name: "发布流程",
    nodes: [
      { id: "start", label: "开始", type: "start", prompt: "" },
      { id: "end", label: "结束", type: "end", prompt: "" },
    ],
  });
  assert.equal(workflow.version, 1);
  const updatedWorkflow = await request(`/api/workflows/${workflow.id}`, "POST", {
    name: "发布流程 v2",
    nodes: [
      { id: "start", label: "开始", type: "start", prompt: "" },
      { id: "model", label: "生成报告", type: "model", prompt: "生成发布检查报告" },
      { id: "end", label: "结束", type: "end", prompt: "" },
    ],
  });
  assert.equal(updatedWorkflow.version, 2);
  const workflowVersions = await request(`/api/workflows/${workflow.id}/versions`);
  assert.equal(workflowVersions.length, 2);
  const workflowList = await request("/api/workflows");
  assert.ok(workflowList.some(item => item.id === workflow.id));

  const agent = await request("/api/agents", "POST", {
    name: "发布助手",
    role: "发布检查",
    instructions: "只基于证据检查发布产物。",
    tools: ["builtin_read_file", "builtin_json"],
    knowledge: true,
  });
  assert.ok(agent.id);
  const agents = await request("/api/agents");
  assert.ok(agents.some(item => item.id === agent.id));
  const subscription = await request("/api/push/subscribe", "POST", {
    subscription: {
      endpoint: "https://push.example.test/subscription",
      keys: { p256dh: "p256dh-value", auth: "auth-value" },
    },
  });
  assert.ok(subscription.id.startsWith("push-"));
  const unsubscribed = await request("/api/push/unsubscribe", "DELETE", {
    endpoint: "https://push.example.test/subscription",
  });
  assert.equal(unsubscribed.removed, subscription.id);
  const exported = await request("/api/export");
  assert.ok(Array.isArray(exported.sessions));
  assert.ok(Array.isArray(exported.agents));

  const provider = await request("/api/providers", "POST", {
    name: "Local Test",
    baseUrl: "http://127.0.0.1:4320/v1",
    model: "test-model",
    inputPrice: 0,
    outputPrice: 0,
    capabilities: ["chat"],
    apiKey: "test-provider-key",
  });
  assert.equal(provider.hasKey, true);
  assert.equal(provider.keySource, "user");
  const providers = await request("/api/providers");
  assert.ok(providers.some(item => item.id === provider.id));
  const deletedProvider = await request(`/api/providers/${provider.id}`, "DELETE");
  assert.equal(deletedProvider.deleted, provider.id);
  console.log("Rust KB + memory routes smoke: passed");
} finally {
  app.kill();
}

async function request(path, method = "GET", body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(payload.ok, true);
  return payload.data;
}

async function expectStatus(path, method, status) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method });
  assert.equal(response.status, status);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve_, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve_);
  });
  const port = server.address().port;
  await new Promise(resolve_ => server.close(resolve_));
  return port;
}

async function waitForStatus() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve_ => setTimeout(resolve_, 100));
  }
  throw new Error(`app did not start\n${output}`);
}
