import type { ContextPolicy } from "../context/types.ts";
import { DEFAULT_POLICY } from "../context/types.ts";
import type { TaskProfile } from "./router.ts";

export type RecordData = { id: string; createdAt: number; updatedAt: number; [key: string]: unknown };
/** 工具下发方式（19.2）：all 每轮下发全部定义；lazy 先只给分组索引，由模型按需加载。 */
export type ToolLoading = "all" | "lazy";
/**
 * 对话级权限：
 * - ask：危险操作逐项审批（默认）；
 * - workspace：所有审批自动通过，文件工具仍只能在当前工作区内读写；
 * - root：手机“完全权限”：审批自动通过，但文件与命令仍限制在电脑总工作区内；
 * - full：桌面的完全权限：允许明确给出的工作区外绝对路径。
 */
export type AccessMode = "ask" | "workspace" | "root" | "full";
export type MemoryMode = "off" | "read" | "write";
/**
 * 电脑控制模式：规划模型写的每一行命令都先过安全闸，模式决定过了闸的线能走多远。
 * - dry-run：只排练。每行都有判定，但一行都不执行；
 * - background：只通过无障碍树（元素编号）操作，屏幕坐标被拒绝；
 * - drive：真的操作鼠标键盘，需要确认的行逐行问用户；
 * - guide：只指给用户看（point）并说明，从不操作。
 * 默认 dry-run：一项会动鼠标键盘的新能力，先让人看清它打算做什么。
 */
export type ControlMode = "dry-run" | "background" | "drive" | "guide";
export const CONTROL_MODES: ControlMode[] = ["dry-run", "background", "drive", "guide"];
export const CONTROL_MODE_LABELS: Record<ControlMode, string> = { "dry-run": "排练（只判定，不执行）", background: "后台（只用无障碍树）", drive: "驱动（真实操作）", guide: "引导（只指给用户看）" };
export type Settings = { network: boolean; theme: "light" | "dark"; chatFontSize: number; codeFontSize: number; maxSteps: number; maxToolCalls: number; contextWindow: number; outputTokens: number; budget: number; dailyBudget: number; fallback: string[]; memory: boolean; memoryMode: MemoryMode; memoryInterval: number; memoryIdleMinutes: number; memoryMax: number; memoryTtlDays: number; toolLoading: ToolLoading; toolTimeoutMs: number; contextPolicy: ContextPolicy;
  /**
   * 默认模型路由（文档 8.3 第 1 条：优先级为显式指定 → 智能体绑定 → 任务类型路由 → 全局默认）。
   * 这两项就是「任务类型路由」那一档：带图提问走哪个模型、出图走哪个模型。
   * 空字符串表示「按能力自动挑」——从启用了该能力的模型里按确定规则挑一个，而不是写死一个模型名。
   * 之所以要能分开：对话可以挑便宜的，识图和出图往往要挑强的，把三件事绑在同一个模型上是默认行为而不是唯一选择。
   */
  visionProvider: string; imageProvider: string;
  /** 可选本地 CNN：torchvision MobileNetV3 分类 + SSDLite 检测。首次运行会下载预训练权重。 */
  visionDeep: boolean;
  /** 同时能跑几个运行（含派发出去的子智能体）。默认 3：再多会同时抢模型配额，反而更慢。 */
  maxConcurrency: number;
  /** 子智能体（builtin_delegate）用哪个端点跑。空 = 跟随主模型；设成一个免费端点（或「免费模型Auto」）就能省 token。 */
  helperProviderId: string;
  /** 电脑控制模式，见 ControlMode。模型不能自己改它：只有用户在设置里能换成真实操作。 */
  controlMode: ControlMode;
  /**
   * 安全闸的决策模型（只回答「这一步是不是不可撤销的高风险」这类封闭问题）。空 = 沿用小模型；
   * 两者都没设时用离线启发式，不联网也能判定，只是问得更多。
   */
  deciderProviderId: string;
  /**
   * 是否允许在工作区里执行命令。**默认开启**（用户明确要求），但每条命令仍然人工批准：
   * 本机没有系统级沙箱，
   * 一条命令就是以用户身份在本机执行——能读写工作区以外的文件、能联网。
   * 白名单对这一条不生效，命令执行默认逐条确认（「完全权限」模式除外，见 fullAccess）。
   */
  shell: boolean;
  /** 新的待确认操作出现时响一声提示音（浏览器可能要求页面里先有一次交互）。 */
  approvalSound: boolean;
  /** 完全权限：所有工具审批自动通过，包括写文件与执行命令。默认关闭，设置页有显著警告。 */
  fullAccess: boolean };
