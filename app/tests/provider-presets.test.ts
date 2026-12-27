import assert from "node:assert/strict";
import { test } from "node:test";
import { PRESETS } from "../packages/core/presets.ts";
import { isAutoRouteEndpoint } from "../packages/core/types.ts";

test("供应商模板覆盖免费云端、常规云端和本机服务，且不携带凭据", () => {
  assert.ok(PRESETS.length >= 12);
  assert.equal(new Set(PRESETS.map(item => item.id)).size, PRESETS.length);
  assert.ok(PRESETS.some(item => item.free && !item.local));
  assert.ok(PRESETS.some(item => !item.free && !item.local));
  assert.ok(PRESETS.some(item => item.local));
  assert.ok(PRESETS.some(item => /DeepSeek/i.test(item.name)));
  assert.ok(PRESETS.some(item => /Ollama/i.test(item.name)));
  for (const preset of PRESETS) {
    assert.match(preset.baseUrl, /^https?:\/\//);
    assert.ok(!("apiKey" in preset), `${preset.name} 不应预置密钥`);
  }
});

test("0/0 的 auto 网关归入免费模型Auto，付费 auto 仍可单独选择", () => {
  assert.equal(isAutoRouteEndpoint({ model: "auto", inputPrice: 0, outputPrice: 0 }), true);
  assert.equal(isAutoRouteEndpoint({ model: "auto", inputPrice: 1, outputPrice: 0 }), false);
  assert.equal(isAutoRouteEndpoint({ model: "deepseek-chat", inputPrice: 0, outputPrice: 0 }), false);
  assert.equal(isAutoRouteEndpoint({ model: "deepseek-chat", inputPrice: 0, outputPrice: 0, builtin: true }), true);
});
