import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, appendFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MemoryEdge, MemoryNode, MemoryRecord } from "./types.ts";

/**
 * 项目记忆：工作区里的 `.NexcoreWork/` 目录。
 *
 * 为什么是工作区里的一个目录，而不是数据库里的一张表：记忆属于**这个项目**，不属于这个应用。
 * 用户换个文件夹继续干活时，记忆应当跟着文件夹走；把项目记忆塞进 `%APPDATA%` 的库里，
 * 换个工作目录就失忆了。这也是别的智能体工具的做法（把约定写进仓库里，能进版本控制、能跟着项目走）。
 *
 * 目录结构：
 * ```
 * <工作区>/.NexcoreWork/
 *   memory.md              项目记忆（注入给模型的那一份，由压缩生成与更新）
 *   facts.json             结构化事实、版本化断言与图谱（跟随工作区移动的单一真源）
 *   journal/2026-09-15.md  每轮对话的流水：**先写请求，再执行**，结束时补结果
 *   state.json             元数据：上次压缩到哪、累计轮次、重建索引时间
 * ```
 *
 * 三条边界，都写在这里而不是散在调用点：
 * 1. **写不进去不能让对话失败**：工作区可能是只读的（比如别人的仓库），
 *    这时项目记忆降级为「不写」，并在轨迹里留一条事件，绝不因此让这一轮跑不下去。
 * 2. **只动 `.NexcoreWork/` 自己那一个目录**，不往用户的工作区里洒别的东西。
 * 3. **不读工作区里的其他文件**：注入给模型的项目记忆只有 `.NexcoreWork/memory.md` 与最近的流水，
 *    想看别的文件得走 `builtin_read_file`（那条路有路径校验与审批）。
 */
export const PROJECT_DIR = ".NexcoreWork";

export type ProjectState = {
  /** 已经压缩进 memory.md 的流水条目数（按轮次计），下次压缩从这里往后取。 */
  compressedTurns: number;
  /** 累计轮次。 */
  turns: number;
  /** 上次压缩时间。 */
  compressedAt: number;
  updatedAt: number;
  memoryIndexedAt?: number;
  graphIndexedAt?: number;
};

const EMPTY_STATE: ProjectState = { compressedTurns: 0, turns: 0, compressedAt: 0, updatedAt: 0 };

export type ProjectFacts = {
  version: 1;
  updatedAt: number;
  workspace?: string;
  memories: MemoryRecord[];
  nodes: MemoryNode[];
  edges: MemoryEdge[];
};

export function projectDirOf(workspace: string): string { return join(workspace, PROJECT_DIR); }

function journalPathOf(workspace: string, date: string): string { return join(projectDirOf(workspace), "journal", `${date}.md`); }

/** 本地日期（YYYY-MM-DD）。用本机时区而不是 UTC：用户说「今天」指的是他自己的今天。 */
export function dayStamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * 把一条流水追加进项目记忆。**任何失败都只返回 false**，不抛：
 * 工作区可写与否是用户环境的事，不该让对话本身失败。
 */
export function appendJournal(workspace: string, text: string, now = new Date()): boolean {
  try {
    const dir = join(projectDirOf(workspace), "journal");
    mkdirSync(dir, { recursive: true });
    appendFileSync(journalPathOf(workspace, dayStamp(now)), text.endsWith("\n") ? text : text + "\n", "utf8");
    return true;
  } catch { return false; }
}