/**
 * 模型能力标签。chat 决定能否当对话模型、audio 决定能否当语音端点、vision 决定能不能收图片、
 * image 决定能不能被拿去生成图像。
 *
 * 四项都真的有人读：chat 给对话与降级链、audio 给语音端点导入、vision 给「带图时挑模型」、
 * image 给内置图像生成工具挑执行模型。注意 vision 与 image 是**两件相反的事**：
 * vision 是「看懂一张图」，image 是「画出一张图」。图像生成模型（agnes-image-*）不做图像理解，
 * 把两者混成一个标签，用户就会带着图去问一个只会画画的模型。
 * 「声明了却没人读」的字段比没有更糟，所以每一项都必须有人读。
 */
export type ModelCapability = "chat" | "audio" | "vision" | "image";
export const CAPABILITIES: ModelCapability[] = ["chat", "audio", "vision", "image"];
export const CAPABILITY_LABELS: Record<ModelCapability, string> = { chat: "对话", audio: "语音识别", vision: "图像理解", image: "图像生成" };
export type Provider = RecordData & { name: string; baseUrl: string; model: string; keyEnv: string; inputPrice: number; outputPrice: number; enabled: boolean; contextWindow?: number; contextWindowSource?: "user" | "official" | "metadata" | "fallback"; contextWindowSourceLabel?: string; contextWindowSourceUrl?: string; contextWindowAsOf?: string; contextWindowCheckedAt?: number; capabilities?: ModelCapability[]; builtin?: boolean; note?: string;
  /**
   * 单价的来源。只有「通过自动校正/内置快照」写入的价格才带这些字段；
   * 用户手动改过价格后会被清空，界面因此不会把一个人填的数字标成「官网价」。
   */
  priceSource?: string; priceAsOf?: string; priceUrl?: string; priceNote?: string; priceOfficial?: boolean;
  /** 去哪申请自己的 API Key（只有内置预设带这个；用户自建的端点不需要）。 */
  consoleUrl?: string;
  /** 该端点的接入文档。 */
  docsUrl?: string };
/**
 * 免费 Auto 的路由端点：内置免费模型，或用户接入的 0/0 `auto` 网关。
 * 它们只参与「免费模型Auto」的候选池，不再作为可单独选择的模型重复出现。
 */
export const isAutoRouteEndpoint = (provider: { model?: unknown; inputPrice?: unknown; outputPrice?: unknown; builtin?: unknown }) =>
  Number(provider.inputPrice) === 0
  && Number(provider.outputPrice) === 0
  && (provider.builtin === true || String(provider.model || "").trim().toLowerCase() === "auto");
export type AgentDefinition = RecordData & { name: string; role: string; instructions: string; tools: string[]; providerId: string; knowledge: boolean; memoryExcluded?: boolean };
export type MemoryStatus = "active" | "suppressed" | "superseded" | "deleted";
export type MemoryNodeType =
  | "workspace"
  | "session"
  | "agent"
  | "file"
  | "symbol"
  | "tool"
  | "decision"
  | "constraint"
  | "requirement"
  | "artifact"
  | "error"
  | "task";
