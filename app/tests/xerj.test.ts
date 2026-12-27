import assert from "node:assert/strict";
import test from "node:test";
import type { Store } from "../packages/core/store.ts";
import { secrets } from "../packages/core/provider.ts";
import { normalizeXerjBaseUrl, searchXerj } from "../packages/core/xerj.ts";

function memoryStore(): Store {
  const records = new Map<string, unknown>([
    ["xerj/config", { id: "config", enabled: true, baseUrl: "http://127.0.0.1:9200", index: "ax-*" }]
  ]);
  return {
    get: (collection: string, id: string) => records.get(`${collection}/${id}`),
    put: (collection: string, value: { id?: string }) => {
      records.set(`${collection}/${value.id}`, value);
      return value;
    }
  } as unknown as Store;
}

test("XERJ accepts loopback only and normalizes the URL", () => {
  assert.equal(normalizeXerjBaseUrl("http://127.0.0.1:9200/"), "http://127.0.0.1:9200");
  assert.throws(() => normalizeXerjBaseUrl("http://192.168.1.10:9200"), /只允许连接本机/);
  assert.throws(() => normalizeXerjBaseUrl("https://example.com"), /只允许连接本机/);
});

test("XERJ local search maps exact passages into citations", async () => {
  const originalFetch = globalThis.fetch;
  secrets.set("xerj", "test-key");
  let authorization = "";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    authorization = String((init?.headers as Record<string, string>)?.Authorization || "");
    assert.match(String(input), /\/ax-\*\/_search\?q=drag%20inertia&size=2$/);
    return new Response(JSON.stringify({
      hits: {
        hits: [{
          _index: "ax-demo-code",
          _id: "card.ts:42",
          _score: 12.5,
          _source: { ax_path: "src/card.ts", path: "src/card.ts", start_line: 42, code: "function dragCard() {\r\n  return 1;\r\n}" }
        }]
      }
    }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const hits = await searchXerj(memoryStore(), { query: "drag inertia", count: 2 });
    assert.equal(authorization, "ApiKey test-key");
    assert.equal(hits.length, 1);
    assert.equal(hits[0].source, "xerj");
    assert.equal(hits[0].path, "src/card.ts");
    assert.equal(hits[0].line, 42);
    assert.equal(hits[0].text, "function dragCard() {\n  return 1;\n}");
  } finally {
    globalThis.fetch = originalFetch;
    secrets.delete("xerj");
  }
});

test("XERJ hub search keeps corpus and licence metadata", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    corpora: [{
      slug: "demo-corpus",
      best_score: 9,
      licence_spdx: "MIT",
      best_hit: { file: "src/draw.ts", line: 8, text: "export function draw() {}", licence_warning: "" }
    }]
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  try {
    const hits = await searchXerj(memoryStore(), { query: "draw", mode: "hub", count: 3 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].index, "demo-corpus");
    assert.equal(hits[0].license, "MIT");
    assert.equal(hits[0].line, 8);
  } finally {
    globalThis.fetch = originalFetch;
    secrets.delete("xerj");
  }
});
