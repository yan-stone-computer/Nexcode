import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, existsSync, readFileSync, readdirSync, writeFileSync, statSync, lstatSync, rmSync, createReadStream, openSync, readSync, closeSync, cpSync, realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { Readable } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import Noise from "noise-handshake";
import NoiseCipher from "noise-handshake/cipher.js";
import webpush from "web-push";
import { resolve, join, extname, relative, isAbsolute, dirname, sep, parse } from "node:path";
import { homedir, networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { Store } from "./store.ts";
import { createSessionWorkspace, FLOW_TOOL_NODES, Runtime, validateWorkflow } from "./runtime.ts";
import { AppError, text, number, CONTROL_MODES, CONTROL_MODE_LABELS, DEFAULT_SETTINGS, SETTING_LABELS, CAPABILITIES, CAPABILITY_LABELS, FREE_AUTO, isAutoRouteEndpoint } from "./types.ts";
import type { Provider, Run, Settings, RunEvent, Workflow, AgentDefinition, MemoryRecord, MemoryLog, MemoryTrash, WorkflowVersion, AsrConfig, ModelCapability, Attachment, FileAttachment, AccessMode } from "./types.ts";
import { endpoint, isLocalBase, secrets, testProvider, upstreamReason } from "./provider.ts";
import { newSalt, openSecret, sealSecret } from "./secrets.ts";
import { envFilePath, keyEnvNameFor, readEnvFile, removeEnvKey, upsertEnvFile } from "./envfile.ts";
import { AGNES_KEY_ENV, SILICONFLOW_KEY_ENV, configuredBuiltinKeys, installBuiltins } from "./builtin.ts";
import { PRESETS, probeLocal } from "./presets.ts";
import { parseModelContext, snapshotModelContext } from "./model-context.ts";
import type { ModelContextHint } from "./model-context.ts";
import { checkWorkspace } from "./project.ts";
import { pickFolder } from "./picker.ts";
import { parseSkillMd, parseSkillPackage, safeResourcePath } from "./skills.ts";
import { closeComputer, computerStatus } from "./computer.ts";
import { planReadiness } from "./computer-plan.ts";

import { livePrice, snapshotPrice } from "./pricing.ts";
import type { PriceHint } from "./pricing.ts";
import { lookupPriceWithModel } from "./price-lookup.ts";
import { parseAttachments, remoteImage, MAX_ATTACHMENTS } from "./attachments.ts";
import { convertWithNexcoreFileRead, FileReadError, fileReadStatus } from "./file-read.ts";
import { decodeText } from "./encoding.ts";
import { normalizeXerjBaseUrl, normalizeXerjIndex, readXerjConfig, searchXerj, testXerj, xerjReady, xerjView } from "./xerj.ts";
import { graphForMemory, importanceFor, sensitive, shouldPin } from "./memory.ts";
import { redactSecrets } from "./redaction.ts";
import { diffWorkflow } from "./versions.ts";
import { normalizePolicy } from "../context/index.ts";
import { SOURCES, TOOLS, computeOf, executeTool, listWorkspace, redact, registry, sourceEnabled, timeoutOf, validateTool, withTimeout } from "./tools.ts";

export const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const packageMetadata = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  version?: string;
  nexcoreMobileVersion?: string;
};
export const APP_VERSION = packageMetadata.version || "2.4.9";
export const MOBILE_APP_VERSION = packageMetadata.nexcoreMobileVersion || APP_VERSION;
type NetworkInterfaces = ReturnType<typeof networkInterfaces>;
/**
 * 手机二维码只能给手机一个能走通的地址。Windows 上 VMware / VirtualBox / Hyper-V
 * 的虚拟网卡也常是 192.168.x.x，而且枚举顺序可能排在 Wi‑Fi 前面；把 VMnet 地址印进二维码，
 * 症状就是“同一局域网，但手机永远打不开”。这里只留私网地址，并优先物理 Wi‑Fi / 以太网。
 */
export function selectLanAddresses(interfaces: NetworkInterfaces) {
  const virtual = /vmware|virtualbox|vbox|vethernet|hyper-v|docker|wsl|loopback|bluetooth|蓝牙/i;
  const privateIPv4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
  return [...new Map(Object.entries(interfaces)
    .filter(([name]) => !virtual.test(name))
    .flatMap(([name, items]) => (items || [])
      .filter(item => item.family === "IPv4" && !item.internal && privateIPv4.test(item.address))
      .map(item => [item.address, { address: item.address, name }] as const))).values()]
    .sort((a, b) => {
      const score = (item: typeof a) => /wlan|wi-?fi|wireless|无线/i.test(item.name) ? 30
        : /ethernet|以太网/i.test(item.name) ? 20
          : /tailscale|zerotier/i.test(item.name) ? 10 : 0;
      return score(b) - score(a) || a.address.localeCompare(b.address);
    })
    .map(item => item.address);
}
/**
 * 短配对码也是密钥：手机端只输入 6 位码时，双方用它派生 Noise PSK（XXpsk0）。
 * 二维码流程仍用一次性随机 PSK；这里只是给「只输几位数字/字母」留同一条加密通道，
 * 所以手机端不需要拿到完整配对载荷，也仍然走端到端加密。
 * 安全性依赖：一次性、5 分钟过期、每个 IP 每分钟最多 6 次尝试。
 */
export function pairingPskFromCode(code: string): Buffer {
  return createHash("sha256").update(`nexcore-pair:${String(code).trim()}`).digest();
}
/**
 * 内置技能目录：**从文件读**，不再硬编码在代码里。
 *
 * 放在 `packages/catalog/skills/*.md`（electron-builder 的 files 里已经包含 `packages/**`，
 * 所以打包后自动带上），格式与用户上传的技能包**完全一样**——同一套 `parseSkillMd`。
 * 这样做有三个好处：新增技能是加一个文件而不是改代码；内置与上传两条路的解析不会分叉；
 * 每个技能能写完整的方法论正文，而不必挤在一行字符串里。
 *
 * 启动时读一次、加载失败只记账不拦启动：**内置目录坏了不该让整个应用起不来**。
 */
export type CatalogSkill = {
  id: string; name: string; description: string; category: string; version: string;
  permissions: string[]; tools: string[]; whenToUse: string; author: string; body: string;
  resourceRoot?: string; resourceCount?: number;
};
function loadCatalog(): CatalogSkill[] {
  const dir = join(ROOT, "packages", "catalog", "skills");
  if (!existsSync(dir)) return [];
  const items: CatalogSkill[] = [];
  let failed = 0;
  for (const file of readdirSync(dir).filter(name => name.endsWith(".md")).sort()) {
    try {
      const { meta, body } = parseSkillMd(readFileSync(join(dir, file), "utf8"));
      const resourceRoot = join(ROOT, "packages", "catalog", "skill-packages", file.replace(/\.md$/, ""));
      // 不为一个展示数字递归扫描上万个文件：目录存在即代表资源随包附带。
      const resources = existsSync(resourceRoot) ? 1 : 0;
      items.push({
        id: `builtin.${file.replace(/\.md$/, "")}`,
        name: meta.name, description: meta.description, category: meta.category || "未分类",
        version: meta.version || "1.0.0", permissions: meta.permissions, tools: meta.tools,
        whenToUse: meta.whenToUse, author: meta.author, body,
        ...(resources ? { resourceRoot, resourceCount: resources } : {})
      });
    } catch (error) { failed++; console.error(`内置技能 ${file} 解析失败：`, error instanceof Error ? error.message : error); }
  }
  if (failed) console.error(`内置技能目录有 ${failed} 个文件没读进来（共 ${failed + items.length} 个）`);
  return items;
}
const CATALOG: CatalogSkill[] = loadCatalog();
function equal(a: unknown, b: string) { return typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b)); }
/**
 * 读请求体。limit 默认 2 MB —— 常规 JSON 请求不该超过这个量级。
 * 唯一放宽的是 /api/chat：带图片的那一轮，base64 本身就比图大三分之一，
 * 客户端虽然已经把长边压到 1600px，留 20 MB 是为了四张压过的大图也能进来。
 */
async function body(req: IncomingMessage, limit = 2_000_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []; let length = 0;
  for await (const chunk of req) { length += chunk.length; if (length > limit) throw new AppError("BODY_LIMIT", `请求超过 ${Math.round(limit / 1024 / 1024)} MB`, 413); chunks.push(chunk); }
  /**
   * 没有请求体就按空对象处理。GET 与 DELETE 本来就不需要载荷，
   * 而这里以前先要 `Content-Type: application/json`、再要一个 JSON 对象，
   * 于是 `DELETE /api/sessions/<id>` 不带 body 会直接 400「请求必须是 JSON 对象」——
   * 界面永远带空对象所以看不出来，命令行与脚本一调就撞上。
   */
  if (!length) return {};
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) throw new AppError("CONTENT_TYPE", "请求须使用 application/json", 415);
  try { const result = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error(); return result; }
  catch { throw new AppError("INVALID_JSON", "请求必须是 JSON 对象"); }
}
function publicRun(run: Run) {
  const { checkpoint, pending, agent, provider, settings, injection, recallTrace, ...safe } = run;
  return safe;
}
/**
 * 对外展示一个端点。第二个参数是**这把 Key 从哪来**，不只是一个布尔值：
 * - `user`：你自己的密钥文件（`.env`）里有它，或者你刚在界面上填的（内存里）；
 * - `env`：启动进程时由外部环境变量提供的；
 * - `""`：没配置。
 *
 * 以前这里是 `ownKey ? "user" : ...`，列表接口永远传 false，于是**填了 Key 的端点也显示「未设置」**——
 * 页面上一句话对不上，用户就会以为没保存成功。现在来源由调用方按真实情况算好再传进来。
 */
function providerView(provider: Provider, source: "user" | "env" | "builtin" | "" = "") {
  // 旧记录没有能力标签，而它们一直在当对话模型用，所以缺省是 chat 而不是空——
  // 缺省成空会让这些模型在所有下拉里凭空消失。
  return {
    ...provider,
    capabilities: provider.capabilities?.length ? provider.capabilities : ["chat"],
    hasKey: Boolean(source),
    keySource: source
  };
}
/**
 * 未预期的本地异常也要给用户一条能行动的路。
 *
 * 「请求失败，请检查服务配置与本地日志」既说不清是权限、占用、磁盘满还是数据库损坏，
 * 在另一台电脑上也无法远程判断。这里只映射稳定的系统错误类别，不把任意异常正文回显。
 */
export function describeRequestError(error: unknown) {
  if (error instanceof AppError) return { status: error.status, code: error.code, message: error.message };
  const detail = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown; name?: unknown } | null;
  const code = String(detail?.code || detail?.cause?.code || "");
  const raw = String(detail?.message || "");
  const sqlite = ["ERR_SQLITE_ERROR", "SQLITE_BUSY", "SQLITE_CANTOPEN", "SQLITE_READONLY", "SQLITE_CORRUPT", "SQLITE_NOTADB"].includes(code)
    || /SQLITE_|database is locked|unable to open database|attempt to write a readonly database|file is not a database/i.test(raw);
  if (code === "ENOENT") return { status: 404, code, message: "文件或目录不存在" };
  if (code === "EPERM" || code === "EACCES") {
    return { status: 500, code: "LOCAL_DATA_NOT_WRITABLE", message: `本地数据目录不可写（${code}）。请确认 %APPDATA%\\nexcorework 未被 OneDrive、杀毒软件或权限策略锁定，然后重启 NexCode。` };
  }
  if (code === "EBUSY") return { status: 503, code: "LOCAL_FILE_BUSY", message: "本地数据库或文件正被另一个进程占用，请关闭旧版 NexcoreWork 或 NexCode 后重试。" };
  if (code === "ENOSPC") return { status: 507, code: "LOCAL_DISK_FULL", message: "磁盘空间不足，清理空间后重试。" };
  if (sqlite && (/locked|busy/i.test(raw) || code === "SQLITE_BUSY")) {
    return { status: 503, code: "DATABASE_BUSY", message: "本地数据库正被旧版进程或另一个窗口占用，请关闭旧版 NexcoreWork 或 NexCode 后重试。" };
  }
  if (sqlite && (/readonly/i.test(raw) || code === "SQLITE_READONLY")) {
    return { status: 500, code: "DATABASE_READONLY", message: "本地数据库是只读的，请检查 %APPDATA%\\nexcorework 的文件权限后重启。" };
  }
  if (sqlite && (/cannot open|CANTOPEN/i.test(raw) || code === "SQLITE_CANTOPEN")) {
    return { status: 500, code: "DATABASE_UNAVAILABLE", message: "本地数据库无法打开，请检查 %APPDATA%\\nexcorework 的权限与磁盘状态。" };
  }
  if (sqlite) return { status: 500, code: "DATABASE_ERROR", message: "本地数据库异常。请保留 server.log，并先备份 %APPDATA%\\nexcorework 后重试。" };
  if ((String(detail?.name || "") === "TypeError" && /fetch failed/i.test(raw)) || /UND_ERR_|ENOTFOUND|ECONNREFUSED|ECONNRESET|CERT_|EAI_AGAIN/i.test(code)) {
    return { status: 502, code: "UPSTREAM_UNREACHABLE", message: `无法连接外部服务${code ? `（${code}）` : ""}。请检查网络、代理、DNS、系统时间与目标地址，然后重试。` };
  }
  return { status: 500, code: "INTERNAL_ERROR", message: `请求执行失败（${code || String(detail?.name || "INTERNAL_ERROR")}）。详情已写入 %APPDATA%\\nexcorework\\server.log。` };
}
/** 能力标签缺省按 chat：不传就是老数据的语义。传了就按字面校验，传空数组直接报错。 */
function capabilitiesOf(input: Record<string, unknown>): ModelCapability[] {
  if (input.capabilities === undefined) return ["chat"];
  // 标签文案从 CAPABILITY_LABELS 生成：写死在两处报错信息里，加第四项时必然漏一处。
  const names = CAPABILITIES.map(item => CAPABILITY_LABELS[item]).join(" / ");
  if (!Array.isArray(input.capabilities) || input.capabilities.length > CAPABILITIES.length) throw new AppError("INVALID_INPUT", `能力标签须为 ${names} 的组合`);
  if (input.capabilities.some(item => !CAPABILITIES.includes(item as ModelCapability))) throw new AppError("INVALID_INPUT", `能力标签只支持 ${names}`);
  const list = [...new Set(input.capabilities as ModelCapability[])];
  if (!list.length) throw new AppError("INVALID_INPUT", "至少声明一项能力：都不声明的模型在对话与语音里都选不到");
  return list;
}
function asrView(config: AsrConfig | undefined) {
  if (!config) return { configured: false, name: "", baseUrl: "", model: "", keyEnv: "", enabled: false, hasKey: false };
  return { configured: true, ...config, hasKey: secrets.has("asr") || Boolean(config.keyEnv && process.env[config.keyEnv]) };
}
/**
 * 删掉一个会话：连同它的消息、运行、事件、工具回执与审批记录一起清。
 *
 * 为什么要有：会话以前只能建不能删，本地优先的产品里「不想要的对话」就只能留着或手工删库。
 * 边界：只动本机数据库。工作区里的产物文件与 `.NexcoreWork/` 流水是用户自己的文件，一个字节都不碰——
 * 那些东西在磁盘上，用户自己看得见、也自己管。
 */
/** 没跑完的状态。这四种都会让「先终止再删除」这条规矩生效，界面上要能一眼认出它们。 */
const UNFINISHED_RUN_STATES = ["queued", "running", "waiting_approval", "interrupted"];
function deleteSession(store: Store, id: string) {
  const runs = store.list<Run>("runs").filter(run => run.sessionId === id);
  const runIds = new Set(runs.map(run => run.id));
  const messages = store.list<{ id: string; sessionId?: string }>("messages").filter(item => item.sessionId === id);
  const related = (collection: string) => store.list<{ id: string; runId?: string }>(collection).filter(item => item.runId && runIds.has(item.runId));
  const receipts = related("receipts"), approvals = related("approvals"), steering = related("steering");
  store.transaction(() => {
    for (const item of receipts) store.remove("receipts", item.id);
    for (const item of approvals) store.remove("approvals", item.id);
    for (const item of steering) store.remove("steering", item.id);
    for (const item of messages) store.remove("messages", item.id);
    for (const run of runs) {
      for (const fileId of run.files || []) store.remove("files", fileId);
      store.db.prepare("DELETE FROM events WHERE run_id=?").run(run.id); store.remove("runs", run.id);
    }
    store.remove("sessions", id);
  });
  return { runs: runs.length, messages: messages.length, receipts: receipts.length, approvals: approvals.length, steering: steering.length };
}
/**
 * 删除会话时**可选**删除它的工作区。这必须是显式动作，而且服务端要再拦一次：
 * - 共享工作区（还有别的会话在用）绝不删；
 * - 应用数据目录、程序目录、用户主目录以及它们的**上级目录**绝不删；
 * - 符号链接不删（避免顺着链接删到别处）；
 * - 盘符根不删。
 * 失败只回原因，会话记录照常删除——不能因为工作区删不掉就把对话也留下。
 */
type WorkspaceEntry = {
  path: string;
  name: string;
  kind: "active" | "orphan";
  exists: boolean;
  sessions: { id: string; title: string }[];
  canInitialize: boolean;
  canDelete: boolean;
  locked: boolean;
};

function workspacePathGuard(raw: string, dataDir: string) {
  const target = resolve(raw);
  const roots = [resolve(dataDir), resolve(ROOT), resolve(homedir())];
  const inside = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  if (!raw.trim()) return { ok: false as const, path: target, reason: "没有记录工作区" };
  if (target === resolve(target, "..") || /^[A-Za-z]:[\\/]?$/.test(target)) return { ok: false as const, path: target, reason: "拒绝操作盘符根目录" };
  if (roots.some(root => target === root || inside(target, root))) {
    return { ok: false as const, path: target, reason: "这是应用数据目录、程序目录或用户主目录（或其上级），不能操作" };
  }
  try {
    if (!existsSync(target)) return { ok: false as const, path: target, reason: "工作区目录已经不存在" };
    const stat = statSync(target);
    if (!stat.isDirectory()) return { ok: false as const, path: target, reason: "工作区路径不是目录" };
    if (lstatSync(target).isSymbolicLink()) return { ok: false as const, path: target, reason: "工作区是符号链接，已拒绝操作以避免误删链接目标" };
  } catch (error) {
    return { ok: false as const, path: target, reason: `无法检查工作区：${error instanceof Error ? error.message : "未知错误"}` };
  }
  return { ok: true as const, path: target, reason: "" };
}

export function workspaceInventory(store: Store, defaultWorkspace: string): WorkspaceEntry[] {
  const root = resolve(defaultWorkspace);
  const grouped = new Map<string, { id: string; title: string }[]>();
  for (const session of store.list<Record<string, unknown>>("sessions")) {
    const target = resolve(String(session.workspace || defaultWorkspace || ""));
    const list = grouped.get(target) || [];
    list.push({ id: String(session.id), title: String(session.title || "未命名对话") });
    grouped.set(target, list);
  }
  // 已删除对话留下的目录不会再有 session 记录，只认带项目标记的根目录直接子目录，避免把普通文件夹误判成工作区。
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const target = join(root, entry.name);
      if (!existsSync(join(target, ".NexcoreWork")) || grouped.has(target)) continue;
      grouped.set(target, []);
    }
  }
  const unfinished = new Set(store.list<Run>("runs").filter(run => UNFINISHED_RUN_STATES.includes(run.status)).map(run => run.sessionId));
  return [...grouped.entries()].map(([target, sessions]) => {
    const guarded = workspacePathGuard(target, store.dataDir);
    const locked = sessions.some(session => unfinished.has(session.id));
    return {
      path: target,
      name: target.split(/[\\/]/).filter(Boolean).at(-1) || target,
      kind: sessions.length ? "active" as const : "orphan" as const,
      exists: guarded.ok,
      sessions,
      canInitialize: guarded.ok && target !== root && !locked,
      canDelete: guarded.ok && target !== root && sessions.length === 0 && !locked,
      locked
    };
  }).sort((left, right) => left.kind.localeCompare(right.kind) || left.path.localeCompare(right.path));
}

export function cleanWorkspace(store: Store, defaultWorkspace: string, dataDir: string, rawPath: string, mode: "initialize" | "delete") {
  const target = workspaceInventory(store, defaultWorkspace).find(item => item.path === resolve(rawPath));
  if (!target) throw new AppError("UNKNOWN_WORKSPACE", "这不是当前应用管理的项目工作区", 404);
  if (target.locked) throw new AppError("WORKSPACE_BUSY", "这个工作区还有未结束的任务，请先停止或结束任务", 409);
  if (mode === "initialize" ? !target.canInitialize : !target.canDelete) {
    throw new AppError("WORKSPACE_PROTECTED", mode === "delete" ? "有对话仍在使用的项目只能清空，不能删除目录" : "这个目录不能清空", 409);
  }
  const guarded = workspacePathGuard(target.path, dataDir);
  if (!guarded.ok) throw new AppError("WORKSPACE_PROTECTED", guarded.reason, 409);
  try {
    rmSync(guarded.path, { recursive: true, force: true });
    if (mode === "initialize") mkdirSync(guarded.path, { recursive: true });
    store.event("audit", "workspace.cleaned", { path: guarded.path, mode });
    return { path: guarded.path, mode, deleted: mode === "delete" };
  } catch (error) {
    throw new AppError("WORKSPACE_CLEAN_FAILED", `工作区${mode === "delete" ? "删除" : "初始化"}失败：${error instanceof Error ? error.message : "未知错误"}`, 500);
  }
}

function removeSessionWorkspace(store: Store, session: Record<string, unknown>, defaultWorkspace: string, dataDir: string) {
  // 空工作区表示“沿用全局默认目录”，不是“拥有默认目录”。默认目录里混着其他项目，
  // 绝不能因为删一个没建过独立目录的对话就把它递归删掉。
  const raw = String(session.workspace || "").trim();
  if (!raw) return { deleted: false, path: "", reason: "这个对话没有记录工作区" };
  const guarded = workspacePathGuard(raw, dataDir);
  const target = guarded.path;
  if (!guarded.ok) return { deleted: false, path: target, reason: guarded.reason };
  if (target === resolve(defaultWorkspace)) return { deleted: false, path: target, reason: "这是全局工作区根目录，已保留" };
  const shared = store.list<Record<string, unknown>>("sessions")
    .filter(item => String(item.id) !== String(session.id))
    .filter(item => resolve(String(item.workspace || defaultWorkspace || "")) === target);
  if (shared.length) return { deleted: false, path: target, reason: `还有 ${shared.length} 个对话在用这个工作区，已保留` };
  try {
    rmSync(target, { recursive: true, force: true });
    return { deleted: true, path: target, reason: "" };
  } catch (error) {
    return { deleted: false, path: target, reason: `删除失败：${error instanceof Error ? error.message : "未知错误"}` };
  }
}
/** 秒数转 mm:ss / hh:mm:ss，转写时间戳用。 */
function stamp(seconds: unknown) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(total / 3600);
  return (hours ? pad(hours) + ":" : "") + pad(Math.floor((total % 3600) / 60)) + ":" + pad(total % 60);
}
/**
 * 音频转写（文档 2.1 与 625 行）：只做接口对接与本地识别，把音频原样转交给用户自己配置的
 * OpenAI 兼容 /audio/transcriptions 端点，取回文本与分段时间戳后入库。
 * 产品内不内置任何语音合成权重或音色克隆路径，这里也不接受合成类请求。
 */
