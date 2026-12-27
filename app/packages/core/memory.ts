import { createHash } from "node:crypto";
import type { Store } from "./store.ts";
import type { MemoryEdge, MemoryNode, MemoryNodeType, MemoryRecord, MemoryRecallItem, MemoryScoreComponents } from "./types.ts";

/**
 * 记忆写入管线（MEM-011 至 MEM-020）。
 * 这里只放纯函数与判定，模型调用由运行时发起；提炼失败一律降级为「本轮不写」，不影响主对话。
 */

/** 命中即整条丢弃。宁可漏写，不可写入。 */
const SENSITIVE: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "私钥内容"],
  [/\b(?:sk|rk|pk|ghp|glpat)[-_][A-Za-z0-9_-]{16,}\b/, "疑似 API 密钥"],
  // 凭据键一旦出现就整条拒绝：短值同样可能是真实密钥，不设长度豁免。
  [/(?:api[_-]?key|secret|passwd|password|access[_-]?token|authorization|bearer)\s*[:=]\s*\S+/i, "疑似凭据键值对"],
  [/(?:密码|口令|密钥|身份证|银行卡|社保号|护照号)\s*[:：=]?\s*\S{4,}/, "疑似凭据或个人身份信息"],
  [/\b\d{16,19}\b/, "疑似银行卡号"],
  [/\b1[3-9]\d{9}\b/, "疑似手机号"],
  [/\b[\w.+-]+@[\w-]+\.[\w.]{2,}\b/, "疑似邮箱地址"]
];

export function sensitive(value: string): string | null {
  for (const [pattern, reason] of SENSITIVE) if (pattern.test(value)) return reason;
  return null;
}

/** 去重与冲突比对用的归一化：忽略空白、标点、大小写与全半角差异。 */
export function normalize(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/**
 * 写入前清洗（MEM-013）：剔除代码块与行内代码、过短内容、纯符号，
 * 避免把过程日志和格式碎片写进长期记忆。
 */
export function clean(value: unknown): string {
  if (typeof value !== "string") return "";
  const stripped = value
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length < 8 || stripped.length > 200) return "";
  if (!/[\p{Script=Han}a-zA-Z]/u.test(stripped)) return "";
  return stripped;
}

export type Candidate = {
  topic: string;
  layer: MemoryRecord["layer"];
  content: string;
  confidence: number;
  importance?: number;
  pinned?: boolean;
};

/** 模型输出可能带解释文字或 ```json 围栏，取最外层方括号里的数组。 */
export function parseCandidates(raw: string): Candidate[] {
  // 只在整段响应被围栏完整包住时才剥围栏：记忆正文本身可能就是一段代码片段，里面的 ``` 不是围栏。
  const whole = raw.trim().match(/^```(?:json)?\s*([\s\S]*?)```\s*$/);
  const body = whole ? whole[1] : raw;
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(body.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const layer = (["L1", "L2", "L3"] as const).find(level => level === row.layer) || "L1";
    const confidence = Number(row.confidence);
    const importance = Number(row.importance);
    const candidate: Candidate = {
      topic: String(row.topic ?? "").slice(0, 60) || "未分类",
      layer,
      content: typeof row.content === "string" ? row.content : "",
      confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.6
    };
    if (Number.isFinite(importance)) candidate.importance = Math.min(10, Math.max(0, importance));
    if (row.pinned === true) candidate.pinned = true;
    return [candidate];
  });
}

/** 本地低成本语义向量。只用于 FTS 候选池内的重排，不替代真正的 embedding。 */
const VECTOR_DIMENSIONS = 192;
function termsOf(value: string): string[] {
  const parts = value.toLowerCase().normalize("NFKC").match(/[a-z0-9_]+|[\p{Script=Han}]+/gu) || [];
  return parts.flatMap(part => /\p{Script=Han}/u.test(part) && part.length > 1
    ? Array.from({ length: part.length - 1 }, (_, index) => part.slice(index, index + 2))
    : [part]);
}

export function hashEmbedding(value: string, dimensions = VECTOR_DIMENSIONS): number[] {
  const vector = Array.from({ length: dimensions }, () => 0);
  for (const term of termsOf(value)) {
    const digest = createHash("sha256").update(term).digest();
    const index = digest.readUInt32BE(0) % dimensions;
    const sign = digest[4] & 1 ? 1 : -1;
    vector[index] += sign * (1 + Math.min(3, term.length / 3));
  }
  const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map(value => value / length);
}