export function readState(workspace: string): ProjectState {
  try {
    const raw = readFileSync(join(projectDirOf(workspace), "state.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<ProjectState>;
    return {
      compressedTurns: Number(parsed.compressedTurns) || 0,
      turns: Number(parsed.turns) || 0,
      compressedAt: Number(parsed.compressedAt) || 0,
      updatedAt: Number(parsed.updatedAt) || 0,
      memoryIndexedAt: Number(parsed.memoryIndexedAt) || 0,
      graphIndexedAt: Number(parsed.graphIndexedAt) || 0
    };
  } catch { return { ...EMPTY_STATE }; }
}

export function writeState(workspace: string, state: ProjectState): boolean {
  try {
    mkdirSync(projectDirOf(workspace), { recursive: true });
    writeFileSync(join(projectDirOf(workspace), "state.json"), JSON.stringify(state, null, 2), "utf8");
    return true;
  } catch { return false; }
}

export function readMemory(workspace: string, limit = 6000): string {
  try {
    const content = readFileSync(join(projectDirOf(workspace), "memory.md"), "utf8");
    return content.length <= limit ? content : content.slice(0, 400) + "\n...较早条目已省略...\n" + content.slice(-(limit - 430));
  }
  catch { return ""; }
}

export function writeMemory(workspace: string, content: string): boolean {
  try {
    mkdirSync(projectDirOf(workspace), { recursive: true });
    writeFileSync(join(projectDirOf(workspace), "memory.md"), content, "utf8");
    return true;
  } catch { return false; }
}

/**
 * facts.json 是项目事实的结构化真源，SQLite 是可重建索引。
 * 不写绝对工作区路径作为依赖：工作区移动后，读取方会把记录重新归属到新目录。
 */
export function readFacts(workspace: string): ProjectFacts | null {
  try {
    const parsed = JSON.parse(readFileSync(join(projectDirOf(workspace), "facts.json"), "utf8")) as Partial<ProjectFacts>;
    if (parsed.version !== 1 || !Array.isArray(parsed.memories) || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) return null;
    return {
      version: 1,
      updatedAt: Number(parsed.updatedAt) || 0,
      workspace: typeof parsed.workspace === "string" ? parsed.workspace : workspace,
      memories: parsed.memories.filter(item => item && typeof item.id === "string" && typeof item.content === "string"),
      nodes: parsed.nodes.filter(item => item && typeof item.id === "string" && typeof item.name === "string"),
      edges: parsed.edges.filter(item => item && typeof item.id === "string" && typeof item.sourceNode === "string" && typeof item.targetNode === "string")
    };
  } catch { return null; }
}

export function writeFacts(workspace: string, facts: Omit<ProjectFacts, "version" | "updatedAt" | "workspace"> & { updatedAt?: number }): boolean {
  try {
    const dir = projectDirOf(workspace);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, "facts.json");
    const temporary = join(dir, "facts.json.tmp");
    const value: ProjectFacts = {
      version: 1,
      updatedAt: facts.updatedAt || Date.now(),
      workspace,
      memories: facts.memories,
      nodes: facts.nodes,
      edges: facts.edges
    };
    writeFileSync(temporary, JSON.stringify(value, null, 2), "utf8");
    renameSync(temporary, target);
    return true;
  } catch { return false; }
}

/**
 * 读最近若干天的流水。压缩要用「还没压过的那些」，注入要用「最近发生了什么」，
 * 两者都从这几个文件里取，所以按文件名倒序取前 N 个即可（文件名就是日期，天然可排序）。
 */
export function readJournal(workspace: string, days = 3): { date: string; text: string }[] {
  try {
    const dir = join(projectDirOf(workspace), "journal");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter(name => /^\d{4}-\d{2}-\d{2}\.md$/.test(name)).sort().reverse().slice(0, days)
      .map(name => ({ date: name.replace(/\.md$/, ""), text: readFileSync(join(dir, name), "utf8") }));
  } catch { return []; }
}

export type WorkspaceCheck = { ok: boolean; reason?: string; absolute?: string; projectDir?: string; writable?: boolean; memoryBytes?: number; journalDays?: number };

/**
 * 校验用户挑的工作目录。四件事都要说清楚是哪一件不成立，否则用户只会看到一句「无效路径」：
 * 不存在、不是目录、指到了盘符根目录、不可写（不可写仍然允许用，只是项目记忆写不进去）。
 */
export function checkWorkspace(input: string): WorkspaceCheck {
  const raw = String(input || "").trim();
  if (!raw) return { ok: false, reason: "请填写工作目录的完整路径" };
  const absolute = resolve(raw);
  if (!existsSync(absolute)) return { ok: false, reason: `这个路径不存在：${absolute}` };
  let stat;
  try { stat = statSync(absolute); } catch { return { ok: false, reason: `读不到这个路径：${absolute}` }; }
  if (!stat.isDirectory()) return { ok: false, reason: `这不是一个文件夹：${absolute}` };
  // 盘符根目录（C:\ 或 /）当工作区太宽了：一次越权写入就能伤到整个盘，而且没人真的把整个盘当项目。
  const parent = resolve(absolute, "..");
  if (parent === absolute) return { ok: false, reason: "不能把整个盘（根目录）当工作区，请选一个具体的项目文件夹" };
  const projectDir = projectDirOf(absolute);
  let writable = true;
  try { accessSync(existsSync(projectDir) ? projectDir : absolute, constants.W_OK); } catch { writable = false; }
  return { ok: true, absolute, projectDir, writable, memoryBytes: readMemory(absolute).length, journalDays: readJournal(absolute, 30).length };
}