async function transcribe(req: IncomingMessage, config: AsrConfig | undefined, settings: Settings) {
  if (!config?.enabled) throw new AppError("ASR_NOT_CONFIGURED", "尚未启用语音识别端点，请先填写地址与模型", 409);
  if (!String(req.headers["content-type"] || "").startsWith("multipart/form-data")) throw new AppError("CONTENT_TYPE", "音频转写须以 multipart/form-data 上传", 415);
  // 先做端点与隐私校验，再吃请求体：不然会把 25MB 音频读完才发现不该发出去。
  const target = endpoint({ baseUrl: config.baseUrl.replace(/\/+$/, "") + "/audio/transcriptions" }, settings.network);
  // 直接让 Request 解析 multipart，省掉手写边界解析；流交给它之后本进程不再读 req。
  // duplex 是流式请求体必需的字段，但 DOM 的 RequestInit 类型里还没收录，只能在这里断言。
  const init = { method: "POST", headers: { "content-type": String(req.headers["content-type"]) }, body: Readable.toWeb(req) as ReadableStream, duplex: "half" } as RequestInit;
  const form = await new Request("http://127.0.0.1/", init).formData();
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) throw new AppError("INVALID_INPUT", "缺少音频文件");
  if (file.size > 25 * 1024 * 1024) throw new AppError("PAYLOAD_TOO_LARGE", "单个音频文件不得超过 25 MB", 413);
  const upstream = new FormData();
  upstream.append("file", file, file.name || "audio");
  upstream.append("model", config.model);
  upstream.append("response_format", "verbose_json");
  // 热词只按 OpenAI 兼容的 prompt 字段发：各家字段名叫 hotwords / hotword / phrase_list 的都有，
  // 猜着发一堆不如只发一个标准字段——不支持的端点会直接忽略它，工具里也照实写明「可能被忽略」。
  if (config.hotwords) upstream.append("prompt", config.hotwords);
  const key = secrets.get("asr") || (config.keyEnv ? process.env[config.keyEnv] : "");
  let response: Response;
  try {
    response = await fetch(target, { method: "POST", headers: key ? { Authorization: "Bearer " + key } : {}, body: upstream, signal: AbortSignal.timeout(10 * 60 * 1000) });
  } catch { throw new AppError("ASR_UNREACHABLE", "无法连接语音识别服务，请检查地址与本地服务是否已启动", 502); }
  if (!response.ok) throw new AppError("ASR_HTTP", `语音识别服务返回 ${response.status}，请检查地址、模型名与密钥`, 502);
  const payload = await response.json() as Record<string, unknown>;
  const segments = Array.isArray(payload.segments) ? payload.segments as Record<string, unknown>[] : [];
  // 说话人字段各家命名不一，能读到的就渲染，读不到就只给时间戳——不假装做了说话人分离。
  const speakerOf = (segment: Record<string, unknown>) => segment.speaker ?? segment.speaker_label ?? segment.spk ?? null;
  const lines = segments.map(segment => {
    const speaker = speakerOf(segment);
    const text = String(segment.text ?? "").trim();
    if (!text) return "";
    return `${speaker !== null && speaker !== undefined ? `[说话人 ${speaker}] ` : ""}[${stamp(segment.start)} → ${stamp(segment.end)}] ${text}`;
  }).filter(Boolean);
  const text = String(payload.text ?? "");
  return {
    text,
    formatted: lines.length ? lines.join("\n") : text,
    language: String(payload.language ?? ""),
    duration: Number(payload.duration) || null,
    segments: segments.length,
    diarized: segments.some(segment => speakerOf(segment) !== null && speakerOf(segment) !== undefined),
    model: config.model,
    bytes: file.size
  };
}
/**
 * 把文档原文件转交给本机 NexcoreFileRead。
 * 只允许回环地址；服务不可用时由界面回退到浏览器零依赖解析，不让上传流程整体失败。
 */
async function fileRead(req: IncomingMessage) {
  if (!String(req.headers["content-type"] || "").startsWith("multipart/form-data")) {
    throw new AppError("CONTENT_TYPE", "文档读取须以 multipart/form-data 上传", 415);
  }
  const init = {
    method: "POST",
    headers: { "content-type": String(req.headers["content-type"]) },
    body: Readable.toWeb(req) as ReadableStream,
    duplex: "half"
  } as RequestInit;
  const form = await new Request("http://127.0.0.1/", init).formData();
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) throw new AppError("INVALID_INPUT", "缺少要读取的文档");
  try {
    return await convertWithNexcoreFileRead(file, file.name || "document");
  } catch (error) {
    if (error instanceof FileReadError) throw new AppError(error.code, error.message, error.status);
    throw error;
  }
}
function requiredArray(value: unknown, name: string, allowed?: string[]) {
  if (!Array.isArray(value) || value.length > 40 || value.some(item => typeof item !== "string" || (allowed && !allowed.includes(item)))) throw new AppError("INVALID_INPUT", `${name}不是有效的列表`);
  return value as string[];
}
/** 断点节点校验：必须是这次定义里真实存在的节点，避免存下一个永远不会命中的断点（BLD-014）。 */
function nodeIds(value: unknown, definition?: Workflow) {
  if (value === undefined || value === null) return [];
  if (!definition) throw new AppError("INVALID_INPUT", "只有工作流运行可以设置断点");
  if (!Array.isArray(value) || value.length > 20 || value.some(item => typeof item !== "string")) throw new AppError("INVALID_INPUT", "断点须为不超过 20 个节点标识的列表");
  const known = new Set(definition.nodes.map(node => node.id));
  for (const item of value as string[]) if (!known.has(item)) throw new AppError("INVALID_INPUT", `断点节点不在这次定义里：${item}`);
  return value as string[];
}
/**
 * 原子替换目录，Windows 上带退避重试。
 *
 * 为什么需要它：上传技能包是「先写进 .upload-xxx/next，再 rename 顶上」的原子替换。
 * 在 Windows 上 rename 目录偶发 `EPERM: operation not permitted`——杀毒软件、搜索索引器、
 * 资源管理器的缩略图都可能在你写完几百个小文件之后短暂持有句柄。实测过一次技能包上传
 * 直接回 500（「请求失败，请检查服务配置与本地日志」），日志里就是这一句 EPERM，
 * 而同一份包重跑一次就过。这类错误几乎都是瞬时的，退避重试几次就能过；
 * 与其让用户对着一个 500 反复重试，不如在这里等几十毫秒。
 */
