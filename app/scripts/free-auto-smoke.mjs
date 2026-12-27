import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "../packages/core/server.ts";

const dataDir = mkdtempSync(join(tmpdir(), "nexcore-free-auto-"));
const app = createApplication({ dataDir });
await new Promise((resolve, reject) => {
  app.server.once("error", reject);
  app.server.listen(0, "127.0.0.1", resolve);
});
const base = `http://127.0.0.1:${app.server.address().port}/api`;
const call = async (path, method = "GET", body) => {
  const response = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${app.sessionToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${payload?.error?.message || response.status}`);
  return payload.data;
};

try {
  await call("/settings", "PUT", { network: true });
  const created = await call("/chat", "POST", { message: "只回复：免费模型Auto已运行", providerId: "auto:free" });
  let run;
  for (let attempt = 0; attempt < 180; attempt++) {
    run = await call(`/runs/${created.id}`);
    if (["completed", "failed", "cancelled"].includes(run.status)) break;
    await new Promise(ok => setTimeout(ok, 500));
  }
  assert.equal(run?.status, "completed", run?.error || "免费模型Auto 超时");
  assert.match(String(run.providerId), /^builtin-/, "Auto 应落到一个内置免费端点");
  assert.ok(String(run.output || "").trim(), "免费模型Auto 没有返回内容");
  console.log(`[free-auto] 真实路由通过：${run.providerId} / ${run.model} / ${run.output.trim().slice(0, 80)}`);
} finally {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
