import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { localOcr, visionEvidence } from "../packages/core/vision.ts";

if (process.platform !== "win32") {
  console.log("[vision] 非 Windows 环境，跳过 Windows OCR 真实图片 smoke");
  process.exit(0);
}

const file = join(process.cwd(), "tests", "fixtures", "nexcorework-ui.png");
const bytes = readFileSync(file);
const result = await localOcr({
  id: "real-ui",
  name: "nexcorework-ui.png",
  mime: "image/png",
  bytes: bytes.length,
  dataUrl: "data:image/png;base64," + bytes.toString("base64"),
  createdAt: 0,
  updatedAt: 0
}, AbortSignal.timeout(35_000));

assert.equal(result.ok, true, result.error);
assert.match(result.engine, /Windows OCR/);
assert.equal(result.trusted, true, `真实界面截图 OCR 质量不足：${result.quality}`);
assert.ok(Number(result.quality) >= 0.62);
assert.ok(result.text.length > 500, `OCR 只读出 ${result.text.length} 个字符`);
assert.ok((result.lines?.length || 0) >= 20, "真实界面截图应返回带位置的文字行");
assert.match(result.text, /NexcoreWork|能力目录|技能/i);

const keys = JSON.parse(readFileSync(join(process.cwd(), "apps", "desktop", "builtin-keys.json"), "utf8"));
assert.ok(keys.agnes, "缺少 Agnes 视觉密钥");
const prompt = "请识别这张真实软件截图。严格用 <transcript>可见文字</transcript><scene>布局概括</scene><uncertain>不确定项</uncertain> 回答，只依据图片。";
let visual = "", usedModel = "", rateLimited = [];
for (const model of ["agnes-3.0-flash", "agnes-2.5-flash"]) {
  const response = await fetch("https://api.agnes-ai.cn/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${keys.agnes}` },
    body: JSON.stringify({
      model,
      max_tokens: 500,
      temperature: 0,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: "data:image/png;base64," + bytes.toString("base64") } }
        ]
      }]
    }),
    signal: AbortSignal.timeout(90_000)
  });
  const payload = await response.json();
  if (response.status === 429) { rateLimited.push(model); continue; }
  assert.equal(response.status, 200, payload?.error?.message || `${model} HTTP ${response.status}`);
  const text = String(payload?.choices?.[0]?.message?.content || "").trim();
  if (text) { visual = text; usedModel = payload.model || model; break; }
}
assert.ok(visual, `Agnes 视觉模型均未返回内容${rateLimited.length ? `（限流：${rateLimited.join("、")}）` : ""}`);
assert.match(visual, /NexcoreWork|能力目录|能力/i);
const evidence = visionEvidence(0, result, visual);
assert.match(evidence, /本地 OCR/);
assert.match(evidence, /视觉模型独立观察/);
assert.match(evidence, /交叉核对规则/);
console.log(`[vision] 真实截图交叉核对通过：OCR ${result.text.length} 字符 / ${result.lines?.length || 0} 行；视觉 ${visual.length} 字符；模型 ${usedModel}${rateLimited.length ? `；限流跳过 ${rateLimited.join("、")}` : ""}`);
