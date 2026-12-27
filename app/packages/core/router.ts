import type { Provider } from "./types.ts";
import { resolveModelContext } from "./model-context.ts";

/**
 * 「免费模型Auto」的任务路由。
 *
 * 旧版只按「上下文窗口大的优先」挑，结果是：问一句今天的新闻，挑中的模型手里只有
 * 一个「按需加载工具」的加载器，它没去加载，于是凭记忆答「我无法提供实时新闻」——
 * 用户看到的评价就是「Auto 太傻了」。
 *
 * 这一版把「挑模型」拆成三步，顺序固定、每一步都能在运行记录里查到：
 *   1. **先看任务**：要不要看图、要不要出图、要不要联网/动文件、难不难、输入多长；
 *   2. **再按能力过滤**：看图必须选会看图的端点；输入超窗口的直接出局（按端点自己声明的窗口算）；
 *   3. **最后打分**：任务匹配 > 工具可靠度 > 上下文余量 > 响应速度。
 * 速度是**其次**的：简单闲聊时它权重最高，复杂任务时让位给能力与上下文；
 * 而且用的是本机真实调用测出来的 EWMA，不是写死的「谁应该快」。
 *
 * 这里只做纯函数，不碰数据库；持久化与计时在 runtime.ts 里（noteRouteResult / routeStats）。
 */

export type TaskKind = "chat" | "research" | "code" | "reasoning" | "vision";
/**
 * 本轮的执行方式。
 * direct：简单、边界清楚的任务，不额外写计划、不主动拆分；
 * planned：需要工具、搜索、验证或多文件工作的任务，允许一次性轻计划。
 */
export type ExecutionMode = "direct" | "planned";

export type TaskProfile = {
  kind: TaskKind;
  executionMode: ExecutionMode;
  /** 1 = 一句话闲聊；2 = 要联网/动文件/带图；3 = 长文、多步、架构级改动。 */
  difficulty: 1 | 2 | 3;
  needsTools: boolean;
  /** 需要「最新/实时」的事实：不先搜就回答，等于让模型编。 */
  needsFreshInfo: boolean;
  needsImage: boolean;
  needsVision: boolean;
  /** 要查官方 API 文档 / 价目 / 模型列表：先把内置链接目录加载到工具面里。 */
  needsDocs: boolean;
  /** 估算的输入 token（图片按 1600 一张算，见 provider.ts 的 IMAGE_TOKENS）。 */
  tokens: number;
  /** 没声明窗口的端点按这个值估算（与设置里的「上下文窗口」一致）。 */
  baselineWindow: number;
  reasons: string[];
};

export type RouteStat = {
  id: string;
  /** 成功调用的耗时 EWMA（毫秒）。样本为 0 时用先验值。 */
  latencyMs: number;
  samples: number;
  /** 连续失败次数；成功一次清零。 */
  failures: number;
  lastAt: number;
};

export type RankedProvider = {
  provider: Provider;
  score: number;
  notes: string[];
};

const FRESH = /(最新|实时|新闻|刚刚|刚才|发生了什么|出了什么事|有什么新闻|最近发布|新版本|更新日志|目前(的)?(价格|版本|政策|排名|比分|赛程|天气)|截至)/;
const TODAY_EVENT = /(今天|今日)[^。\n]{0,16}(发生|新闻|大事|消息|怎么样|怎么|天气|汇率|股价|比分|赛程|发布|行情)/;
const LOOKUP = /(查一下|查查|搜一下|搜索|搜搜|帮我查|帮我搜|联网|网上|有没有|官网|文档|资料)/;
const FRESH_OBJECT = /(价格|多少钱|版本|发布|政策|天气|汇率|股价|赛程|比分|排名|模型|API|接口|更新)/i;
const CODE = /(代码|函数|文件|项目|仓库|报错|bug|修复|实现|重构|接口|测试|脚本|页面|网页|网站|组件|游戏|数据库|sql|api|部署|编译|安装包|依赖|npm|python|javascript|typescript|html|css|java|rust)/i;
const CODE_ACTION = /(写|改|修|做|建|生成|检查|审查|运行|跑|调试|优化|重构|实现)/;
const IMAGE_ACTION = /(生成|画|绘制|做|设计|出)[^。\n]{0,12}(图|图片|海报|封面|logo|图标|插画|头像|壁纸|插画)/i;
const IMAGE_DIRECT = /(文生图|图生图|生图|出图|画一张|画个|画一幅)/i;
const REASONING = /(分析|推理|论证|证明|方案|架构|设计|权衡|比较|对比|为什么|规划|拆解|评估|优化|取舍)/;
const DOCS = /(api\s*文档|接口文档|官方文档|文档链接|模型列表|价目|价格页|申请\s*key|接入文档|api.?docs|pricing|models)/i;
const HARD = /(架构|重构|从零|完整|整个|系统|多步|并行|部署|迁移|性能|安全|并发|协议|论文|报告)/;