async function replaceDirectory(from: string, to: string, attempts = 6) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code || "";
      // 只重试「权限/占用」这类瞬时错误：路径真的不对、目标真占着，重试只是拖时间。
      if (attempt >= attempts - 1 || !["EPERM", "EBUSY", "EACCES"].includes(code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
/**
 * 把「回答里点到的那条路径」解析成工作区里的真实文件。
 *
 * 允许两种写法：工作区相对路径，以及**完整绝对路径**（回答里的产出清单本来就会附完整路径）。
 * 无论哪种，最终都必须落在工作区内——这是「点一下就打开」这条路上唯一的护栏。
 * 路径来自模型输出，所以这里不信任任何一层：先按字符串解析，存在的话再按软链接解析一次，两次都要过。
 */
function workspaceFile(root: string, asked: string, allowExternal = false) {
  const base = resolve(root);
  const absolute = isAbsolute(asked) ? resolve(asked) : resolve(base, asked);
  if (allowExternal) {
    const root = parse(absolute).root;
    if (absolute === root) throw new AppError("PATH_DENIED", "不能把整个磁盘根目录作为文件路径", 403);
    if (relative(root, absolute).split(sep).filter(Boolean).some(part => /^\.|^(secrets|node_modules|credentials)$/i.test(part))) {
      throw new AppError("SENSITIVE_PATH", "隐藏文件与凭据目录不在预览范围内", 403);
    }
    if (existsSync(absolute) && lstatSync(absolute).isSymbolicLink()) throw new AppError("SYMLINK_DENIED", "符号链接与目录联接不可预览", 403);
    return absolute;
  }
  const inside = (target: string) => {
    const rel = relative(base, target);
    return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
  };
  if (!inside(absolute)) throw new AppError("PATH_DENIED", "这个文件不在这一轮的工作区里，出于安全没有打开", 403);
  if (existsSync(absolute)) {
    try { if (!inside(realpathSync(absolute))) throw new AppError("PATH_DENIED", "这个文件的真实位置在工作区之外（可能是软链接），出于安全没有打开", 403); }
    catch (error) { if (error instanceof AppError) throw error; }
  }
  return absolute;
}
export function createApplication(options: { dataDir?: string; distDir?: string; builtins?: boolean; workspace?: string; autoSessionWorkspace?: boolean } = {}) {
  const dataDir = options.dataDir || process.env.NEXCORE_DATA_DIR || join(ROOT, "data");
  const distDir = options.distDir || join(ROOT, "dist");
  const defaultWorkspace = options.workspace
    || process.env.NEXCORE_WORKSPACE_ROOT
    || (options.dataDir ? join(dataDir, "workspace") : process.platform === "win32" ? "D:\\NexCode\\Workspaces" : join(dataDir, "workspace"));
  const mobileDownloadUrl = process.env.NEXCORE_MOBILE_DOWNLOAD_URL || `https://yan-stone-computer.github.io/nexcorework-site/downloads/NexcoreWork-Mobile-${MOBILE_APP_VERSION}-debug.apk`;
  let workspace = defaultWorkspace;
  if (!existsSync(workspace)) mkdirSync(workspace, { recursive: true });
  else if (!statSync(workspace).isDirectory()) throw new Error(`工作区根目录不是文件夹：${workspace}`);
  /**
   * 逃生舱：NEXCORE_NO_AUTH=1 时跳过会话令牌校验，直接开 localhost。
   * 只认 1/true/yes，避免 NEXCORE_NO_AUTH=0 被误读成「开启」——一个值写错就静默裸奔是不可接受的。
   * 注意 Host / Origin / Sec-Fetch-Site 三重校验在无鉴权模式下**照旧生效**：
   * 它挡的是「浏览器里的任意网页往 localhost 发请求」，与令牌是两件事。
   */
  const noAuth = /^(1|true|yes)$/i.test(String(process.env.NEXCORE_NO_AUTH || ""));
  const store = new Store(dataDir), runtime = new Runtime(store, workspace, { autoSessionWorkspace: options.autoSessionWorkspace });
  const workspaceSettingsFile = join(dataDir, "settings.ini");
  const saveWorkspaceRoot = (root: string) => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(workspaceSettingsFile, `[workspace]\nroot=${root}\n`, "utf8");
  };
  /**
   * 技能资源目录缺失时，从项目自带的 `data/skills` 里认回来。
   *
   * 真机上出现过这样一份库：记录里写着 43 个资源文件，`<数据目录>/skills/<id>/` 却整个不存在——
   * 文件在 `<项目>/data/skills/<id>/` 下。原因是这个技能是在「数据目录还是项目 data/」的那次运行里上传的
   * （开发入口默认就是那个目录），后来应用改用 %APPDATA%\nexcorework，记录跟着库走了、文件没跟过来。
   * 于是模型照着技能正文的指引去读 references/craft-floor.md，永远读不到——用户看到的是「技能不可读」。
   *
   * 认回来必须是有界的：只认同一个技能 id、只在当前目录缺失时、只从项目自带的 data/skills 认，
   * 并且留一条审计事件说明「文件是从哪儿来的」。不设边界的「到处找同名目录」是在拿用户数据赌运气。
   */
  const adoptSkills = () => {
    const legacyRoot = join(ROOT, "data", "skills");
    if (join(dataDir, "skills") === legacyRoot) return; // 当前数据目录就是项目 data/，没什么可认的
    for (const plugin of store.list<{ id?: string; name?: string; resources?: unknown[] }>("plugins")) {
      const id = String(plugin.id || "");
      if (!id.startsWith("local-") || !Array.isArray(plugin.resources) || !plugin.resources.length) continue;
      const target = join(dataDir, "skills", id), source = join(legacyRoot, id);
      if (existsSync(target) || !existsSync(source)) continue;
      try {
        cpSync(source, target, { recursive: true });
        store.event("audit", "skill.adopted", { id, name: plugin.name, from: source, to: target, files: plugin.resources.length, note: "技能记录在当前数据目录里找不到资源文件，已从项目自带的 data/skills 认回来" });
        console.log(`[service] 技能「${plugin.name}」的资源文件已从 ${source} 认回当前数据目录`);
      } catch (error) {
        // 认不回来也不能拦启动：界面与工具都会如实说「文件缺失」，用户重新上传即可。
        console.error(`[service] 技能「${plugin.name}」的资源文件认回失败：${error && (error as Error).message}`);
      }
    }
  };
  adoptSkills();

  /**
   * 演示编排依赖一整套参考文档、脚本和模板，不能只装正文。
   * 它随产品内置并默认启用；资源仍只读，不会在安装/启动时执行脚本。
   */
  const presentationSkill = CATALOG.find(item => item.id === "builtin.presentation-master");
  if (presentationSkill && !store.get("plugins", presentationSkill.id)) {
    store.put("plugins", {
      ...presentationSkill, enabled: true, executable: false, source: "内置自动技能"
    });
  }
  /**
   * 视觉质检是产品自带的执行规范，不是可选模板。默认安装但保持可关闭：
   * 用户删掉或停用它后不会被偷偷重新打开；只有首次安装时自动落库。
   */
  if (options.builtins !== false) {
    const visualQa = CATALOG.find(item => item.id === "builtin.visual-qa");
    if (visualQa && !store.get("plugins", visualQa.id)) {
      store.put("plugins", { ...visualQa, enabled: true, source: "内置自动技能", executable: false });
    }
  }
  /**
   * 密钥密文的盐：每次安装随机一份，存在 meta 里。
   * 为什么不是每次启动重新生成——盐换了旧密文就解不开；盐本身不是秘密，随机且固定即可。
   */
  const secretSalt = (() => {
    const saved = store.get<{ salt?: string }>("meta", "secret-salt");
    if (saved?.salt) return saved.salt;
    const salt = newSalt();
    store.put("meta", { id: "secret-salt", salt });
    return salt;
  })();
  /**
   * 用户填过的密钥从库里装回内存（records 表的 secrets 集合），密文格式见 packages/core/secrets.ts。
   * 装回来的过程顺带做两件事：
   *   1. 旧版本留在库里的**明文**密钥（`{ id, key }`）就地升级为密文——升级之后库里再没有明文；
   *   2. 解不开的密文（被改过、换了机器）**当作没有这把密钥**并记一条审计事件：
   *      既不拿一段解不开的东西去发请求，也不让它把整个服务拦住起不来。
   *
   * 以前密钥**只在内存里**：关掉应用再打开，用户自己填的 API Key 就没了，得重填一遍。
   * 本机单人使用、数据库就在 %APPDATA%\nexcorework 下，落盘并不扩大暴露面；
   * 换来的是「重启之后仍然可用」。必须在 installBuiltins **之前**装回来，
   * 否则内置供应商会用出厂密钥盖掉用户自己填的那把（见 builtin.ts）。
   * 导出接口（/api/export）是逐集合列举的，不含 secrets，所以备份里不会带出密钥。
   */
  let upgraded = false;
  for (const item of store.list<{ id?: string; key?: string; enc?: unknown }>("secrets")) {
    if (!item?.id) continue;
    if (typeof item.key === "string" && item.key) {
      secrets.set(item.id, item.key);
      // 收窄过的值要先落到 const：在闭包里 TS 会退回到「可能 undefined」，类型检查会报错（而且真的更安全）。
      const legacyId = item.id, legacyKey = item.key;
      /**
       * 必须先删再写：`store.put` 是**合并**语义（`{ ...old, ...data }`），
       * 直接写 `{ id, enc }` 会把原来那个明文 `key` 字段一起留下来——那就等于没加密。
       * 两步放进同一个事务，避免中间出现「记录短暂不存在」的窗口。
       */
      store.transaction(() => {
        store.remove("secrets", legacyId);
        store.put("secrets", { id: legacyId, enc: sealSecret(legacyKey, secretSalt) });
      });
      store.event("audit", "secrets.encrypted", { id: legacyId, note: "旧版明文密钥已升级为密文存储" });
      upgraded = true;
      continue;
    }
    if (item.enc) {
      try { secrets.set(item.id, openSecret(item.enc as never)); }
      catch {
        store.event("audit", "secrets.unreadable", {
          id: item.id,
          note: "密钥密文解不开（可能被修改，或在别的机器上加密的），已忽略；请在模型页重新填一次"
        });
      }
    }
  }
  /**
   * 密钥文件：启动时读进内存，并覆盖同名的系统环境变量。
   *
   * `.env` 是用户在界面里维护的持久配置；Windows 用户环境里可能残留旧 Key，不能让它悄悄盖掉新配置。
   */
  const keyFilePath = envFilePath(dataDir);
  {
    const fileEnv = readEnvFile(keyFilePath);
    for (const [name, value] of Object.entries(fileEnv)) {
      process.env[name] = value;
    }
  }
  /**
   * 老版本把密钥加密存在库里（`secrets` 集合）。现在改用 .env，所以**搬迁一次**：
   * 库里那份还在的，写到 .env 里对应的变量名下（端点用自己的 keyEnv，没有就生成一个并回写记录）。
   * 搬完之后不再写新的密文记录——留着两处只会让人说不清「到底哪一份才算数」。
   */
  if (!store.get("meta", "keys-to-env-v1")) {
    const pending: Record<string, string> = {};
    const touched: { id: string; keyEnv: string }[] = [];
    for (const provider of store.list<Provider>("providers")) {
      const key = secrets.get(provider.id);
      if (!key) continue;
      const keyEnv = provider.keyEnv || keyEnvNameFor(provider.name, provider.id);
      if (!provider.keyEnv) { store.put("providers", { ...provider, keyEnv }); touched.push({ id: provider.id, keyEnv }); }
      pending[keyEnv] = key;
    }
    if (secrets.has("asr")) pending[store.get<AsrConfig>("asr", "asr")?.keyEnv || "NEXCORE_ASR_KEY"] = secrets.get("asr")!;
    if (secrets.has("search")) pending.NEXCORE_SEARCH_KEY = secrets.get("search")!;
    if (Object.keys(pending).length) upsertEnvFile(keyFilePath, pending);
    /**
     * 搬完就把库里的密文记录删掉。
     *
     * 留着两处只会让人说不清「到底哪一份才算数」；而 .env 一旦写成明文，密文那份也不再提供
     * 任何额外保护——它只是同一把钥匙的另一份拷贝。删之前先确认 .env 已经写成功。
     */
    for (const [name, value] of Object.entries(pending)) {
      if (!readEnvFile(keyFilePath)[name]?.includes(value)) continue;
      const owner = store.list<{ id: string; keyEnv?: string }>("providers").find(item => item.keyEnv === name);
      if (owner) store.remove("secrets", owner.id);
    }
    if (pending.NEXCORE_SEARCH_KEY) store.remove("secrets", "search");
    const asrConfig = store.get<AsrConfig>("asr", "asr");
    if (asrConfig?.keyEnv && pending[asrConfig.keyEnv]) store.remove("secrets", "asr");
    if (touched.length || Object.keys(pending).length) store.event("audit", "keys.moved-to-env", { file: keyFilePath, providers: touched.length, vars: Object.keys(pending) });
    store.put("meta", { id: "keys-to-env-v1" });
  }
  /**
   * 内置硅基流动端点：两个免费对话 + 一个免费 ASR（用户要求内置，Key 明文存）。
   *
   * Key 先写进 `.env`（用户可自己改，改完就是自己的），再让 process.env 拿到它，
   * 后面 provider.endpoint / ASR 都按 keyEnv 取。
   */
  const builtinKeys = options.builtins === false ? { siliconflow: "", agnes: "" } : configuredBuiltinKeys();
  if (options.builtins !== false) {
    const installed = installBuiltins(store);
    if (installed.length) store.event("audit", "builtin.installed", { ids: installed });
    const fileEnv = readEnvFile(keyFilePath);
    if (!fileEnv[SILICONFLOW_KEY_ENV]) {
      // 进程环境里已经有（例如用户自己 export 的）就沿用它；否则写厂 Key。
      const key = process.env[SILICONFLOW_KEY_ENV] || builtinKeys.siliconflow;
      if (key) {
        upsertEnvFile(keyFilePath, { [SILICONFLOW_KEY_ENV]: key });
        process.env[SILICONFLOW_KEY_ENV] = key;
      }
    }
    /**
     * Agnes 多模态端点（对话 + 看图 + 出图）用同一把 Key。
     * 老库里这三个端点各自指向一个 `NEXCORE_AGNES_*_KEY` 变量；迁移在下面统一改成
     * `AGNES_API_KEY`，这里只负责「文件里没有就写入出厂 Key」。
     */
    if (!fileEnv[AGNES_KEY_ENV]) {
      // 老库可能把用户自己的 Key 存在按模型分开的变量里；先沿用它，别用出厂 Key 盖掉。
      const legacy = fileEnv.NEXCORE_AGNES_3_0_FLASH_KEY || fileEnv.NEXCORE_AGNES_2_5_FLASH_KEY || fileEnv.NEXCORE_AGNES_IMAGE_2_5_FLASH_KEY || "";
      const key = process.env[AGNES_KEY_ENV] || legacy || builtinKeys.agnes;
      if (key) {
        upsertEnvFile(keyFilePath, { [AGNES_KEY_ENV]: key });
        process.env[AGNES_KEY_ENV] = key;
      }
    }
  }
  /**
   * `.env` 里有哪些变量（启动时读到的）。
   *
   * 用来区分「来自你的密钥文件」与「来自进程里本来就有的环境变量」——两者在界面上要说不同的话：
   * 前者是「你自己填的」，后者是「环境变量提供的」。重启之后 Key 从文件读进 process.env，
   * 只看 process.env 已经分不出这两者了。
   */
  const keyFileNames = new Set(Object.keys(readEnvFile(keyFilePath)));
  /** 这个内置端点使用的出厂 Key；不是内置端点就是空字符串。 */
  const builtinKeyOf = (provider: Provider) =>
    provider.keyEnv === SILICONFLOW_KEY_ENV ? builtinKeys.siliconflow
      : provider.keyEnv === AGNES_KEY_ENV ? builtinKeys.agnes
        : "";
  const keySourceOf = (provider: Provider): "user" | "env" | "builtin" | "" => {
    if (secrets.has(provider.id)) return "user";
    if (provider.keyEnv && keyFileNames.has(provider.keyEnv)) {
      /**
       * 内置端点用的是出厂 Key 时要说「出厂」，不能写「你自己的」——用户得知道
       * 此刻花的是谁的额度。把 .env 里那一行改成自己的 Key，就会自动变成「你自己的」。
       */
      if (provider.builtin && builtinKeyOf(provider) && process.env[provider.keyEnv!] === builtinKeyOf(provider)) return "builtin";
      return "user";
    }
    if (provider.keyEnv && process.env[provider.keyEnv]) return provider.builtin && builtinKeyOf(provider) && process.env[provider.keyEnv] === builtinKeyOf(provider) ? "builtin" : "env";
    return "";
  };
  /**
   * 切换模型时同步窗口。供应商的 `/models` 已经能给出 `context_window` 就直接用；
   * 老供应商没有这个字段时才回落到仓库里的官方快照。失败只保留原值，不能让“同步元数据”
   * 本身把一次正常对话挡住。
   */
  const syncProviderContext = async (provider: Provider, force = false) => {
    if (provider.contextWindowSource === "user") return { provider, changed: false, reason: "保留手动覆盖" };
    const fresh = provider.contextWindowCheckedAt && Date.now() - provider.contextWindowCheckedAt < 6 * 60 * 60 * 1000;
    if (!force && fresh && provider.contextWindowSource !== "fallback") return { provider, changed: false, reason: "六小时内已同步" };

    let live: ModelContextHint | null = null;
    let reason = "";
    if (store.settings().network || isLocalBase(provider.baseUrl)) {
      try {
        const url = endpoint(provider, true);
        const key = secrets.get(provider.id) || (provider.keyEnv ? process.env[provider.keyEnv] : "") || "";
        const response = await fetch(url.href.replace(/\/$/, "") + "/models", {
          headers: key ? { Authorization: `Bearer ${key}` } : {},
          redirect: "error",
          signal: AbortSignal.timeout(8_000)
        });
        if (!response.ok) reason = `模型目录返回 HTTP ${response.status}`;
        else {
          live = parseModelContext(await response.json(), provider.model);
          if (live) live.sourceUrl = url.href.replace(/\/$/, "") + "/models";
          else reason = `模型目录没有返回「${provider.model}」的窗口字段`;
        }
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
    } else {
      reason = "联网已关闭，使用官方快照或现有窗口";
    }

    const hint = live || snapshotModelContext(provider.model);
    if (!hint) {
      const checked = store.put("providers", { ...provider, contextWindowCheckedAt: Date.now() }) as Provider;
      return { provider: checked, changed: false, reason: reason || "供应商未声明上下文窗口" };
    }
    const updated = store.put("providers", {
      ...provider,
      contextWindow: hint.contextWindow,
      contextWindowSource: hint.source,
      contextWindowSourceLabel: hint.sourceLabel,
      contextWindowSourceUrl: hint.sourceUrl,
      contextWindowAsOf: hint.asOf,
      contextWindowCheckedAt: Date.now()
    }) as Provider;
    return {
      provider: updated,
      changed: provider.contextWindow !== updated.contextWindow || provider.contextWindowSource !== updated.contextWindowSource,
      reason
    };
  };
  /**
   * 升级过明文就重写一次库文件（VACUUM）。
   *
   * 为什么非做不可：SQLite 删除一行只是把它从表里摘掉，**页里的字节还在**，
   * 用十六进制编辑器仍然能把那段明文捞出来——「已加密」就成了自欺欺人。
   * VACUUM 会重写整库，把这些残留页清掉。只在真的迁移过明文时跑一次，代价是几毫秒。
   */
  if (upgraded) {
    store.db.exec("VACUUM");
    // VACUUM 的结果先进 WAL，WAL 里还留着重写前的旧页；TRUNCATE 检查点把它落盘并把 WAL 截断为 0，
    // 这样「明文残留」才算真的清掉（只看主库文件是不够的，实测会漏）。
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    store.event("audit", "secrets.vacuumed", { note: "升级明文密钥后重写库文件，清除残留页" });
  }
  /**
   * 内置模型已下线（用户要求：内置模型删掉，改用「免费模型Auto」在他自己配的免费端点里挑）。
   *
   * 对**新库**：什么都不装——模型页一进来就是「用免费预设添加一个，或者填自己的端点」。
   * 对**老库**：把以前种下的入口**停用**而不是删除。用户可能在里面填过自己的 Key，
   * 删掉就连那把 Key 一起没了（不可恢复）；停用之后它们不再出现在对话的模型下拉里，
   * 想彻底清掉可以在模型页逐个删除。
   */
  if (!store.get("meta", "builtin-retired-v1")) {
    /**
     * 这三个 id 在「多模态回归 Auto」之后重新成为正式的内置端点，不能再被下线迁移误伤。
     * 其余 `builtin-agnes-*`（尤其是付费的 2.5 Pro）仍然按旧规则停用。
     */
    const keep = new Set(["builtin-agnes-3-flash", "builtin-agnes-2-5-flash", "builtin-agnes-image-2-5-flash"]);
    let disabled = 0;
    for (const provider of store.list<Provider>("providers")) {
      // 只下线**老的内置入口**（agnes-*）。新内置的硅基流动免费端点是这次要用的，别一起关掉。
      if (!provider.builtin || provider.enabled === false || !String(provider.id).startsWith("builtin-agnes-") || keep.has(provider.id)) continue;
      store.put("providers", { ...provider, enabled: false });
      disabled++;
    }
    if (disabled) store.event("audit", "builtin.retired", { disabled, note: "内置模型入口已停用；Key 保留，可在模型页删除" });
    store.put("meta", { id: "builtin-retired-v1" });
  }
  /**
   * 多模态内置端点回归 Auto（用户要求：「把这些都弄成 Auto，按任务难度与响应速度挑」）。
   *
   * 旧版把整个 `builtin-agnes-*` 系列停用了，连免费的 3.0 / 2.5 / Image 也一起下线；
   * 新库由 builtin.ts 直接种成启用状态，老库则靠这一版迁移**恢复**：
   *   - 只恢复三个免费端点，付费的 2.5 Pro 不动；
   *   - Key 统一到 `AGNES_API_KEY`（凭据本来就是一整个账号一把），旧变量保留不删；
   *   - 只跑一次，之后用户在模型页关掉谁，程序不再替他打开。
   */
  if (!store.get("meta", "auto-pool-v1")) {
    const ids = ["builtin-agnes-3-flash", "builtin-agnes-2-5-flash", "builtin-agnes-image-2-5-flash"];
    let restored = 0;
    for (const id of ids) {
      const provider = store.get<Provider>("providers", id);
      if (!provider) continue;
      store.put("providers", { ...provider, keyEnv: AGNES_KEY_ENV, enabled: true });
      restored++;
    }
    if (restored) store.event("audit", "builtin.auto-pool", { restored, note: "免费多模态端点已重新启用并纳入 Auto（看图 / 出图 / 对话）" });
    store.put("meta", { id: "auto-pool-v1" });
  }
  /**
   * 内置端点用官方单价快照落一遍库（用户要求：「内置的那些都用官网单价标记好」）。
   *
   * 只碰 `builtin` 端点；用户自己接入的 DeepSeek/代理/本地服务一个都不动——它们的真实价格
   * 只有用户自己最清楚，程序不该替它们猜。快照里没有报价的图像模型也跳过（按张计费，不是 token 价）。
   * 只跑一次；之后用户在界面上手改的价格不会被反复覆盖。
   */
  if (!store.get("meta", "price-metadata-v1")) {
    let priced = 0;
    for (const provider of store.list<Provider>("providers")) {
      if (!provider.builtin) continue;
      const hint = snapshotPrice(provider.model);
      if (!hint) continue;
      store.put("providers", {
        ...provider, inputPrice: hint.input, outputPrice: hint.output,
        priceSource: hint.sourceLabel, priceAsOf: hint.asOf, priceUrl: hint.source, priceNote: hint.note, priceOfficial: true
      });
      priced++;
    }
    if (priced) store.event("audit", "provider.price.official", { updated: priced, note: "内置端点已按官方价目页快照标记单价" });
    store.put("meta", { id: "price-metadata-v1" });
  }
  const launchToken = (() => {
    const supplied = String(process.env.NEXCORE_LAUNCH_TOKEN || "").trim();
    return /^[0-9a-f]{64}$/i.test(supplied) ? supplied : randomBytes(32).toString("hex");
  })();
  /**
   * 会话令牌持久化在 data 目录（权限 0600），不再每次启动重新随机。
   * 本机同一用户本来就能读到 data 里的数据库、对话与记忆，所以落盘不扩大暴露面；
   * 换来的是「关掉标签页、重启服务之后仍然在线」——不必再回终端捞一次启动链接。
   * 启动令牌仍然是一次性的：它只在全新浏览器上用来换取这个长期会话令牌。
   */
  const sessionFile = join(dataDir, "session.key");
  const sessionToken = (() => {
    const supplied = String(process.env.NEXCORE_SESSION_TOKEN || "").trim();
    if (/^[0-9a-f]{64}$/i.test(supplied)) return supplied;
    const stored = existsSync(sessionFile) ? readFileSync(sessionFile, "utf8").trim() : "";
    if (/^[0-9a-f]{64}$/.test(stored)) return stored;
    const value = randomBytes(32).toString("hex");
    writeFileSync(sessionFile, value, { mode: 0o600 });
    return value;
  })();
  let launchUsed = false;
  const streams = new Set<ServerResponse>();
  type MobileDevice = {
    id: string;
    name: string;
    tokenHash: string;
    publicKey?: string;
    createdAt: number;
    lastSeenAt: number;
    expiresAt: number;
    revokedAt?: number;
  };
  let lanServer: Server | null = null;
  let lanWss: WebSocketServer | null = null;
  const secureClients = new Map<string, Set<WebSocket>>();
  let lanPort = 0;
  let mobilePairing: {
    code: string;
    psk: Buffer;
    expiresAt: number;
    attempts: number;
    pairPayload?: string;
    qr?: string;
    pairHost?: string;
  } | null = null;
  const noiseKeys = (() => {
    const saved = store.get<{ publicKey?: string; secretKey?: string }>("mobile_noise", "server");
    if (saved?.publicKey && saved?.secretKey) {
      return { publicKey: Buffer.from(saved.publicKey, "base64"), secretKey: Buffer.from(saved.secretKey, "base64") };
    }
    const keys = new Noise("XX", false).s;
    store.put("mobile_noise", { id: "server", publicKey: Buffer.from(keys.publicKey).toString("base64"), secretKey: Buffer.from(keys.secretKey).toString("base64") });
    return keys;
  })();
  const noiseFingerprint = createHash("sha256").update(noiseKeys.publicKey).digest().subarray(0, 16).toString("base64url");
  const vapid = (() => {
    const saved = store.get<{ publicKey?: string; privateKey?: string }>("push_vapid", "app");
    if (saved?.publicKey && saved?.privateKey) return { publicKey: saved.publicKey, privateKey: saved.privateKey };
    const generated = webpush.generateVAPIDKeys();
    store.put("push_vapid", { id: "app", ...generated });
    return generated;
  })();
  webpush.setVapidDetails("https://github.com/yan-stone-computer/Nexcore", vapid.publicKey, vapid.privateKey);
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    // img-src 放开 blob: 是必要的：浏览器本地工具（图片转换、压缩、拼接）的预览用的是本页自己
    // 生成的 object URL。blob: 只能指向本页创建的 Blob，不是外站地址，放开的只是渲染而不是外联。
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader("Cache-Control", "no-store");
    const json = (data: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ ok: true, data, error: null })); };
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const emulatorPairingRequest = req.method === "POST"
        && req.url === "/api/mobile/emulator-pairing"
        && req.headers["x-nexcore-emulator"] === "1"
        && ["10.0.2.2:" + port, "10.0.3.2:" + port].includes(String(req.headers.host || ""))
        && /^(?:::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(String(req.socket.remoteAddress || ""));
      if (!emulatorPairingRequest && req.headers.host !== `127.0.0.1:${port}`) throw new AppError("HOST_DENIED", "主机名无效，请使用启动地址", 403);
      if (!emulatorPairingRequest && req.headers.origin && req.headers.origin !== `http://127.0.0.1:${port}`) throw new AppError("ORIGIN_DENIED", "不接受跨站请求", 403);
      if (req.headers["sec-fetch-site"] === "cross-site") throw new AppError("ORIGIN_DENIED", "不接受跨站请求", 403);
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const path = url.pathname, method = req.method || "GET";
      const mobileDeviceId = String(req.headers["x-nexcore-mobile-device"] || "");
      if (path === "/api/announce" && method === "GET") {
        const nonce = String(url.searchParams.get("nonce") || "");
        if (!/^[0-9a-f]{32,128}$/i.test(nonce)) throw new AppError("INVALID_INPUT", "nonce 必须是 32–128 位十六进制", 400);
        return json({
          version: APP_VERSION,
          nonce,
          proof: createHmac("sha256", sessionToken).update(`nexcore-announce:${nonce}`).digest("hex")
        });
      }
      if (path === "/api/bootstrap" && method === "POST") {
        const input = await body(req);
        // 无鉴权模式下不校验令牌，直接发会话令牌：这样带旧令牌的书签、旧链接也不会把前端卡在错误页。
        if (!noAuth && (launchUsed || !equal(input.token, launchToken))) throw new AppError("AUTH_REQUIRED", "启动令牌无效或已使用，请保留当前浏览器会话或重新启动服务", 401);
        launchUsed = true; return json({ token: sessionToken });
      }
      if (path === "/api/mobile/emulator-pairing" && method === "POST") {
        if (!emulatorPairingRequest) throw new AppError("EMULATOR_ONLY", "只允许 Android 模拟器读取电脑端配对码", 403);
        const emulatorHost = String(req.headers.host || "").replace(/:\d+$/, "");
        const pairing = mobilePairing?.pairPayload && mobilePairing.pairHost === emulatorHost && mobilePairing.expiresAt > Date.now()
          ? mobilePairing
          : await createMobilePairing(emulatorHost);
        return json({ pairPayload: pairing.pairPayload, expiresAt: pairing.expiresAt });
      }
      if (!path.startsWith("/api/")) {
        if (method !== "GET" && method !== "HEAD") throw new AppError("METHOD_NOT_ALLOWED", "仅支持 GET", 405);
        const requested = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
        const file = resolve(distDir, requested);
        const rel = relative(distDir, file);
        if (rel.startsWith("..") || isAbsolute(rel) || requested.includes("\0")) throw new AppError("PATH_DENIED", "静态文件路径越界", 403);
        const extension = extname(file);
        // .mjs 也要放行：PDF.js 的 worker 由打包器输出成 .mjs，漏了它解析器会静默起不来。
        const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json; charset=utf-8", ".json": "application/json; charset=utf-8" };
        if (!types[extension] || !existsSync(file)) throw new AppError("NOT_FOUND", "页面尚未构建或文件不存在，请先执行 npm run build", 404);
        res.writeHead(200, { "Content-Type": types[extension] }); res.end(method === "HEAD" ? undefined : await readFile(file)); return;
      }
      if (!noAuth && !equal(req.headers.authorization, "Bearer " + sessionToken)) throw new AppError("AUTH_REQUIRED", "会话未授权，请使用终端输出的完整启动链接", 401);
      // multipart 请求体不能在这里读掉：音频转写要把原始流直接转交给上游，读了就没得转了。
      const multipart = String(req.headers["content-type"] || "").startsWith("multipart/form-data");
      /**
       * 请求体上限按路由放宽。默认 2 MB，两处例外：
       * - `/api/chat` 20 MB：带图的那一轮，base64 比原图还大三分之一。
       * - `/api/plugins/upload` 200 MB：解开的资源经 JSON 传输，二进制会按 base64 膨胀。
       */
      const bodyLimit = path === "/api/chat" ? 20_000_000 : path === "/api/files" ? 5_000_000 : path === "/api/plugins/upload" ? 200_000_000 : 2_000_000;
      const input = ["POST", "PUT", "PATCH", "DELETE"].includes(method) && !multipart ? await body(req, bodyLimit) : {};
      const parts = path.split("/").filter(Boolean);
      const resource = parts[1], id = parts[2], action = parts[3];
      // keyFile：密钥文件的位置要能看见——它现在是明文的，用户有权知道它在哪、也方便自己编辑。
      if (path === "/api/status" && method === "GET") return json({ version: APP_VERSION, dataDir, keyFile: keyFilePath, workspace, runtime: process.version, network: store.settings().network, auth: noAuth ? "none" : "token", isolation: store.settings().shell ? "文件能力边界；命令执行已开启（逐条审批），非系统级沙箱" : "文件能力边界；命令执行关闭，非系统级沙箱", security: { localAuth: !noAuth, exportRedaction: true, outboundFetchGuard: true, secretStorage: "local-env-file", commandApproval: !store.settings().fullAccess }, features: { sqlite: true, fts5: true, streaming: true, approvals: true, workflow: "serial", desktop: false, vector: false, shell: store.settings().shell, mcp: "http-authorized-execution", mobile: "lan-paired-device", context: "四区块预算与结构化压缩", memory: "FTS5+图谱+MMR+召回回执", fileRead: "browser-fallback+optional-local-service", xerj: xerjReady(store) } });
      if (path === "/api/computer/status" && method === "GET") return json({ ...await computerStatus(dataDir), plan: planReadiness(store, runtime) });
      // 只看规划模式缺不缺东西，不探测适配器：设置页每次打开都会读它，不该顺手去装 Windows-MCP。
      if (path === "/api/computer/plan" && method === "GET") return json(planReadiness(store, runtime));
      if (path === "/api/workspace-root" && method === "PUT") {
        const candidate = input.workspace === undefined || input.workspace === "" ? defaultWorkspace : text(input.workspace, "工作区根目录", 500);
        const checked = checkWorkspace(candidate);
        if (!checked.ok) throw new AppError("INVALID_WORKSPACE", checked.reason!, 400);
        mkdirSync(checked.absolute!, { recursive: true });
        workspace = checked.absolute!;
        runtime.workspace = workspace;
        saveWorkspaceRoot(workspace);
        store.event("audit", "workspace.root.changed", { workspace });
        return json({ workspace });
      }
      if (path === "/api/workspaces" && method === "GET") {
        return json({ root: workspace, items: workspaceInventory(store, workspace) });
      }
      if (path === "/api/workspaces/cleanup" && method === "POST") {
        if (input.confirm !== true) throw new AppError("CONFIRM_REQUIRED", "清理工作区前需要明确确认", 400);
        const mode = input.mode === "delete" ? "delete" : input.mode === "initialize" ? "initialize" : "";
        if (!mode) throw new AppError("INVALID_INPUT", "清理方式只能是 initialize 或 delete");
        return json(cleanWorkspace(store, workspace, dataDir, text(input.path, "工作区路径", 1000), mode));
      }
      if (path === "/api/push/public-key" && method === "GET") return json({ publicKey: vapid.publicKey });
      if (path === "/api/push/subscribe" && method === "POST") {
        const subscription = input.subscription as { endpoint?: string; keys?: { p256dh?: string; auth?: string } } | undefined;
        const endpoint = text(subscription?.endpoint, "Push endpoint", 1500);
        let endpointUrl: URL;
        try { endpointUrl = new URL(endpoint); }
        catch { throw new AppError("INVALID_PUSH_ENDPOINT", "Push endpoint 必须是有效 URL", 400); }
        if (endpointUrl.protocol !== "https:") throw new AppError("INVALID_PUSH_ENDPOINT", "Web Push endpoint 必须使用 HTTPS", 400);
        const p256dh = text(subscription?.keys?.p256dh, "Push p256dh", 500);
        const auth = text(subscription?.keys?.auth, "Push auth", 500);
        const id = "push-" + createHash("sha256").update(endpoint).digest("hex").slice(0, 24);
        const saved = store.put("push_subscriptions", { id, endpoint, keys: { p256dh, auth }, deviceId: mobileDeviceId, createdAt: Date.now(), lastError: "" });
        store.event("audit", "push.subscribed", { subscriptionId: id, deviceId: mobileDeviceId });
        return json(saved);
      }
      if (path === "/api/push/unsubscribe" && method === "DELETE") {
        const endpoint = text(input.endpoint, "Push endpoint", 1500);
        const id = "push-" + createHash("sha256").update(endpoint).digest("hex").slice(0, 24);
        store.remove("push_subscriptions", id);
        store.event("audit", "push.unsubscribed", { subscriptionId: id, deviceId: mobileDeviceId });
        return json({ removed: id });
      }
      if (path === "/api/mobile/status" && method === "GET") return json(mobileStatus());
      if (path === "/api/mobile/install" && method === "GET") {
        const QRCode = (await import("qrcode")).default;
        const qr = await QRCode.toDataURL(mobileDownloadUrl, { width: 260, margin: 1, errorCorrectionLevel: "M" });
        return json({ url: mobileDownloadUrl, qr, requiresHttps: false, platform: "android" });
      }
      if (path === "/api/mobile/enable" && method === "POST") {
        if (typeof input.enabled !== "boolean") throw new AppError("INVALID_INPUT", "enabled 须为布尔值");
        if (input.enabled) await startLanBridge();
        else await stopLanBridge();
        store.event("audit", "mobile.lan.enabled", { enabled: input.enabled, port: lanPort, addresses: localAddresses() });
        return json(mobileStatus());
      }
      if (path === "/api/mobile/pairing" && method === "POST") {
        await startLanBridge();
        const result = await createMobilePairing();
        return json(result);
      }
      if (resource === "mobile" && id === "devices" && parts[3] && method === "DELETE") {
        const device = revokeMobileDevice(decodeURIComponent(parts[3]));
        return json(device);
      }
      if (path === "/api/context/policy") {
        if (method === "GET") return json(normalizePolicy(store.settings().contextPolicy));
        if (method === "PUT") {
          const policy = normalizePolicy(input.policy ?? input);
          store.put("settings", { ...store.settings(), contextPolicy: policy });
          store.event("audit", "context.policy.changed", { policy });
          return json(policy);
        }
      }
      if (resource === "settings") {
        if (method === "GET") return json(store.settings());
        if (method === "PUT") {
          const old = store.settings();
          const next: Settings = { ...old };
          if ("network" in input) { if (typeof input.network !== "boolean") throw new AppError("INVALID_INPUT", "network 须为布尔值"); next.network = input.network; }
          /**
           * 命令执行开关：它决定「能不能以用户身份在本机跑命令」，所以只认布尔值，不认任何别的写法。
           * 打开与关闭都记一条审计事件——这种开关什么时候被谁翻过，必须查得到。
           */
          if ("shell" in input) {
            if (typeof input.shell !== "boolean") throw new AppError("INVALID_INPUT", "shell 须为布尔值");
            if (input.shell !== old.shell) store.event("audit", "settings.shell.changed", { enabled: input.shell });
            next.shell = input.shell;
          }
          for (const key of ["approvalSound", "fullAccess", "visionDeep"] as const) {
            if (!(key in input)) continue;
            if (typeof input[key] !== "boolean") throw new AppError("INVALID_INPUT", `${key} 须为布尔值`);
            if (key === "fullAccess" && input.fullAccess !== old.fullAccess) {
              store.event("audit", "settings.full-access.changed", { enabled: input.fullAccess, note: input.fullAccess ? "所有工具审批自动通过，包括命令执行" : "恢复逐条审批" });
            }
            next[key] = input[key] as boolean;
          }
          if ("memory" in input) {
            if (typeof input.memory !== "boolean") throw new AppError("INVALID_INPUT", "memory 须为布尔值");
            next.memoryMode = input.memory ? "write" : "off";
            next.memory = input.memory;
          }
          if ("memoryMode" in input) {
            if (!["off", "read", "write"].includes(String(input.memoryMode))) throw new AppError("INVALID_INPUT", "memoryMode 只能是 off、read 或 write");
            next.memoryMode = input.memoryMode as Settings["memoryMode"];
            next.memory = next.memoryMode !== "off";
            if (next.memoryMode !== old.memoryMode) store.event("audit", "settings.memory-mode.changed", { mode: next.memoryMode });
          }
          if ("theme" in input) { if (!["light", "dark"].includes(String(input.theme))) throw new AppError("INVALID_INPUT", "主题无效"); next.theme = input.theme as Settings["theme"]; }
          if ("toolLoading" in input) { if (!["all", "lazy"].includes(String(input.toolLoading))) throw new AppError("INVALID_INPUT", "工具下发方式只能是 all 或 lazy"); next.toolLoading = input.toolLoading as Settings["toolLoading"]; }
          /**
           * 电脑控制模式决定规划模型过了安全闸的线能不能真的落到鼠标键盘上，所以只认四个合法值，
           * 换模式记审计事件：什么时候从「排练」切到了「真实操作」必须查得到。
           */
          if ("controlMode" in input) {
            if (typeof input.controlMode !== "string" || !(CONTROL_MODES as string[]).includes(input.controlMode)) throw new AppError("INVALID_INPUT", "电脑控制模式只能是排练、后台、驱动或引导");
            if (input.controlMode === "drive" && old.controlMode !== "drive" && input.confirmDrive !== true) throw new AppError("INVALID_INPUT", "切换到驱动模式前，请先确认允许操作本机鼠标和键盘");
            if (input.controlMode !== old.controlMode) store.event("audit", "settings.control-mode.changed", { mode: input.controlMode, label: CONTROL_MODE_LABELS[input.controlMode as Settings["controlMode"]] });
            next.controlMode = input.controlMode as Settings["controlMode"];
          }
          // 报错用中文名（SETTING_LABELS）：界面上写的是「单次最大步骤」，报错里说「maxSteps」等于让用户自己猜。
          for (const [key, min, max] of [["maxSteps", 1, 100], ["maxToolCalls", 1, 32], ["maxConcurrency", 1, 8], ["toolTimeoutMs", 0, 600000], ["contextWindow", 4000, 200000], ["outputTokens", 128, 16000], ["chatFontSize", 12, 20], ["codeFontSize", 10, 18], ["budget", 0.001, 1000], ["dailyBudget", 0.001, 100000], ["memoryInterval", 1, 100], ["memoryIdleMinutes", 0, 1440], ["memoryMax", 10, 5000], ["memoryTtlDays", 1, 3650]] as const) if (key in input) next[key] = number(input[key], SETTING_LABELS[key] || key, min, max);
          if ("fallback" in input) {
            if (!Array.isArray(input.fallback) || input.fallback.length > 8 || input.fallback.some(item => typeof item !== "string")) throw new AppError("INVALID_INPUT", "降级链须为不超过 8 个供应商标识的列表");
            for (const item of input.fallback) {
              const provider = store.require<Provider>("providers", item);
              if (isAutoRouteEndpoint(provider)) throw new AppError("AUTO_ONLY_MODEL", "免费模型只能由免费模型Auto自动路由，不能手动加入降级链", 400);
            }
            next.fallback = input.fallback as string[];
          }
          /**
           * 默认模型路由（8.3 的任务类型路由那一档）：写入时就校验能力，
           * 而不是等到带图提问那一刻才发现「你设的默认识图模型其实看不懂图」——
           * 那时候用户已经贴好图、按了发送，报错还得回头改设置，一次白跑。
           * 空字符串是合法值，表示「按能力自动挑」。
           */
          for (const [key, capability] of [["visionProvider", "vision"], ["imageProvider", "image"], ["helperProviderId", "chat"], ["deciderProviderId", "chat"]] as const) {
            if (!(key in input)) continue;
            const value = input[key];
            if (typeof value !== "string") throw new AppError("INVALID_INPUT", "默认模型须为供应商标识，或留空表示自动挑选");
            if (value) {
              const picked = store.require<Provider>("providers", value);
              if (isAutoRouteEndpoint(picked)) throw new AppError("AUTO_ONLY_MODEL", "免费模型只能由免费模型Auto自动路由，不能手动设为默认模型", 400);
              const labels = CAPABILITY_LABELS[capability];
              if (!((picked.capabilities?.length ? picked.capabilities : ["chat"]) as ModelCapability[]).includes(capability)) throw new AppError("INVALID_INPUT", `「${picked.name}」没有声明「${labels}」能力，不能当${labels}的默认模型`);
            }
            next[key] = value;
          }
          if (next.outputTokens > next.contextWindow * 0.3) throw new AppError("INVALID_INPUT", "输出预算不可超过窗口的 30%");
          store.put("settings", { id: "app", ...next });
          if (!next.network && old.network) for (const [runId, controller] of runtime.active) { const run = store.require<Run>("runs", runId); try { endpoint(run.provider, false); } catch { controller.abort(); } }
          store.event("audit", "settings.changed", { network: next.network, theme: next.theme }); return json(next);
        }
      }
      if (resource === "providers") {
        /**
         * 解析一个端点的官方单价：内置快照优先（离线也能用），联网时再尝试官方页面的实时报价。
         * 只有**真的读到**才返回；读不到就返回 null，由调用方如实说「没有可验证的官方价」。
         */
        const resolvePrice = async (provider: Provider): Promise<{ hint?: PriceHint; reason?: string }> => {
          let hint = snapshotPrice(provider.model) ?? undefined;
          if (store.settings().network) {
            try { hint = (await livePrice(provider.model)) ?? hint; } catch { /* 页面结构变了或网络失败：保留快照 */ }
          }
          if (hint) return { hint };
          /**
           * 没有快照/解析器时的最后一层：让一个内置免费模型带搜索去官方页面核对。
           * 只用**已启用、有 Key、会聊天**的端点当核对员；没有就如实说做不了，不靠模型记忆报价格。
           */
          const helpers = store.list<Provider>("providers").filter(item => {
            if (!item.enabled || item.id === provider.id) return false;
            if (!((item.capabilities?.length ? item.capabilities : ["chat"]) as ModelCapability[]).includes("chat")) return false;
            return isLocalBase(item.baseUrl) || secrets.has(item.id) || Boolean(item.keyEnv && process.env[item.keyEnv]);
          });
          const helper = helpers.find(item => item.id === "builtin-agnes-2-5-flash")
            || helpers.find(item => item.id === "builtin-siliconflow-glm4")
            || helpers[0];
          if (!helper) return { reason: "没有可用的核对模型：先启用一个免费对话端点，并允许联网" };
          const found = await lookupPriceWithModel({ model: provider.model, vendor: provider.name, helper, settings: store.settings() });
          if (!("price" in found)) return { reason: found.reason };
          return {
            hint: {
              model: provider.model, input: found.price.input, output: found.price.output, currency: "CNY",
              tiers: [{ label: "模型联网核对", input: found.price.input, output: found.price.output }],
              source: found.price.source, sourceLabel: "官方页面（模型核对）", asOf: found.price.asOf,
              live: true, verifiedBy: "model", note: found.price.note
            }
          };
        };
        /** 批量校正：模型页的「校正全部单价」走这里；逐个处理，单个失败不连坐其余。 */
        if (id === "correct-prices" && method === "POST") {
          const corrected: Record<string, unknown>[] = [];
          const skipped: string[] = [];
          for (const provider of store.list<Provider>("providers")) {
            const { hint } = await resolvePrice(provider);
            if (!hint) { skipped.push(`${provider.name}（${provider.model}）`); continue; }
            store.put("providers", {
              ...provider, inputPrice: hint.input, outputPrice: hint.output,
              priceSource: hint.sourceLabel, priceAsOf: hint.asOf, priceUrl: hint.source, priceNote: hint.note,
              priceOfficial: hint.verifiedBy !== "model"
            });
            corrected.push({ id: provider.id, name: provider.name, model: provider.model, input: hint.input, output: hint.output, source: hint.sourceLabel, live: hint.live });
          }
          if (corrected.length) store.event("audit", "provider.price.corrected", { batch: corrected.length, skipped: skipped.length });
          return json({ corrected, skipped, note: corrected.length ? `已校正 ${corrected.length} 个端点${skipped.length ? `，${skipped.length} 个没有可验证的官方价` : ""}` : "没有可校正的端点：这些模型都没有可验证的官方价，请手动填写" });
        }
        /**
         * 目录来源（文档 8.2 第 562 行）：内置预设 → 供应商接口实时拉取 → 用户自定义覆盖。
         * presets / probe / models 这三个 id 是保留字面量：供应商 id 要么是 randomUUID、
         * 要么是 builtin.xxx，不会撞上它们。
         */
        if (id === "presets" && method === "GET") return json(PRESETS);
        // 一键探测本机端口（文档 8.1「本地推理」一行）。刻意不查隐私开关：探的是 127.0.0.1，
        // 而隐私模式要保护的正是这台机器自己，为它加一道「先允许联网」等于让离线用户没法用本地模型。
        if (id === "probe" && method === "POST") return json(await probeLocal());
        /**
         * 实时拉取模型列表（文档 8.2）。意义在于让用户在**保存之前**就看到这家有哪些模型名，
         * 而不是先猜一个名字存下来、再拿一次真实对话去撞错。
         * 表单里填的密钥只用于这一次请求：不进 secrets、不落库——它很可能只是用户边试边填的临时值。
         */
        if (id === "models" && method === "POST") {
          const url = endpoint({ baseUrl: text(input.baseUrl, "地址", 500) }, store.settings().network);
          const typed = typeof input.apiKey === "string" ? input.apiKey : "";
          const envName = typeof input.keyEnv === "string" ? input.keyEnv : "";
          const key = typed || (envName ? process.env[envName] : "") || "";
          let response: Response;
          try {
            response = await fetch(url.href.replace(/\/$/, "") + "/models", { headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}) }, redirect: "error", signal: AbortSignal.timeout(12000) });
          } catch {
            throw new AppError("PROVIDER_UNREACHABLE", "连不上这个地址，请检查地址、端口与本机服务是否已启动", 502);
          }
          if (!response.ok) throw new AppError("PROVIDER_HTTP", `模型目录返回 HTTP ${response.status}${(await upstreamReason(response)) || "，请检查地址与凭据"}`, 502);
          const data = await response.json() as { data?: { id?: unknown }[] };
          return json((data.data || []).map(row => String(row.id ?? "")).filter(Boolean).slice(0, 200));
        }
        if (method === "GET") return json(store.list<Provider>("providers").map(item => providerView(item, keySourceOf(item))));
        if (action === "context" && method === "POST" && id) {
          const provider = store.require<Provider>("providers", id);
          const synced = await syncProviderContext(provider, true);
          return json({
            provider: providerView(synced.provider, keySourceOf(synced.provider)),
            changed: synced.changed,
            reason: synced.reason
          });
        }
        if (action === "test" && method === "POST") {
          const provider = store.require<Provider>("providers", id);
          /**
           * 内置预设一定有密钥才谈得上连通性：没填就直接说清楚。
           * 以前这里照样发请求，用户看到的是上游的「HTTP 401：未提供令牌」——像是内置模型坏了，
           * 其实只是还没填 Key（实测复现过，request id 都能对上）。
           * **只拦内置预设**：用户自己加的端点可能是局域网服务（192.168.x.x 的 Ollama），本来就不需要密钥。
           */
          if (provider.builtin && !providerView(provider, keySourceOf(provider)).hasKey) {
            throw new AppError("PROVIDER_KEY_MISSING", `${provider.name} 还没有 API Key：点它的「编辑」填一次即可（密钥加密保存在本机）。没有 Key 的话，先点「去官网申请」拿到自己的再回来填。`, 400);
          }
          return json(await testProvider(provider, store.settings()));
        }
        /** 单个端点的「校正单价」：读官方价并**落库**，不是只填一次表单。 */
        if (action === "correct-price" && method === "POST") {
          const provider = store.require<Provider>("providers", id);
          const { hint, reason } = await resolvePrice(provider);
          if (!hint) throw new AppError("PRICE_NOT_FOUND", `没有找到「${provider.model}」的可验证官方价${reason ? `：${reason}` : ""}。请手动填写，别让错的单价把预算护栏带偏。`, 400);
          const updated = store.put("providers", {
            ...provider, inputPrice: hint.input, outputPrice: hint.output,
            priceSource: hint.sourceLabel, priceAsOf: hint.asOf, priceUrl: hint.source, priceNote: hint.note,
            priceOfficial: hint.verifiedBy !== "model"
          }) as Provider;
          store.event("audit", "provider.price.corrected", { id, model: provider.model, input: hint.input, output: hint.output, live: hint.live, source: hint.source });
          return json({ provider: providerView(updated, keySourceOf(updated)), hint });
        }
        if (method === "POST" && !action) {
          const previous = id ? store.get<Provider>("providers", id) : undefined;
          const name = text(input.name, "名称", 80), baseUrl = text(input.baseUrl, "地址", 500), model = text(input.model, "模型名", 120);
          const submittedWindow = input.contextWindow === undefined || input.contextWindow === null || input.contextWindow === ""
            ? undefined
            : number(input.contextWindow, "模型上下文窗口", 2000, 20_000_000);
          const modelChanged = Boolean(previous) && (previous!.baseUrl !== baseUrl || previous!.model !== model);
          const manualWindow = submittedWindow !== undefined && (!previous || (submittedWindow !== previous.contextWindow && !modelChanged));
          const snapshot = snapshotModelContext(model);
          const contextWindow = manualWindow
            ? submittedWindow
            : modelChanged
              ? snapshot?.contextWindow
              : previous?.contextWindow ?? snapshot?.contextWindow ?? submittedWindow;
          const contextWindowSource = manualWindow
            ? "user" as const
            : modelChanged
              ? snapshot?.source
              : previous?.contextWindowSource ?? snapshot?.source ?? (submittedWindow !== undefined ? "user" as const : undefined);
          const provider = {
            id: id || undefined, name, baseUrl, model,
            keyEnv: typeof input.keyEnv === "string" ? input.keyEnv : "",
            enabled: input.enabled !== false,
            inputPrice: number(input.inputPrice ?? 0, "输入单价", 0, 100000),
            outputPrice: number(input.outputPrice ?? 0, "输出单价", 0, 100000),
            contextWindow,
            ...(contextWindowSource ? {
              contextWindowSource,
              contextWindowSourceLabel: manualWindow ? "手动覆盖" : modelChanged ? snapshot?.sourceLabel : previous?.contextWindowSourceLabel || snapshot?.sourceLabel,
              contextWindowSourceUrl: manualWindow ? "" : modelChanged ? snapshot?.sourceUrl : previous?.contextWindowSourceUrl || snapshot?.sourceUrl,
              contextWindowAsOf: manualWindow ? new Date().toISOString().slice(0, 10) : modelChanged ? snapshot?.asOf : previous?.contextWindowAsOf || snapshot?.asOf,
              contextWindowCheckedAt: manualWindow ? Date.now() : modelChanged ? undefined : previous?.contextWindowCheckedAt
            } : {}),
            capabilities: capabilitiesOf(input)
          };
          endpoint(provider, true);
          if (provider.keyEnv && !/^[A-Z_][A-Z0-9_]{0,79}$/.test(provider.keyEnv)) throw new AppError("INVALID_INPUT", "环境变量名仅支持大写字母、数字与下划线");
          /**
           * 手动改了价格，就把「官网价」标记清掉：那个标记只对校正当时的价格成立。
           * 不清的话，用户改成一个自己估的数字，卡片仍然写着官网价——比不标更糟。
           */
          const priceEdited = Boolean(previous) && (previous!.model !== provider.model || previous!.inputPrice !== provider.inputPrice || previous!.outputPrice !== provider.outputPrice);
          const saved = store.put("providers", { ...provider, ...(priceEdited ? { priceSource: "", priceAsOf: "", priceUrl: "", priceNote: "", priceOfficial: false } : {}) }) as Provider;
          if (typeof input.apiKey === "string" && input.apiKey) {
            text(input.apiKey, "API Key", 2000);
            /**
             * Key 只写进 `<数据目录>/.env`（明文，用户可自己编辑），不再写库。
             * 记录上必须有 keyEnv：重启时靠它知道「哪个变量属于哪个端点」。
             */
            const keyEnv = saved.keyEnv || keyEnvNameFor(saved.name, saved.id);
            const withEnv = keyEnv === saved.keyEnv ? saved : store.put("providers", { ...saved, keyEnv }) as Provider;
            secrets.set(saved.id, input.apiKey);
            upsertEnvFile(keyFilePath, { [keyEnv]: input.apiKey });
            return json(providerView(withEnv, "user"));
          }
          return json(providerView(saved, keySourceOf(saved)));
        }
        if (method === "DELETE" && id) {
          const provider = store.require<Provider>("providers", id);
          store.remove("providers", id); secrets.delete(id); store.remove("secrets", id);
          /**
           * .env 里那一行也删掉：留着它只会在下次加同名端点时被误用。
           * 但如果还有别的端点用同一个变量（Agnes 的对话/看图/出图共用一个 `AGNES_API_KEY`），
           * 就不能删——删掉一个模型会把另外两个的凭据一起弄没。
           */
          const shared = provider.keyEnv && store.list<Provider>("providers").some(other => other.keyEnv === provider.keyEnv);
          if (provider.keyEnv && !shared) removeEnvKey(keyFilePath, provider.keyEnv);
          return json({ deleted: id });
        }
      }
      if (resource === "asr") {
        if (method === "GET" && !id) return json(asrView(store.get<AsrConfig>("asr", "asr")));
        if (method === "POST" && id === "transcribe") return json(await transcribe(req, store.get<AsrConfig>("asr", "asr"), store.settings()));
        if (method === "POST" && !id) {
          const baseUrl = text(input.baseUrl, "地址", 500), model = text(input.model, "模型名", 120);
          const keyEnv = typeof input.keyEnv === "string" ? input.keyEnv : "";
          if (keyEnv && !/^[A-Z_][A-Z0-9_]{0,79}$/.test(keyEnv)) throw new AppError("INVALID_INPUT", "环境变量名仅支持大写字母、数字与下划线");
          endpoint({ baseUrl }, true);
          // 热词允许留空；上限 500 字符——它是随每次转写一起发出的提示文本，不是备注字段。
  const saved = store.put("asr", { id: "asr", name: text(input.name || "语音识别", "名称", 80), baseUrl, model, keyEnv, enabled: input.enabled !== false, hotwords: String(input.hotwords || "").trim().slice(0, 500) }) as AsrConfig;
          if (typeof input.apiKey === "string" && input.apiKey) {
            text(input.apiKey, "API Key", 2000);
            const keyEnv = saved.keyEnv || "NEXCORE_ASR_KEY";
            const withEnv = keyEnv === saved.keyEnv ? saved : store.put("asr", { ...saved, keyEnv }) as AsrConfig;
            secrets.set("asr", input.apiKey);
            upsertEnvFile(keyFilePath, { [keyEnv]: input.apiKey });
            return json(asrView(withEnv));
          }
          return json(asrView(saved));
        }
        if (method === "DELETE" && !id) {
          const config = store.get<AsrConfig>("asr", "asr");
          store.remove("asr", "asr"); secrets.delete("asr"); store.remove("secrets", "asr");
          // .env 里那一行也删掉，别留一个没人认领的密钥。
          if (config?.keyEnv) removeEnvKey(keyFilePath, config.keyEnv);
          return json({ deleted: "asr" });
        }
      }
      if (resource === "projects") {
        if (method === "GET" && !id) {
          const visibleSessions = store.list<Record<string, any>>("sessions").filter(session => session.hidden !== true);
          return json(store.list<Record<string, any>>("projects").map(project => {
            const projectSessions = visibleSessions.filter(session => session.projectId === project.id);
            return {
              ...project,
              sessionCount: projectSessions.length,
              latestSessionAt: projectSessions.reduce((latest, session) => Math.max(latest, Number(session.updatedAt || session.createdAt || 0)), 0)
            };
          }));
        }
        if (method === "POST" && !id) {
          const title = text(input.title, "项目名称", 80);
          let projectWorkspace = "";
          if (typeof input.workspace === "string" && input.workspace.trim()) {
            const picked = checkWorkspace(text(input.workspace, "项目工作区", 500));
            if (!picked.ok) throw new AppError("INVALID_WORKSPACE", picked.reason!, 400);
            projectWorkspace = picked.absolute!;
          } else {
            projectWorkspace = createSessionWorkspace(workspace, title);
          }
          return json(store.put("projects", {
            title,
            workspace: projectWorkspace,
            description: String(input.description || "").trim().slice(0, 500),
            createdAt: Date.now(),
            updatedAt: Date.now()
          }));
        }
        if (method === "PUT" && id) {
          const project = store.require<Record<string, unknown>>("projects", id);
          const next: Record<string, unknown> = { ...project, updatedAt: Date.now() };
          if ("title" in input) next.title = text(input.title, "项目名称", 80);
          if ("description" in input) next.description = String(input.description || "").trim().slice(0, 500);
          if ("workspace" in input) {
            const picked = checkWorkspace(text(input.workspace, "项目工作区", 500));
            if (!picked.ok) throw new AppError("INVALID_WORKSPACE", picked.reason!, 400);
            next.workspace = picked.absolute!;
          }
          return json(store.transaction(() => {
            const saved = store.put("projects", next);
            if (typeof next.workspace === "string") {
              for (const session of store.list<Record<string, any>>("sessions").filter(item => item.projectId === id && item.hidden !== true)) {
                store.put("sessions", { ...session, workspace: next.workspace, updatedAt: Date.now() });
              }
            }
            return saved;
          }));
        }
        if (method === "DELETE" && id) {
          const project = store.require<Record<string, any>>("projects", id);
          const projectSessions = store.list<Record<string, any>>("sessions").filter(session => session.projectId === id);
          const sessionIds = new Set(projectSessions.map(session => String(session.id)));
          const unfinished = store.list<Run>("runs").filter(run => sessionIds.has(run.sessionId) && UNFINISHED_RUN_STATES.includes(run.status));
          if (unfinished.length && input.force !== true) {
            throw new AppError("INVALID_STATE", `这个项目还有 ${unfinished.length} 个没结束的运行，确认后可以一起强制结束并删除`, 409);
          }
          for (const run of unfinished) runtime.interrupt(run.id, true);
          await Promise.all(unfinished.map(run => runtime.settle(run.id)));
          const removedSessions = projectSessions.map(session => ({ id: session.id, ...deleteSession(store, String(session.id)) }));
          store.remove("projects", id);
          const workspaceResult = input.deleteWorkspace === true
            ? removeSessionWorkspace(store, { id: `project:${id}`, workspace: project.workspace }, workspace, dataDir)
            : { deleted: false, path: String(project.workspace || ""), reason: "保留了项目工作区（未勾选删除）" };
          return json({
            deleted: id,
            title: project.title,
            forced: unfinished.length,
            sessions: removedSessions.length,
            removedSessions,
            workspaceDeleted: workspaceResult.deleted,
            workspacePath: workspaceResult.path,
            workspaceReason: workspaceResult.reason
          });
        }
      }
      if (resource === "sessions") {
        // 隐藏会话是子智能体的工作区：轨迹里查得到，但不该出现在侧边栏。
        if (method === "GET" && !id) return json(store.list<{ hidden?: boolean }>("sessions").filter(session => session.hidden !== true));
        if (method === "POST" && !id) {
          // 新对话可以指定工作文件夹（用户要求）。校验放在这里，创建时就报错，
          // 而不是等第一轮跑起来、模型要写文件时才发现目录不存在。
          const projectId = typeof input.projectId === "string" ? text(input.projectId, "项目", 100) : "";
          const project = projectId ? store.require<Record<string, any>>("projects", projectId) : undefined;
          const picked = project
            ? { ok: true as const, absolute: String(project.workspace || "") }
            : input.workspace === undefined || input.workspace === "" ? "" : checkWorkspace(text(input.workspace, "工作目录", 500));
          if (picked && !picked.ok) throw new AppError("INVALID_WORKSPACE", picked.reason!, 400);
          return json(store.put("sessions", {
            title: text(input.title || "新会话", "标题", 100),
            agentId: "assistant",
            workspace: picked ? picked.absolute : "",
            ...(projectId ? { projectId } : {})
          }));
        }
        if (method === "PUT" && id) {
          // 已有对话也可以改工作区：改完之后**新的一轮**用新目录，已经在跑的与跑完的历史不受影响。
          const session = store.require<Record<string, unknown>>("sessions", id);
          // 一个接口管两件事：换工作区与改名字。两者都是「改这个会话自己的字段」，
          // 分成两个端点只会让前端多写一条路径，校验逻辑还要各抄一遍。
          if (!("workspace" in input) && !("title" in input)) throw new AppError("INVALID_INPUT", "请提供 workspace 或 title");
          const next: Record<string, unknown> = { ...session };
          if ("workspace" in input) {
            const picked = input.workspace === "" ? { ok: true as const, absolute: "" } : checkWorkspace(text(input.workspace, "工作目录", 500));
            if (!picked.ok) throw new AppError("INVALID_WORKSPACE", picked.reason!, 400);
            next.workspace = picked.absolute;
          }
          if ("title" in input) next.title = text(input.title, "对话名称", 80);
          return json(store.put("sessions", { ...next, updatedAt: Date.now() }));
        }
        if (method === "GET" && action === "messages") { store.require("sessions", id); return json(store.list("messages").filter(item => item.sessionId === id).sort((a, b) => a.createdAt - b.createdAt)); }
        if (method === "POST" && action === "fork") {
          const source = store.require<Record<string, unknown>>("sessions", id);
          const sourceMessages = store.list<Record<string, unknown>>("messages")
            .filter(item => item.sessionId === id)
            .sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
          const messageId = text(input.messageId, "消息", 200);
          const index = sourceMessages.findIndex(item => item.id === messageId);
          if (index < 0) throw new AppError("NOT_FOUND", "要分支的消息不属于当前对话", 404);
          const selected = sourceMessages[index];
          const cutoff = selected.role === "user" ? index : index + 1;
          const branch = store.put("sessions", {
            title: text(input.title || `${String(source.title || "对话")} · 分支`, "标题", 100),
            agentId: String(source.agentId || "assistant"),
            workspace: String(source.workspace || ""),
            ...(source.projectId ? { projectId: source.projectId } : {}),
            skills: Array.isArray(source.skills) ? source.skills : [],
            parentSessionId: id,
            forkedFromMessageId: messageId,
            forkedAt: Date.now()
          });
          store.transaction(() => {
            for (const item of sourceMessages.slice(0, cutoff)) {
              const { id: originalId, runId, process, ...rest } = item;
              void runId; void process;
              store.put("messages", {
                ...rest,
                sessionId: branch.id,
                citations: Array.isArray(item.citations) ? item.citations : [],
                branchOrigin: { sessionId: id, messageId: originalId, createdAt: Date.now() }
              });
            }
          });
          return json({ session: branch, draft: selected.role === "user" ? String(selected.content || "") : "" });
        }
        /**
         * 从某条消息创建独立分支。用户在 user 消息上点「分支」时，复制它之前的上下文，
         * 并把原文作为 draft 返回，让用户改完再发；assistant 消息则复制到该回答为止。
         * 原会话与分支会话共享工作区和技能，但不共享运行记录。
         */
        if (method === "POST" && action === "fork") {
          const source = store.require<Record<string, unknown>>("sessions", id);
          const sourceMessages = store.list<Record<string, unknown>>("messages")
            .filter(item => item.sessionId === id)
            .sort((a, b) => Number(a.createdAt) - Number(b.createdAt));
          const messageId = text(input.messageId, "消息", 200);
          const index = sourceMessages.findIndex(item => item.id === messageId);
          if (index < 0) throw new AppError("NOT_FOUND", "要分支的消息不属于当前对话", 404);
          const selected = sourceMessages[index];
          const cutoff = selected.role === "user" ? index : index + 1;
          const branch = store.put("sessions", {
            title: text(input.title || `${String(source.title || "对话")} · 分支`, "标题", 100),
            agentId: String(source.agentId || "assistant"),
            workspace: String(source.workspace || ""),
            ...(source.projectId ? { projectId: source.projectId } : {}),
            skills: Array.isArray(source.skills) ? source.skills : [],
            parentSessionId: id,
            forkedFromMessageId: messageId,
            forkedAt: Date.now()
          });
          store.transaction(() => {
            for (const item of sourceMessages.slice(0, cutoff)) {
              const { id: originalId, runId, process, ...rest } = item;
              void runId; void process;
              store.put("messages", {
                ...rest,
                sessionId: branch.id,
                citations: Array.isArray(item.citations) ? item.citations : [],
                branchOrigin: { sessionId: id, messageId: originalId, createdAt: Date.now() }
              });
            }
          });
          return json({ session: branch, draft: selected.role === "user" ? String(selected.content || "") : "" });
        }
        if (method === "DELETE" && id) {
          const session = store.require<Record<string, unknown>>("sessions", id);
          /**
           * 正在跑的运行不能连坐删掉：它的下一步还会往这个会话上写事件与消息，
           * 删到一半等于留下一堆指向不存在会话的孤儿记录。要删就先终止。
           *
           * 但「先终止」不能变成用户的死路：卡在等待审批、已暂停的运行以前会永久挡住删除，
           * 而它们恰恰是没人再管的那种。所以 force 时由服务端自己把它们结束掉，再照常删干净。
           */
          const unfinished = store.list<Run>("runs").filter(run => run.sessionId === id && UNFINISHED_RUN_STATES.includes(run.status));
          if (unfinished.length && input.force !== true) throw new AppError("INVALID_STATE", `这个对话还有 ${unfinished.length} 个没结束的运行，确认后可以一起强制结束并删除`, 409);
          for (const run of unfinished) runtime.interrupt(run.id, true);
          await Promise.all(unfinished.map(run => runtime.settle(run.id)));
          const removed = deleteSession(store, id);
          const workspaceResult = input.deleteWorkspace === true
            ? removeSessionWorkspace(store, session, workspace, dataDir)
            : { deleted: false, path: String(session.workspace || workspace), reason: "保留了工作区（未勾选删除）" };
          return json({
            deleted: id, title: session.title, forced: unfinished.length, ...removed,
            workspaceDeleted: workspaceResult.deleted, workspacePath: workspaceResult.path, workspaceReason: workspaceResult.reason
          });
        }
      }
      if (path === "/api/chat" && method === "POST") {
        // 图片先落库再建运行：运行上只留 id（GET /api/runs 会把所有运行一次性返回，
        // 把 base64 挂在运行上等于每次轮询都搬几 MB）。落库之后如果建运行失败
        // （比如选的模型没声明图像理解能力），要把刚落的这几条清掉，不留孤儿记录。
        const attachmentIds = parseAttachments(input.attachments).map(item =>
          store.put("attachments", { name: item.name, mime: item.mime, bytes: item.bytes, dataUrl: item.dataUrl }).id
        );
        /**
         * 对话里上传的文档：界面已经在浏览器里转成 Markdown/纯文本（Word/Excel/PPT/PDF/HTML…）。
         * 服务端只接收文本，最多 6 份、每份 20 万字符；运行上只存 id，正文在 files 集合里，
         * 进入上下文时再按每份 2 万字、总计 5 万字注入（见 runtime.initialContext）。
         */
        const fileIds: string[] = [];
        try {
          for (const item of (Array.isArray(input.files) ? input.files.slice(0, 6) : [])) {
            // 新链路：界面先把每份文件单独 POST /api/files 落库，/chat 只带 id。
            // 这样长文件不会把整个聊天请求撑大（用户遇到的 Failed to fetch 就是这条路径引起的）。
            if (typeof item === "string") {
              const stored = store.require<FileAttachment>("files", text(item, "文件 id", 100));
              if (!fileIds.includes(stored.id)) fileIds.push(stored.id);
              continue;
            }
            const name = text((item as Record<string, unknown>)?.name, "文件名", 120);
            const content = text((item as Record<string, unknown>)?.content, "文件内容", 200000);
            if (!content.trim()) throw new AppError("INVALID_INPUT", `文件「${name}」没有可读文本内容`, 400);
            const inlineReader = typeof (item as Record<string, unknown>)?.reader === "string" ? String((item as Record<string, unknown>).reader).slice(0, 100) : "";
            fileIds.push(store.put("files", {
              name, mime: text((item as Record<string, unknown>)?.mime || "text/markdown", "文件类型", 80),
              characters: content.length, content,
              ...(inlineReader ? { reader: inlineReader } : {}),
              ocr: (item as Record<string, unknown>)?.ocr === true,
              warnings: Array.isArray((item as Record<string, unknown>)?.warnings) ? ((item as Record<string, unknown>).warnings as unknown[]).map(String).slice(0, 20) : []
            }).id);
          }
          const requestedAccessMode = typeof input.accessMode === "string" ? input.accessMode as AccessMode : undefined;
          const requestedProviderId = input.providerId ? text(input.providerId, "供应商", 100) : undefined;
          if (requestedProviderId && requestedProviderId !== FREE_AUTO) {
            const selected = store.get<Provider>("providers", requestedProviderId);
            if (selected) await syncProviderContext(selected);
          }
          const run = runtime.create({
            message: text(input.message, "消息", 40000),
            sessionId: input.sessionId ? text(input.sessionId, "会话", 100) : undefined,
            projectId: input.projectId ? text(input.projectId, "项目", 100) : undefined,
            agentId: input.agentId ? text(input.agentId, "智能体", 100) : undefined,
            providerId: requestedProviderId,
            attachments: attachmentIds,
            files: fileIds,
            // 每轮都带工作区：新建对话时由界面选，已有对话由会话上记着的那份兜底（runtime 里再校验一次）。
            workspace: typeof input.workspace === "string" && input.workspace ? text(input.workspace, "工作目录", 500) : undefined,
            // 手机端“完全权限”只允许电脑总工作区，不能把桌面端的 full 语义从网络上带进来。
            accessMode: mobileDeviceId && requestedAccessMode === "full" ? "root" : requestedAccessMode,
            computerMode: input.computerMode === true
          }, String(req.headers["idempotency-key"] || "").slice(0, 200));
          return json(publicRun(run), 202);
        } catch (error) {
          for (const id of attachmentIds) store.remove("attachments", id);
          for (const id of fileIds) store.remove("files", id);
          throw error;
        }
      }
      if (path === "/api/file-read/status" && method === "GET") {
        try {
          return json(await fileReadStatus());
        } catch (error) {
          return json({ available: false, url: "", engine: "NexcoreFileRead", version: "", reason: error instanceof Error ? error.message : "地址无效" });
        }
      }
      if (path === "/api/file-read/convert" && method === "POST") return json(await fileRead(req));
      if (resource === "files") {
        if (method === "POST" && !id) {
          const name = text(input.name, "文件名", 120);
          const content = text(input.content, "文件内容", 200000);
          if (!content.trim()) throw new AppError("INVALID_INPUT", "文件没有可读文本内容", 400);
          const reader = typeof input.reader === "string" && input.reader.trim() ? input.reader.trim().slice(0, 100) : "";
          const saved = store.put("files", {
            name, mime: text(input.mime || "text/markdown", "文件类型", 80),
            characters: content.length, content,
            ...(reader ? { reader } : {}),
            ocr: input.ocr === true,
            warnings: Array.isArray(input.warnings) ? input.warnings.map(String).slice(0, 20) : []
          }) as FileAttachment;
          return json({ id: saved.id, name: saved.name, characters: saved.characters, reader: saved.reader, ocr: saved.ocr, warnings: saved.warnings });
        }
        if (method === "GET" && id) return json(store.require<FileAttachment>("files", id));
        if (method === "DELETE" && id) { store.remove("files", id); return json({ deleted: id }); }
      }
      if (resource === "attachments") {
        /**
         * 取原始字节：界面要把它当图片显示，就必须拿到**真的图片字节**。
         *
         * 这个接口原来只有下面那条返回 JSON 的（记录里带 data URL）。界面照着「带鉴权取二进制」
         * 的写法去取，拿回来的是 JSON 文本，塞给 <img> 自然一张都显示不出来——
         * 用户看到的就是「上传图片发送出去后就不显示了」（输入框里那张是内存里的 data URL，
         * 所以发送之前一直好好的）。补上这条 /raw，两边就对齐了。
         */
        if (method === "GET" && id && action === "raw") {
          const attachment = store.require<Attachment>("attachments", id);
          const dataUrl = String(attachment.dataUrl || "");
          // 公网图片地址（用户直接贴 URL 的那种）不转存：重定向过去就行。
          if (/^https?:\/\//i.test(dataUrl)) { res.writeHead(302, { Location: dataUrl }); res.end(); return; }
          const matched = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(dataUrl);
          if (!matched) throw new AppError("INVALID_ATTACHMENT", "这条附件的地址格式不认识，取不出图片字节", 400);
          const bytes = matched[2] ? Buffer.from(matched[3], "base64") : Buffer.from(decodeURIComponent(matched[3]), "utf8");
          res.writeHead(200, {
            "Content-Type": attachment.mime || matched[1] || "application/octet-stream",
            "Content-Length": bytes.length,
            // 附件在本机、内容不会变，让浏览器自己缓存一会儿：翻历史对话时不必反复回传几百 KB。
            "Cache-Control": "private, max-age=3600"
          });
          res.end(bytes);
          return;
        }
        if (method === "GET" && id) return json(store.require<Attachment>("attachments", id));
        if (method === "DELETE" && id) { store.remove("attachments", id); return json({ deleted: id }); }
      }
      if (resource === "runs") {
        /**
         * 轻量摘要：运行进行中每 2.5 秒拉一次，所以**不带** process / checkpoint。
         * 全量 /api/runs 里一次运行的过程记录能到几百 KB，拿它当轮询源等于每两秒搬一遍全文——
         * 而轮询这一路只要状态、步数、token、花费这几项。
         */
        // 注意：/api/runs/summary 的 summary 落在 **id** 这一段，不是 action。
        if (method === "GET" && id === "summary" && !action) return json(store.list<Run>("runs").map(run => ({
          id: run.id, sessionId: run.sessionId, status: run.status, kind: run.kind, model: run.model,
          steps: run.steps, tokens: run.tokens, cost: run.cost, providerId: run.providerId,
          startedAt: run.startedAt, endedAt: run.endedAt,
          parentRunId: (run as Run & { parentRunId?: string }).parentRunId || "",
          title: String(run.input || "").replace(/\s+/g, " ").slice(0, 60),
          error: run.error ? String(run.error).slice(0, 200) : ""
        })));
        if (method === "GET" && !id) return json(store.list<Run>("runs").map(publicRun));
        const run = store.require<Run>("runs", id);
        if (method === "GET" && !action) return json(publicRun(run));
        /**
         * 读一份文件预览（回答里的路径点开后看内容用）。
         *
         * 只读、只读文本、只读工作区内的：二进制文件只回报大小与类型，不往界面搬字节——
         * 界面上真正要「用默认程序打开」时走的是桌面壳的 shell.openPath，那条路有自己的校验。
         */
        if (method === "GET" && action === "file") {
          const run = store.require<Run>("runs", id);
          const asked = String(url.searchParams.get("path") || "").trim();
          if (!asked) throw new AppError("INVALID_INPUT", "要打开哪个文件：path 不能空着", 400);
          const absolute = workspaceFile(runtime.toolWorkspaceOf(run), asked, runtime.accessModeOf(run) === "full");
          if (!existsSync(absolute)) throw new AppError("NOT_FOUND", `工作区里没有这个文件：${asked}`, 404);
          const info = statSync(absolute);
          if (info.isDirectory()) throw new AppError("INVALID_INPUT", "这是一个目录，不是文件", 400);
          const LIMIT = 512 * 1024;
          const bytes = Math.min(info.size, LIMIT);
          const handle = openSync(absolute, "r");
          const buffer = Buffer.alloc(bytes);
          try { readSync(handle, buffer, 0, bytes, 0); } finally { closeSync(handle); }
          // 二进制识别只看开头：NUL 字节是最省事也最准的判据，够用了。
          const binary = buffer.subarray(0, Math.min(bytes, 4096)).includes(0);
          return json({
            path: asked, absolute, workspace: runtime.toolWorkspaceOf(run), name: absolute.split(sep).at(-1) || asked, bytes: info.size,
            allowExternal: runtime.accessModeOf(run) === "full",
            truncated: info.size > LIMIT, binary,
            ...(binary ? {} : { text: decodeText(buffer) })
          });
        }
        if (method === "GET" && action === "trace") return json(store.trace(id));
        if (action === "context") {
          if (method === "GET") return json(runtime.contextDetail(id));
          if (method === "POST" && parts[4] === "restore") return json(runtime.restoreContext(id, text(input.versionId, "版本", 100)));
        }
        if (method === "GET" && action === "journal") return json({ events: store.trace(id), receipts: store.list("receipts").filter(item => item.runId === id), approvals: store.list("approvals").filter(item => item.runId === id) });
        if (method === "POST" && action === "memory") {
          if (run.status !== "completed") throw new AppError("INVALID_STATE", "仅已完成的运行可提炼记忆", 409);
          if (store.settings().memoryMode !== "write") throw new AppError("MEMORY_READ_ONLY", "记忆当前为只读或已关闭；改为「读写」后才能提炼写入", 409);
          await runtime.consolidate([run], AbortSignal.timeout(120000), { force: true });
          return json(store.list<MemoryLog>("memory_log").find(item => item.runId === id) || { created: 0, note: "未产生提炼记录，请检查记忆开关与该智能体的排除设置" });
        }
        if (method === "GET" && action === "stream") {
          const after = Number(url.searchParams.get("after") || req.headers["last-event-id"] || 0);
          if (!Number.isSafeInteger(after) || after < 0) throw new AppError("INVALID_INPUT", "事件游标无效");
          res.writeHead(200, { "Content-Type": "text/event-stream", "Connection": "keep-alive", "X-Accel-Buffering": "no" });
          /**
           * 写入必须按「这条连接随时可能已经结束」来处理。
           *
           * 三条都是真崩溃换来的：
           * 1. `res.write` 的返回值只表示「缓冲满了」，**不是写失败**。原先写满就 `res.end()`，
           *    而回放 backlog 的 for 循环还在继续，下一次 write 抛 ERR_STREAM_WRITE_AFTER_END ——
           *    那个异常发生在请求处理器里，没人接，**整个服务进程直接退出**。
           *    一轮几十次工具调用的长会话就够触发（tool.result 每条写 1800 字符），
           *    而客户端每次打开会话都会从 0 重放整条事件历史。宁可让 Node 在内存里排队，
           *    也不要在这里主动断流。
           * 2. 事件是异步从 store 推过来的，写的时候 socket 可能早就没了（关标签页、切会话、
           *    开另一个运行都会 abort），所以每次写之前都要看 writableEnded / destroyed。
           * 3. 心跳与写入都要能被 stop 收干净，且 stop 要幂等——close 与 error 会各来一次。
           */
          let last = after, closed = false;
          let heartbeat: ReturnType<typeof setInterval> | undefined;
          const frame = (event: RunEvent) => `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
          const send = (event: RunEvent) => {
            if (closed || event.id <= last) return;
            last = event.id;
            if (res.writableEnded || res.destroyed) return stop();
            try { res.write(frame(event)); } catch { stop(); }
          };
          const stop = () => {
            if (closed) return;
            closed = true;
            if (heartbeat) clearInterval(heartbeat);
            store.events.off(id, send); streams.delete(res);
          };
          const write = (chunk: string) => {
            if (closed) return;
            if (res.writableEnded || res.destroyed) return stop();
            try { res.write(chunk); } catch { stop(); }
          };
          store.events.on(id, send); streams.add(res);
          const backlog = store.trace(id, after);
          for (const event of backlog) send(event);
          heartbeat = setInterval(() => write(": heartbeat\n\n"), 15000);
          res.on("close", stop); res.on("error", stop); return;
        }
        if (method === "POST" && action === "steer") return json(runtime.steer(id, text(input.message, "补充要求", 8000)));
        if (method === "POST" && action === "steer") return json(runtime.steer(id, text(input.message, "补充要求", 8000)));
        if (method === "POST" && action === "interrupt") return json(publicRun(runtime.interrupt(id, input.cancel === true)));
        if (method === "POST" && action === "recover") return json(publicRun(runtime.recover(id)));
        if (method === "POST" && action === "replay") {
          // 回放（BLD-014）：用这次运行的原始输入重跑，便于复现问题。
          // 定义直接用运行里保存的那份快照——复现的前提是条件一致，所以不读当前工作流（它可能已经被改过）。
          if (!run.input) throw new AppError("INVALID_STATE", "这次运行没有可重放的输入", 409);
          const breakpoints = nodeIds(input.breakpoints, run.definition);
          const replayed = runtime.create({ message: run.input, sessionId: run.sessionId, agentId: run.agentId, providerId: run.providerId, definition: run.definition, kind: run.kind, breakpoints, workspace: runtime.workspaceOf(run), accessMode: run.accessMode, computerMode: run.computerMode });
          store.event(replayed.id, "run.replay", { sourceRunId: id, definitionVersion: run.definition?.version ?? null, kind: run.kind, breakpoints });
          return json(publicRun(replayed), 202);
        }
        if (method === "POST" && action === "approve") {
          if (!["approved", "denied"].includes(String(input.decision))) throw new AppError("INVALID_INPUT", "审批决定无效");
          /**
           * remember 决定这次批准记住多远：
           * - once（默认）：只批这一次，和以前一样；
           * - run：这个工具在本对话内不再询问（重启即失效）；
           * - always：写进白名单，设置页可见、可随时撤销。
           * 三种都是用户在审批卡片上亲手点的，不接受别的写法——它是绕过「审批绑定具体内容」的开关，
           * 含混的值必须直接报错而不是落一个默认值。
           */
          const remember = input.remember === undefined ? "once" : String(input.remember);
          if (!["once", "run", "always"].includes(remember)) throw new AppError("INVALID_INPUT", "审批记住范围无效：只能是 once、run 或 always");
          return json(publicRun(runtime.approve(id, text(input.approvalId, "审批标识", 200), input.decision as "approved" | "denied", remember as "once" | "run" | "always")));
        }
      }
      if (resource === "agents") {
        if (method === "GET") return json(store.agents());
        if (method === "POST" && action === "run") return json(publicRun(runtime.create({ message: text(input.message, "消息", 40000), agentId: id })));
        if (method === "POST") {
          const old = id ? store.require<AgentDefinition>("agents", id) : undefined;
          const data = { id: old?.id, name: text(input.name, "名称", 80), role: text(input.role, "角色", 120), instructions: text(input.instructions, "指令", 8000), tools: requiredArray(input.tools || [], "工具", TOOLS.map(tool => tool.name)), providerId: typeof input.providerId === "string" ? input.providerId : "", knowledge: input.knowledge !== false };
          if (data.providerId) store.require("providers", data.providerId);
          return json(store.transaction(() => { const saved = store.put("agents", data); store.put("agent_versions", { agentId: saved.id, definition: saved }); return saved; }));
        }
      }
      if (resource === "kb") {
        if (method === "GET" && !id) return json(store.list("documents").map(({ content, ...doc }) => doc));
        if (method === "GET" && id && action === "versions") return json(store.documentVersions(id));
        if (method === "GET" && id) return json(store.require("documents", id));
        if (method === "POST" && id === "import") return json(store.importDocument(text(input.title, "标题", 200), text(input.content, "文档正文", 1_000_000)));
        if (method === "POST" && id === "search") return json(store.search(text(input.query, "检索词", 500)));
        if (method === "PUT" && id) {
          const baseVersion = Number(input.baseVersion);
          if (!Number.isInteger(baseVersion) || baseVersion < 1) throw new AppError("INVALID_INPUT", "baseVersion 必须是当前文档版本号");
          const author = typeof input.author === "string" && input.author.trim() ? input.author.trim().slice(0, 80) : "本机用户";
          return json(store.updateDocument(id, text(input.title, "标题", 200), text(input.content, "文档正文", 1_000_000), baseVersion, author));
        }
        if (method === "DELETE" && id) { store.require("documents", id); store.transaction(() => { store.db.prepare("DELETE FROM chunks WHERE doc_id=?").run(id); store.remove("documents", id); }); return json({ deleted: id }); }
      }
      if (resource === "memory") {
        if (method === "GET" && id === "log") return json(store.list<MemoryLog>("memory_log"));
        if (method === "GET" && id === "recall") return json(store.recallLogs(100, url.searchParams.get("workspace") || undefined));
        if (method === "GET" && id === "graph") {
          const graphWorkspace = url.searchParams.get("workspace") || workspace;
          return json({ workspace: graphWorkspace, nodes: store.memoryNodes(graphWorkspace), edges: store.memoryEdges(graphWorkspace) });
        }
        // /api/memory/trash 是被淘汰的记忆——「trash」当成特殊 id 在这里分流，不让它落到下面的 memory 通配 GET。
        // 写入端只在运行时淘汰管线里：手工 POST 不会创建 trash 记录，避免误造假数据。
        if (id === "trash") {
          if (method === "GET") return json(store.list<MemoryTrash>("memory_trash").sort((a, b) => b.evictedAt - a.evictedAt));
          if (method === "DELETE") { for (const item of store.list<MemoryTrash>("memory_trash")) store.remove("memory_trash", item.id); return json({ cleared: store.list<MemoryTrash>("memory_trash").length === 0 }); }
        }
        if (method === "GET") return json(store.list<MemoryRecord>("memory").filter(item => item.status !== "deleted"));
        if (method === "POST") {
          const content = text(input.content, "记忆", 4000);
          const reason = sensitive(content);
          if (reason) throw new AppError("SECRET_DENIED", `记忆不可包含疑似敏感信息（${reason}）`);
          if (!["L1", "L2", "L3"].includes(String(input.layer))) throw new AppError("INVALID_INPUT", "请选择 L1、L2 或 L3");
          if (id) store.require("memory", id);
          const previous = id ? store.get<MemoryRecord>("memory", id) : undefined;
          const targetWorkspace = text(input.workspace || previous?.workspace || workspace, "工作区", 500);
          const checked = checkWorkspace(targetWorkspace);
          if (!checked.ok) throw new AppError("INVALID_WORKSPACE", checked.reason || "工作区无效");
          const status = input.status === "suppressed" ? "suppressed" : "active";
          const importanceValue = Number(input.importance);
          const record = store.put("memory", {
            id: id || undefined,
            topic: text(input.topic, "主题", 100),
            layer: input.layer,
            content,
            source: previous?.source || "用户手动确认",
            confidence: previous?.confidence ?? 1,
            importance: Number.isFinite(importanceValue) ? Math.max(0, Math.min(10, importanceValue)) : importanceFor({ topic: String(input.topic), layer: input.layer as MemoryRecord["layer"], content, confidence: 1 }),
            pinned: typeof input.pinned === "boolean" ? input.pinned : shouldPin({ topic: String(input.topic), layer: input.layer as MemoryRecord["layer"], content, confidence: 1 }) || Boolean(previous?.pinned),
            status,
            useCount: previous?.useCount ?? 0,
            accessCount: previous?.accessCount ?? 0,
            lastAccessedAt: previous?.lastAccessedAt,
            sourceRunId: previous?.sourceRunId,
            sourceMessageId: previous?.sourceMessageId,
            sourceReceiptId: previous?.sourceReceiptId,
            validFrom: previous?.validFrom || Date.now(),
            validTo: previous?.validTo,
            workspace: checked.absolute
          }) as MemoryRecord;
          const graph = graphForMemory(record);
          store.replaceMemoryGraph(record.id, graph.nodes, graph.edges);
          const project = runtime.persistProjectMemory(checked.absolute!);
          return json({ ...record, project });
        }
        if (method === "DELETE" && id) {
          const item = store.require<MemoryRecord>("memory", id);
          store.put("memory", { ...item, status: "deleted", pinned: false, validTo: Date.now() });
          if (item.workspace) runtime.persistProjectMemory(item.workspace);
          return json({ deleted: id, soft: true });
        }
      }
      if (resource === "workflows" || resource === "crews") {
        const collection = resource;
        // 只匹配「列全部工作流」；带 id 的路径交给下面的 action 分支，否则 versions/run 会被这里吞掉。
        if (method === "GET" && !id) return json(store.list(collection));
        if (method === "POST" && action === "run") {
          const definition = store.require<Workflow>(collection, id);
          return json(publicRun(runtime.create({ message: text(input.message, "任务输入", 40000), definition, kind: resource === "crews" ? "crew" : "workflow", providerId: typeof input.providerId === "string" ? input.providerId : undefined, breakpoints: nodeIds(input.breakpoints, definition) })), 202);
        }
        if (method === "POST" && action === "nodes" && parts[5] === "trial") {
          const definition = store.require<Workflow>(collection, id);
          const index = number(Number(parts[4]), "节点序号", 0, definition.nodes.length - 1);
          // 起点默认就是目标节点（只跑这一个）；给了 from 就从那里一路串行跑过来，上限卡在目标节点。
          const from = input.from === undefined || input.from === null || input.from === "" ? index : number(Number(input.from), "起始节点序号", 0, index);
          return json(await runtime.nodeTrial(definition, index, text(input.input ?? "样本输入", "样本输入", 20000), typeof input.previous === "string" ? input.previous.slice(0, 20000) : "", typeof input.providerId === "string" && input.providerId ? input.providerId : undefined, from));
        }
        if (method === "GET" && action === "versions") {
          const current = store.require<Workflow>(collection, id);
          const versions = store.list<WorkflowVersion>("workflow_versions").filter(item => item.workflowId === id && item.collection === collection);
          // 不带版本号时列出版本清单；带版本号时返回该版本定义与「相对当前」的差异。
          if (parts[4]) {
            const version = versions.find(item => item.id === parts[4]);
            if (!version) throw new AppError("NOT_FOUND", "版本不存在或不属于此工作流", 404);
            return json({ id: version.id, createdAt: version.createdAt, definition: version.definition, diff: diffWorkflow(version.definition, current) });
          }
          return json(versions.map(item => ({ id: item.id, version: item.definition.version, name: item.definition.name, nodes: item.definition.nodes.length, createdAt: item.createdAt })).sort((a, b) => b.version - a.version));
        }
        if (method === "POST" && action === "restore") {
          const version = store.require<WorkflowVersion>("workflow_versions", text(input.versionId, "版本", 100));
          if (version.workflowId !== id || version.collection !== collection) throw new AppError("INVALID_VERSION", "版本不属于此工作流");
          const restored = version.definition as Workflow;
          const current = store.require<Workflow>(collection, id);
          const saved = store.put(collection, { ...restored, id, version: current.version + 1 });
          store.put("workflow_versions", { workflowId: id, collection, definition: saved }); return json(saved);
        }
        if (method === "POST" && !action) {
          const old = id ? store.require<Workflow>(collection, id) : undefined;
          const value = { name: input.name, nodes: input.nodes };
          validateWorkflow(value);
          // 节点上绑的智能体必须真的还在：画布只能选现有的，但**删除一个智能体之后**老流程会留下悬空 id。
          // 那种情况下运行到那一步才报错太晚（前序节点的费用已经花了），所以保存时就问清楚。
          for (const node of (value as Workflow).nodes) if (node.agentId) store.require<AgentDefinition>("agents", node.agentId);
          const saved = store.put(collection, { ...value, id: old?.id, version: (old?.version || 0) + 1 });
          store.put("workflow_versions", { workflowId: saved.id, collection, definition: saved }); return json(saved);
        }
      }
      if (path === "/api/capabilities") {
        /**
         * 能力目录（借鉴 toolknit「工具与 MCP 能力一一对应」）：把内置工具、MCP 服务与技能模板
         * 聚成一张可审查的清单。工具部分直接读统一注册表（文档 7.2），所以目录与运行时看到的是
         * 同一份能力，不会出现两套说法。
         */
        const tools = registry(store);
        return json({
          tools,
          sources: SOURCES.map(item => {
            const items = tools.filter(tool => tool.source === item.source);
            return {
              ...item,
              enabled: sourceEnabled(store, item.source),
              count: items.length,
              enabledCount: items.filter(tool => tool.enabled).length,
              lastUsedAt: items.reduce<number | null>((latest, tool) => tool.health.lastUsedAt && (!latest || tool.health.lastUsedAt > latest) ? tool.health.lastUsedAt : latest, null)
            };
          }),
          skills: CATALOG.map(plugin => ({ id: plugin.id, name: plugin.name, description: plugin.description, category: plugin.category, version: plugin.version, permissions: plugin.permissions, source: "技能模板", installed: Boolean(store.get("plugins", plugin.id)), enabled: store.get("plugins", plugin.id)?.enabled || false })),
          /**
           * 工作流「工具节点」能挑的工具。
           *
           * 由服务端给出而不是界面自己按 scope 猜：能进流程的工具是运行时白名单决定的
           * （只读、且真的走 executeTool 那条实现），界面照抄一份迟早会跟白名单分叉——
           * 分叉的表现就是「画布上选得出来，一运行就报错」。
           */
          flowTools: [...FLOW_TOOL_NODES],
          asr: asrView(store.get<AsrConfig>("asr", "asr"))
        });
      }
      if (resource === "tools") {
        // 文档 1212：工具目录返回来源与健康度；1212 与 1431 是同一份注册表，不另起一套。
        if (method === "GET" && id === "catalog") return json(registry(store));
        if (method === "POST" && id === "sources" && action) {
          // 按来源批量停用（TOOL-024）。停用是即时生效的开关，不是删除：随时可以再打开。
          const source = SOURCES.find(item => item.source === action);
          if (!source) throw new AppError("INVALID_INPUT", "来源只能是 builtin、plugin 或 mcp");
          if (typeof input.enabled !== "boolean") throw new AppError("INVALID_INPUT", "enabled 须为布尔值");
          const saved = store.put("tool_sources", { id: source.source, enabled: input.enabled });
          store.event("audit", "tools.source", { source: source.source, enabled: input.enabled, tools: registry(store).filter(tool => tool.source === source.source).length });
          return json({ ...source, enabled: Boolean(saved.enabled) });
        }
      }
      if (resource === "toolbox") {
        /**
         * 工具箱直调（P-02：同一份工具定义同时服务图形界面与智能体）：不经模型、不建运行，
         * 就是「用户自己按一下按钮」。放行范围按实现表把关而不是按分组名——分组是给人看的，
         * 以后有人把带副作用的工具放进同一分组，按分组放行会让这里静默变成绕过审批的写文件通道。
         */
        if (method === "POST" && id) {
          if (!computeOf(id)) throw new AppError("TOOL_DENIED", "该工具不支持直接调用，请通过智能体或工作流执行", 403);
          // 来源停用是全局的：目录里说「内置工具已停用」，工具箱就不能还照跑，
          // 否则那个开关只是把工具从模型面前藏起来，而不是真的关掉。
          if (!sourceEnabled(store, "builtin")) throw new AppError("TOOL_SOURCE_DISABLED", "内置工具来源已在能力目录里停用，请先启用", 403);
          // 先校验再计时：参数填错是用户输入问题，不该记进工具自己的失败率。
          const tool = validateTool(id, input);
          const started = Date.now();
          let result: unknown;
          // 同一份 timeout 元数据在工具箱这条路径上也生效（P-02：一个工具只定义一次，
          // 换个入口就换个行为等于声明元数据失效）。
          try { result = await withTimeout(id, timeoutOf(tool, store.settings().toolTimeoutMs), executeTool(store, workspace, id, input)); }
          catch (error) {
            store.put("receipts", { id: `toolbox:${randomUUID()}`, runId: "toolbox", tool: id, result: { error: error instanceof Error ? error.message : "工具执行失败" }, duration: Date.now() - started });
            throw error;
          }
          const duration = Date.now() - started;
          // 工具箱调用也落回执：能力目录的「最近使用 / 失败率 / 平均耗时」读的就是这张表，
          // 换个入口不该在目录里看不到。秘密类结果过同一处脱敏。
          store.put("receipts", { id: `toolbox:${randomUUID()}`, runId: "toolbox", tool: id, result: redact(id, result), duration });
          return json({ tool: id, duration, result });
        }
      }
      if (path === "/api/marketplace/plugins") {
        /**
         * 目录 = 内置模板 + 已安装但不在内置目录里的（也就是用户自己上传的）。
         * 只返回内置那三条的话，上传的技能装进去了却在列表里看不见——用户会以为上传失败。
         */
        const builtin = CATALOG.map(({ resourceRoot, ...plugin }) => ({
          ...plugin, source: "内置模板",
          installed: Boolean(store.get("plugins", plugin.id)),
          enabled: store.get("plugins", plugin.id)?.enabled || false
        }));
        const known = new Set(CATALOG.map(plugin => plugin.id));
        const local = store.list<Record<string, unknown>>("plugins").filter(item => !known.has(String(item.id)))
          .map(item => ({
            id: String(item.id), name: String(item.name || ""), description: String(item.description || ""),
            category: String(item.category || "本地上传"), version: String(item.version || "0.0.0"),
            permissions: Array.isArray(item.permissions) ? item.permissions : [],
            tools: Array.isArray(item.tools) ? item.tools : [],
            whenToUse: String(item.whenToUse || ""), author: String(item.author || ""),
            fileName: String(item.fileName || ""), resources: Array.isArray(item.resources) ? item.resources.map((resource: Record<string, unknown>) => ({ path: String(resource.path || ""), bytes: Number(resource.bytes) || 0, binary: resource.binary === true })) : [],
            source: "本地上传", installed: true, enabled: item.enabled !== false,
            // 记录里有资源、磁盘上目录却不在：界面要直说「文件缺失，请重新上传」，
            // 否则用户只会看到「技能装了但模型读不到它的参考文件」，无从判断该做什么。
            filesMissing: !existsSync(join(dataDir, "skills", String(item.id)))
          }));
        return json([...builtin, ...local]);
      }
      /**
       * 本地上传技能包（文档 6.1：技能 = 一份 SKILL.md 加可选资源目录）。
       *
       * 三件事刻意这么做：
       * 1. **压缩包在浏览器里解开**，这里只收抽出来的文本——与知识库导入同一个口径：
       *    原文件不上传，服务端不碰二进制，也就不存在「解压到磁盘」这条会踩 Zip Slip 的路。
       *    即便如此，路径仍然校验一遍（不许绝对路径、不许 `..`）：不解压不等于可以不看。
       * 2. **先预检再安装**（文档 6.4 的发现/预检/安装三阶段）：`dryRun` 只解析并回报
       *    解析出的元数据、权限与告警，用户确认后才真的落库。预检里报的问题，安装时会一模一样地再报一次
       *    ——解析是纯函数，两次调用结果必然一致。
       * 3. **装了也不执行**：技能是纯文本，界面上的开关只决定它出现在不出现于技能索引、
       *    能不能用 /技能名 唤起。包里的资源文件只存下来供查看，一个字节都不会被执行。
       */
      if (resource === "plugins" && id === "upload" && method === "POST") {
        const files = Array.isArray(input.files)
          ? (input.files as { path?: unknown; text?: unknown; base64?: unknown }[]).map(item => ({ path: String(item?.path ?? ""), ...(typeof item?.base64 === "string" ? { base64: item.base64 } : { text: String(item?.text ?? "") }) }))
          : null;
        if (!files) throw new AppError("INVALID_INPUT", "请提供从压缩包里抽出的文件列表");
        const knownTools = registry(store).filter(tool => tool.source === "builtin").map(tool => tool.name);
        const parsed = parseSkillPackage(files, knownTools);
        const preview = {
          fileName: typeof input.fileName === "string" ? input.fileName.slice(0, 200) : "",
          name: parsed.meta.name, description: parsed.meta.description, whenToUse: parsed.meta.whenToUse,
          version: parsed.meta.version, author: parsed.meta.author,
          tools: parsed.meta.tools, permissions: parsed.meta.permissions,
          bodyBytes: Buffer.byteLength(parsed.body, "utf8"),
          bodyPreview: parsed.body.slice(0, 600),
          resources: parsed.resources.map(item => ({ path: item.path, bytes: item.bytes, binary: item.binary })),
          warnings: parsed.warnings
        };
        if (input.dryRun === true) return json({ ...preview, installed: false, dryRun: true });

        /**
         * id 用名字的哈希，而不是 `local:名字`：这个 id 会出现在 /api/plugins/<id>/toggle 与
         * DELETE /api/plugins/<id> 的**路径**里，而路由是按未解码的 pathname 切的——
         * 中文与冒号在路径段里会被百分号编码，落到 store 上就找不到那条记录。
         * 用哈希既安全又天然幂等：同名重传就是覆盖同一条，不会越装越多。
         */
        const localId = "local-" + createHash("sha256").update(parsed.meta.name).digest("hex").slice(0, 16);
        /**
         * 资源**落盘**，不进数据库记录。
         *
         * 一开始是把资源正文直接塞进 plugins 记录里的，那样一旦放开文件数就会出问题：
         * `store.list("plugins")` 每次调用都要把整行 JSON 解析一遍，而技能商城、/plugins
         * 与上传预检都要调它——一个 30 MB 的技能包会让每次列表请求都解析 30 MB。
         * 所以正文写到 `<数据目录>/skills/<id>/<包内路径>`，记录里只留路径与字节数；
         * 要看内容时走按需读取接口。这也更贴近文档 6.2 第 3 条「资源按引用路径按需加载，不预读」。
         */
        const skillRoot = join(dataDir, "skills", localId);
        mkdirSync(dirname(skillRoot), { recursive: true });
        const stage = mkdtempSync(join(dataDir, "skills", ".upload-"));
        const nextRoot = join(stage, "next"), previousRoot = join(stage, "previous");
        const written: { path: string; bytes: number; binary: boolean }[] = [];
        let replaced = false, moved = false;
        let saved;
        try {
          mkdirSync(nextRoot);
          for (const resource of parsed.resources) {
            const relative = safeResourcePath(resource.path);
            const target = join(nextRoot, relative);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, resource.binary ? Buffer.from(resource.base64!, "base64") : resource.text!);
            written.push({ path: relative, bytes: resource.bytes, binary: resource.binary });
          }
          // 两处 rename 都可能撞上 Windows 的瞬时 EPERM（见 replaceDirectory 的说明），退避重试。
          if (existsSync(skillRoot)) { await replaceDirectory(skillRoot, previousRoot); replaced = true; }
          await replaceDirectory(nextRoot, skillRoot); moved = true;
          saved = store.put("plugins", {
            id: localId,
            name: parsed.meta.name, description: parsed.meta.description, whenToUse: parsed.meta.whenToUse,
            version: parsed.meta.version || "0.0.0", author: parsed.meta.author,
            category: "本地上传", permissions: parsed.meta.permissions, tools: parsed.meta.tools,
            body: parsed.body, resources: written,
            enabled: input.enabled !== false, executable: false, source: "本地上传", fileName: preview.fileName
          });
        } catch (error) {
          if (moved) rmSync(skillRoot, { recursive: true, force: true });
          // 回滚也走重试：同一批句柄此刻同样可能还占着这个目录。
          if (replaced) await replaceDirectory(previousRoot, skillRoot);
          throw error;
        } finally {
          /**
           * 暂存目录是**尽力而为**的清理：它失败不该盖住真正的错误，
           * 也不该让一次成功的上传变成 500。残留的 .upload-xxx 下次上传时不影响正确性
           * （每次都用 mkdtemp 新建一个），所以这里只记账、不打断。
           */
          try { rmSync(stage, { recursive: true, force: true }); }
          catch { store.event("audit", "plugins.upload.stage-left", { stage }); }
        }
        store.event("audit", "plugins.uploaded", { id: saved.id, name: parsed.meta.name, tools: parsed.meta.tools, permissions: parsed.meta.permissions, resources: parsed.resources.length });
        return json({ ...preview, installed: true, dryRun: false, id: saved.id, enabled: Boolean(saved.enabled) });
      }
      if (resource === "plugins") {
        /**
         * 按需读一个技能资源（文档 6.2 第 3 条：资源按引用路径按需加载，不预读）。
         * 路径用 query 传而不是塞进 path：包内路径本来就可能有多层目录，
         * 混进路由段里既难解析，也会让「哪一段是资源名」变得说不清。
         * 只服务本地上传的技能（id 以 local- 开头），并把最终路径夹在该技能的目录内。
         * **必须排在下面那条「列出全部插件」之前**：那条是 method === "GET" 的通配，
         * 放在它后面的话，所有带 /resource 的 GET 都会被它吞掉，只会回一个插件列表。
         */
        if (method === "GET" && action === "resource") {
          const plugin = store.require<Record<string, unknown>>("plugins", id);
          const relative2 = safeResourcePath(String(url.searchParams.get("path") || ""));
          const bundledRoot = typeof plugin.resourceRoot === "string" ? resolve(plugin.resourceRoot) : "";
          const root = bundledRoot || join(dataDir, "skills", String(plugin.id));
          if (!bundledRoot && !String(plugin.id).startsWith("local-")) {
            throw new AppError("TOOL_DENIED", "这个内置技能没有可读取的资源文件", 403);
          }
          const file = resolve(root, relative2);
          if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) throw new AppError("NOT_FOUND", "这个资源文件不存在", 404);
          if (url.searchParams.get("download") === "1") {
            res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(relative2.split("/").at(-1)!)}` });
            createReadStream(file).pipe(res); return;
          }
          const metadata = (plugin.resources as { path: string; binary?: boolean }[] | undefined)?.find(item => item.path === relative2);
          const bytes = statSync(file).size;
          if (metadata?.binary) return json({ path: relative2, binary: true, bytes });
          const preview = Buffer.alloc(Math.min(bytes, 256_000));
          const handle = openSync(file, "r");
          try { readSync(handle, preview, 0, preview.length, 0); } finally { closeSync(handle); }
          return json({ path: relative2, text: decodeText(preview), bytes, truncated: bytes > preview.length });
        }
        if (method === "GET") return json(store.list<{ id?: string }>("plugins").map(item => ({ ...item, filesMissing: String(item.id || "").startsWith("local-") && !existsSync(join(dataDir, "skills", String(item.id))) })));
        if (id === "install" && method === "POST") {
          const plugin = CATALOG.find(item => item.id === input.id);
          if (!plugin || input.confirm !== true) throw new AppError("PLUGIN_DENIED", "仅可安装内置只读技能模板，须明确确认其权限", 403);
          return json(store.put("plugins", { ...plugin, enabled: true, source: "内置审核快照", executable: false }));
        }
        if (method === "POST" && action === "toggle") { const plugin = store.require("plugins", id); return json(store.put("plugins", { ...plugin, enabled: !plugin.enabled })); }
        if (method === "DELETE" && id) {
          store.remove("plugins", id);
          // 本地上传的技能在磁盘上有一份资源目录：记录删了，文件也要跟着走，不然会一直躺在数据目录里。
          if (id.startsWith("local-")) rmSync(join(dataDir, "skills", id), { recursive: true, force: true });
          return json({ deleted: id });
        }
      }
      if (path === "/api/approvals") return json(store.list("approvals").filter(item => item.decision === "pending" && (item.inline === true || store.get<Run>("runs", String(item.runId))?.status === "waiting_approval")));
      /**
       * 自动批准白名单：看得见、撤得掉。
       *
       * 只给「列出」与「撤销」两个动作——加白名单的唯一入口是审批卡片上那一次点击，
       * 在这里单开一条 POST 只会让它变成一个可以被脚本悄悄批量塞满的口子。
       */
      /**
       * 联网搜索的端点配置。
       *
       * 只存「用哪个 Base URL」与「有没有 Key」两件事：Key 走 secrets（scrypt 派生 + AES-256-GCM 加密），
       * 不回显、不进导出、不进日志。Base URL 可改是为了能换成自建代理——测试也靠它指向本地假服务。
       */
      /**
       * 单价提示：`POST /api/price-hint { model }`。
       *
       * 联网时去官方价目页读一次当前报价（目前只实现了 DeepSeek 那一页的解析）；
       * 读不到就回落到内置快照，两者都没有就**如实说没有**——宁可让人手填，也不猜一个数字，
       * 因为错的单价会让预算护栏失效，比不填更危险。
       */
      if (path === "/api/price-hint" && method === "POST") {
        const model = text(input.model, "模型标识", 200);
        let hint = null;
        if (store.settings().network) { try { hint = await livePrice(model); } catch { hint = null; } }
        const resolved = hint ?? snapshotPrice(model);
        if (resolved) return json({ found: true, ...resolved });
        return json({
          found: false, model,
          reason: store.settings().network
            ? `内置快照与官方页面解析都没有命中「${model}」。保存端点后，点卡片上的「校正单价」可以让内置模型联网核对官方页面；也可以手动填写`
            : `隐私模式下去不读官方价目页。打开「允许外部网络」后，保存端点并点「校正单价」就能让内置模型联网核对；现在也可以手动填写`
        });
      }
      if (path === "/api/search") {
        const view = () => {
          const saved = store.get<{ baseUrl?: string }>("search", "search");
          return { baseUrl: saved?.baseUrl || "https://api.exa.ai", hasKey: secrets.has("search") || Boolean(process.env.NEXCORE_SEARCH_KEY || process.env.EXA_API_KEY) };
        };
        if (method === "GET") return json(view());
        if (method === "PUT") {
          if (input.apiKey !== undefined && typeof input.apiKey !== "string") throw new AppError("INVALID_INPUT", "apiKey 须为字符串");
          if (input.baseUrl !== undefined) {
            const checked = endpoint({ baseUrl: String(input.baseUrl) }, true);
            store.put("search", { id: "search", baseUrl: checked.toString().replace(/\/+$/, "") });
          }
          const key = String(input.apiKey || "").trim();
          /**
           * 空字符串 = 「不动已有的 Key」：界面上留空保存是最常见的误操作，不该因此把 Key 清掉。
           *
           * 落盘这一步以前漏了：只 `secrets.set` 写进**内存**，于是每次重启都要重填一遍 Key——
           * 用户报的就是这个。与模型供应商的 Key 走完全同一条路：密文进 `secrets` 集合，
           * 启动时由那段装载逻辑一并读回内存；导出的备份里不含它。
           */
          if (key) {
            secrets.set("search", key);
            upsertEnvFile(keyFilePath, { NEXCORE_SEARCH_KEY: key });
          }
          store.event("audit", "search.configured", { hasKey: secrets.has("search"), baseUrl: view().baseUrl });
          return json(view());
        }
        if (method === "DELETE") {
          secrets.delete("search"); store.remove("search", "search");
          removeEnvKey(keyFilePath, "NEXCORE_SEARCH_KEY");
          return json(view());
        }
      }
      if (path === "/api/xerj") {
        if (method === "GET") return json(xerjView(store));
        if (method === "PUT") {
          const old = readXerjConfig(store);
          const next = {
            ...old,
            enabled: input.enabled === undefined ? old.enabled : input.enabled === true,
            baseUrl: input.baseUrl === undefined ? old.baseUrl : normalizeXerjBaseUrl(input.baseUrl),
            index: input.index === undefined ? old.index : normalizeXerjIndex(input.index)
          };
          if (typeof input.enabled !== "undefined" && typeof input.enabled !== "boolean") {
            throw new AppError("INVALID_INPUT", "enabled 须为布尔值", 400);
          }
          const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
          if (key) {
            secrets.set("xerj", key);
            upsertEnvFile(keyFilePath, { XERJ_API_KEY: key });
          }
          if (input.clearKey === true) {
            secrets.delete("xerj");
            removeEnvKey(keyFilePath, "XERJ_API_KEY");
          }
          store.put("xerj", { id: "config", ...next, lastTestAt: undefined, lastTestError: undefined });
          store.event("audit", "xerj.configured", { enabled: next.enabled, baseUrl: next.baseUrl, index: next.index, hasKey: Boolean(secrets.get("xerj") || process.env.XERJ_API_KEY) });
          return json(xerjView(store));
        }
        if (method === "DELETE") {
          store.remove("xerj", "config");
          secrets.delete("xerj");
          removeEnvKey(keyFilePath, "XERJ_API_KEY");
          return json(xerjView(store));
        }
      }
      if (path === "/api/xerj/test" && method === "POST") return json(await testXerj(store));
      if (path === "/api/xerj/search" && method === "POST") {
        return json(await searchXerj(store, {
          query: input.query,
          mode: input.mode,
          index: input.index,
          count: input.count
        }));
      }
      if (path === "/api/approval-rules" && method === "GET") return json(runtime.approvalRules());
      if (path.startsWith("/api/approval-rules/") && method === "DELETE") return json(runtime.revokeApprovalRule(decodeURIComponent(path.slice("/api/approval-rules/".length))));
      if (path === "/api/fs/list") return json(await listWorkspace(workspace));
      /**
       * 工作目录选择器（用户要求：每次新建对话可以选择工作文件夹）。
       *
       * 为什么做成服务端的目录浏览而不是浏览器的目录选择器：浏览器给不回真实路径
       * （`showDirectoryPicker` 只给句柄，`webkitdirectory` 只给文件），而**服务端和用户是同一台机器**，
       * 它本来就能列出目录。这样浏览器模式与桌面壳能用同一套实现，不必给壳加 IPC。
       *
       * 边界（这一条要写清楚，它确实扩大了能力面）：这个接口能列出本机任意目录的**子目录名**，
       * 不读文件内容、不返回文件列表。它仍然只对 127.0.0.1 且通过了 Host/Origin 校验的调用方开放；
       * 但打包版默认是 NEXCORE_NO_AUTH=1，也就是说**本机上任何进程都能列出目录名**。
       * 这在本机单人使用的前提下可以接受，写进 boundaries 里，不假装它不存在。
       */
      if (path === "/api/fs/browse") {
        const requested = String(url.searchParams.get("path") || "").trim();
        const roots = process.platform === "win32" ? [] : ["/"];
        if (!requested) {
          // 不带参数时给出「从哪儿开始」的候选：Windows 的盘符列表（只列确实存在的）。
          const drives: { name: string; path: string }[] = [];
          if (process.platform === "win32") for (const letter of "CDEFGHIJKLMNOPQRSTUVWXYZAB") { const root = `${letter}:\\`; if (existsSync(root)) drives.push({ name: `${letter}:\\`, path: root }); }
          else drives.push({ name: "/", path: "/" });
          return json({ path: "", parent: null, entries: drives, drives: true });
        }
        const target = resolve(requested);
        if (!existsSync(target) || !statSync(target).isDirectory()) throw new AppError("INVALID_INPUT", `不是一个可浏览的目录：${target}`);
        const parent = resolve(target, "..");
        const entries = (await readdir(target, { withFileTypes: true }))
          .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
          .map(entry => ({ name: entry.name, path: join(target, entry.name) }))
          .sort((a, b) => a.name.localeCompare(b.name, "zh"))
          .slice(0, 500);
        return json({ path: target, parent: parent === target ? null : parent, entries, drives: false, check: checkWorkspace(target), roots });
      }
      if (path === "/api/fs/check") return json(checkWorkspace(String(url.searchParams.get("path") || "")));
      /**
       * 系统文件夹选择框（用户要求：用文件选择器对话框，而不是页面里的目录树）。
       * 这是一个**会等很久**的请求——对话框开着的时候它一直挂着，直到用户选完或取消，
       * 所以它没有超时上限，由用户自己决定什么时候关。
       */
      if (path === "/api/fs/pick" && method === "POST") {
        const picked = await pickFolder();
        if (picked.path) {
          const checked = checkWorkspace(picked.path);
          return json({ ...picked, check: checked, ok: checked.ok });
        }
        return json({ ...picked, check: null, ok: false });
      }
      if (resource === "mcp" && id === "servers") {
        const serverId = parts[3];
        if (method === "GET") return json(store.list("mcp_servers"));
        if (method === "POST" && parts[4] === "test") {
          const config = store.require("mcp_servers", serverId);
          endpoint({ baseUrl: String(config.url) }, store.settings().network);
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
          const client = new Client({ name: "nexcorework", version: APP_VERSION });
          const transport = new StreamableHTTPClientTransport(new URL(String(config.url)), { fetch: (url, init) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), AbortSignal.timeout(10000)]) }) });
          try {
            await client.connect(transport, { timeout: 12000 });
            const tools = await client.listTools(undefined, { timeout: 12000 });
            const previous = Array.isArray(config.tools) ? config.tools as { name?: string; allowed?: boolean }[] : [];
            const saved = store.put("mcp_servers", {
              ...config,
              status: "connected",
              tools: tools.tools.map(tool => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
                allowed: previous.find(item => item.name === tool.name)?.allowed === true
              })),
              catalogRevision: randomUUID(),
              checkedAt: Date.now()
            });
            return json(saved);
          }
          finally { await client.close().catch(() => {}); }
        }
        if (method === "POST" && parts[4] === "tools" && parts[5]) {
          const config = store.require<Record<string, unknown>>("mcp_servers", serverId);
          if (typeof input.allowed !== "boolean") throw new AppError("INVALID_INPUT", "allowed 须为布尔值");
          const remote = decodeURIComponent(parts.slice(5).join("/"));
          const tools = Array.isArray(config.tools) ? config.tools as { name?: string; allowed?: boolean }[] : [];
          if (!tools.some(tool => tool.name === remote)) throw new AppError("NOT_FOUND", "这个 MCP 工具不在已探测目录里", 404);
          const saved = store.put("mcp_servers", {
            ...config,
            tools: tools.map(tool => tool.name === remote ? { ...tool, allowed: input.allowed } : tool)
          });
          store.event("audit", "mcp.tool.policy", { serverId, tool: remote, allowed: input.allowed });
          return json(saved);
        }
        if (method === "POST" && serverId && !parts[4]) {
          const config = store.require<Record<string, unknown>>("mcp_servers", serverId);
          if (typeof input.enabled !== "boolean") throw new AppError("INVALID_INPUT", "enabled 须为布尔值");
          const saved = store.put("mcp_servers", { ...config, enabled: input.enabled });
          store.event("audit", "mcp.server.enabled", { serverId, enabled: input.enabled });
          return json(saved);
        }
        if (method === "POST" && !serverId) { const url = text(input.url, "MCP 地址", 500); endpoint({ baseUrl: url }, true); return json(store.put("mcp_servers", { name: text(input.name, "名称", 80), url, transport: "Streamable HTTP", status: "not_tested", tools: [], enabled: false })); }
      }
      if (path === "/api/dashboard/overview") {
        const runs = store.list<Run>("runs"), usage = store.list("usage"), completed = runs.filter(run => run.status === "completed");
        const days = new Map<string, { date: string; cost: number; runs: number }>();
        for (const run of runs) { const date = new Date(run.createdAt).toISOString().slice(0, 10); const day = days.get(date) || { date, cost: 0, runs: 0 }; day.cost += run.cost; day.runs++; days.set(date, day); }
        const completedCost = completed.reduce((sum, run) => sum + Number(run.cost || 0), 0);
        const completedTokens = completed.reduce((sum, run) => sum + Number(run.tokens || 0), 0);
        const completedSteps = completed.reduce((sum, run) => sum + Number(run.steps || 0), 0);
        return json({ runs: runs.length, completed: completed.length, successRate: runs.length ? completed.length / runs.length : null, cost: usage.reduce((sum, row) => sum + Number(row.cost), 0), todayCost: store.todayCost(), dailyBudget: store.settings().dailyBudget, tokens: usage.reduce((sum, row) => sum + Number(row.inputTokens) + Number(row.outputTokens), 0), averageDuration: completed.length ? completed.reduce((sum, run) => sum + run.endedAt - run.startedAt, 0) / completed.length : 0, costPerSuccess: completed.length ? completedCost / completed.length : null, tokensPerSuccess: completed.length ? completedTokens / completed.length : null, stepsPerSuccess: completed.length ? completedSteps / completed.length : null, documents: store.list("documents").length, memories: store.list("memory").length, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)), usage, unpriced: usage.some(row => row.unpriced) });
      }
      if (path === "/api/export") return json(redactSecrets({ exportedAt: new Date().toISOString(), version: APP_VERSION, sessions: store.list("sessions"), messages: store.list("messages"), agents: store.agents(), workflows: store.list("workflows"), memories: store.list("memory"), runs: store.list<Run>("runs").map(publicRun), usage: store.list("usage"), contextVersions: store.list("context_versions") }));
      if (resource === "sandbox") throw new AppError("ISOLATION_UNAVAILABLE", "当前版本未提供操作系统级沙箱，命令执行、第三方代码和 stdio 服务默认禁用", 501);
      throw new AppError("NOT_FOUND", "该接口未实现或请求方法不支持", 404);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      const known = error instanceof AppError;
      const filesystem = (error as NodeJS.ErrnoException).code;
      const failure = describeRequestError(error);
      /**
       * 只打名字不够用：真实排查时看到「Request error: Error EEXIST」还得再去猜是哪个路径，
       * 而带上 message 一眼就能看到「mkdir ...\refs\valid.txt」。堆栈不打——其中不少是
       * 用例故意制造的写盘冲突，打堆栈只会把日志淹掉。
       */
      if (!known) console.error("Request error:", error instanceof Error ? error.name : "unknown", filesystem || "", error instanceof Error ? error.message.slice(0, 200) : "");
      res.writeHead(failure.status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ ok: false, data: null, error: failure }));
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  const pairAttempts = new Map<string, { count: number; resetAt: number }>();
  function localAddresses() {
    return selectLanAddresses(networkInterfaces());
  }
  function publicMobileOrigin() {
    const raw = String(process.env.NEXCORE_PUBLIC_ORIGIN || "").trim();
    if (!raw) return "";
    let value: URL;
    try { value = new URL(raw); }
    catch { throw new AppError("INVALID_PUBLIC_ORIGIN", "NEXCORE_PUBLIC_ORIGIN 必须是有效 URL", 500); }
    if (value.protocol !== "https:") throw new AppError("INVALID_PUBLIC_ORIGIN", "NEXCORE_PUBLIC_ORIGIN 必须使用 HTTPS", 500);
    return value.origin;
  }
  function mobileStatus() {
    const publicOrigin = publicMobileOrigin();
    const devices = store.list<MobileDevice>("mobile_devices")
      .filter(device => !device.revokedAt && device.expiresAt > Date.now())
      .map(({ tokenHash, ...device }) => { void tokenHash; return device; })
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    const port = lanServer?.listening ? lanPort : 0;
    const addresses = process.env.NEXCORE_PAIR_HOST ? [process.env.NEXCORE_PAIR_HOST] : localAddresses();
    return {
      enabled: Boolean(lanServer?.listening),
      port,
      addresses,
      urls: port ? [...(publicOrigin ? [`${publicOrigin}/`] : []), ...addresses.map(address => `http://${address}:${port}/`)] : [],
      devices,
      note: "仅允许同一可信局域网访问。配对与 API 使用 Noise_XXpsk0 端到端加密；Web Push 需要 HTTPS。"
    };
  }
  function deviceHash(token: string) {
    return createHash("sha256").update(token).digest();
  }
  function authenticatedDevice(req: IncomingMessage) {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return null;
    const hash = deviceHash(token);
    for (const device of store.list<MobileDevice>("mobile_devices")) {
      if (device.revokedAt || device.expiresAt <= Date.now()) continue;
      const stored = Buffer.from(device.tokenHash, "hex");
      if (stored.length === hash.length && timingSafeEqual(stored, hash)) return device;
    }
    return null;
  }
  function mobileRouteAllowed(method: string, pathname: string) {
    if (pathname.startsWith("/api/mobile")) return false;
    if (pathname === "/api/export" || pathname === "/api/bootstrap") return false;
    if (pathname.startsWith("/api/files/pick") || pathname.startsWith("/api/fs/pick")) return false;
    if (pathname.startsWith("/api/fs")) return false;
    if (method !== "GET" && (
      pathname === "/api/settings" || pathname === "/api/workspace-root" || pathname === "/api/asr" || pathname === "/api/search" ||
      pathname.startsWith("/api/providers") || pathname.startsWith("/api/agents") ||
      pathname.startsWith("/api/mcp") || pathname.startsWith("/api/plugins") ||
      pathname.startsWith("/api/approval-rules") || pathname.startsWith("/api/tools")
    )) return false;
    return true;
  }
  const wsBuffer = (data: unknown) => Buffer.isBuffer(data)
    ? data
    : data instanceof ArrayBuffer
      ? Buffer.from(data)
      : Array.isArray(data)
        ? Buffer.concat(data.map(item => Buffer.isBuffer(item) ? item : Buffer.from(item as ArrayBuffer)))
        : Buffer.from(data as Uint8Array);
  const wsQueues = new WeakMap<WebSocket, {
    inbox: Buffer[];
    waiting: { resolve: (value: Buffer) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }[];
    active: boolean;
  }>();
  function nextSecureFrame(ws: WebSocket, timeout = 12000): Promise<Buffer> {
    let queue = wsQueues.get(ws);
    if (!queue) {
      queue = { inbox: [], waiting: [], active: true };
      wsQueues.set(ws, queue);
      ws.on("message", data => {
        if (!queue!.active) return;
        const value = wsBuffer(data);
        const waiter = queue!.waiting.shift();
        if (waiter) { clearTimeout(waiter.timer); waiter.resolve(value); }
        else queue!.inbox.push(value);
      });
      ws.on("close", () => {
        while (queue!.waiting.length) {
          const waiter = queue!.waiting.shift()!;
          clearTimeout(waiter.timer);
          waiter.reject(new AppError("SECURE_CLOSED", "加密连接已关闭", 409));
        }
      });
      ws.on("error", error => {
        while (queue!.waiting.length) {
          const waiter = queue!.waiting.shift()!;
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
      });
    }
    if (queue.inbox.length) return Promise.resolve(queue.inbox.shift()!);
    return new Promise((resolve, reject) => {
      const entry = {
        resolve, reject,
        timer: setTimeout(() => {
          const index = queue!.waiting.indexOf(entry);
          if (index >= 0) queue!.waiting.splice(index, 1);
          reject(new AppError("SECURE_TIMEOUT", "加密握手超时", 408));
        }, timeout)
      };
      queue!.waiting.push(entry);
    });
  }
  function sendWs(ws: WebSocket, data: Uint8Array) {
    return new Promise<void>((resolve, reject) => ws.send(data, error => error ? reject(error) : resolve()));
  }
  async function secureHandshake(ws: WebSocket, psk?: Buffer): Promise<{
    rx: { decrypt(data: Uint8Array): Uint8Array };
    tx: { encrypt(data: Uint8Array): Uint8Array };
    clientKey: string;
  }> {
    const noise = new Noise(psk ? "XXpsk0" : "XX", false, noiseKeys, psk ? { psk } : {});
    noise.initialise(Buffer.alloc(0));
    noise.recv(await nextSecureFrame(ws));
    await sendWs(ws, noise.send());
    noise.recv(await nextSecureFrame(ws));
    if (!noise.complete) throw new AppError("SECURE_HANDSHAKE", "Noise 握手未完成", 400);
    return {
      rx: new NoiseCipher(noise.rx),
      tx: new NoiseCipher(noise.tx),
      clientKey: Buffer.from(noise.rs || []).toString("base64")
    };
  }
  function closeWsQueue(ws: WebSocket) {
    const queue = wsQueues.get(ws);
    if (queue) { queue.active = false; queue.inbox.length = 0; }
  }
  async function attachSecureChannel(ws: WebSocket, url: URL) {
    const mode = url.searchParams.get("mode");
    let channel: Awaited<ReturnType<typeof secureHandshake>>;
    let device: MobileDevice | null = null;
    if (mode === "pair") {
      const code = String(url.searchParams.get("pair") || "");
      const ip = String((ws as WebSocket & { _socket?: { remoteAddress?: string } })._socket?.remoteAddress || "unknown");
      const attempts = pairAttempts.get(ip);
      if (attempts && attempts.resetAt > Date.now() && attempts.count >= 6) {
        ws.close(4429, "pair rate limit");
        return;
      }
      if (!mobilePairing || mobilePairing.expiresAt <= Date.now() || code !== mobilePairing.code) {
        const next = attempts && attempts.resetAt > Date.now() ? attempts : { count: 0, resetAt: Date.now() + 60_000 };
        next.count++;
        pairAttempts.set(ip, next);
        ws.close(4401, "pair expired");
        return;
      }
      const pairing = mobilePairing;
      // `psk=code`：手机只输入 6 位配对码，双方用同一个派生函数得到 PSK；二维码流程继续用随机 psk。
      const codePsk = url.searchParams.get("psk") === "code";
      channel = await secureHandshake(ws, codePsk ? pairingPskFromCode(pairing.code) : pairing.psk);
      const request = JSON.parse(Buffer.from(channel.rx.decrypt(wsBuffer(await nextSecureFrame(ws)))).toString("utf8")) as { type?: string; name?: string };
      if (request.type !== "pair") throw new AppError("SECURE_PAIR", "配对消息无效", 400);
      closeWsQueue(ws);
      pairAttempts.delete(ip);
      mobilePairing = null;
      const token = randomBytes(32).toString("base64url");
      const now = Date.now();
      device = store.put<MobileDevice>("mobile_devices", {
        id: randomUUID(),
        name: text(request.name || "手机", "设备名称", 80),
        tokenHash: deviceHash(token).toString("hex"),
        publicKey: channel.clientKey,
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now + 30 * 86_400_000
      });
      store.event("audit", "mobile.device.paired", { deviceId: device.id, name: device.name, encrypted: true });
      const { tokenHash, ...safe } = device;
      void tokenHash;
      await sendWs(ws, channel.tx.encrypt(Buffer.from(JSON.stringify({
        type: "paired", token, device: safe, serverPublicKey: Buffer.from(noiseKeys.publicKey).toString("base64"), fingerprint: noiseFingerprint
      }))));
    } else {
      channel = await secureHandshake(ws);
      const auth = JSON.parse(Buffer.from(channel.rx.decrypt(wsBuffer(await nextSecureFrame(ws)))).toString("utf8")) as { type?: string; token?: string };
      if (auth.type !== "auth" || typeof auth.token !== "string") throw new AppError("SECURE_AUTH", "缺少设备令牌", 401);
      closeWsQueue(ws);
      const hash = deviceHash(auth.token);
      device = store.list<MobileDevice>("mobile_devices").find(item => {
        if (item.revokedAt || item.expiresAt <= Date.now()) return false;
        const stored = Buffer.from(item.tokenHash, "hex");
        return stored.length === hash.length && timingSafeEqual(stored, hash);
      }) || null;
      if (!device) throw new AppError("SECURE_AUTH", "设备未配对或授权已失效", 401);
      store.put("mobile_devices", { ...device, lastSeenAt: Date.now() });
      const { tokenHash, ...safe } = device;
      void tokenHash;
      await sendWs(ws, channel.tx.encrypt(Buffer.from(JSON.stringify({ type: "ready", device: safe, fingerprint: noiseFingerprint }))));
    }
    const requests = new Map<string, { method: string; path: string; headers: Record<string, string>; chunks: Buffer[]; length: number }>();
    if (device) {
      const clients = secureClients.get(device.id) || new Set<WebSocket>();
      clients.add(ws); secureClients.set(device.id, clients);
      ws.once("close", () => { clients.delete(ws); if (!clients.size) secureClients.delete(device!.id); });
    }
    const sendJson = async (value: unknown) => {
      while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > 1_000_000) await new Promise(resolve => setTimeout(resolve, 10));
      if (ws.readyState === WebSocket.OPEN) await sendWs(ws, channel.tx.encrypt(Buffer.from(JSON.stringify(value))));
    };
    const execute = async (id: string, request: { method: string; path: string; headers: Record<string, string>; chunks: Buffer[]; length: number }) => {
      const target = new URL(request.path, `http://127.0.0.1:${(server.address() as { port: number }).port}`);
      if (!mobileRouteAllowed(request.method, target.pathname)) {
        await sendJson({ type: "response", id, status: 403, headers: { "content-type": "application/json; charset=utf-8" } });
        await sendJson({ type: "response.chunk", id, data: Buffer.from(JSON.stringify({ ok: false, data: null, error: { code: "MOBILE_SCOPE_DENIED", message: "手机端只能控制会话、任务与审批；系统设置仍需在电脑上操作" } })).toString("base64") });
        await sendJson({ type: "response.end", id });
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers || {})) {
        if (["content-type", "accept", "range", "idempotency-key", "last-event-id"].includes(key.toLowerCase())) headers.set(key, value);
      }
      headers.set("Authorization", `Bearer ${sessionToken}`);
      headers.set("Origin", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
      if (device) headers.set("X-Nexcore-Mobile-Device", device.id);
      const result = await fetch(target, { method: request.method, headers, ...(request.length ? { body: Buffer.concat(request.chunks) } : {}), redirect: "manual" });
      const responseHeaders = Object.fromEntries([...result.headers].filter(([key]) => !["connection", "content-length", "transfer-encoding"].includes(key.toLowerCase())));
      await sendJson({ type: "response", id, status: result.status, headers: responseHeaders });
      if (result.body) {
        for await (const chunk of result.body as unknown as AsyncIterable<Uint8Array>) {
          const bytes = Buffer.from(chunk);
          for (let offset = 0; offset < bytes.length; offset += 30000) {
            await sendJson({ type: "response.chunk", id, data: bytes.subarray(offset, offset + 30000).toString("base64") });
          }
        }
      }
      await sendJson({ type: "response.end", id });
    };
    ws.on("message", data => {
      try {
        const frame = JSON.parse(Buffer.from(channel.rx.decrypt(wsBuffer(data))).toString("utf8")) as Record<string, unknown>;
        const id = String(frame.id || "");
        if (frame.type === "ping") {
          void sendJson({ type: "pong", at: Date.now() }).catch(() => {});
          return;
        }
        if (frame.type === "request" && id) {
          requests.set(id, {
            method: String(frame.method || "GET"), path: String(frame.path || "/"),
            headers: frame.headers && typeof frame.headers === "object" ? frame.headers as Record<string, string> : {},
            chunks: [], length: Math.max(0, Number(frame.length) || 0)
          });
          return;
        }
        if (frame.type === "request.chunk" && id) {
          const request = requests.get(id);
          if (!request) return;
          const chunk = Buffer.from(String(frame.data || ""), "base64");
          if (request.chunks.reduce((sum, item) => sum + item.length, 0) + chunk.length > 25_000_000) throw new AppError("BODY_TOO_LARGE", "请求超过 25MB", 413);
          request.chunks.push(chunk);
          return;
        }
        if (frame.type === "request.end" && id) {
          const request = requests.get(id);
          if (!request) return;
          requests.delete(id);
          void execute(id, request).catch(async error => {
            const message = error instanceof Error ? error.message : "加密请求失败";
            await sendJson({ type: "response.error", id, message }).catch(() => {});
          });
        }
      } catch {
        ws.close(4400, "invalid encrypted frame");
      }
    });
  }
  async function startLanBridge() {
    if (lanServer?.listening) return;
    const internal = server.address();
    const internalPort = typeof internal === "object" && internal ? internal.port : Number(process.env.NEXCORE_PORT || 4317);
    if (!internalPort) throw new AppError("LAN_NOT_READY", "本地服务尚未就绪，稍后再试", 409);
    const handler = createServer(async (req, res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      try {
        const host = String(req.headers.host || "");
        const origin = String(req.headers.origin || "");
        if (origin && (() => { try { return new URL(origin).host !== host; } catch { return true; } })()) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, data: null, error: { code: "ORIGIN_DENIED", message: "配对的手机必须从同一地址访问" } }));
          return;
        }
        const url = new URL(req.url || "/", `http://${host || "127.0.0.1"}`);
        if (url.pathname.startsWith("/api/")) {
          res.writeHead(426, { "Content-Type": "application/json; charset=utf-8", Upgrade: "websocket" });
          res.end(JSON.stringify({ ok: false, data: null, error: { code: "ENCRYPTED_CHANNEL_REQUIRED", message: "局域网 API 只接受 Noise 加密 WebSocket 通道" } }));
          return;
        }
        if (url.pathname === "/api/mobile/pair") {
          if (req.method !== "POST") { res.writeHead(405).end(); return; }
          const ip = req.socket.remoteAddress || "unknown";
          const attempts = pairAttempts.get(ip);
          if (attempts && attempts.resetAt > Date.now() && attempts.count >= 6) {
            res.writeHead(429, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, data: null, error: { code: "PAIR_RATE_LIMIT", message: "配对尝试过多，请一分钟后再试" } }));
            return;
          }
          const input = await body(req, 100_000).catch(() => ({})) as Record<string, unknown>;
          const code = String(input.code || "").trim();
          const valid = mobilePairing && mobilePairing.expiresAt > Date.now() && code === mobilePairing.code;
          if (!valid) {
            const next = attempts && attempts.resetAt > Date.now() ? attempts : { count: 0, resetAt: Date.now() + 60_000 };
            next.count++;
            pairAttempts.set(ip, next);
            res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, data: null, error: { code: "PAIR_DENIED", message: "配对码无效或已过期，请在电脑端重新生成" } }));
            return;
          }
          mobilePairing = null;
          pairAttempts.delete(ip);
          const token = randomBytes(32).toString("base64url");
          const now = Date.now();
          const device = store.put<MobileDevice>("mobile_devices", {
            id: randomUUID(),
            name: text(input.name || "手机", "设备名称", 80),
            tokenHash: deviceHash(token).toString("hex"),
            createdAt: now,
            lastSeenAt: now,
            expiresAt: now + 30 * 86_400_000
          });
          store.event("audit", "mobile.device.paired", { deviceId: device.id, name: device.name, remote: ip });
          const { tokenHash, ...safe } = device;
          void tokenHash;
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: true, data: { token, device: safe }, error: null }));
          return;
        }
        if (url.pathname.startsWith("/api/")) {
          const device = authenticatedDevice(req);
          if (!device) {
            res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, data: null, error: { code: "UNAUTHORIZED", message: "设备未配对或授权已失效" } }));
            return;
          }
          if (!mobileRouteAllowed(req.method || "GET", url.pathname)) {
            res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, data: null, error: { code: "MOBILE_SCOPE_DENIED", message: "手机端只能控制会话、任务与审批；设置、密钥、供应商和扩展管理请在电脑上操作" } }));
            return;
          }
          if (Date.now() - device.lastSeenAt > 60_000) store.put("mobile_devices", { ...device, lastSeenAt: Date.now() });
        }
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of req) {
          const value = Buffer.from(chunk);
          length += value.length;
          if (length > 25_000_000) throw new AppError("BODY_TOO_LARGE", "请求超过 25MB", 413);
          chunks.push(value);
        }
        const headers = new Headers();
        for (const key of ["accept", "content-type", "range", "idempotency-key", "last-event-id"]) {
          const value = req.headers[key];
          if (typeof value === "string") headers.set(key, value);
        }
        headers.set("Authorization", `Bearer ${sessionToken}`);
        headers.set("Origin", `http://127.0.0.1:${internalPort}`);
        const result = await fetch(`http://127.0.0.1:${internalPort}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
          redirect: "manual"
        });
        const responseHeaders: Record<string, string | string[]> = {};
        for (const [key, value] of result.headers) {
          if (!["connection", "transfer-encoding", "content-length", "content-encoding"].includes(key.toLowerCase())) responseHeaders[key] = value;
        }
        res.writeHead(result.status, responseHeaders);
        if (result.body) Readable.fromWeb(result.body as never).pipe(res);
        else res.end();
      } catch (error) {
        if (!res.headersSent) {
          const known = error instanceof AppError;
          res.writeHead(known ? error.status : 502, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, data: null, error: { code: known ? error.code : "LAN_PROXY_FAILED", message: known ? error.message : "局域网代理请求失败" } }));
        } else res.end();
      }
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 70_000 });
    handler.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      if (url.pathname !== "/secure") { socket.destroy(); return; }
      const origin = String(req.headers.origin || "");
      if (origin) {
        try {
          const source = new URL(origin);
          if (source.hostname !== "localhost" && source.host !== req.headers.host) { socket.destroy(); return; }
        }
        catch { socket.destroy(); return; }
      }
      wss.handleUpgrade(req, socket, head, ws => {
        wss.emit("connection", ws, req);
        void attachSecureChannel(ws, url).catch(error => {
          console.error("[mobile secure]", error instanceof Error ? error.stack : error);
          ws.close(4400, error instanceof Error ? error.message.slice(0, 100) : "secure channel failed");
        });
      });
    });
    lanWss = wss;
    handler.requestTimeout = 0;
    handler.headersTimeout = 15000;
    const first = internalPort >= 65500 ? 4320 : internalPort + 1;
    for (let port = first; port < Math.min(65535, first + 30); port++) {
      const ok = await new Promise<boolean>(resolve => {
        const fail = () => { handler.off("listening", ready); resolve(false); };
        const ready = () => { handler.off("error", fail); resolve(true); };
        handler.once("error", fail);
        handler.once("listening", ready);
        handler.listen(port, "0.0.0.0");
      });
      if (ok) { lanServer = handler; lanPort = port; return; }
    }
    throw new AppError("LAN_PORT_UNAVAILABLE", "找不到可用的局域网端口", 409);
  }
  async function stopLanBridge() {
    mobilePairing = null;
    if (lanWss) {
      for (const client of lanWss.clients) client.close(1001, "lan disabled");
      lanWss.close();
      lanWss = null;
    }
    if (!lanServer) return;
    const closing = lanServer;
    lanServer = null; lanPort = 0;
    await new Promise<void>(resolve => { closing.close(() => resolve()); closing.closeAllConnections(); });
  }
  async function createMobilePairing(pairHost?: string) {
    const addresses = process.env.NEXCORE_PAIR_HOST ? [process.env.NEXCORE_PAIR_HOST] : localAddresses();
    if (!addresses.length) throw new AppError("LAN_NO_ADDRESS", "没有检测到可用的局域网 IPv4 地址；请先连接 Wi‑Fi 或网线", 409);
    if (!lanServer?.listening) await startLanBridge();
    const code = String(100000 + randomBytes(4).readUInt32BE(0) % 900000);
    const psk = randomBytes(32);
    const expiresAt = Date.now() + 5 * 60_000;
    const base = (pairHost ? `http://${pairHost}:${lanPort}` : publicMobileOrigin()) || `http://${addresses[0]}:${lanPort}`;
    const pairPayload = `NEXCORE-PAIR:1:${Buffer.from(JSON.stringify({
      base, code, spk: noiseFingerprint, psk: psk.toString("base64url")
    })).toString("base64url")}`;
    const QRCode = (await import("qrcode")).default;
    const qr = await QRCode.toDataURL(pairPayload, { width: 260, margin: 1, errorCorrectionLevel: "M" });
    mobilePairing = { code, psk, expiresAt, attempts: 0, pairPayload, qr, pairHost };
    store.event("audit", "mobile.pairing.created", { expiresAt: mobilePairing.expiresAt, origin: new URL(base).origin });
    return { code, pairPayload, pairUrl: pairPayload, qr, expiresAt: mobilePairing.expiresAt, ...mobileStatus() };
  }
  function revokeMobileDevice(id: string) {
    const device = store.require<MobileDevice>("mobile_devices", id);
    if (device.revokedAt) return { id, revoked: true };
    store.put("mobile_devices", { ...device, revokedAt: Date.now() });
    for (const subscription of store.list<{ id: string; deviceId?: string }>("push_subscriptions")) {
      if (subscription.deviceId === id) store.remove("push_subscriptions", subscription.id);
    }
    for (const socket of secureClients.get(id) || []) socket.close(4403, "device revoked");
    secureClients.delete(id);
    store.event("audit", "mobile.device.revoked", { deviceId: id, name: device.name });
    return { id, revoked: true };
  }
  async function sendMobilePush(title: string, body: string, data: Record<string, unknown> = {}) {
    const payload = JSON.stringify({ title: title.slice(0, 80), body: body.replace(/\s+/g, " ").slice(0, 220), data });
    const activeDevices = new Set(store.list<MobileDevice>("mobile_devices")
      .filter(device => !device.revokedAt && device.expiresAt > Date.now())
      .map(device => device.id));
    const subscriptions = store.list<{ id: string; endpoint: string; keys: { p256dh: string; auth: string }; deviceId?: string }>("push_subscriptions")
      .filter(subscription => {
        if (!subscription.deviceId || activeDevices.has(subscription.deviceId)) return true;
        store.remove("push_subscriptions", subscription.id);
        return false;
      });
    await Promise.all(subscriptions.map(async subscription => {
      try {
        await webpush.sendNotification(
          { endpoint: subscription.endpoint, keys: subscription.keys },
          payload,
          { TTL: 300, urgency: data.kind === "approval" ? "high" : "normal" }
        );
        store.put("push_subscriptions", { ...subscription, lastUsedAt: Date.now(), lastError: "" });
      } catch (error) {
        const status = Number((error as { statusCode?: number }).statusCode || 0);
        if ([404, 410].includes(status)) store.remove("push_subscriptions", subscription.id);
        else store.put("push_subscriptions", { ...subscription, lastError: error instanceof Error ? error.message.slice(0, 200) : "push failed" });
      }
    }));
  }
  store.events.on("*", event => {
    if (!store.list("push_subscriptions").length) return;
    if (event.type === "approval.request") {
      const run = store.get<Run>("runs", event.runId);
      const tool = String(event.data.tool || "工具");
      void sendMobilePush("NexCode 等待审批", `${tool} 需要你在手机或电脑上确认`, { kind: "approval", runId: event.runId, sessionId: run?.sessionId || "" });
      return;
    }
    if (event.type === "run.end") {
      const run = store.get<Run>("runs", event.runId);
      if (!run || run.kind === "subtask") return;
      const status = String(event.data.status || run.status);
      const title = status === "completed" ? "NexCode 任务完成" : status === "failed" ? "NexCode 任务失败" : "NexCode 任务结束";
      void sendMobilePush(title, String(run.output || run.error || run.input || "任务状态已更新"), { kind: status, runId: run.id, sessionId: run.sessionId });
    }
  });
  async function close() {
    runtime.shutdown();
    await stopLanBridge();
    for (const stream of streams) stream.end();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    while (runtime.active.size) await new Promise(resolve => setTimeout(resolve, 10));
    await closeComputer().catch(() => {});
    store.close();
  }
  return { server, store, runtime, launchToken, sessionToken, noAuth, close, dataDir, workspace };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createApplication();
  const startPort = Number(process.env.NEXCORE_PORT || 4317);
  if (!Number.isInteger(startPort) || startPort < 1024 || startPort > 65519) throw new Error("NEXCORE_PORT must be 1024–65519");
  let port = startPort;
  app.server.on("error", error => { if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && port < startPort + 15) app.server.listen(++port, "127.0.0.1"); else { console.error(error); process.exitCode = 1; } });
  app.server.listen(port, "127.0.0.1");
  app.server.once("listening", () => {
    console.log(`NexcoreWork: ${app.noAuth ? `http://127.0.0.1:${port}/` : `http://127.0.0.1:${port}/#token=${app.launchToken}`}`);
    if (app.noAuth) console.warn([
      "",
      "  ⚠️  本地授权已关闭（NEXCORE_NO_AUTH）。",
      "     本机上任何程序、以及任何能向 localhost 发请求的网页，都可以调用这个服务：",
      "     读写工作区文件、消耗你配置的模型费用、读取全部对话与记忆。",
      "     Host / Origin / Sec-Fetch-Site 校验仍在，跨站请求会被拒绝，但这挡不住本机进程。",
      "     只在确认这台机器没有你不信任的进程与浏览器扩展时使用，用完请正常重启。",
      ""
    ].join("\n"));
    console.log(`Data: ${app.dataDir}\nNetwork: ${app.store.settings().network ? "enabled" : "disabled"}\nAuth: ${app.noAuth ? "disabled" : "launch token"}\nShell execution: disabled (no OS sandbox)`);
  });
  for (const event of ["SIGINT", "SIGTERM"] as const) process.once(event, () => { void app.close().then(() => process.exit(0)); });
}
