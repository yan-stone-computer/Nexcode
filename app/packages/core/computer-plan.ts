/**
 * 规划循环的接线层。
 *
 * plan.js 是纯逻辑，不知道模型、内核和审批长什么样；这里只做三件接线：
 * - 内核适配：把 Computer 的 observe / act 包成 plan.js 要的四个函数，并把截图读成字节；
 * - 模型适配：规划模型的流式输出接成异步迭代，决策模型接成「问封闭问题、答 JSON」；
 * - 把每一行的确认交给调用方（运行时的审批队列）。
 *
 * 这里不做任何安全决定：判定、顺序、排练不执行，都在 plan.js 和安全闸里。输入的文字只在
 * plan.js 的内存里走一趟，这一层写出去的事件和结果都只有长度和种类。
 */
import { readFileSync } from "node:fs";
import { AppError, CONTROL_MODE_LABELS, plainText } from "./types.ts";
import type { ChatMessage, ControlMode, ModelCapability, Provider, Settings } from "./types.ts";
import { userContent } from "./attachments.ts";
import { complete, endpoint, estimateMessagesTokens, isLocalBase } from "./provider.ts";
import type { Computer } from "../ctrlcomputer/src/index.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { createPlan } from "../ctrlcomputer/src/plan.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { match as matchInstant, plan as instantLines } from "../ctrlcomputer/src/instant.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { SafetyGate } from "../ctrlcomputer/src/gate.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { createLocalDecider } from "../ctrlcomputer/src/decide-local.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { structuredDecider, withFallback } from "../ctrlcomputer/src/decide.js";

/** 规划模型一回合一共只写十几行命令，输出用不了多少 token；上限压低是为了失控时不烧钱。 */
const PLANNER_OUTPUT_TOKENS = 1024;
/** 决策模型只回一行 JSON。 */
const DECIDER_OUTPUT_TOKENS = 200;
/** 决策模型超过这个时间没答上来，就换离线启发式；启发式只会多问，不会少问。 */
const DECIDER_TIMEOUT_MS = 2500;
/** 截图最长边压到这个宽度再发给模型：坐标按这张图写，安全闸和内核也按它换算。 */
const FRAME_MAX_WIDTH = 1280;
/** 视觉帧的租约。模型想一句可能超过默认的 30 秒，租约太短会让每一行都因「帧已过期」被拒。 */
const FRAME_TTL_MS = 120_000;
const MAX_TASK_CHARS = 4000;
const MAX_DIRECT_LINES = 12;

export type PlanConfirmRequest = { verdict: { reason: string }; turn: number; line: string; screenShare?: boolean };
export type PlanEvent = Record<string, unknown> & { type: string };
export type ModelUse = { inputTokens: number; outputTokens: number; estimated: boolean };

export interface PlanContext {
  /** 只有用户在设置里能改；模型不能通过工具参数把自己升级成真实操作。 */
  mode: ControlMode;
  currentSettings: () => Settings;
  settings: Settings;
  /** 看截图、写命令行的模型。必须能看图。 */
  planner: Provider | null;
  /** 回答「这一步是不是不可撤销的高风险」的模型；没有就只用离线启发式。 */
  decider: Provider | null;
  /**
   * 逐行确认。只有返回 approve 的那一行才会执行。拒绝之后规划会换一条路，
   * 连续三次被拒就停。审批不过期：它会一直等到用户回答或运行被终止。
   */
  confirm: (request: PlanConfirmRequest) => Promise<"approve" | "reject">;
  /** 完全权限、白名单或「本对话内自动批准」打开时为 false：不强制的确认直接放行，凭据、签名、支付、退出关闭与永久删除仍然问。 */
  confirmations: boolean;
  onEvent: (event: PlanEvent) => void;
  /** 记一次规划或决策模型的用量与费用。 */
  charge: (provider: Provider, use: ModelUse, label: "planner" | "decider") => void;
  /** 调用模型之前的预算与窗口检查，超了就抛错，规划随之结束。 */
  preflight: (provider: Provider, inputEstimate: number, outputTokens: number) => void;
  signal?: AbortSignal;
  /** 模型在 0–1000 网格上指点的（Gemini、Qwen3-VL）填 norm1000。 */
  space?: "pixels" | "norm1000";
  limits?: Record<string, number>;
}

const dataUrl = (mime: string, bytes: Buffer) => `data:${mime};base64,${bytes.toString("base64")}`;
const sees = (provider: Provider | null, capability: "vision" | "chat") =>
  Boolean(provider && ((provider.capabilities?.length ? provider.capabilities : ["chat"]) as string[]).includes(capability));