/** 任务分类。宁可多要求一次工具，也不要让模型凭记忆回答「今天发生了什么」。 */
export function classifyTask(input: string, options: { images?: number; tokens?: number; baselineWindow?: number } = {}): TaskProfile {
  const text = String(input || "").replace(/\s+/g, " ").trim();
  const images = Math.max(0, options.images || 0);
  const needsVision = images > 0;
  const needsImage = IMAGE_ACTION.test(text) || IMAGE_DIRECT.test(text);
  const needsFreshInfo = FRESH.test(text) || TODAY_EVENT.test(text) || (LOOKUP.test(text) && FRESH_OBJECT.test(text));
  const needsDocs = DOCS.test(text);
  const code = CODE.test(text) && (CODE_ACTION.test(text) || text.length > 40);
  const reasoning = REASONING.test(text);
  const reasons: string[] = [];

  let kind: TaskKind = "chat";
  if (needsVision) { kind = "vision"; reasons.push("带图：需要会看图的模型"); }
  else if (needsImage) { kind = "chat"; reasons.push("要出图：由图像模型执行，主模型负责组织提示词"); }
  else if (needsFreshInfo) { kind = "research"; reasons.push("问的是最新/实时信息：必须先联网搜"); }
  else if (code) { kind = "code"; reasons.push("代码/文件任务：需要工具与工作区"); }
  else if (reasoning) { kind = "reasoning"; reasons.push("需要分析/权衡：优先上下文与推理能力"); }
  else reasons.push("普通对话：优先响应速度");

  let difficulty: 1 | 2 | 3 = 1;
  if (text.length >= 160) difficulty = 2;
  if (text.length >= 600) difficulty = 3;
  if (kind === "research" || kind === "code" || kind === "vision") difficulty = Math.max(difficulty, 2) as 1 | 2 | 3;
  if (difficulty >= 2 && HARD.test(text) && text.length >= 120) difficulty = 3;
  if (difficulty === 2 && (needsFreshInfo || code) && text.length >= 400) difficulty = 3;
  reasons.push(`难度 ${difficulty}/3`);
  if (needsDocs) reasons.push("查官方 API 文档/价目：先用内置链接目录");
  const executionMode: ExecutionMode = !needsVision && !needsImage && !needsFreshInfo && !needsDocs && !HARD.test(text) && text.length < 180
    ? "direct"
    : "planned";
  reasons.push(executionMode === "direct" ? "简单任务：直接执行，不额外规划" : "复杂任务：允许一次轻量计划与验证");

  return {
    kind,
    executionMode,
    difficulty,
    needsTools: kind === "research" || kind === "code" || needsImage || needsVision || needsDocs,
    needsFreshInfo,
    needsImage,
    needsVision,
    needsDocs,
    tokens: Math.max(1, Number(options.tokens) || estimate(text) + images * 1600),
    baselineWindow: Math.max(2000, Number(options.baselineWindow) || 65536),
    reasons
  };
}

/** 中文按 1 字 ≈ 1 token 的保守估算；只用于挑模型，不替代运行时的逐条计量。 */
function estimate(text: string): number {
  return Math.ceil(text.length * 0.75) + 200;
}

/** 端点自己的窗口；没声明（0/undefined）就按设置里的窗口算，与 runtime.preflight 同一口径。 */
export function windowOf(provider: Provider, baseline: number): number {
  return resolveModelContext(provider, baseline).contextWindow;
}

/**
 * 模型档位：只用来在「都满足硬条件」时拉开差距。
 * 这不是能力承诺，而是**先验**；真实速度与失败率由本机调用统计覆盖（见 runtime.routeStats）。
 */
function modelTier(model: string): 1 | 2 | 3 {
  const name = model.toLowerCase();
  if (/(agnes-3|deepseek|qwen3|qwen2\.5|gpt-5|gpt-4|claude|gemini-3|gpt-oss)/.test(name)) return 3;
  if (/(glm-4\.7|glm-4\.6|mistral|llama-3\.3|glm-4-9b|glm-z1)/.test(name)) return 2;
  return 1;
}

const clamp = (value: number, low = 0, high = 1.5) => Math.min(high, Math.max(low, value));
const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * 打分。权重随任务变化，但排序规则固定：
 *   任务匹配（能不能看图、窗口够不够）是硬条件 → 工具/上下文（能力）→ 速度（其次）。
 */
