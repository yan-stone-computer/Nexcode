import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const appData = mkdtempSync(join(tmpdir(), "nexcore-appdata-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-storage-workspace-"));
const expectedDataDir = join(appData, "nexcorework");
const port = await freePort();
const binary = resolve("rust/app/target/debug/nexcorework.exe");

const first = await start();
try {
  const token = readFileSync(join(expectedDataDir, "session.key"), "utf8").trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  const status = await request(token, "/api/status");
  assert.equal(status.status, 200);
  assert.equal(status.body.data.dataDir, expectedDataDir);

  const created = await request(token, "/api/projects", {
    method: "POST",
    body: JSON.stringify({ title: "重启持久化测试" }),
  });
  assert.equal(created.status, 200);
  assert.ok(created.body.data.id);
} finally {
  await stop(first.child);
}

const second = await start();
try {
  const token = readFileSync(join(expectedDataDir, "session.key"), "utf8").trim();
  const projects = await request(token, "/api/projects");
  assert.equal(projects.status, 200);
  assert.ok(
    projects.body.data.some(project => project.title === "重启持久化测试"),
    "restart must retain the product data directory and SQLite state",
  );
  console.log("Rust product data directory + restart persistence smoke: passed");
} finally {
  await stop(second.child);
}

async function start() {
  const child = spawn(binary, [], {
    cwd: resolve("."),
    env: {
      ...process.env,
      APPDATA: appData,
      PORT: String(port),
      NEXCORE_WORKSPACE_ROOT: workspace,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => {
    output += chunk;
  });
  child.stderr.on("data", chunk => {
    output += chunk;
  });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) return { child };
    } catch {}
    if (child.exitCode !== null) {
      throw new Error(`app exited before listening\n${output}`);
    }
    await new Promise(resolve_ => setTimeout(resolve_, 100));
  }
  child.kill();
  throw new Error(`app did not start\n${output}`);
}

async function request(token, path, init = {}) {
  const headers = {
    authorization: `Bearer ${token}`,
    ...(init.body ? { "content-type": "application/json" } : {}),
    ...init.headers,
  };
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers,
  });
  return { status: response.status, body: await response.json() };
}

async function stop(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise(resolve_ => child.once("exit", resolve_));
  child.kill();
  await Promise.race([
    exited,
    new Promise(resolve_ => setTimeout(resolve_, 5000)),
  ]);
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