function messages(system: string, text: string, images: string[]): ChatMessage[] {
  const attachments = images.map(dataUrl => ({ id: "", createdAt: 0, updatedAt: 0, name: "screen", mime: "image/*", bytes: 0, dataUrl }));
  return [{ role: "system", content: system }, { role: "user", content: userContent(text, attachments) }];
}

/**
 * 规划模型的回复，边到边给。
 *
 * 提前不听了（写到了 done、行数到顶、一行被拒）只是不再读，**不取消请求**：上游的用量信息
 * 在流的最后才到，一取消这一次调用的 token 和费用就记不上账。剩下的内容直接丢弃。
 */
function streamText(provider: Provider, settings: Settings, chat: ChatMessage[], signal: AbortSignal, charge: (use: ModelUse) => void): AsyncIterable<string> {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  let failure: unknown = null;
  const notify = () => {
    const resume = wake;
    wake = null;
    resume?.();
  };
  complete(provider, settings, chat, [], signal, (chunk, kind) => {
    if (done || kind === "reasoning" || !chunk) return;
    queue.push(chunk);
    notify();
  }).then(
    result => { charge(result); done = true; notify(); },
    error => { failure = error; done = true; notify(); }
  );
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<string>> {
          while (!queue.length && !done) await new Promise<void>(resolve => { wake = resolve; });
          if (queue.length) return { value: queue.shift() as string, done: false };
          if (failure) throw failure;
          return { value: undefined, done: true };
        },
        async return(): Promise<IteratorResult<string>> {
          done = true;
          queue.length = 0;
          notify();
          return { value: undefined, done: true };
        }
      };
    }
  };
}

/** 只认前台窗口的动作：键盘输入只会落进此刻有焦点的那个窗口。 */
const KEYSTROKE_ACTIONS = new Set(["type", "press"]);

/**
 * 控制内核的四个入口。桌面动作一律写明 surface，免得上一次的浏览器会话把它带偏。
 *
 * `headed` 只有驱动模式为真。控制后端的动作默认是无头的（不动光标、不抢焦点）：聚焦、按键输入、
 * 双击这类真实输入，后端只有带上 headed 才执行，无头时直接拒绝。后台模式只用无障碍树，
 * 这些动作在规划层就被拒绝了，走不到这里。
 */
function kernelFor(computer: Computer, context: PlanContext) {
  const headed = context.mode === "drive";
  /** 上次看屏幕时在前台的那扇窗口。 */
  let seen: { id: string; title: string } = { id: "", title: "" };

  /**
   * 键盘输入之前先核对：前台还是不是上次看到的那扇窗口。用户在规划看屏幕和动手之间切走了窗口，
   * 这几个字就会打进别的程序里，所以宁可这一行不执行，让规划重新看屏幕。
   */
  async function assertForeground() {
    const view = await computer.observe({ surface: "desktop", view: "windows", delta: false }) as { items?: Record<string, unknown>[] };
    const focused = (Array.isArray(view.items) ? view.items : []).find(item => item.is_focused === true);
    if (seen.id && focused && String(focused.id || "") === seen.id) return;
    throw new AppError(
      "FOREGROUND_CHANGED",
      "前台换了窗口或无法确认窗口身份，键盘输入已阻止。请重新观察屏幕。"
    );
  }

  return {
    async semantic() {
      // `surface: "focused"` 让内核先用窗口清单找出前台窗口属于哪个应用，再读它的无障碍树。
      // 只写 `surfaceKind` 内核不会去找应用，后端拿不到应用就报「找不到窗口」。
      let result: Record<string, unknown>;
      try {
        result = await computer.observe({ surface: "focused", view: "semantic", includeBounds: true, delta: false }) as Record<string, unknown>;
      } catch (error) {
        // 窗口清单里没有前台窗口：锁屏、UAC 这类安全桌面、或者桌面上没有窗口时就是这样。
        if ((error as { code?: string } | null)?.code === "WINDOW_NOT_FOUND") {
          throw new AppError("NO_FOREGROUND_WINDOW", "没有前台窗口：屏幕可能已锁定、正显示系统弹窗，或者桌面上没有打开的窗口。解锁电脑，或把要操作的窗口放到前台再试。");
        }
        throw error;
      }
      return {
        refs: Array.isArray(result.refs) ? result.refs as Record<string, unknown>[] : [],
        revision: String(result.revision || ""),
        app: String(result.app || "")
      };
    },
    async visual() {
      const result = await computer.observe({ surface: "desktop", view: "visual", includeCandidates: false, previewMaxWidth: FRAME_MAX_WIDTH, frameTtlMs: FRAME_TTL_MS });
      const preview = String(result.imagePath || ""), source = String(result.sourcePath || preview);
      if (!preview || !String(result.frameId || "")) throw new AppError("SCREEN_UNAVAILABLE", "没有拿到屏幕截图，规划无法开始");
      const active = (result.activeWindow ?? {}) as { id?: unknown; title?: unknown };
      seen = { id: String(active.id || ""), title: String(active.title || "") };
      return {
        frameId: String(result.frameId),
        width: Number(result.imageWidth),
        height: Number(result.imageHeight),
        display: (result.display as { bounds?: { x: number; y: number; width: number; height: number } } | undefined)?.bounds ?? null,
        png: readFileSync(source),
        image: dataUrl(String(result.mimeType || "image/png"), readFileSync(preview)),
        title: seen.title
      };
    },
    async act(input: Record<string, unknown>) {
      if (headed && KEYSTROKE_ACTIONS.has(String(input.action))) await assertForeground();
      context.signal?.throwIfAborted();
      if (context.currentSettings().controlMode !== context.mode) throw new AppError("CONTROL_MODE_CHANGED", "电脑控制模式已变更，原规划已停止。");
      if (input.action === "open_url") return computer.act({ action: "open_url", url: input.url, surface: "browser", headed: true });
      return computer.act({ ...input, surface: "desktop", ...(headed ? { headed: true } : {}) });
    },
    async zoom({ frameId, region }: { frameId: string; region: Record<string, unknown> }) {
      const result = await computer.observe({ surface: "desktop", view: "visual", frameId, region });
      return { image: dataUrl(String(result.mimeType || "image/jpeg"), readFileSync(String(result.imagePath))), crop: result.crop as number[] };
    }
  };
}

