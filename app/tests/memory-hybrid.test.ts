import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../packages/core/store.ts";
import { graphForMemory, graphRecallPaths, hashEmbedding, rankMemories } from "../packages/core/memory.ts";
import { readFacts, writeFacts } from "../packages/core/project.ts";
import type { MemoryRecord, MemoryRecallRecord } from "../packages/core/types.ts";

const root = mkdtempSync(join(tmpdir(), "nexcore-memory-"));
process.once("exit", () => { try { rmSync(root, { recursive: true, force: true }); } catch { } });

function memory(store: Store, workspace: string, values: Partial<MemoryRecord> & Pick<MemoryRecord, "topic" | "content">) {
  return store.put("memory", {
    layer: "L1",
    source: "test",
    confidence: 0.9,
    importance: 6,
    status: "active",
    workspace,
    useCount: 0,
    accessCount: 0,
    validFrom: Date.now(),
    ...values
  }) as MemoryRecord;
}

test("workspace gate runs before FTS and graph expansion", () => {
  const store = new Store(join(root, "db-gate"));
  const workspace = join(root, "project-a");
  const other = join(root, "project-b");
  const wanted = memory(store, workspace, {
    topic: "Canvas 渲染决策",
    content: "游戏使用 Canvas 渲染，修改 game.js 时不引入第三方库。",
    layer: "L3",
    importance: 9,
    pinned: true
  });
  memory(store, other, {
    topic: "Canvas 渲染决策",
    content: "另一个项目也使用 Canvas 渲染 game.js，但属于其他工作区。",
    layer: "L3",
    importance: 10
  });
  const graph = graphForMemory(wanted);
  store.replaceMemoryGraph(wanted.id, graph.nodes, graph.edges);

  const candidates = store.memoryCandidates("Canvas 为什么 game.js", workspace, 64);
  assert.deepEqual(candidates.map(row => row.item.id), [wanted.id]);
  assert.ok(store.memoryNodes(workspace).some(node => node.type === "workspace"));
  assert.ok(store.memoryEdges(workspace).some(edge => edge.relation === "references"));

  const paths = graphRecallPaths("game.js Canvas", store.memoryNodes(workspace), store.memoryEdges(workspace), workspace);
  const ranked = rankMemories("Canvas 为什么 game.js", candidates, paths, 6);
  assert.equal(ranked.selected[0].memoryId, wanted.id);
  assert.ok(ranked.selected[0].components.graph > 0);
  assert.ok(ranked.selected[0].graphPaths.some(path => path.includes("game.js")));
  store.close();
});

test("soft forgetting keeps the record and lowers recall weight", () => {
  const store = new Store(join(root, "db-forget"));
  const workspace = join(root, "project-forget");
  const active = memory(store, workspace, {
    topic: "依赖策略",
    content: "项目禁止引入第三方运行时依赖。",
    importance: 9,
    pinned: true
  });
  const suppressed = memory(store, workspace, {
    topic: "依赖策略旧版",
    content: "项目计划引入第三方运行时依赖。",
    importance: 9,
    status: "suppressed"
  });
  const candidates = store.memoryCandidates("第三方运行时依赖", workspace, 64);
  const ranked = rankMemories("第三方运行时依赖", candidates, new Map(), 6);
  const activeScore = ranked.selected.find(item => item.memoryId === active.id)?.score || 0;
  const suppressedScore = ranked.selected.find(item => item.memoryId === suppressed.id)?.score || 0;
  assert.ok(activeScore > suppressedScore);
  assert.equal(store.get<MemoryRecord>("memory", suppressed.id)?.status, "suppressed");
  assert.ok(ranked.selected.find(item => item.memoryId === suppressed.id)?.reasons.some(reason => reason.includes("软遗忘")));
  store.close();
});

test("facts.json round-trips structured facts and graph while recall log keeps explanations", () => {
  const store = new Store(join(root, "db-facts"));
  const workspace = join(root, "project-facts");
  const record = memory(store, workspace, {
    topic: "构建约束",
    content: "构建产物写入 dist，原始源码必须保留。",
    importance: 8,
    pinned: true
  });
  const graph = graphForMemory(record);
  store.replaceMemoryGraph(record.id, graph.nodes, graph.edges);
  assert.equal(writeFacts(workspace, {
    memories: [record],
    nodes: store.memoryNodes(workspace),
    edges: store.memoryEdges(workspace)
  }), true);
  const facts = readFacts(workspace);
  assert.equal(facts?.memories[0].id, record.id);
  assert.equal(facts?.memories[0].pinned, true);
  assert.ok((facts?.nodes.length || 0) > 0);

  const recall: MemoryRecallRecord = {
    id: "recall-1",
    runId: "run-1",
    sessionId: "session-1",
    workspace,
    query: "构建产物放哪里",
    candidateCount: 1,
    selected: [{
      memoryId: record.id,
      score: 0.82,
      components: { semantic: 0.9, lexical: 0.8, graph: 0.5, importance: 0.8, confidence: 0.9, freshness: 1, frequency: 0 },
      reasons: ["语义相近", "固定记忆"],
      graphPaths: ["构建约束 → applies_to → project"]
    }],
    omitted: [],
    createdAt: Date.now()
  };
  store.putRecallLog(recall);
  const logs = store.recallLogs(10, workspace);
  assert.equal(logs[0].selected[0].memoryId, record.id);
  assert.equal(logs[0].selected[0].reasons[1], "固定记忆");
  store.close();
});

test("hash embedding is deterministic and normalized", () => {
  const a = hashEmbedding("Canvas game.js 页面渲染");
  const b = hashEmbedding("Canvas game.js 页面渲染");
  assert.deepEqual(a, b);
  const length = Math.sqrt(a.reduce((sum, value) => sum + value * value, 0));
  assert.ok(Math.abs(length - 1) < 1e-9);
});