export type MemoryNode = {
  id: string;
  workspace: string;
  type: MemoryNodeType;
  name: string;
  canonicalName: string;
  importance: number;
  lastSeenAt: number;
};
export type MemoryEdge = {
  id: string;
  workspace: string;
  sourceNode: string;
  relation: "applies_to" | "derived_from" | "references" | "modified" | "resolved_by" | "supersedes" | "depends_on";
  targetNode: string;
  confidence: number;
  validFrom: number;
  validTo?: number;
  sourceMemoryId: string;
};
export type MemoryScoreComponents = {
  semantic: number;
  lexical: number;
  graph: number;
  importance: number;
  confidence: number;
  freshness: number;
  frequency: number;
};
export type MemoryRecallItem = {
  memoryId: string;
  score: number;
  components: MemoryScoreComponents;
  reasons: string[];
  graphPaths: string[];
  redactedBy?: "suppressed" | "expired";
};
export type MemoryRecallRecord = {
  id: string;
  runId: string;
  sessionId: string;
  workspace: string;
  query: string;
  candidateCount: number;
  selected: MemoryRecallItem[];
  omitted: MemoryRecallItem[];
  createdAt: number;
};
/** 记忆条目。版本化状态保留正文供用户对比；软遗忘只降低召回权重，不删除记录。 */
export type MemoryRecord = RecordData & { topic: string; layer: "L1" | "L2" | "L3"; content: string; source: string; confidence: number; status?: MemoryStatus; supersededBy?: string; useCount?: number; runId?: string;
  /** 0–10。项目硬约束、验收标准和架构决策应高于一次普通偏好。 */
  importance?: number;
  /** 固定记忆不会被随机遗忘，且在混合排序中获得稳定加成。 */
  pinned?: boolean;
  lastAccessedAt?: number;
  accessCount?: number;
  sourceRunId?: string;
  sourceMessageId?: string;
  sourceReceiptId?: string;
  validFrom?: number;
  validTo?: number;
  /**
   * 这条记忆属于哪个工作区。去重、取代与写进 `.NexcoreWork/memory.md` 都按它过滤：
   * 不加这一层，两个项目里同主题的事实会互相判成「重复」或「取代」，项目记忆会串味。
   * 旧记录没有这个字段（功能上线前提炼的），它们只在按工作区过滤时被跳过，不会消失。
   */
  workspace?: string };
/** 被淘汰的记忆条目：保留原 topic/layer/content/source 与淘汰原因，供用户查看到底丢的是什么。
 *  id 用 `trash:${originalId}:${evictedAt}` 格式保证幂等——同一条记忆若被反复淘汰会有多条记录，可看到每一次的原因变化。 */
export type MemoryTrash = RecordData & { originalId: string; topic: string; layer: "L1" | "L2" | "L3"; content: string; source: string; confidence: number; useCount: number; createdAt: number; updatedAt: number; evictedAt: number; reason: string };
/** 一次记忆提炼的记录，含被跳过的条目与原因，供用户在界面上核对（MEM-031 至 MEM-038）。 */
export type MemoryLog = RecordData & { runId: string; sessionId: string; trigger: string; created: number; duplicates: number; evicted: number; suppressed?: number; entries: string[]; skipped: { content: string; reason: string }[]; note: string };
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
/**
 * 多模态内容块（OpenAI 兼容）：一段文本，或一张图片。
 * 图片既可以是公网 URL，也可以是 data URL —— 具体哪种由供应商决定，
 * 我们两条都发，认不认由对面说了算（见 packages/core/attachments.ts 的说明）。
 */
/**
 * 「免费模型Auto」的哨兵值：不是某个端点，而是一种选法——在用户已启用、单价 0/0 的端点里挑。
 * 放在共享类型里是因为**前后端都要认它**：界面拿它当下拉里的选项值，运行时拿它当路由信号。
 */
export const FREE_AUTO = "auto:free";

export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type ChatMessage = { role: "system" | "user" | "assistant" | "tool"; content: string | ContentPart[] | null; tool_calls?: ToolCall[]; tool_call_id?: string };
/**
 * 图片附件。**单独一张表存**，运行上只留 id —— 因为 GET /api/runs 会把所有运行一次性返回，
 * 把 data URL 挂在运行上等于每次轮询都搬几 MB base64。界面上按 id 单独取。
 */
export type Attachment = RecordData & { name: string; mime: string; bytes: number; dataUrl: string };
/**
 * 用户随消息上传的文档（已经在本机转成 Markdown/纯文本）。
 * 图片仍走 Attachment 与识图端点；这里只存文本，所以不会把二进制塞进每次轮询的 /api/runs。
 */