export function cosine(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  for (let index = 0; index < length; index++) dot += a[index] * b[index];
  return Math.max(-1, Math.min(1, dot));
}

export function importanceFor(candidate: Candidate): number {
  if (candidate.importance !== undefined) return candidate.importance;
  const content = candidate.content;
  if (candidate.layer === "L3" || /一定记住|必须|禁止|不得|验收|架构决策|核心规范/.test(content)) return 9;
  if (candidate.layer === "L2" || /决定|方案|约定|要求|依赖/.test(content)) return 7;
  return 4;
}

export function shouldPin(candidate: Candidate): boolean {
  return candidate.pinned === true || /一定记住|务必记住|长期记住|硬约束|必须遵守|不得违反/.test(candidate.content);
}

export type RecallCandidate = { item: MemoryRecord; lexical: number };
export type RankedRecall = { selected: MemoryRecallItem[]; omitted: MemoryRecallItem[] };

function daysBetween(from: number, to: number): number {
  return Math.max(0, (to - from) / 86_400_000);
}

function memoryNodeType(topic: string, content: string): MemoryNodeType {
  if (/约束|必须|禁止|不得|不能|仅可/.test(`${topic} ${content}`)) return "constraint";
  if (/决策|决定|采用|选择|方案/.test(`${topic} ${content}`)) return "decision";
  if (/需求|验收|目标|要求/.test(`${topic} ${content}`)) return "requirement";
  if (/错误|失败|异常|报错/.test(`${topic} ${content}`)) return "error";
  if (/任务|待办|续跑/.test(`${topic} ${content}`)) return "task";
  if (/(?:[\w\u4e00-\u9fa5.-]+\/)+[\w\u4e00-\u9fa5.-]+\.[a-z0-9]{1,6}\b/i.test(content)) return "artifact";
  return "decision";
}

function nodeId(workspace: string, type: MemoryNodeType, name: string): string {
  return "node:" + createHash("sha256").update(`${workspace}\0${type}\0${normalize(name)}`).digest("hex").slice(0, 24);
}

function primaryMemoryNode(record: MemoryRecord, now: number): MemoryNode {
  const type = memoryNodeType(record.topic, record.content);
  return {
    id: nodeId(record.workspace || "", type, record.topic),
    workspace: record.workspace || "",
    type,
    name: record.topic,
    canonicalName: normalize(record.topic),
    importance: Number(record.importance) || 4,
    lastSeenAt: now
  };
}

const FILE_IN_TEXT = /(?:[\w\u4e00-\u9fa5.-]+\/)+[\w\u4e00-\u9fa5.-]+\.[a-z0-9]{1,6}\b|\b[\w-]+\.(?:md|txt|json|log|ts|tsx|js|mjs|py|html|csv|xlsx|pdf|png)\b/gi;

/** 从一条记忆生成开发工作台语义图谱：记忆节点、工作区、来源运行与引用文件。 */
export function graphForMemory(record: MemoryRecord, now = Date.now()): { nodes: MemoryNode[]; edges: MemoryEdge[] } {
  const workspace = record.workspace || "";
  if (!workspace) return { nodes: [], edges: [] };
  const nodes = new Map<string, MemoryNode>();
  const edges: MemoryEdge[] = [];
  const addNode = (node: MemoryNode) => nodes.set(node.id, node);
  const addEdge = (sourceNode: string, relation: MemoryEdge["relation"], targetNode: string, confidence = 1) => {
    const id = "edge:" + createHash("sha256").update(`${record.id}\0${sourceNode}\0${relation}\0${targetNode}`).digest("hex").slice(0, 24);
    edges.push({ id, workspace, sourceNode, relation, targetNode, confidence, validFrom: Number(record.validFrom) || now, sourceMemoryId: record.id });
  };
  const primary = primaryMemoryNode(record, now);
  addNode(primary);
  const workspaceNode: MemoryNode = {
    id: nodeId(workspace, "workspace", workspace), workspace, type: "workspace", name: workspace,
    canonicalName: normalize(workspace), importance: 10, lastSeenAt: now
  };
  addNode(workspaceNode);
  addEdge(primary.id, "applies_to", workspaceNode.id);
  if (record.sourceRunId || record.runId) {
    const runId = String(record.sourceRunId || record.runId);
    const runNode: MemoryNode = {
      id: nodeId(workspace, "session", runId), workspace, type: "session", name: runId,
      canonicalName: normalize(runId), importance: 5, lastSeenAt: now
    };
    addNode(runNode);
    addEdge(primary.id, "derived_from", runNode.id);
  }
  for (const match of record.content.matchAll(FILE_IN_TEXT)) {
    const name = match[0];
    const type: MemoryNodeType = /\.[a-z0-9]{1,6}$/i.test(name) ? "file" : "artifact";
    const fileNode: MemoryNode = {
      id: nodeId(workspace, type, name), workspace, type, name, canonicalName: normalize(name),
      importance: 6, lastSeenAt: now
    };
    addNode(fileNode);
    addEdge(primary.id, "references", fileNode.id, Number(record.confidence) || 0.6);
  }
  return { nodes: [...nodes.values()], edges };
}

