import type { Workflow, WorkflowNode } from "./types.ts";

/**
 * 工作流版本差异（BLD-018：每次保存生成版本，可对比差异并一键回滚）。
 * 只比较人能读懂的结构化字段，不输出 JSON 补丁——版本面板是给配置者看的，不是给机器消费的。
 */
export type WorkflowChange = { kind: "renamed" | "added" | "removed" | "changed" | "reordered"; label: string; detail: string };

const FIELDS: [keyof WorkflowNode, string][] = [["type", "类型"], ["label", "名称"], ["prompt", "节点指令"], ["agentId", "绑定智能体"]];

export function diffWorkflow(from: Workflow, to: Workflow): WorkflowChange[] {
  const changes: WorkflowChange[] = [];
  if (from.name !== to.name) changes.push({ kind: "renamed", label: to.name, detail: `工作流名称：${from.name} → ${to.name}` });
  const before = new Map(from.nodes.map(node => [node.id, node]));
  const after = new Map(to.nodes.map(node => [node.id, node]));
  for (const node of to.nodes) {
    const old = before.get(node.id);
    if (!old) { changes.push({ kind: "added", label: node.label, detail: `新增 ${node.type} 节点「${node.label}」` }); continue; }
    for (const [field, name] of FIELDS) {
      const left = String(old[field] ?? "");
      const right = String(node[field] ?? "");
      if (left !== right) changes.push({ kind: "changed", label: node.label, detail: `「${node.label}」的${name}：${left || "（空）"} → ${right || "（空）"}` });
    }
  }
  for (const node of from.nodes) if (!after.has(node.id)) changes.push({ kind: "removed", label: node.label, detail: `删除 ${node.type} 节点「${node.label}」` });
  // 顺序变化单独报告：节点集合相同时，换序不应被读成内容修改。
  const kept = (nodes: WorkflowNode[]) => nodes.filter(node => before.has(node.id) && after.has(node.id));
  const label = (nodes: WorkflowNode[]) => nodes.map(node => node.label).join(" → ");
  const leftOrder = kept(from.nodes);
  const rightOrder = kept(to.nodes);
  if (label(leftOrder) !== label(rightOrder)) changes.push({ kind: "reordered", label: "节点顺序", detail: `节点顺序：${label(leftOrder)} 变为 ${label(rightOrder)}` });
  return changes;
}