export type FileAttachment = RecordData & {
  name: string;
  mime: string;
  characters: number;
  content: string;
  reader?: string;
  ocr?: boolean;
  warnings?: string[];
};
export type RunState = "queued" | "running" | "waiting_approval" | "interrupted" | "completed" | "failed" | "cancelled";
export type Run = RecordData & {
  sessionId: string; projectId?: string; agentId: string; providerId: string; model: string;
  /** 本轮执行路径：简单任务直接做，复杂任务才允许一次轻量计划。 */
  executionMode?: "direct" | "planned";
  /** 本轮权限边界。旧运行没有这个字段时按 ask 处理。 */
  accessMode?: AccessMode;
  /** Computer Ctrl 胶囊是否在当前对话显式开启。 */
  computerMode?: boolean;
  /** 智能体在本轮申请后获得的电脑控制权限；不会自动延续到下一轮。 */
  computerGranted?: boolean;
  /**
   * 这一轮的工作区（绝对路径）。**跟着运行快照走，不读全局**：用户可以在每次新建对话时指定工作文件夹，
   * 换一次对话就换一个目录，而已经在跑的那一轮不能因为设置变了就换地方写文件。
   * 空/缺省的旧记录按创建时的默认工作区处理（见 runtime.workspaceOf）。
   */
  workspace?: string;
  status: RunState; input: string; output: string; error: string;
  steps: number; tokens: number; cost: number; startedAt: number; endedAt: number;
  /** 本轮的图片附件 id（图片本体在 attachments 表里）。空/缺省就是纯文本对话。 */
  attachments?: string[];
  /** 本轮上传的文档 id（正文在 files 集合里，进入上下文时按上限注入）。 */
  files?: string[];
  checkpoint: ChatMessage[]; pending: ToolCall[]; agent: AgentDefinition; provider: Provider;
  settings: Settings; /**
 * 运行类型。
 *
 * `subtask` 是**子智能体**（builtin_delegate 派发出去的那几个）：它有自己的上下文与步数预算，
 * 只读、不往会话里写回复、不进记忆提炼——它是给主智能体的一份材料，不是这个对话里的一个回合。
 */
kind: "chat" | "workflow" | "crew" | "subtask"; definition?: Workflow; nodeIndex: number;
  nodeResults: Record<string, string>; citations: Citation[];
  /** 注入层段落（第 18 章 CTX-021：安全约束压缩后由系统重新注入，因此按段保存而不是拼成一段文本）。 */
  injection?: string[];
  /** 已完成的压缩轮次，用于 maxCompactionRounds 与版本号。 */
  contextRound?: number;
  /** Older turns summarized at run start; retained when this run compacts again. */
  historyRetention?: import("../context/types.ts").Retention;
  /** 本轮实际注入的记忆 id，用于累加使用频率并防止回写形成反馈环（MEM-013、MEM-019）。 */
  recalledIds?: string[];
  /** 本轮记忆召回的可解释回执；列表接口会剥离，详情与回放可查。 */
  recallTrace?: MemoryRecallRecord;
  /**
   * 本轮 Auto 的任务判断（问的是不是最新信息、要不要看图/出图、难不难、输入多长）。
   * 不是 Auto 时也可能有：它同时决定「预加载哪些工具分组」与「要不要在注入层提醒先搜再答」。
   * 存下来是为了让「为什么选了这个模型」在运行记录里查得到，而不是只活在这一轮的代码里。
   */
  route?: TaskProfile;
  /** 路由附加给模型的一句话（例如「问的是今天的事：必须先搜再答」），随注入层进上下文。 */
  routeNote?: string;
  /**
   * 尚未命中的断点节点 id（BLD-014）。命中即从列表移除，因此恢复后不会再停在同一处。
   * 断点属于「这次调试」而不是工作流契约，所以存在运行记录上、不写进定义，也不会污染版本差异。
   */
  breakpoints?: string[];
  /**
   * 本次运行实际下发给模型的工具定义指纹（19.4 第 6 条）。改了任何工具的描述或参数，指纹就变，
   * 于是「这次运行用的是哪一版工具定义」可查——只记一个写死的版本号等于没记。
   */
  toolVersion?: string;
  /**
   * 每个具体操作在本运行中的连续失败次数。普通工具使用工具名；电脑控制再按 mode/action/app 细分。
   * 熔断判据是「连续」而不是「累计」：
   * 中间成功过一次就清零，所以一个偶发失败不会把工具永久拉黑。
   */
  toolFailures?: Record<string, number>;
  /**
   * 本次运行是否已停用工具。
   *
   * 触发条件是「参数不是合法 JSON」的调用累计到 6 次——弱模型会在这条路上反复重试
   * （实测一句话 34 轮、6 万 token），按单个工具计的 3 次熔断挡不住它在不同名字之间轮换。
   * 一旦停用，后续步骤不再下发任何工具，模型只能直接用文字回答。
   */
  toolingDisabled?: boolean;
  /** 本次运行里「工具参数不是合法 JSON」的累计次数，用于运行级熔断（见 toolingDisabled）。 */
  invalidToolCalls?: number;
  /** 弱模型只说不做时，已经追加过几次“立即行动”纠正；每轮最多一次，避免烧 token。 */
  actionNudges?: number;
  /** 不可恢复的工具授权失败；模型仍会收到 Observation，但本轮最终必须标记为失败。 */
  toolAuthorizationError?: string;
  /**
   * 本次运行**产出**的附件 id（目前只有图像生成工具会往这里写）。注意与 `attachments` 区分：
   * 那个是本轮用户**输入**的图片，这个是运行**生成**出来的产物。产物要跟着助手消息一起落库，
   * 否则用户拿到的只有一句「已生成」的文字，图却再也找不回来。
   */
  artifacts?: string[];
  acceptance?: { ok: boolean; checked: number; issues: string[] };
  /**
   * 按需加载模式下已加载的分组（19.2）。存在运行上而不是设置上：
   * 加载是「这次运行里模型问过什么」，换一次运行就该重新问，不该被上一次的加载状态带着走。
   */
  toolGroups?: string[];
  /** 主模型看不懂图时，识图小模型给出的图片描述（随注入层进上下文，也留在运行记录里）。 */
  visionNote?: string;
  /** 逐步的过程记录（见 StepRecord）。跟着助手消息一起落库，翻历史对话时也看得到。 */
  process?: StepRecord[];
};
/** 一次文件产出：+N / -M 按行算，absolute 是给用户拿去打开或复制的完整路径。 */
export type FileChange = { path: string; absolute: string; added: number; removed: number; bytes: number };
/** 一次工具调用。summary 是给人看的一句话，不是原始 JSON——原始结果按 receiptId 回读。 */
export type ToolRecord = { tool: string; args: string; risk: number; duration: number; ok: boolean; summary: string; files?: FileChange[]; detail?: string; exitCode?: number | null;
  /** 落在 receipts 表里的那一条的 id。任务画布用它标出「这个节点可以下钻回原文」。 */
  receipt?: string };
