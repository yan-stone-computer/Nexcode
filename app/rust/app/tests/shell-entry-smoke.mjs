import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-shell-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-shell-workspace-"));
const port = await freePort();
const sessionToken = "a".repeat(64);
const launchToken = "b".repeat(64);
const app = spawn(resolve("rust/app/target/debug/nexcorework.exe"), [], {
  cwd: resolve("."),
  env: {
    ...process.env,
    PORT: String(port),
    NEXCORE_DATA_DIR: dataDir,
    NEXCORE_WORKSPACE_ROOT: workspace,
    NEXCORE_SESSION_TOKEN: sessionToken,
    NEXCORE_LAUNCH_TOKEN: launchToken,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
app.stdout.on("data", chunk => { output += chunk; });
app.stderr.on("data", chunk => { output += chunk; });
try {
  await waitForRoot();
  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  const html = await page.text();
  assert.match(html, /<html/i);
  const script = html.match(/<script[^>]+src="([^"]+)"/i)?.[1];
  const style = html.match(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/i)?.[1];
  assert.ok(script, "built page must reference its JavaScript entry");
  assert.ok(style, "built page must reference its CSS entry");
  for (const [asset, type] of [[script, /javascript/], [style, /text\/css/]]) {
    const response = await fetch(`http://127.0.0.1:${port}${asset}`);
    assert.equal(response.status, 200, `static asset ${asset}`);
    assert.match(response.headers.get("content-type") || "", type);
  }
  const crossSiteAsset = await fetch(`http://127.0.0.1:${port}${script}`, {
    headers: { origin: "https://evil.example" },
  });
  assert.equal(crossSiteAsset.status, 403);

  const bootstrap = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: launchToken }),
  });
  assert.equal(bootstrap.status, 200);
  assert.equal((await bootstrap.json()).data.token, sessionToken);
  const reused = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: launchToken }),
  });
  assert.equal(reused.status, 401);

  const nonce = "0123456789abcdef".repeat(4);
  const announce = await fetch(
    `http://127.0.0.1:${port}/api/announce?nonce=${nonce}`,
  );
  const proof = (await announce.json()).data.proof;
  assert.equal(
    proof,
    createHmac("sha256", sessionToken).update(`nexcore-announce:${nonce}`).digest("hex"),
  );
  const status = await fetch(`http://127.0.0.1:${port}/api/status`, {
    headers: { authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(status.status, 200);
  const denied = await fetch(`http://127.0.0.1:${port}/api/status`);
  assert.equal(denied.status, 401);
  console.log("Rust bootstrap + static shell entry smoke: passed");
} finally {
  app.kill();
}

async function waitForRoot() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve_ => setTimeout(resolve_, 100));
  }
  throw new Error(`app did not start\n${output}`);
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