function graphAdjacency(edges: MemoryEdge[]) {
  const graph = new Map<string, { node: string; edge: MemoryEdge }[]>();
  for (const edge of edges) {
    if (edge.validTo && edge.validTo < Date.now()) continue;
    for (const [from, to] of [[edge.sourceNode, edge.targetNode], [edge.targetNode, edge.sourceNode]]) {
      const list = graph.get(from) || [];
      list.push({ node: to, edge });
      graph.set(from, list);
    }
  }
  return graph;
}

/**
 * 从查询命中的图谱节点出发做 1–2 跳扩展，返回可召回的 memory id 与路径。
 * 图只作为候选扩展和解释，不代替 FTS。
 */
export function graphRecallPaths(query: string, nodes: MemoryNode[], edges: MemoryEdge[], workspace: string): Map<string, string[]> {
  const queryTerms = new Set(termsOf(query));
  if (!queryTerms.size) return new Map();
  const scopedEdges = edges.filter(edge => edge.workspace === workspace && (!edge.validTo || edge.validTo >= Date.now()));
  const graph = graphAdjacency(scopedEdges);
  const seeds = nodes.filter(node => node.workspace === workspace && termsOf(`${node.name} ${node.canonicalName}`).some(term => queryTerms.has(term)));
  const namesById = new Map(nodes.map(node => [node.id, node.name]));
  const paths = new Map<string, string[]>();
  for (const seed of seeds.slice(0, 20)) {
    const queue = [{ id: seed.id, names: [seed.name], depth: 0 }];
    const seen = new Set<string>();
    while (queue.length) {
      const current = queue.shift()!;
      if (seen.has(current.id) || current.depth > 2) continue;
      seen.add(current.id);
      for (const next of graph.get(current.id) || []) {
        const names = [...current.names, next.edge.relation, namesById.get(next.node) || next.node];
        if (next.edge.sourceMemoryId) {
          const list = paths.get(next.edge.sourceMemoryId) || [];
          if (list.length < 3) list.push(names.join(" → "));
          paths.set(next.edge.sourceMemoryId, list);
        }
        queue.push({ id: next.node, names, depth: current.depth + 1 });
      }
    }
  }
  return paths;
}

function componentLabel(components: MemoryScoreComponents): string[] {
  const reasons: string[] = [];
  if (components.semantic > 0.08) reasons.push(`语义相近 ${(components.semantic * 100).toFixed(0)}%`);
  if (components.lexical > 0) reasons.push(`FTS 命中 ${(components.lexical * 100).toFixed(0)}%`);
  if (components.graph > 0) reasons.push(`图谱命中 ${(components.graph * 100).toFixed(0)}%`);
  if (components.importance >= 0.7) reasons.push("高重要性");
  if (components.frequency > 0.1) reasons.push("曾多次使用");
  return reasons;
}

/**
 * 工程任务记忆混合排序：语义 + FTS + 图谱 + 重要性 + 置信度 + 新鲜度 + 频次。
 * 新鲜度权重刻意较低；旧架构决策和用户硬约束通常比昨天的工具日志更重要。
 */