/**
 * 一轮模型调用的过程记录。这是「对话过程可见」的数据源：
 * 这些信息过去只存在于事件轨迹里，界面上一字不显示，于是模型说「我创建了文件」而实际没创建时，
 * 用户无从分辨。
 *
 * 注意 thinking 与 plan 的语义，别在界面上把它们说成「思维链」：
 * 内置的 agnes 模型在**流式**响应里不返回 reasoning 内容（delta 只有 role 与 content），
 * 所以 thinking 存的是「思考时长」= 从发起请求到第一个正文 token 的等待时间，
 * plan 存的是模型在调用工具之前说出来的那段计划文字。把等待时间叫「思考时长」是诚实的。
 */
export type StepRecord = { seq: number; model: string; duration: number; thinking: number; reasoning?: string; plan: string; tokens: number; cost: number; tools: ToolRecord[];
  /**
   * 这一步是「同一步的重试」而不是新的一步（输出撞上单轮上限后的续写/重发）。
   * 之所以要标出来：重试也真花了钱，得留在过程记录里；但它不该让步数往上跳，
   * 否则界面上的步数会虚高，用户看到的就是「一个简单任务跑了 80 步」。
   * 有它时 seq 与它重试的那一步相同。
   */
  retry?: boolean };
/**
 * 自动批准白名单：命中它的工具不再逐次弹审批。
 *
 * 为什么要有它：审批原本绑定**具体内容**（同一次写入改了内容就要重新确认），这是这条护栏里最要紧的一条，
 * 但代价是「连着写十个文件要确认十次」——真实使用里用户会开始无脑点批准，那比白名单更危险。
 * 所以给一条**显式、可见、可撤销**的捷径：加白名单是用户在审批卡片上手点的一个动作，
 * 命中的范围写在记录里（工具 + 工作区），并且在设置页能看见、能撤销。
 * workspace 为空表示「所有工作区都用这个工具的自动批准」，默认不这么给——加白名单时记的是当前工作区。
 */
