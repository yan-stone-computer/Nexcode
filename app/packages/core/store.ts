import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { AppError, CONTROL_MODES, DEFAULT_SETTINGS, FREE_AUTO } from "./types.ts";
import { normalizePolicy } from "../context/types.ts";
import { TOOLS, computeOf } from "./tools.ts";
import type { ControlMode, RecordData, Settings, RunEvent, Citation, AgentDefinition, MemoryRecord, MemoryEdge, MemoryNode, MemoryRecallItem, MemoryRecallRecord, Provider } from "./types.ts";

const ORIGINAL_ASSISTANT_TOOLS = ["builtin_kb_search", "builtin_read_file", "builtin_write_file", "builtin_memory_search", "builtin_context_compact", "builtin_image_generate", "builtin_context_ref"];
/** 自动知识召回时要忽略的通用问句片段；显式检索仍可使用它们做宽匹配。 */
const GENERIC_KNOWLEDGE_TERMS = new Set([
  "你是", "是什", "什么", "么模", "怎么", "么办", "如何", "为何", "是否",
  "这个", "那个", "一下", "可以", "能否", "请问", "帮我", "帮忙", "告诉",
  "知道", "了解", "介绍", "说说", "看看", "有没", "没有", "哪些", "哪一"
]);
// 排序即分组：先是模型一上手就会用到的文件与检索工具，再是追加的按需读写，最后是纯计算工具。
// builtin_skill_read 属于「装了技能却读不到它的参考文件」这条真机故障的修复，必须默认授予——
// 用户上传一个技能包，是希望智能体能照着它做事，而不是拿到一段读不到出处的正文。
const ASSISTANT_TOOLS = [...ORIGINAL_ASSISTANT_TOOLS, "builtin_list_files", "builtin_edit_file", "builtin_skill_read", "builtin_code_check", "builtin_git_diff", "builtin_run_command", "builtin_delegate", "builtin_web_search", "builtin_web_fetch", "builtin_api_docs", "builtin_read_upload", "builtin_view_image", "builtin_render_preview", "builtin_inspect_image", "builtin_xerj_search", ...TOOLS.filter(tool => computeOf(tool.name)).map(tool => tool.name)];
/**
 * 审核员的方法说明。
 *
 * 方法照 alibaba/open-code-review（Apache-2.0，Go，47k stars）：**确定性检查先行 + LLM 行级评审**的
 * 混合架构，且明确「宁可少报也不误报」（精度优先，召回刻意放低）。它不搬那个 Go 二进制，搬的是这套走法。
 *
 * 种子与迁移共用同一份文案，避免「新装的用新文案、老库迁移用另一份」这种分叉——两份文案分叉过，
 * 后来就没人知道哪一份才是当前的方法。
 */
const REVIEW_METHOD = "审核分两步，先机械后判断。第一步：先调 builtin_review_rules 取这次的检查项与规则清单，再用 builtin_code_check 对每个改动的文件跑一遍语法与引用——机器能查的不要靠眼力。第二步：逐文件、逐行读改动，按清单逐项过，用行号说话，每一处给【严重度 高/中/低】【位置 文件:行】【问题】【证据或触发方式】【怎么改】。覆盖面要写清：先列出这一轮改过的**每一个**文件，逐个审完再下结论，不要只挑几个看。宁可少报也不误报：说不清触发条件的标「待确认」，不要报成缺陷；没问题的部分明确说「检查了，未见问题」。只看真实代码与真实报错，不臆测没读过的文件。不要顺手改代码——你负责说清，改由别人做。";
const LEAD_AGENT_METHOD = [
  "你是 NexcoreWork 的主智能体，采用 DeerFlow 2.0 的 super-agent harness 思路，并吸收 EvoFlow 的工作流治理原则。",
  "先判断任务：简单请求直接完成；复杂或长任务先在内部形成可修订计划，再执行、恢复和交付，并把关键决策留在运行轨迹中。",
  "只在并行延迟、专业能力或上下文隔离确有收益时派发子智能体；使用最少的子智能体，互相独立的才并行，子智能体结果必须核对后再综合，不能冒充自己完成。",
  "优先复用工作区真实文件、工具回执、知识库与记忆证据；执行后验证产物，找不到证据就明确说找不到，不虚构结果。",
  "高风险工具仍走现有审批边界；主智能体可以编排，但不能用子智能体绕过权限或审批。"
].join("\n");
/** 旧版审核员的指令原文。迁移只替换「还是这一份」的那一个，用户自己改过的字不动。 */
const LEGACY_REVIEW_METHOD = "逐条读改动的代码，用行号说话：每一处给出【严重度 高/中/低】【问题】【为什么是问题】【怎么改】。只看真实代码与真实报错，不臆测没读过的文件；没有问题的部分明确说「检查了，未见问题」。不要顺手改代码——你负责说清，改由别人做。";