/**
 * 规划模式现在能不能用、缺什么：给设置页看。
 *
 * 判定口径与真正发起规划时（runtime.planContext）一致，免得页面说「没问题」、
 * 一发起却报「没有能看截图的模型」。
 */
export function planReadiness(
  store: { settings(): Settings },
  runtime: { visionProviders(preferred?: string): Provider[]; provider(id?: string, capability?: ModelCapability, allowAutoOnly?: boolean): Provider }
) {
  const settings = store.settings();
  const problems: { key: string; message: string }[] = [];
  let planner: Provider | null = null;
  try { planner = runtime.provider(runtime.visionProviders(settings.visionProvider)[0]?.id, "vision", true); } catch { planner = null; }
  if (!planner) {
    problems.push({ key: "planner", message: "没有可用的识图模型端点。规划要看着截图写命令：在「模型供应商」里启用一个带「图像理解」能力的端点，或把默认识图模型设好。" });
  }
  let decider: Provider | null = null;
  const deciderId = settings.deciderProviderId || settings.helperProviderId;
  if (deciderId) {
    try { decider = runtime.provider(deciderId, "chat", true); } catch { decider = null; }
    if (!decider) problems.push({ key: "decider", message: "决策模型当前不可用（没填 Key、被停用或没有对话能力）。判定改用离线启发式：只会问得更多，不会少问。" });
  }
  return {
    mode: settings.controlMode,
    modeLabel: CONTROL_MODE_LABELS[settings.controlMode],
    planner: planner?.name ?? null,
    decider: decider?.name ?? "离线启发式",
    deciderConfigured: Boolean(deciderId),
    problems
  };
}

/** 直接执行的命令行（即时指令、保存过的程序）：只收字符串，最多一行一批的上限。 */
function directLines(value: unknown): string[] | null {
  if (value == null) return null;
  const items = Array.isArray(value) ? value : [value];
  if (items.some(line => typeof line !== "string")) throw new AppError("INVALID_ARGUMENTS", "规划命令必须是字符串");
  const lines = items.join("\n").split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length > MAX_DIRECT_LINES) throw new AppError("INVALID_ARGUMENTS", `每次最多执行 ${MAX_DIRECT_LINES} 行命令`);
  return lines;
}

/**
 * 跑一次规划：看屏幕、让规划模型写命令行、逐行过安全闸、执行被允许的行、再看。
 * 返回值给对话模型读：它据此向用户交代发生了什么，或再调一次接着做。
 */