export type ApprovalRule = { id: string; tool: string; workspace: string; note: string; createdAt: number };
export type RunEvent = { id: number; runId: string; type: string; data: Record<string, unknown>; ts: number };
export type Citation = {
  id: string;
  docId: string;
  title: string;
  text: string;
  position: number;
  score: number;
  source?: "xerj";
  index?: string;
  path?: string;
  line?: number;
  license?: string;
  licenseWarning?: string;
};
/** 语音识别端点。只做接口对接与本地识别，不内置任何语音合成权重或音色克隆路径（文档 2.1）。 */
export type AsrConfig = RecordData & {
  name: string; baseUrl: string; model: string; keyEnv: string; enabled: boolean;
  /** 领域热词（可选）：按 OpenAI 兼容的 prompt 字段随音频一起发给端点，端点不认这个字段时会被忽略。 */
  hotwords?: string;
};
export type WorkflowNode = {
  id: string;
  /**
   * 节点类型。
   *
   * `tool` 是「直接调一个只读工具」的节点：把上一个节点的输出喂给它，它把工具结果交给下一个节点。
   * 有了它，「审核规则清单 → 模型逐项审」这种流程不必再靠人在节点指令里手抄规则。
   * 能用哪些工具由 runtime 里的白名单说了算（只读、且真的走 executeTool 那条实现）。
   *
   * `condition` 是闸门节点：上游文本里出现 `when` 就继续，没出现就停在它这里（后面的节点不执行，
   * 运行结论会写清停在哪、为什么）。这不是 DAG 分支——本版本的执行仍是串行一条线，
   * 条件只能决定「往不往下走」，不能决定「往哪条路上走」。
   *
   * `loop` 是迭代节点：把同一件事连着做 `repeat` 遍，每一遍接着上一遍的结果（不是从头重来），
   * 最终输出是最后一遍的结果。写「先出一版、再改一版、再收紧一版」这种活时用它，
   * 比在一个节点指令里许愿「请反复打磨」要实在——每一遍都是模型真的又跑了一次。
   */
  type: "start" | "model" | "knowledge" | "approval" | "tool" | "condition" | "loop" | "end";
  label: string;
  prompt: string;
  /** 节点绑定的智能体：模型节点用它决定「这一步由谁执行、用哪个模型」。 */
  agentId?: string;
  /** 工具节点要调的那个工具名（注册表里的线上函数名，如 builtin_review_rules）。 */
  tool?: string;
  /** 条件节点要等的那个词：上游文本里出现它就继续；留空表示「只要上游非空就继续」。 */
  when?: string;
  /** 循环节点做几遍：1–20，缺省 3。每多一遍都是一次真实的模型调用与计费。 */
  repeat?: number;
};
export type Workflow = RecordData & { name: string; nodes: WorkflowNode[]; version: number };
/** 每次保存或回滚生成的快照，定义完整可独立回读（BLD-018）。 */
export type WorkflowVersion = RecordData & { workflowId: string; collection: string; definition: Workflow };
export class AppError extends Error {
  status: number; code: string;
  constructor(code: string, message: string, status = 400) { super(message); this.code = code; this.status = status; }
}
export function text(value: unknown, name: string, max = 10000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new AppError("INVALID_INPUT", `${name}须为 1–${max} 个字符`);
  return value.trim();
}
/**
 * 取出消息里的纯文本。助手回复实际永远是字符串，多模态只会出现在用户那条上；
 * 这个函数只是把 `string | ContentPart[] | null` 收窄回字符串，顺带兜住数组形态
 * （图片块直接跳过——要的是文字，不是把 base64 当正文）。
 */
export function plainText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter(part => part.type === "text").map(part => part.text).join("\n");
  return "";
}
export function number(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new AppError("INVALID_INPUT", `${name} 须在 ${min}–${max} 之间`);
  return value;
}
/**
 * 数值型设置的中文名。
 *
 * 为什么要有这张表：报错以前直接把内部键名丢给用户看——「maxSteps 须在 1–100 之间」。
 * 用户看到的是界面上的「单次最大步骤」，两边对不上，等于让他自己去猜哪个字段错了。
 * 这张表与设置页的标签同源（apps/web 那边也从这里取），改一处就够。
 */
