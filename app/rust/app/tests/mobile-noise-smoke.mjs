import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { WebSocket } from "ws";
import Noise from "noise-handshake";
import NoiseCipher from "noise-handshake/cipher.js";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-mobile-smoke-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-mobile-workspace-"));
const port = await freePort();
const app = spawn(resolve("rust/app/target/debug/nexcorework.exe"), [], {
  cwd: resolve("."),
  env: {
    ...process.env,
    PORT: String(port),
    NEXCORE_DATA_DIR: dataDir,
    NEXCORE_WORKSPACE_ROOT: workspace,
    NEXCORE_NO_AUTH: "1",
    NEXCORE_PAIR_HOST: "127.0.0.1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
app.stdout.on("data", chunk => { output += chunk; });
app.stderr.on("data", chunk => { output += chunk; });
try {
  await waitForStatus();
  const enabled = await api("/api/mobile/enable", "POST", { enabled: true });
  assert.equal(enabled.enabled, true);
  const pairing = await api("/api/mobile/pairing", "POST", {});
  assert.ok(pairing.code);
  assert.ok(pairing.pairPayload);

  const pairPayload = decodePairPayload(pairing.pairPayload);
  const psk = fromBase64Url(pairPayload.psk);
  const pairSocket = new WebSocket(
    `ws://127.0.0.1:${pairing.port}/secure?mode=pair&pair=${encodeURIComponent(pairing.code)}`,
  );
  const pairTransport = await handshake(pairSocket, psk);
  const sendPair = new NoiseCipher(pairTransport.send);
  const receivePair = new NoiseCipher(pairTransport.receive);
  const pairedFrame = nextJson(pairSocket, receivePair);
  pairSocket.send(sendPair.encrypt(Buffer.from(JSON.stringify({
    type: "pair",
    name: "测试手机",
  }))));
  const paired = await pairedFrame;
  assert.equal(paired.type, "paired");
  assert.ok(paired.token);
  pairSocket.close();

  const deviceSocket = new WebSocket(
    `ws://127.0.0.1:${pairing.port}/secure?mode=device`,
  );
  const keys = await handshake(deviceSocket);
  const sendDevice = new NoiseCipher(keys.send);
  const receiveDevice = new NoiseCipher(keys.receive);
  const readyFrame = nextJson(deviceSocket, receiveDevice);
  deviceSocket.send(sendDevice.encrypt(Buffer.from(JSON.stringify({
    type: "auth",
    token: paired.token,
  }))));
  const ready = await readyFrame;
  assert.equal(ready.type, "ready");

  const id = "request-1";
  deviceSocket.send(sendDevice.encrypt(Buffer.from(JSON.stringify({
    type: "request",
    id,
    method: "GET",
    path: "/api/status",
    headers: {},
    length: 0,
  }))));
  deviceSocket.send(sendDevice.encrypt(Buffer.from(JSON.stringify({
    type: "request.end",
    id,
  }))));
  const response = await readResponse(deviceSocket, receiveDevice, id);
  assert.equal(response.status, 200);
  const payload = JSON.parse(Buffer.concat(response.chunks).toString("utf8"));
  assert.equal(payload.ok, true);

  const deniedId = "request-denied";
  const settingsBody = Buffer.from("{}");
  deviceSocket.send(sendDevice.encrypt(Buffer.from(JSON.stringify({
    type: "request",
    id: deniedId,
    method: "PUT",
    path: "/api/settings",
    headers: { "content-type": "application/json" },
    length: settingsBody.length,
  }))));
  deviceSocket.send(sendDevice.encrypt(Buffer.from(JSON.stringify({
    type: "request.chunk",
    id: deniedId,
    data: settingsBody.toString("base64"),
  }))));
  deviceSocket.send(sendDevice.encrypt(Buffer.from(JSON.stringify({
    type: "request.end",
    id: deniedId,
  }))));
  const denied = await readResponse(deviceSocket, receiveDevice, deniedId);
  assert.equal(denied.status, 403);
  deviceSocket.close();

  const status = await api("/api/mobile/status");
  assert.ok(status.devices.some(device => device.id === paired.device.id));
  const revoked = await api(`/api/mobile/devices/${paired.device.id}`, "DELETE");
  assert.equal(revoked.revoked, true);
  console.log("Rust mobile Noise_XXpsk0 WebSocket smoke: passed");
} catch (error) {
  console.error(output);
  throw error;
} finally {
  app.kill();
}

async function handshake(ws, psk) {
  await opened(ws);
  const noise = new Noise(psk ? "XXpsk0" : "XX", true, undefined, psk ? { psk } : {});
  noise.initialise(Buffer.alloc(0));
  const reply = nextBinary(ws);
  ws.send(noise.send());
  noise.recv(await reply);
  ws.send(noise.send());
  assert.equal(noise.complete, true);
  return { send: noise.tx, receive: noise.rx };
}

function readResponse(ws, cipher, id) {
  return new Promise((resolve_, reject) => {
    const response = { status: 0, chunks: [] };
    const onMessage = data => {
      try {
        const frame = JSON.parse(cipher.decrypt(data).toString("utf8"));
        if (frame.id !== id) return;
        if (frame.type === "response") response.status = frame.status;
        else if (frame.type === "response.chunk") response.chunks.push(Buffer.from(frame.data, "base64"));
        else if (frame.type === "response.end") {
          cleanup();
          resolve_(response);
        } else if (frame.type === "response.error") {
          cleanup();
          reject(new Error(frame.message));
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const cleanup = () => ws.off("message", onMessage);
    ws.on("message", onMessage);
  });
}

function nextJson(ws, cipher) {
  return nextBinary(ws).then(data => JSON.parse(cipher.decrypt(data).toString("utf8")));
}

function nextBinary(ws) {
  return new Promise((resolve_, reject) => {
    const timer = setTimeout(() => cleanup(new Error("WebSocket timeout")), 12_000);
    const onMessage = data => {
      cleanup();
      resolve_(Buffer.from(data));
    };
    const onClose = (code, reason) => cleanup(new Error(`WebSocket closed ${code} ${reason}`));
    const cleanup = error => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("close", onClose);
      if (error) reject(error);
    };
    ws.once("message", onMessage);
    ws.once("close", onClose);
  });
}

function opened(ws) {
  return new Promise((resolve_, reject) => {
    ws.once("open", resolve_);
    ws.once("error", reject);
  });
}

function decodePairPayload(payload) {
  const prefix = "NEXCORE-PAIR:1:";
  assert.ok(payload.startsWith(prefix));
  return JSON.parse(fromBase64Url(payload.slice(prefix.length)));
}

function fromBase64Url(value) {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

async function api(path, method = "GET", body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  return payload.data;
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