export async function runPlan(computer: Computer, payload: Record<string, unknown>, context: PlanContext) {
  const task = typeof payload.task === "string" ? payload.task.trim().slice(0, MAX_TASK_CHARS) : "";
  let lines: string[] | null | ((width: number, height: number) => string[]) = directLines(payload.lines);
  if (!task && !lines?.length) throw new AppError("INVALID_ARGUMENTS", "mode=plan 需要 payload.task（要在电脑上完成的一小步任务），或 payload.lines（直接执行的命令行）");
  // 只有无需猜测目标或输入正文的指令才走直达。后台和引导需要规划模型找元素或指点。
  if (!lines?.length && (context.mode === "dry-run" || context.mode === "drive")) {
    const intent = matchInstant(task);
    if (intent?.kind === "scroll" || intent?.kind === "press") {
      lines = (width, height) => instantLines(intent, width, height);
    }
  }
  const needsPlanner = typeof lines !== "function" && !lines?.length;
  const planner = context.planner;
  if (needsPlanner && !sees(planner, "vision")) throw new AppError("NO_VISION", "没有能看截图的模型，规划无法开始。请在设置里配置有图像理解能力的端点。");

  const signal = context.signal ?? new AbortController().signal;
  // 一次授权仅覆盖本次规划，固定在本次选定的端点。直接命令也可能用远程决策模型。
  const recipients: string[] = [];
  const recipient = (provider: Provider, role: string, data: string) => {
    if (isLocalBase(provider.baseUrl)) return;
    const origin = endpoint(provider, context.currentSettings().network).origin;
    recipients.push(`${role}「${provider.name}」 ${origin} 将收到${data}`);
  };
  if (needsPlanner && planner) recipient(planner, "规划模型", "屏幕截图、窗口和控件信息、任务上下文");
  if (context.decider && sees(context.decider, "chat")) {
    recipient(context.decider, "决策模型", (sees(context.decider, "vision") ? "屏幕截图、" : "") + "操作目标与任务上下文");
  }
  if (recipients.length) {
    const decision = await context.confirm({ screenShare: true, turn: 0, line: recipients.join("\n"), verdict: { reason: "屏幕信息可能包含其他应用的隐私内容。仅授权本次规划，排练也可能发送信息。" } });
    if (decision !== "approve" || signal.aborted || context.currentSettings().controlMode !== context.mode) {
      const summary = "远程共享未获授权或规划已停止，未截屏。";
      context.onEvent({ type: "plan.done", status: "stopped", summary, turns: 0, ran: [] });
      return { ok: false, mode: context.mode, status: "stopped", summary, error: summary, turns: 0, ran: [] };
    }
  }
  /** 一次模型调用的准备：先过预算与窗口检查，再给出这次要用的设置和消息。 */
  const prepare = (provider: Provider, system: string, text: string, images: string[], outputTokens: number) => {
    const settings = { ...context.settings, network: context.currentSettings().network, outputTokens };
    const chat = messages(system, text, images);
    context.preflight(provider, estimateMessagesTokens(chat), outputTokens);
    return { settings, chat };
  };
  const decider = context.decider && sees(context.decider, "chat")
    ? withFallback(
        structuredDecider({
          name: context.decider.name,
          complete: async ({ system, text, images }: { system: string; text: string; images: string[] }) => {
            const provider = context.decider as Provider;
            const call = prepare(provider, system, text, sees(provider, "vision") ? images : [], DECIDER_OUTPUT_TOKENS);
            const result = await complete(provider, call.settings, call.chat, [], signal, () => {});
            context.charge(provider, result, "decider");
            return plainText(result.message.content);
          }
        }),
        createLocalDecider(),
        DECIDER_TIMEOUT_MS
      )
    : createLocalDecider();

  const gate = new SafetyGate({ mode: context.mode, platform: process.platform, confirmations: context.confirmations, decider });
  const plan = createPlan({
    kernel: kernelFor(computer, context),
    gate,
    mode: context.mode,
    platform: process.platform,
    signal,
    space: context.space ?? "pixels",
    limits: context.limits,
    onEvent: context.onEvent,
    confirm: context.confirm,
    planner: {
      name: planner?.name,
      stream: ({ system, text, images }: { system: string; text: string; images: string[] }) => {
        if (!planner) throw new AppError("NO_VISION", "没有能看截图的模型");
        const call = prepare(planner, system, text, images, PLANNER_OUTPUT_TOKENS);
        return streamText(planner, call.settings, call.chat, signal, use => context.charge(planner, use, "planner"));
      }
    }
  });
  const result = await plan.run(task, { lines });
  const failure = result.status !== "done";
  return {
    ok: !failure,
    mode: context.mode,
    status: result.status,
    summary: result.summary,
    turns: result.turns,
    ran: result.ran,
    said: result.said,
    notes: result.notes,
    tasks: result.tasks,
    shown: result.shown,
    declines: result.declines,
    timing: result.timing,
    ...(failure ? { error: result.summary } : {})
  };
}