export function rankMemories(query: string, candidates: RecallCandidate[], graphPaths: Map<string, string[]>, limit = 6, now = Date.now(), lambda = 0.74): RankedRecall {
  const queryVector = hashEmbedding(query);
  const scored = candidates.map(candidate => {
    const item = candidate.item;
    const itemVector = hashEmbedding(`${item.topic} ${item.content}`);
    const semantic = Math.max(0, cosine(queryVector, itemVector));
    const graphScore = Math.min(1, (graphPaths.get(item.id)?.length || 0) / 2);
    const components: MemoryScoreComponents = {
      semantic,
      lexical: Math.max(0, Math.min(1, candidate.lexical)),
      graph: graphScore,
      importance: Math.max(0, Math.min(1, Number(item.importance ?? 4) / 10)),
      confidence: Math.max(0, Math.min(1, Number(item.confidence) || 0)),
      freshness: 1 / (1 + daysBetween(Number(item.updatedAt || item.createdAt || now), now) / 180),
      frequency: Math.min(1, Math.log1p(Number(item.accessCount ?? item.useCount) || 0) / Math.log(13))
    };
    let score =
      0.38 * components.semantic +
      0.17 * components.lexical +
      0.15 * components.graph +
      0.12 * components.importance +
      0.08 * components.confidence +
      0.06 * components.freshness +
      0.04 * components.frequency;
    if (item.pinned) score += 0.08;
    if (item.status === "suppressed") score *= 0.35;
    const reasons = componentLabel(components);
    if (item.pinned) reasons.push("固定记忆");
    if (item.status === "suppressed") reasons.push("已软遗忘，仅保留低概率召回");
    const paths = graphPaths.get(item.id) || [];
    if (paths.length) reasons.push("图谱路径可解释");
    return {
      item,
      memory: {
        memoryId: item.id,
        score: Number(Math.min(1, score).toFixed(4)),
        components,
        reasons,
        graphPaths: paths,
        ...(item.status === "suppressed" ? { redactedBy: "suppressed" as const } : {})
      },
      vector: itemVector
    };
  }).sort((a, b) => b.memory.score - a.memory.score);

  const selected: MemoryRecallItem[] = [];
  const remaining = [...scored];
  while (remaining.length && selected.length < limit) {
    let bestIndex = 0;
    let bestScore = -Infinity;
    for (let index = 0; index < remaining.length; index++) {
      const candidate = remaining[index];
      const redundancy = selected.length
        ? Math.max(...selected.map(chosen => {
          const source = scored.find(item => item.memory.memoryId === chosen.memoryId);
          return source ? cosine(candidate.vector, source.vector) : 0;
        }))
        : 0;
      const mmr = lambda * candidate.memory.score - (1 - lambda) * redundancy;
      if (mmr > bestScore) { bestScore = mmr; bestIndex = index; }
    }
    const [chosen] = remaining.splice(bestIndex, 1);
    selected.push(chosen.memory);
  }
  return { selected, omitted: remaining.slice(0, 12).map(item => item.memory) };
}

export type Verdict = { kind: "new" | "duplicate" | "supersede" | "skip"; reason?: string; content?: string };

/**
 * 记忆归属的工作区，以及「没有归属的旧记录算谁的」。
 *
 * fallback 不是可有可无的：工作区是后加的能力，在那之前手动写的与提炼出来的记忆都没有归属字段，
 * 而它们都属于**当时唯一那个工作区**。把「没有归属」当成「谁的都不是」，去重与取代会当场失效——
 * 实测就是这么挂的：界面手动写一条「项目约定」，提炼再写一条同样的内容，本该判成重复，结果两条都进了库。
 */
export type MemoryScope = { workspace: string; fallback: string };
/**
 * 单条候选的落库判定。顺序即优先级：先拒敏感，再清洗，再排除反馈环与知识库重复，最后判重与冲突。
 * 敏感检测跑在原文上——代码块里的密钥同样要拒。任一条不通过都只是不写这一条，不抛错。
 */