export const SETTING_LABELS: Record<string, string> = {
  maxSteps: "单次最大步骤", maxToolCalls: "单轮工具调用上限", maxConcurrency: "并发运行上限", toolTimeoutMs: "工具超时",
  contextWindow: "上下文窗口", outputTokens: "单轮最大输出", chatFontSize: "对话正文字号", codeFontSize: "代码字号", budget: "单次预算上限",
  dailyBudget: "单日预算上限", memoryInterval: "记忆提炼间隔（轮）", memoryIdleMinutes: "记忆空闲触发（分钟）",
  memoryMax: "记忆条数上限", memoryTtlDays: "记忆保留天数",
  controlMode: "电脑控制模式", deciderProviderId: "决策模型"
};
// toolTimeoutMs 为 0 表示「用每个工具自己声明的超时」：注册表里那一行 timeout 就是默认值，
// 这里只提供整体收紧或放宽的余地，且放宽不得超过该工具声明的上限（见 tools.timeoutOf）。
// memoryIdleMinutes 决定「空闲触发 + 新会话预热」：会话末次聊天完成后空闲 N 分钟，
// 下次创建任意运行前会先把这段时间的对话一起提炼。0 表示关闭，只按对话轮数触发。
// 另外它还是「结束后自动压缩」那个定时器的间隔：一轮结束就排一个 N 分钟的定时器，
// 到点且这段时间没有新对话就自动压缩，不必等下次开新对话。两个消费者共用这一个阈值。
// memoryIdleMinutes 默认 5 分钟：用户明确要求「对话结束后 5 分钟自动压缩记忆」。
// 它现在有两个消费者——定时器（结束后自动跑）与懒触发（下次创建运行前兜底），两者共用这一个阈值。
/**
 * outputTokens 从 2048 提到 8192，contextWindow 兜底从 16000 提到 32768（8192 / 32768 = 25%，仍在
 * 「输出不超过窗口 30%」的护栏内）。起因是一次**真实的失败**：让模型写一个 162 行的贪吃蛇网页，
 * 它把整份 HTML 当作工具参数输出，2048 的额度在半路用完，finish_reason 变成 length，
 * 工具调用 JSON 被截断，整轮直接判失败（「模型提前停止（length）」）。
 *
 * 写文件这件事本身就要把整份内容塞进一次输出里，2048 对代码生成根本不够——这不是模型的问题，
 * 是默认值定小了。contextWindow 是**兜底值**（供应商自己声明了窗口就按它算），所以抬高它只影响
 * 那些没声明窗口的自建端点，且它们真装不下时会由上游明确报错。
 */
/**
 * 默认上下文窗口。
 *
 * 从 32768 提到 65536 是被真机逼的：预算是窗口的 70%（22937），而一个「写个小游戏」的任务实测要到
 * 24.5k——工具定义 6.1k + 固定前缀 0.9k + 技能正文 5.8k + 模型自己写文件的整份内容 11.1k。
 * 到了上限就整轮拒绝执行，用户看到的是「简单小任务也做不完」。现在的模型窗口普遍 128k 起，
 * 32768 这个默认值本身太小了；真比这个小窗口的端点，可以在设置里改回去。
 */
export const DEFAULT_SETTINGS: Settings = { shell: true, network: false, maxConcurrency: 3, helperProviderId: "", controlMode: "dry-run", deciderProviderId: "", theme: "light", chatFontSize: 13, codeFontSize: 12, maxSteps: 80, maxToolCalls: 8, contextWindow: 65536, outputTokens: 8192, budget: 1, dailyBudget: 20, fallback: [], memory: true, memoryMode: "write", memoryInterval: 5, memoryIdleMinutes: 5, memoryMax: 200, memoryTtlDays: 90, approvalSound: true, fullAccess: false, /**
 * 工具下发方式。默认 `lazy`（按需）。
 *
 * 实测：22 个工具的定义一次就是 7234 tokens，而它**每一轮都要带**；按需下发首轮只要 1685
 * （加载器 + 分组索引），用到哪个分组再加载哪一组（工作区文件那组 +1242）。
 * 换来的是每轮省约 4300 tokens——这正是用户说「token 消耗太猛」时最粗的那根管子。
 * 代价是新分组首次使用多一次加载往返；嫌麻烦可以在设置里改回「全部下发」。
 */
toolLoading: "lazy", toolTimeoutMs: 0, contextPolicy: structuredClone(DEFAULT_POLICY), visionProvider: "", imageProvider: "", visionDeep: false };