export function scoreProvider(provider: Provider, task: TaskProfile, stat?: RouteStat): { score: number; notes: string[] } {
  const notes: string[] = [];
  const window = windowOf(provider, task.baselineWindow);
  // 带图时主模型收的是独立识别链路产出的文字证据，而不是原图；给证据和本轮输出留固定预算。
  const need = task.tokens + (task.needsVision ? 14_000 : 4_000);
  const windowRatio = window / Math.max(1, need);
  const strength = clamp(Math.log2(Math.max(8000, window) / 8000) / 7 + (modelTier(provider.model) - 1) * 0.12);
  const latency = stat?.samples ? stat.latencyMs : 1400;
  /**
   * 速度分是**相对温和**的：350ms 封顶、6s 左右降到 0.35、10s 以上仍然保留 0.2。
   * 为什么不用「越快越线性」：Agnes 3.0 实测 1.3s（工具调用）到 5.8s（长回答）都出现过，
   * 如果按 3s 一刀切，它会在「查最新信息」这类最需要大窗口的任务里被一个 16K 的小模型挤掉——
   * 那就违背了「速度是其次」。
   */
  const speed = clamp(1.35 - latency / 6000, 0.2, 1.2);
  const tool = modelTier(provider.model) / 3;
  const vision = ((provider.capabilities?.length ? provider.capabilities : ["chat"]) as string[]).includes("vision") ? 0.12 : 0;
  const failurePenalty = Math.min(0.45, (stat?.failures || 0) * 0.15);

  let weights = { speed: 0.55, strength: 0.25, tool: 0.2 };
  if (task.difficulty === 2) weights = { speed: 0.3, strength: 0.45, tool: 0.25 };
  if (task.difficulty === 3) weights = { speed: 0.15, strength: 0.6, tool: 0.25 };
  if (task.kind === "research") weights = { speed: 0.2, strength: 0.45, tool: 0.35 };
  if (task.kind === "code") weights = { speed: 0.2, strength: 0.5, tool: 0.3 };
  if (task.kind === "vision") weights = { speed: 0.25, strength: 0.5, tool: 0.25 };

  const score = 100 * (weights.speed * speed + weights.strength * strength + weights.tool * tool + vision) - failurePenalty * 100;
  notes.push(`${Math.round(window / 1000)}K 上下文`);
  notes.push(`模型档位 ${modelTier(provider.model)}/3`);
  if (windowRatio < 1) notes.push("窗口偏紧");
  if (stat?.samples) notes.push(`实测 ${(latency / 1000).toFixed(1)}s（${stat.samples} 次）`);
  else notes.push("还没有本机耗时样本");
  if ((provider.capabilities || []).includes("vision")) notes.push("会看图");
  return { score: round(score), notes };
}

/**
 * 给一组候选排序。调用方负责先过滤「已启用、有 Key、免费」；
 * 这里只做与任务有关的事：窗口装不下就出局。带图不再强制主模型会看图，
 * 因为本地 OCR + 独立视觉端点先把图变成文字，主模型只负责推理和作答。
 */
export function rankProviders(providers: Provider[], task: TaskProfile, stats: Record<string, RouteStat> = {}): RankedProvider[] {
  const capable = providers.filter(item => ((item.capabilities?.length ? item.capabilities : ["chat"]) as string[]).includes("chat"));
  const pool = capable;
  const reserve = task.needsVision ? 12_000 : 2_000;
  const fits = pool.filter(item => windowOf(item, task.baselineWindow) >= task.tokens + reserve);
  const usable = fits.length ? fits : pool.slice().sort((a, b) => windowOf(b, task.baselineWindow) - windowOf(a, task.baselineWindow));
  return usable
    .map(provider => ({ provider, ...scoreProvider(provider, task, stats[provider.id]) }))
    // 分数相同就按 id 排：种子是同一秒写进去的，不加这一层「Auto 选谁」会随数据库返回顺序变。
    .sort((a, b) => b.score - a.score || a.provider.id.localeCompare(b.provider.id));
}

/** 运行记录与界面用的一句话摘要。 */
export function describeTask(task: TaskProfile): string {
  const labels: Record<TaskKind, string> = { chat: "普通对话", research: "最新信息/联网", code: "代码与文件", reasoning: "分析推理", vision: "看图" };
  return `${labels[task.kind]} · ${task.executionMode === "direct" ? "快速路径" : "计划路径"} · 难度 ${task.difficulty}/3${task.needsTools ? " · 需要工具" : ""}${task.needsImage ? " · 要出图" : ""}`;
}