export function decide(store: Store, candidate: Candidate, injected: string[], scope: MemoryScope | null = null): Verdict {
  const reason = sensitive(candidate.content);
  if (reason) return { kind: "skip", reason: `疑似敏感信息（${reason}），已拒绝写入` };
  const content = clean(candidate.content);
  if (!content) return { kind: "skip", reason: "内容为空、过短、超长或仅含代码块与链接" };
  const target = normalize(content);
  // 反馈环：本轮已经注入过的记忆不再回写（MEM-013）。
  if (injected.some(item => normalize(item).includes(target))) return { kind: "skip", reason: "内容来自本轮已注入的记忆，跳过以避免反馈环" };
  // 知识库已覆盖的事实不重复写入（MEM-017）。
  const hit = store.search(content, 1)[0];
  if (hit && normalize(String(hit.text)).includes(target)) return { kind: "skip", reason: "知识库已收录同一事实，不重复写入" };
  // 只在**同一个工作区**的条目里判重与判冲突：两个项目各自的事实不该互相判成重复。
  // 不传 scope 就退回全表，行为与加工作区之前一致。
  const inScope = (item: MemoryRecord) => !scope || (item.workspace || scope.fallback) === scope.workspace;
  const existing = store.list<MemoryRecord>("memory").filter(item => item.status !== "superseded" && inScope(item));
  if (existing.some(item => normalize(String(item.content)) === target)) return { kind: "duplicate", reason: "已存在同义条目，未重复写入" };
  const conflict = existing.find(item => item.topic === candidate.topic && item.layer === candidate.layer);
  if (conflict) return { kind: "supersede", reason: "同一主题与层级已有条目，旧版本转为历史版本", content };
  return { kind: "new", content };
}

/**
 * 容量与时效淘汰（MEM-019）：先清过期，再按使用频率与新旧程度淘汰超额部分。
 * 返回应删除的 id 与原因，删除动作由调用方在同一事务内完成。
 */
export function evict(records: MemoryRecord[], max: number, ttlDays: number, now = Date.now()): { id: string; reason: string; action: "delete" | "suppress" }[] {
  const doomed: { id: string; reason: string; action: "delete" | "suppress" }[] = [];
  const alive = records.filter(item => {
    if (!item.pinned && item.status !== "deleted" && item.status !== "superseded" && now - Number(item.createdAt) > ttlDays * 86_400_000) {
      doomed.push({ id: item.id, reason: `超过 ${ttlDays} 天保留期`, action: "delete" });
      return false;
    }
    return true;
  });
  if (alive.length > max) {
    // 超额不是数据死刑：固定记忆不动，其余先软遗忘；只有 TTL 到期或用户明确删除才物理清理。
    const ranked = alive
      .filter(item => !item.pinned && item.status !== "suppressed" && item.status !== "deleted" && item.status !== "superseded")
      .sort((a, b) => (Number(a.useCount) || 0) - (Number(b.useCount) || 0) || Number(a.updatedAt) - Number(b.updatedAt));
    for (const item of ranked.slice(0, Math.max(0, alive.length - max))) {
      doomed.push({ id: item.id, reason: `超出总量上限 ${max} 条，按使用频率与新旧程度软遗忘`, action: "suppress" });
    }
  }
  return doomed;
}

export const EXTRACTION_PROMPT = `你是记忆提炼器。从给定的若干轮对话中提炼值得跨会话长期保留的记忆。

只写：稳定的偏好与习惯、已确认的结论、决策及其理由、项目背景与约束、反复出现的做法、踩过的坑。
不写：一次性状态、临时变量、闲聊与寒暄、任务过程的中间步骤、助手自己的解释性内容、通用常识。

安全要求：不写任何凭据、密钥、口令、身份证、银行卡、手机号、邮箱。遇到这类内容整条丢弃，不要脱敏后保留。

layer 取值：
- L1 原子记忆：单条事实、偏好、约束、决策。
- L2 场景记忆：一类做法的归纳，仅当对话中确实多次出现同类信息时使用。
- L3 核心记忆：跨场景的稳定画像或团队规范，仅当用户明确表达长期要求时使用。

每条 content 不超过 60 字，必须自包含：脱离本轮对话也能读懂，不出现「上面提到的」「这个文件」这类指代。
confidence 为 0 到 1 的小数，表示你对这条长期有效的把握。
importance 为 0 到 10：项目硬约束、验收标准和架构决策应高于普通偏好。
pinned 为布尔值：只有用户明确要求长期记住、或属于不可违反的项目约束时才为 true。

只输出 JSON 数组，不要任何解释文字：
[{"topic":"简短主题","layer":"L1","content":"...","confidence":0.8,"importance":6,"pinned":false}]

没有值得保留的内容就输出 []。`;