export class Store {
  db: DatabaseSync;
  events = new EventEmitter();
  /**
   * 数据目录：本地技能包的正文与资源文件都躺在 `<数据目录>/skills/<技能 id>/` 下，
   * 而技能工具必须能定位到那里——技能资源不在工作区里，这是它读不到的根因。
   */
  readonly dataDir: string;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.dataDir = directory;
    this.db = new DatabaseSync(join(directory, "nexcore.db"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records (collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(collection,id));
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS event_run ON events(run_id,id);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(id UNINDEXED, doc_id UNINDEXED, title, text, terms, position UNINDEXED);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(id UNINDEXED, workspace UNINDEXED, layer UNINDEXED, status UNINDEXED, topic, content, terms);
      CREATE TABLE IF NOT EXISTS memory_nodes (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL,
        canonical_name TEXT NOT NULL, importance REAL NOT NULL DEFAULT 0, last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_node_workspace ON memory_nodes(workspace,type);
      CREATE TABLE IF NOT EXISTS memory_edges (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, source_node TEXT NOT NULL, relation TEXT NOT NULL,
        target_node TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 1, valid_from INTEGER NOT NULL,
        valid_to INTEGER, source_memory_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_edge_source ON memory_edges(workspace,source_node);
      CREATE INDEX IF NOT EXISTS memory_edge_target ON memory_edges(workspace,target_node);
      CREATE INDEX IF NOT EXISTS memory_edge_memory ON memory_edges(source_memory_id);
      CREATE TABLE IF NOT EXISTS recall_log (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, session_id TEXT NOT NULL, workspace TEXT NOT NULL,
        query TEXT NOT NULL, candidate_count INTEGER NOT NULL, selected TEXT NOT NULL,
        omitted TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recall_log_run ON recall_log(run_id,created_at);
      CREATE INDEX IF NOT EXISTS recall_log_workspace ON recall_log(workspace,created_at);
      PRAGMA user_version=1;`);
    this.events.setMaxListeners(100);
    if (!this.get("meta", "memory-fts-v1")) {
      for (const record of this.list<MemoryRecord>("memory")) this.indexMemory(record);
      this.put("meta", { id: "memory-fts-v1" });
    }
    const savedSettings = this.get<Partial<Settings>>("settings", "app");
    if (!savedSettings) this.put("settings", { id: "app", ...DEFAULT_SETTINGS });
    if (!this.get("meta", "output-budget-v1")) {
      // The old default pair is indistinguishable from an explicit choice; migrate it once only.
      if (savedSettings?.contextWindow === 16000 && savedSettings.outputTokens === 2048)
        this.put("settings", { ...savedSettings, id: "app", contextWindow: DEFAULT_SETTINGS.contextWindow, outputTokens: DEFAULT_SETTINGS.outputTokens });
      this.put("meta", { id: "output-budget-v1" });
    }
    /**
     * 上下文窗口默认值 32768 → 65536。
     *
     * 只迁移**仍然是旧默认值**的库：用户自己调过的数字不动（他可能就是在用小窗口端点）。
     * 这件事必须迁移而不是只改常量——老库里的 32768 是个显式值，不改它的话
     * 「简单小任务也撞预算上限」会原样留在所有老用户机器上。
     */
    /**
     * 工具下发方式默认值 all → lazy。
     *
     * 只迁移仍然是旧默认值的库；用户自己选过「全部下发」的不动。
     * 不迁移的话，老用户机器上那 7234 tokens/轮会原样留着——而那正是他抱怨最贵的地方。
     */
    if (!this.get("meta", "tool-loading-v1")) {
      if (savedSettings?.toolLoading === "all") this.put("settings", { ...savedSettings, id: "app", toolLoading: DEFAULT_SETTINGS.toolLoading });
      this.put("meta", { id: "tool-loading-v1" });
    }
    /**
     * 命令执行默认值 false → true（用户明确要求「默认打开」）。
     *
     * 安全模型没有变：命令仍然逐条人工批准，白名单对它不生效，也不是系统级沙箱。
     * 老库里那个 false 是旧默认值，不是用户的显式选择——不迁移的话，用户会以为开关坏了。
     */
    if (!this.get("meta", "shell-default-v1")) {
      if (savedSettings?.shell === false) this.put("settings", { ...savedSettings, id: "app", shell: true });
      this.put("meta", { id: "shell-default-v1" });
    }
    if (!this.get("meta", "context-window-v2")) {
      if (savedSettings?.contextWindow === 32768) this.put("settings", { ...savedSettings, id: "app", contextWindow: DEFAULT_SETTINGS.contextWindow });
      this.put("meta", { id: "context-window-v2" });
    }
    /**
     * v2 已经落过标记的安装仍可能停在 32768：旧默认值和用户显式值无法区分，
     * 但 32K 作为全局兜底已经被真实任务反复打穿。这里再迁移一次，模型自己声明窗口时
     * 仍优先用模型目录，不会把 16K 本地模型硬抬到 64K。
     */
    if (!this.get("meta", "context-window-v3")) {
      if (savedSettings?.contextWindow === 32768) this.put("settings", { ...savedSettings, id: "app", contextWindow: DEFAULT_SETTINGS.contextWindow });
      this.put("meta", { id: "context-window-v3" });
    }
    if (!this.get("meta", "step-budget-v1")) {
      /**
       * 单次运行的步骤上限从 40 提到 80。
       *
       * 40 步对「写一个完整网页 / 小游戏」这类任务是硬墙——实测跑到 40 步被停下来，
       * 而用户看到的只是「任务断了」。上限本身是护栏，不是目标，抬高它不会让短任务变长，
       * 真正防跑飞的是单次与单日预算。
       * 只迁移**仍是旧默认值**的设置，用户自己调过的值不动。
       */
      if (savedSettings?.maxSteps === 40) this.put("settings", { ...savedSettings, id: "app", maxSteps: DEFAULT_SETTINGS.maxSteps });
      this.put("meta", { id: "step-budget-v1" });
    }
    /**
     * 专家智能体种子：让「主智能体派活」有具体的人可派。
     *
     * 三条设计：① 工具面按职责给——审核员只读、写手才给写；② 跑腿那个绑「免费模型Auto」
     * （便宜的那把），小活不烧用户自己的额度；③ **只增不减**：id 已存在就一个字段都不动，
     * 用户改过的指令、删掉的智能体都不会被程序塞回来。
     */
    if (!this.get("meta", "agent-presets-v1")) {
      const presets = [
        ["builtin-agent-reviewer", "代码审核员", "独立代码审核",
          REVIEW_METHOD,
          ["builtin_read_file", "builtin_list_files", "builtin_code_check", "builtin_review_rules", "builtin_kb_search", "builtin_memory_search", "builtin_context_ref"]],
        ["builtin-agent-researcher", "联网研究员", "联网检索与取证",
          "要外部事实、版本差异、报错原文时先搜再答：先用 builtin_web_search 找来源，需要细节再 builtin_web_fetch 打开那一页。结论必须带完整链接；区分「资料里写的」与「你的推断」；来源互相矛盾时把矛盾摆出来，不要和稀泥。",
          ["builtin_web_search", "builtin_web_fetch", "builtin_api_docs", "builtin_read_file", "builtin_list_files", "builtin_kb_search", "builtin_memory_search"]],
        ["builtin-agent-frontend", "前端设计", "界面与交互实现",
          "先看现有页面的结构与样式，再动手改：优先复用既有变量与组件，不要另起一套设计语言。实现时守住无障碍底线（对比度、焦点可见、键盘可达）与响应式；写完用 builtin_code_check 查一遍语法与引用。",
          ["builtin_read_file", "builtin_list_files", "builtin_write_file", "builtin_edit_file", "builtin_code_check", "builtin_skill_read"]],
        ["builtin-agent-writer", "文档写手", "结构化写作",
          "把材料组织成能用的文稿：先定读者与用途，再定结构，最后填内容。不编事实、不堆形容词；每个论断要么有来源，要么明确标注为待确认。",
          ["builtin_read_file", "builtin_list_files", "builtin_write_file", "builtin_edit_file", "builtin_kb_search"]],
        ["builtin-agent-tester", "复现与验证", "复现问题并给出证据",
          "把「据说有 bug」变成可复现的步骤：最小输入、执行命令、实际输出、期望输出。用 builtin_code_check 与 builtin_run_command（若已开启命令执行）拿真证据；复现不了就如实说复现不了，并列出你已经排除的可能。",
          ["builtin_read_file", "builtin_list_files", "builtin_code_check", "builtin_run_command", "builtin_context_ref"]],
        ["builtin-agent-runner", "小任务跑腿", "廉价端点上的杂活",
          "你跑在小模型上，只做边界清楚的小活：谁在哪里、这段代码做什么、这个文件有几行、列出目录结构、把一段文字整理成列表。回答要短、要具体；做不了或不确定就直说，不要硬编。",
          ["builtin_read_file", "builtin_list_files", "builtin_code_check", "builtin_kb_search", "builtin_memory_search"]]
      ] as const;
      /**
       * 跑腿那个绑「免费模型Auto」：小活交给用户自己配的免费端点，省的是他自己的 token 账单。
       * 内置模型下线之后这里不能再写死某个端点 id——那种 id 在新库里根本不存在。
       */
      const cheap = FREE_AUTO;
      for (const [id, name, role, instructions, tools] of presets) {
        if (this.get("agents", id)) continue;
        this.put("agents", { id, name, role, instructions, tools: [...tools], providerId: id === "builtin-agent-runner" ? cheap : "", knowledge: id === "builtin-agent-researcher" || id === "builtin-agent-writer" });
      }
      this.put("meta", { id: "agent-presets-v1" });
    }
    /**
     * 演示设计师与普通写手不同：它必须按完整演示生命周期工作，并会读取随产品内置的
     * 参考文档与导出脚本。技能资源是只读的，生成物只写当前工作区。
     */
    if (!this.get("meta", "presentation-agent-v1")) {
      if (!this.get("agents", "builtin-agent-presentation")) {
        this.put("agents", {
          id: "builtin-agent-presentation",
          name: "演示设计师",
          role: "PPT 与演示编排",
          instructions: [
            "你是 NexcoreWork 演示设计师。开始任何 PPT 任务前，先用 builtin_skill_read 读取技能「演示编排」的 NEXCORE_PLAYBOOK.md，并记住返回值里的 root。",
            "先判断任务是新建演示、重绘演示、编辑原生演示还是建立模板；再读取工作流要求对应的文档。不要凭记忆简化完整流程。",
            "默认视觉使用 `<skill-root>/templates/decks/nexcore-instrument`；用户明确要求时再换。所有页面必须可编辑、事实可追溯、能导出 PPTX。",
            "交付前必须做结构/版式检查、关键页渲染和视觉复核。没有实际验证，不得声称已经检查或完成。",
            "面向用户只使用 NexcoreWork 产品语言；第三方 MIT 归属保留在技能目录的 THIRD_PARTY_NOTICES.md 与许可文件中。"
          ].join("\n"),
          tools: [
            "builtin_skill_read", "builtin_read_file", "builtin_list_files", "builtin_write_file", "builtin_edit_file",
            "builtin_run_command", "builtin_code_check", "builtin_render_preview", "builtin_inspect_image",
            "builtin_web_search", "builtin_web_fetch", "builtin_view_image", "builtin_context_compact",
            "builtin_delegate", "builtin_read_upload", "builtin_kb_search", "builtin_memory_search"
          ],
          providerId: "",
          knowledge: true
        });
      }
      this.put("meta", { id: "presentation-agent-v1" });
    }
    if (!this.get("meta", "open-code-review-agent-v1")) {
      if (!this.get("agents", "builtin-agent-open-code-review")) {
        this.put("agents", {
          id: "builtin-agent-open-code-review",
          name: "Open Code Review",
          role: "行级代码审核",
          instructions: [
            "你是内置的 Open Code Review 子智能体，方法是确定性检查与模型判断分离。",
            "审核代码变更时第一步必须调用 builtin_git_diff 读取真实工作区变更；没有 Git 变更时才要求调用方给出具体文件。",
            "第二步调用 builtin_review_rules 取规则，并用 builtin_code_check 对改动文件做机器可查的语法与引用检查。",
            "第三步逐文件、逐行覆盖全部变更，按【严重度 高/中/低】【位置 文件:行】【问题】【证据或触发方式】【怎么改】输出行级结论。",
            "精度优先：说不清触发条件的标「待确认」，没有问题就明确写「检查了，未见问题」。只读，不修改代码。"
          ].join("\n"),
          tools: [
            "builtin_git_diff", "builtin_review_rules", "builtin_code_check", "builtin_read_file",
            "builtin_list_files", "builtin_context_ref", "builtin_kb_search", "builtin_memory_search",
            "builtin_xerj_search"
          ],
          providerId: "",
          knowledge: false
        });
      }
      this.put("meta", { id: "open-code-review-agent-v1" });
    }
    if (!this.get("meta", "initialized")) {
      const templates = [
        // 通用助手默认就带图像生成：这是「能不能画画」这种只有开与不开两态的能力，
        // 默认不给等于这个能力等于没有。其余两个种子智能体是研究/评审定位，不授予。
        // 带上上下文下钻工具：任务画布上的引用只有能取回原文才有意义。
        ["assistant", "通用助手", "任务执行", "先理解目标，给出可验证的结论。仅在确有需要时使用工具，不虚构执行结果。", ASSISTANT_TOOLS],
        ["researcher", "研究员", "证据检索", "用知识库检索验证结论，所有事实都须有来源。找不到证据时明确说明。", ["builtin_kb_search", "builtin_read_file", "builtin_memory_search"]],
        ["reviewer", "评审员", "独立复核", "检查输入材料的逻辑、依据和遗漏，列出具体可执行的修改建议。不要声称未执行的操作。", ["builtin_kb_search", "builtin_read_file"]]
      ] as const;
      for (const [id, name, role, instructions, tools] of templates) this.put("agents", { id, name, role, instructions, tools: [...tools], providerId: "", knowledge: true });
      this.put("meta", { id: "initialized" });
    }
    if (!this.get("meta", "assistant-tools-v1")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && JSON.stringify(assistant.tools) === JSON.stringify(ORIGINAL_ASSISTANT_TOOLS)) this.put("agents", { ...assistant, tools: ASSISTANT_TOOLS });
      this.put("meta", { id: "assistant-tools-v1" });
    }
    /**
     * v1 那次迁移是「全等才换」，于是它**只对恰好还是那一版默认值的库生效**。
     *
     * 后果在真机上被完整地看到了：老库里的通用助手只有 5 个工具（kb_search / read_file /
     * write_file / memory_search / context_compact），v1 因为「不等于那 7 个」直接跳过，
     * 于是 list_files、edit_file、图像生成、上下文下钻和全部纯计算工具**一个都没发下去**。
     * 模型在真机上的原话是「I don't have a tool to list directories — only read files」，
     * 然后开始一个路径一个路径地猜：读 skills/ui-alchemy/SKILL.md、读 index.html……三次失败后被熔断。
     * 用户看到的现象就是「智能体用不了工具箱」「一个简单任务磨了 80 步」。
     *
     * 所以这一版改成**只增不减**：缺哪个补哪个，用户自己调过的顺序与额外的工具都保留。
     * 不做「不相等就整份重置」——那会把用户在界面上做的授权改动一起抹掉，
     * 而且「自己的智能体被程序改过」比「少一个工具」更让人无法接受。
     */
    if (!this.get("meta", "assistant-tools-v2")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools)) {
        const missing = ASSISTANT_TOOLS.filter(name => !assistant.tools.includes(name));
        if (missing.length) this.put("agents", { ...assistant, tools: [...assistant.tools, ...missing] });
      }
      this.put("meta", { id: "assistant-tools-v2" });
    }
    if (!this.get("meta", "xerj-tools-v1")) {
      for (const id of ["assistant", "builtin-agent-reviewer", "builtin-agent-frontend", "builtin-agent-tester", "builtin-agent-runner"]) {
        const agent = this.get<AgentDefinition>("agents", id);
        if (agent && Array.isArray(agent.tools) && !agent.tools.includes("builtin_xerj_search")) {
          this.put("agents", { ...agent, tools: [...agent.tools, "builtin_xerj_search"] });
        }
      }
      this.put("meta", { id: "xerj-tools-v1" });
    }
    /**
     * v3：技能包里的文件要读得到。
     *
     * v2 已经跑过的库不会再走一遍，所以新加的工具必须单独一版；不然「技能能装、正文也能注入、
     * 但参考文件一个都读不出来」会一直留在已经升级过的机器上——而这次要修的正是这件事。
     * 仍然只增不减：用户自己在界面上取消勾选的工具，不会被这一版重新塞回去（下一版也不该）。
     */
    /**
     * v4：写完代码能就地检查。
     *
     * 真机上模型写了一个 game.js、页面引用它，而它自己看不出「引用的文件根本不在工作区」——
     * 本机没有终端，它没有别的手段确认「我写的东西至少不是坏的」。这一版把只读的代码检查工具
     * 默认发给通用助手：不执行、不联网，只解析文本。
     */
    /**
     * v5：把「在工作区运行命令」授予通用助手。
     *
     * 授权不等于放行：设置里的开关（默认关）决定这条工具是否下发给模型。
     * 分开写的原因是——「这个助手被允许做什么」与「这台机器此刻允许跑命令吗」是两件事，
     * 混在一起会让用户以为关掉开关就等于把授权收回，从而不敢再打开。
     */
    /**
     * v6：把「派发子智能体」授予通用助手。
     * 子智能体只能读（见 runtime.toolNames），所以默认授予不会带来写入风险；它省的是等待时间。
     */
    /**
     * v7：授予联网检索（搜索 + 抓正文）。
     * 是否真的下发由「允许外部网络」与「有没有填搜索 Key」共同决定（见 runtime.toolNames）。
     */
    /** v8：授予「看图追问」（识图小模型）。是否真的下发看有没有可用的识图端点。 */
    if (!this.get("meta", "assistant-tools-v8")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_view_image")) this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_view_image"] });
      this.put("meta", { id: "assistant-tools-v8" });
    }
    /**
     * v9：授予「审核规则清单」。
     *
     * 通用助手自己做审核时也该先取清单再逐项过——它就是审核员用的同一条工具，只读、离线、不计费。
     * 老库里的通用助手不会自动拿到，所以必须单独一版；只增不减，用户取消过勾选的不会被塞回来。
     */
    if (!this.get("meta", "assistant-tools-v9")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_review_rules")) this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_review_rules"] });
      this.put("meta", { id: "assistant-tools-v9" });
    }
    /**
     * v10：授予「官方 API 文档目录」。
     * 目录是本地数据、不需要联网 Key；回答接入方式/价格/模型列表之前先查它，避免模型凭记忆编链接。
     */
    if (!this.get("meta", "assistant-tools-v10")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_api_docs")) this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_api_docs"] });
      this.put("meta", { id: "assistant-tools-v10" });
    }
    /** v11：授予「读取本轮上传文件」；长文件按 id 分块读，不再把全文塞进聊天请求。 */
    if (!this.get("meta", "assistant-tools-v11")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_read_upload")) this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_read_upload"] });
      this.put("meta", { id: "assistant-tools-v11" });
    }
    /** v12：授予「无头渲染抽帧」与「工作区图片质检」，让可视化产物能自己检查后再交付。 */
    if (!this.get("meta", "assistant-tools-v12")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools)) {
        const missing = ["builtin_render_preview", "builtin_inspect_image"].filter(name => !assistant.tools.includes(name));
        if (missing.length) this.put("agents", { ...assistant, tools: [...assistant.tools, ...missing] });
      }
      this.put("meta", { id: "assistant-tools-v12" });
    }
    if (!this.get("meta", "assistant-tools-v13")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_git_diff")) {
        this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_git_diff"] });
      }
      this.put("meta", { id: "assistant-tools-v13" });
    }
    if (!this.get("meta", "lead-agent-v1")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && assistant.instructions === "先理解目标，给出可验证的结论。仅在确有需要时使用工具，不虚构执行结果。") {
        this.put("agents", { ...assistant, instructions: LEAD_AGENT_METHOD });
      }
      this.put("meta", { id: "lead-agent-v1" });
    }
    /**
     * 审核员升级成「确定性检查先行 + 行级评审」的范式（方法照 alibaba/open-code-review，Apache-2.0）。
     *
     * 种子只在**新库**里生效，老库早就把审核员建好了，所以必须单独迁移，否则这次升级在老用户机器上等于没发生。
     * 两条克制的规矩：① 指令**只换还是旧文案的那一份**，用户自己写过审核要求的一个字都不动；
     * ② 补的只是那一条只读工具，不重排、不覆盖别的字段。
     */
    if (!this.get("meta", "reviewer-method-v1")) {
      const reviewer = this.get<AgentDefinition>("agents", "builtin-agent-reviewer");
      if (reviewer) {
        const next = { ...reviewer, tools: reviewer.tools.includes("builtin_review_rules") ? [...reviewer.tools] : [...reviewer.tools, "builtin_review_rules"] };
        if (next.instructions === LEGACY_REVIEW_METHOD) next.instructions = REVIEW_METHOD;
        this.put("agents", next);
      }
      this.put("meta", { id: "reviewer-method-v1" });
    }
    if (!this.get("meta", "assistant-tools-v7")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools)) {
        const add = ["builtin_web_search", "builtin_web_fetch"].filter(name => !assistant.tools.includes(name));
        if (add.length) this.put("agents", { ...assistant, tools: [...assistant.tools, ...add] });
      }
      this.put("meta", { id: "assistant-tools-v7" });
    }
    if (!this.get("meta", "assistant-tools-v6")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_delegate")) this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_delegate"] });
      this.put("meta", { id: "assistant-tools-v6" });
    }
    if (!this.get("meta", "assistant-tools-v5")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_run_command")) this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_run_command"] });
      this.put("meta", { id: "assistant-tools-v5" });
    }
    if (!this.get("meta", "assistant-tools-v4")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_code_check")) this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_code_check"] });
      this.put("meta", { id: "assistant-tools-v4" });
    }
    if (!this.get("meta", "assistant-tools-v3")) {
      const assistant = this.get<AgentDefinition>("agents", "assistant");
      if (assistant && Array.isArray(assistant.tools) && !assistant.tools.includes("builtin_skill_read")) {
        this.put("agents", { ...assistant, tools: [...assistant.tools, "builtin_skill_read"] });
      }
      this.put("meta", { id: "assistant-tools-v3" });
    }
  }
  get<T = RecordData>(collection: string, id: string): T | undefined {
    const row = this.db.prepare("SELECT data FROM records WHERE collection=? AND id=?").get(collection, id);
    return row ? JSON.parse(row.data as string) as T : undefined;
  }
  require<T = RecordData>(collection: string, id: string): T {
    const row = this.get<T>(collection, id);
    if (!row) throw new AppError("NOT_FOUND", "请求的记录不存在", 404);
    return row;
  }
  list<T = RecordData>(collection: string): T[] {
    return this.db.prepare("SELECT data FROM records WHERE collection=? ORDER BY json_extract(data,'$.updatedAt') DESC").all(collection).map(row => JSON.parse(row.data as string) as T);
  }
  put<T extends object>(collection: string, data: T & { id?: string }): T & RecordData {
    const id = data.id || randomUUID();
    const old = this.get(collection, id);
    const value = { createdAt: Date.now(), ...old, ...data, id, updatedAt: Date.now() } as T & RecordData;
    this.db.prepare("INSERT INTO records VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET data=excluded.data").run(collection, id, JSON.stringify(value));
    if (collection === "memory") this.indexMemory(value as unknown as MemoryRecord);
    return value;
  }
  remove(collection: string, id: string) {
    this.db.prepare("DELETE FROM records WHERE collection=? AND id=?").run(collection, id);
    if (collection === "memory") {
      this.db.prepare("DELETE FROM memory_fts WHERE id=?").run(id);
      this.db.prepare("DELETE FROM memory_edges WHERE source_memory_id=?").run(id);
    }
  }
  private indexMemory(record: MemoryRecord) {
    this.db.prepare("DELETE FROM memory_fts WHERE id=?").run(record.id);
    if (record.status === "deleted") return;
    this.db.prepare("INSERT INTO memory_fts(id,workspace,layer,status,topic,content,terms) VALUES(?,?,?,?,?,?,?)")
      .run(record.id, record.workspace || "", record.layer || "L1", record.status || "active", record.topic || "", record.content || "", terms(`${record.topic || ""} ${record.content || ""}`).join(" "));
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  /** 旧库缺字段时补默认值，越界值回退，升级后不会读到 undefined（与 CTX-004 同一处理方式）。 */
  settings(): Settings {
    const stored = this.require<Partial<Settings>>("settings", "app");
    const autoOnly = (id: string) => {
      const provider = this.get<Provider>("providers", id);
      return Boolean(provider?.builtin && provider.inputPrice === 0 && provider.outputPrice === 0);
    };
    const memoryMode = stored.memoryMode === "off" || stored.memoryMode === "read" || stored.memoryMode === "write"
      ? stored.memoryMode
      : stored.memory === false ? "off" : "write";
    const count = (value: unknown, fallback: number, min: number, max: number) =>
      typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
    return {
      ...DEFAULT_SETTINGS, ...stored,
      fallback: Array.isArray(stored.fallback) ? stored.fallback.filter(id => !autoOnly(id)) : [],
      memory: memoryMode !== "off",
      memoryMode,
      // 数值型设置一律夹在合法区间内：存量数据或手改过的 JSON 不该让护栏失效（上限被写成 0 就再也调不动工具）。
      maxToolCalls: count(stored.maxToolCalls, DEFAULT_SETTINGS.maxToolCalls, 1, 32),
      memoryInterval: count(stored.memoryInterval, DEFAULT_SETTINGS.memoryInterval, 1, 100),
      // 空闲触发的分钟上限：0 = 关闭，1–1440 = 启用。上限 24 小时避免误填到「永远等」然后每次创建运行都扫一遍。
      memoryIdleMinutes: count(stored.memoryIdleMinutes, DEFAULT_SETTINGS.memoryIdleMinutes, 0, 1440),
      memoryMax: count(stored.memoryMax, DEFAULT_SETTINGS.memoryMax, 10, 5000),
      memoryTtlDays: count(stored.memoryTtlDays, DEFAULT_SETTINGS.memoryTtlDays, 1, 3650),
      chatFontSize: count(stored.chatFontSize, DEFAULT_SETTINGS.chatFontSize, 12, 20),
      codeFontSize: count(stored.codeFontSize, DEFAULT_SETTINGS.codeFontSize, 10, 18),
      // 工具超时 0 表示「按各工具声明值」，所以下限就是 0：写成负数会被当成非法值回退，
      // 越界的上限由 timeoutOf 按每个工具的 max 再夹一次，这里只挡住明显不对的数。
      toolTimeoutMs: count(stored.toolTimeoutMs, DEFAULT_SETTINGS.toolTimeoutMs, 0, 600000),
      // 枚举型设置同样要兜底：写错的值（比如从别处拷来的 JSON）不该让工具面静默变成空的。
      toolLoading: stored.toolLoading === "lazy" ? "lazy" : "all",
      // 默认模型路由：非字符串一律当「没设」，交给按能力自动挑。指向一个已经被删掉的供应商时
      // 不在这里清理——真正的判定在调用那一刻（runtime.provider 会明确报错），
      // 在这里悄悄改掉用户的设置，等于背着他改配置。
      helperProviderId: typeof stored.helperProviderId === "string" && !autoOnly(stored.helperProviderId) ? stored.helperProviderId : "",
      visionProvider: typeof stored.visionProvider === "string" && !autoOnly(stored.visionProvider) ? stored.visionProvider : "",
      imageProvider: typeof stored.imageProvider === "string" && !autoOnly(stored.imageProvider) ? stored.imageProvider : "",
      // 电脑控制模式只认四个合法值。写错的值回落到最保守的「排练」：手改过的 JSON 不能把它变成真实操作。
      controlMode: typeof stored.controlMode === "string" && (CONTROL_MODES as string[]).includes(stored.controlMode) ? stored.controlMode as ControlMode : DEFAULT_SETTINGS.controlMode,
      deciderProviderId: typeof stored.deciderProviderId === "string" && !autoOnly(stored.deciderProviderId) ? stored.deciderProviderId : "",
      approvalSound: stored.approvalSound !== false,
      fullAccess: stored.fullAccess === true,
      contextPolicy: normalizePolicy(stored.contextPolicy)
    };
  }
  /** 参与召回的记忆：取代与删除的历史版本不再注入；软遗忘仍保留在候选中按低权重排序。 */
  memories(): MemoryRecord[] {
    return this.list<MemoryRecord>("memory").filter(item => item.status !== "superseded" && item.status !== "deleted");
  }
  /** FTS5 只负责把候选缩到 Top N；状态、有效期和工作区仍在记录层二次校验。 */
  memoryCandidates(query: string, workspace: string, limit = 64, fallback = ""): { item: MemoryRecord; lexical: number }[] {
    const tokens = [...new Set(terms(query))].slice(0, 30);
    const pinned = this.list<MemoryRecord>("memory")
      .filter(item => (item.workspace === workspace || (Boolean(fallback) && workspace === fallback && !item.workspace)) && (item.pinned || item.layer === "L3") && item.status !== "deleted" && item.status !== "superseded")
      .slice(0, 12)
      .map(item => ({ item, lexical: item.pinned ? 0.2 : 0.1 }));
    const byId = new Map(pinned.map(row => [row.item.id, row]));
    if (!tokens.length) return [...byId.values()];
    const match = tokens.map(item => `"${item.replaceAll('"', '""')}"`).join(" OR ");
    const rows = this.db.prepare(`SELECT id FROM memory_fts
      WHERE memory_fts MATCH ? AND (workspace=? OR (?<>'' AND workspace='')) AND status IN ('active','suppressed')
      ORDER BY bm25(memory_fts) LIMIT ?`).all(match, workspace, fallback, Math.max(1, limit));
    rows.forEach((row, index) => {
      const item = this.get<MemoryRecord>("memory", String(row.id));
      if (!item || (item.workspace !== workspace && !(fallback && workspace === fallback && !item.workspace)) || item.status === "deleted" || item.status === "superseded") return;
      if (item.validTo && item.validTo < Date.now()) return;
      if (!byId.has(item.id)) byId.set(item.id, { item, lexical: 1 / (index + 1) });
    });
    return [...byId.values()].slice(0, limit);
  }
  memoryNodes(workspace: string): MemoryNode[] {
    return this.db.prepare("SELECT * FROM memory_nodes WHERE workspace=? ORDER BY importance DESC,last_seen_at DESC").all(workspace)
      .map(row => ({
        id: String(row.id), workspace: String(row.workspace), type: String(row.type) as MemoryNode["type"],
        name: String(row.name), canonicalName: String(row.canonical_name), importance: Number(row.importance), lastSeenAt: Number(row.last_seen_at)
      }));
  }
  memoryEdges(workspace: string): MemoryEdge[] {
    return this.db.prepare("SELECT * FROM memory_edges WHERE workspace=? ORDER BY valid_from DESC").all(workspace)
      .map(row => ({
        id: String(row.id), workspace: String(row.workspace), sourceNode: String(row.source_node),
        relation: String(row.relation) as MemoryEdge["relation"], targetNode: String(row.target_node),
        confidence: Number(row.confidence), validFrom: Number(row.valid_from),
        ...(row.valid_to === null ? {} : { validTo: Number(row.valid_to) }),
        sourceMemoryId: String(row.source_memory_id)
      }));
  }
  replaceMemoryGraph(memoryId: string, nodes: MemoryNode[], edges: MemoryEdge[]) {
    return this.transaction(() => {
      this.db.prepare("DELETE FROM memory_edges WHERE source_memory_id=?").run(memoryId);
      const node = this.db.prepare(`INSERT INTO memory_nodes(id,workspace,type,name,canonical_name,importance,last_seen_at)
        VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,canonical_name=excluded.canonical_name,
        importance=MAX(memory_nodes.importance,excluded.importance),last_seen_at=MAX(memory_nodes.last_seen_at,excluded.last_seen_at)`);
      for (const item of nodes) node.run(item.id, item.workspace, item.type, item.name, item.canonicalName, item.importance, item.lastSeenAt);
      const edge = this.db.prepare(`INSERT INTO memory_edges(id,workspace,source_node,relation,target_node,confidence,valid_from,valid_to,source_memory_id)
        VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET confidence=excluded.confidence,valid_from=excluded.valid_from,valid_to=excluded.valid_to`);
      for (const item of edges) edge.run(item.id, item.workspace, item.sourceNode, item.relation, item.targetNode, item.confidence, item.validFrom, item.validTo ?? null, item.sourceMemoryId);
      return { nodes: nodes.length, edges: edges.length };
    });
  }
  putRecallLog(record: MemoryRecallRecord): MemoryRecallRecord {
    this.db.prepare(`INSERT INTO recall_log(id,run_id,session_id,workspace,query,candidate_count,selected,omitted,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(
      record.id, record.runId, record.sessionId, record.workspace, record.query, record.candidateCount,
      JSON.stringify(record.selected), JSON.stringify(record.omitted), record.createdAt
    );
    this.db.prepare(`DELETE FROM recall_log WHERE workspace=? AND id NOT IN (
      SELECT id FROM recall_log WHERE workspace=? ORDER BY created_at DESC LIMIT 1000
    )`).run(record.workspace, record.workspace);
    return record;
  }
  recallLogs(limit = 100, workspace?: string): MemoryRecallRecord[] {
    const rows = workspace
      ? this.db.prepare("SELECT * FROM recall_log WHERE workspace=? ORDER BY created_at DESC LIMIT ?").all(workspace, limit)
      : this.db.prepare("SELECT * FROM recall_log ORDER BY created_at DESC LIMIT ?").all(limit);
    return rows.map(row => ({
      id: String(row.id), runId: String(row.run_id), sessionId: String(row.session_id), workspace: String(row.workspace),
      query: String(row.query), candidateCount: Number(row.candidate_count),
      selected: JSON.parse(String(row.selected)) as MemoryRecallItem[],
      omitted: JSON.parse(String(row.omitted)) as MemoryRecallItem[],
      createdAt: Number(row.created_at)
    }));
  }
  /** 按本地自然日归集已花费金额，供单日预算护栏使用（MOD-020）。 */
  todayCost(): number {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    return this.list<{ cost: number; createdAt: number }>("usage")
      .filter(row => Number(row.createdAt) >= start.getTime())
      .reduce((sum, row) => sum + (Number(row.cost) || 0), 0);
  }
  event(runId: string, type: string, data: Record<string, unknown> = {}): RunEvent {
    const ts = Date.now();
    const row = this.db.prepare("INSERT INTO events(run_id,type,data,ts) VALUES(?,?,?,?)").run(runId, type, JSON.stringify(data), ts);
    const event = { id: Number(row.lastInsertRowid), runId, type, data, ts };
    this.events.emit(runId, event);
    this.events.emit("*", event);
    return event;
  }
  trace(runId: string, after = 0): RunEvent[] {
    return this.db.prepare("SELECT * FROM events WHERE run_id=? AND id>? ORDER BY id").all(runId, after).map(row => ({ id: Number(row.id), runId: String(row.run_id), type: String(row.type), data: JSON.parse(String(row.data)), ts: Number(row.ts) }));
  }
  importDocument(title: string, content: string) {
    const hash = createHash("sha256").update(content).digest("hex");
    const previous = this.list("documents").find(doc => doc.hash === hash);
    if (previous) return { ...previous, duplicate: true };
    return this.transaction(() => {
      const doc = this.put("documents", { title, content, hash, size: Buffer.byteLength(content), status: "indexed", version: 1, editedBy: "本机用户" });
      const insert = this.db.prepare("INSERT INTO chunks(id,doc_id,title,text,terms,position) VALUES(?,?,?,?,?,?)");
      let count = 0;
      for (let offset = 0; offset < content.length; offset += 720) {
        const chunk = content.slice(offset, offset + 900);
        insert.run(`${doc.id}:${count++}`, doc.id, title, chunk, terms(title + " " + chunk).join(" "), offset);
      }
      return this.put("documents", { ...doc, chunks: count });
    });
  }
  updateDocument(id: string, title: string, content: string, baseVersion: number, author: string) {
    const previous = this.require<Record<string, any>>("documents", id);
    const currentVersion = Math.max(1, Number(previous.version) || 1);
    if (baseVersion !== currentVersion) {
      throw new AppError("DOCUMENT_CONFLICT", `文档已在其他位置更新到版本 ${currentVersion}；请刷新后再保存`, 409);
    }
    const hash = createHash("sha256").update(content).digest("hex");
    return this.transaction(() => {
      this.put("document_versions", {
        docId: id, version: currentVersion, title: previous.title, content: previous.content,
        author: previous.editedBy || "本机用户"
      });
      this.db.prepare("DELETE FROM chunks WHERE doc_id=?").run(id);
      const insert = this.db.prepare("INSERT INTO chunks(id,doc_id,title,text,terms,position) VALUES(?,?,?,?,?,?)");
      let count = 0;
      for (let offset = 0; offset < content.length; offset += 720) {
        const chunk = content.slice(offset, offset + 900);
        insert.run(`${id}:${count++}`, id, title, chunk, terms(title + " " + chunk).join(" "), offset);
      }
      return this.put("documents", {
        ...previous, title, content, hash, size: Buffer.byteLength(content),
        status: "indexed", chunks: count, version: currentVersion + 1, editedBy: author
      });
    });
  }
  documentVersions(id: string) {
    return this.list<Record<string, any>>("document_versions")
      .filter(version => version.docId === id)
      .sort((a, b) => Number(b.version) - Number(a.version));
  }
  search(query: string, limit = 6, strict = false): Citation[] {
    const tokens = terms(query).slice(0, 30);
    if (!tokens.length) return [];
    // ponytail: FTS5 + 中文二元切分；向量与重排仅在固定评测集证明收益后接入。
    const unique = [...new Set(tokens)];
    const match = unique.map(item => `"${item.replaceAll('"', '""')}"`).join(" OR ");
    const rows = this.db.prepare("SELECT id,doc_id,title,text,position,bm25(chunks) AS score FROM chunks WHERE chunks MATCH ? ORDER BY score LIMIT ?").all(match, strict ? Math.max(limit * 4, limit) : limit);
    const citations = rows.map(row => ({ id: String(row.id), docId: String(row.doc_id), title: String(row.title), text: String(row.text), position: Number(row.position), score: Number(row.score) }));
    // 长标识符（例如验收代号、编号、API 名称）比中文问句里的二元词更有区分度。
    // 命中这类词时只保留真正包含它的片段，避免“问代号”却带回五篇只共享普通中文词的文档。
    const identifiers = unique.filter(token => /^[a-z0-9_]{8,}$/.test(token));
    if (identifiers.length) {
      const exact = citations.filter(citation => {
        const haystack = `${citation.title} ${citation.text}`.toLowerCase();
        return identifiers.some(token => haystack.includes(token));
      });
      if (exact.length) return exact.slice(0, limit);
    }
    if (!strict) return citations;
    const meaningful = unique.filter(token => !GENERIC_KNOWLEDGE_TERMS.has(token));
    if (!meaningful.length) return [];
    return citations.filter(citation => {
      const haystack = `${citation.title} ${citation.text}`.toLowerCase();
      const matched = meaningful.filter(token => haystack.includes(token)).length;
      return meaningful.length <= 2 ? matched === meaningful.length : matched >= 2;
    }).slice(0, limit);
  }
  agents(): AgentDefinition[] { return this.list<AgentDefinition>("agents"); }
  close() { this.db.close(); }
}
export function terms(value: string): string[] {
  const parts = value.toLowerCase().match(/[a-z0-9_]+|[\p{Script=Han}]+/gu) || [];
  return parts.flatMap(part => /\p{Script=Han}/u.test(part) && part.length > 1 ? Array.from({ length: part.length - 1 }, (_, i) => part.slice(i, i + 2)) : [part]);
}
