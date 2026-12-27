import { AppError } from "./types.ts";
import type { Provider, ChatMessage, ContentPart, ToolCall, Settings } from "./types.ts";
import { hasInlineImage } from "./attachments.ts";
export const secrets = new Map<string, string>();
/**
 * 这个地址是不是本机端点（不需要密钥、也不受联网开关限制）。
 * 抽出来是因为「有没有密钥」「要不要联网同意」「测试连接能不能直接发」三处都要用同一套判断——
 * 各处自己写一份，迟早会出现「界面说不用密钥、服务端却拦下来」这种自相矛盾。
 */
export function isLocalBase(baseUrl: string): boolean {
  /**
   * 只认回环**字面量**地址，不含 `localhost`。
   * 这是原来的规则（见测试「隐私模式与远程 TLS 边界」）：`localhost` 要先做名字解析，
   * 解析结果可能被 hosts / DNS 改掉，用它来判断「这是本机、可以走明文 HTTP」等于把边界交给解析器。
   * 抽公共函数时我一度把 localhost 也算进来，测试当场抓出来了——这条注释就是防止再犯。
   */
  try { return ["127.0.0.1", "[::1]"].includes(new URL(baseUrl).hostname); } catch { return false; }
}
export function endpoint(provider: Pick<Provider, "baseUrl">, network: boolean): URL {
  let url: URL;
  try { url = new URL(provider.baseUrl); } catch { throw new AppError("INVALID_URL", "模型地址必须是完整的 HTTP(S) URL"); }
  const local = isLocalBase(provider.baseUrl);
  if (url.username || url.password || url.search || url.hash) throw new AppError("INVALID_URL", "地址不可包含凭据、查询参数或片段");
  if (!(url.protocol === "https:" || (local && url.protocol === "http:"))) throw new AppError("INSECURE_URL", "远程端点必须使用 HTTPS；本地请使用 127.0.0.1");
  if (!network && !local) throw new AppError("NETWORK_DISABLED", "隐私模式禁止外部网络。请在设置中明确开启联网后重试", 403);
  return url;
}
function headers(provider: Provider) {
  const key = providerKey(provider);
  return { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
}
function providerKey(provider: Provider) {
  return secrets.get(provider.id) || (provider.keyEnv ? process.env[provider.keyEnv] : "") || "";
}
/**
 * 所有模型入口共用同一条密钥预检。
 *
 * 自定义预设一般会沿用 keyEnv，但以前只有「内置端点测试连接」检查密钥；
 * 于是用户从 DeepSeek 预设添加端点、忘填 Key 后发「你好」，会把无 Authorization
 * 的请求发到公网，再在另一台电脑上表现成一次泛化失败。
 * keyEnv 为空的自建无鉴权端点仍然放行。
 */
export function assertProviderKey(provider: Provider) {
  if (isLocalBase(provider.baseUrl) || (!provider.builtin && !provider.keyEnv) || providerKey(provider)) return;
  throw new AppError("PROVIDER_KEY_MISSING", `${provider.name} 还没有 API Key：点它的「编辑」填一次即可（密钥加密保存在本机）。没有 Key 的话，先点「去官网申请」拿到自己的再回来填。`, 400);
}
/**
 * 把上游的错误正文捞出来附在报错后面。
 *
 * 上游那句话往往就是答案本身——实测 Agnes 在余额为零时回的是
 * `用户额度不足，剩余额度: ￥0.000000`，而丢掉它用户只能看到「HTTP 403」，
 * 然后开始猜是模型名写错了、key 过期了还是地址不对。这是本地优先应用，
 * 密钥是用户自己的，把上游原话显示给用户不扩大任何暴露面。
 *
 * 截断并压掉换行：上游有时会回一整页 HTML，直接贴进提示框会淹掉重点。
 */
export async function upstreamReason(response: Response): Promise<string> {
  let raw = "";
  try { raw = (await response.text()).slice(0, 800); } catch { return ""; }
  let message = raw;
  try { message = (JSON.parse(raw) as { error?: { message?: string } }).error?.message || raw; } catch { }
  const flat = String(message).replace(/\s+/g, " ").trim().slice(0, 200);
  return flat ? `：${flat}` : "";
}
/**
 * 401/403 时补一句人能照着做的处置。
 *
 * 实测就是这样：内置免费模型还没填密钥时点「测试连接」，上游回的是
 * `HTTP 401：未提供令牌`——用户看到的是「内置模型坏了」，而不是「我没填 Key」。
 * 上游原话照旧显示（它才是依据），后面接一句到哪儿去修。
 */
function authHint(status: number) {
  return status === 401 || status === 403
    ? "。如果是内置或刚接入的端点，去「模型供应商」点它的「编辑」填一次 API Key（密钥加密保存在本机）"
    : "";
}
/**
 * 402 / 余额不足不是软件故障，是供应商账户的钱用完了。
 * 上游原话照旧保留（它是依据），后面必须给出两条能立刻走的路：充值，或换免费端点。
 */
function balanceHint(status: number, reason: string) {
  if (status === 402 || /insufficient[_\s-]?balance|insufficient[_\s-]?quota|余额不足|额度不足|quota exceeded/i.test(reason)) {
    return "。这是供应商账户的余额/额度问题，不是软件故障：去供应商控制台充值，或在底部模型下拉里切换为「免费模型Auto」（内置的 Agnes / 硅基流动免费端点不花这个账户的钱）";
  }
  return authHint(status);
}
export async function testProvider(provider: Provider, settings: Settings) {
  const url = endpoint(provider, settings.network);
  assertProviderKey(provider);
  const response = await fetch(url.href.replace(/\/$/, "") + "/models", { headers: headers(provider), signal: AbortSignal.timeout(12000), redirect: "error" });
  if (!response.ok) throw new AppError("PROVIDER_HTTP", `模型服务返回 HTTP ${response.status}${(await upstreamReason(response)) || "，请检查地址与凭据"}${authHint(response.status)}`, 502);
  const data = await response.json() as { data?: { id: string }[] };
  return { models: (data.data || []).slice(0, 200).map(item => item.id), message: "模型目录连通正常；未执行收费对话" };
}
export type ToolSchema = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };
/**
 * 单次模型调用的等待上限。原来是 120 秒，对「让模型写一个文件」这种长输出太短：
 * 8192 token 的输出按常见速度要两三分钟，撞上超时会被误报成「连不上模型服务」，
 * 用户会去查网络，而实际上只是等得不够久。
 */
export const MODEL_TIMEOUT_MS = 300_000;
/** 单次流式回答的文字硬界。192 KB 已远高于 16k token 的正常输出，超过它只可能是循环或失控。 */
const MAX_OUTPUT_TEXT_BYTES = 192 * 1024;
/** 原始 SSE 字节界，包含 JSON 与工具参数开销；在 4 MB 之前就切段。 */
const MAX_STREAM_BYTES = 1_500_000;
export type Completion = {
  message: ChatMessage; inputTokens: number; outputTokens: number; estimated: boolean;
  finishReason: "stop" | "tool_calls" | "length";
  cutoff?: "repeat" | "text" | "stream";
  bytes?: number;
  /** 从发起请求到第一个正文 token 的等待时间（毫秒）。这是「思考时长」——思考发生在首个 token 之前。 */
  thinking: number;
  /**
   * 上游如果流式返回了思维链就收在这里（`delta.reasoning_content`）。
   * 实测内置的 agnes-3.0-flash **不返回**（delta 只有 role 与 content），所以它多半是空的；
   * 留着这个口子是因为「能拿到就展示、拿不到就如实说拿不到」，比假装有思考过程好。
   */
  reasoning: string;
};
function trimRepeatedTail(text: string, window = 400) {
  if (text.length <= window) return text;
  const tail = text.slice(-window);
  const first = text.indexOf(tail);
  return first >= 0 && first < text.length - window ? text.slice(0, first + window) : text;
}
export async function complete(provider: Provider, settings: Settings, messages: ChatMessage[], tools: ToolSchema[], signal: AbortSignal, delta: (text: string, kind?: "reasoning") => void): Promise<Completion> {
  const url = endpoint(provider, settings.network);
  assertProviderKey(provider);
  // 起点必须在 fetch 之前：首字延迟是「用户按下发送到看见第一个字」，等响应头的时间也是他等的。
  // 定在 fetch 之后会把这段时间漏掉——实测漏了 671ms（header 与首块一起到达时几乎归零，看着像没思考）。
  const startedAt = Date.now();
  const response = await fetch(url.href.replace(/\/$/, "") + "/chat/completions", {
    method: "POST", headers: headers(provider), redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]),
    body: JSON.stringify({ model: provider.model, messages, stream: true, stream_options: { include_usage: true }, max_tokens: settings.outputTokens, ...(tools.length ? { tools } : {}) })
  });
  if (!response.ok) {
    const reason = await upstreamReason(response);
    // 带图的那一轮被拒，最常见的两种原因是「模型不支持图像」和「端点只认公网 URL、不认 data URL」。
    // 笼统的 HTTP 400 说不清该改哪一步，而这两种改法完全不同，所以这里分开说。
    if (response.status === 400 && hasInlineImage(messages)) {
      throw new AppError("PROVIDER_HTTP", `模型请求失败：HTTP 400。本轮附的是本地图片（以 base64 内嵌），有些端点只接受公网可访问的图片链接。请改用 https 图片地址，或换一个支持图像理解的模型${reason}`, 502);
    }
    throw new AppError("PROVIDER_HTTP", `模型请求失败：HTTP ${response.status}${reason || "。请检查模型名、API Key 和服务额度"}${balanceHint(response.status, reason)}`, 502);
  }
  if (!response.body) throw new AppError("EMPTY_RESPONSE", "模型服务未返回响应流", 502);
  let content = "", reasoning = "", inputTokens = 0, outputTokens = 0, estimated = true, finished = false, bytes = 0, thinking = 0;
  let finishReason: Completion["finishReason"] = "stop";
  const calls = new Map<number, ToolCall>();
  const receive = (data: string) => {
    if (data === "[DONE]") { finished = true; return; }
    let packet: { error?: unknown; choices?: { finish_reason?: string; delta?: { content?: string; reasoning_content?: string; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
    try { packet = JSON.parse(data); } catch { throw new AppError("INVALID_STREAM", "模型返回了无效的 JSON 流", 502); }
    if (packet.error) throw new AppError("PROVIDER_STREAM_ERROR", "模型在流式响应中报告错误", 502);
    if (packet.usage) { inputTokens = packet.usage.prompt_tokens || 0; outputTokens = packet.usage.completion_tokens || 0; estimated = false; }
    const choice = packet.choices?.[0];
    if (choice?.finish_reason) {
      if (!["stop", "tool_calls", "length"].includes(choice.finish_reason)) {
        throw new AppError("INCOMPLETE_OUTPUT", `模型提前停止（${choice.finish_reason}），未标记为完成`, 502);
      }
      finishReason = choice.finish_reason as Completion["finishReason"];
      finished = true;
    }
    // 首字延迟只记一次：思考发生在第一个正文 token 之前，之后的内容都是「说」而不是「想」。
    // 第一次正文到达时若 thinking 还是 0，就把它钉下来（工具调用型回答可能一个正文字都没有，那就保持 0）。
    if (choice?.delta?.reasoning_content) { reasoning += choice.delta.reasoning_content; delta(choice.delta.reasoning_content, "reasoning"); }
    if (choice?.delta?.content) { if (!thinking) thinking = Date.now() - startedAt; content += choice.delta.content; delta(choice.delta.content); }
    for (const part of choice?.delta?.tool_calls || []) {
      if (!Number.isInteger(part.index) || part.index < 0 || part.index > 31) throw new AppError("TOOL_LIMIT", "模型返回的工具调用数量超限");
      const call = calls.get(part.index) || { id: "", type: "function" as const, function: { name: "", arguments: "" } };
      call.id += part.id || ""; call.function.name += part.function?.name || ""; call.function.arguments += part.function?.arguments || "";
      calls.set(part.index, call);
    }
  };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // 上一次做重复检测时的字节数（见循环里的说明）。
  let lastCheck = 0;
  let cutoff: Completion["cutoff"];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      /**
       * 重复输出检测：同一段文字反复出现就直接停，不必等它把 4 MB 灌满。
       *
       * 真机上撞到过：模型陷入循环、往流里灌了 4 MB 原始字节（落库的 reasoning 只有 51 KB），
       * 用户等了很久，最后只拿到一句「模型响应超过 4 MB 安全上限」——既不知道发生了什么，
       * 也不知道该做什么。现在每跨 256 KB 检查一次：取末尾 400 字，在已生成的全部文字里数一遍，
       * 出现 6 次以上就判定为重复并立即中止。
       */
      if (bytes - lastCheck > 64_000) {
        lastCheck = bytes;
        const whole = reasoning + content;
        const tail = whole.slice(-400);
        if (tail.length === 400) {
          let seen = 0;
          for (let at = whole.indexOf(tail); at >= 0; at = whole.indexOf(tail, at + 1)) seen++;
          if (seen >= 6) {
            cutoff = "repeat";
            reasoning = trimRepeatedTail(reasoning);
            content = trimRepeatedTail(content);
            break;
          }
        }
      }
      if (bytes > MAX_STREAM_BYTES) {
        cutoff = "stream";
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const event = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data) receive(data);
        if (Buffer.byteLength(reasoning, "utf8") + Buffer.byteLength(content, "utf8") > MAX_OUTPUT_TEXT_BYTES) {
          cutoff = "text";
          break;
        }
      }
      if (cutoff) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (cutoff) {
    finished = true;
    finishReason = "length";
  }
  if (!finished) throw new AppError("STREAM_INTERRUPTED", "模型连接提前关闭。已保留检查点，可手动恢复", 502);
  if (estimated) {
    const usage = estimateMessagesTokens(messages);
    inputTokens = usage;
    outputTokens = estimateTokens(content + JSON.stringify([...calls.values()]));
  }
  return { message: { role: "assistant", content: content || null, ...(calls.size ? { tool_calls: [...calls.values()] } : {}) }, inputTokens, outputTokens, estimated, thinking, reasoning, finishReason, ...(cutoff ? { cutoff } : {}), bytes };
}
export function estimateTokens(value: string) { return Math.ceil(Buffer.byteLength(value, "utf8") / 2); }
/**
 * 图片的 token 估算。**不能按 base64 长度算**：一张 200 KB 的截图 base64 之后是 27 万字符，
 * 按「两字节一个 token」会估出 13 万 token，上下文预算会当场把这一轮判成超限，
 * 而真实开销通常是千把个 token。各家对图片的分块方式不同，取一个偏大的固定值：
 * 宁可早一点触发压缩，也不要等到上游真的报超长。
 */
export const IMAGE_TOKENS = 1600;
/**
 * 单条消息的 token 估算。字符串走原路径；内容块数组要把图片和文字分开算——
 * 混在一起算就会踩上面那个坑。
 */
export function messageTokens(message: ChatMessage): number {
  if (!Array.isArray(message.content)) return estimateTokens(JSON.stringify(message) || "");
  const parts = message.content as ContentPart[];
  const text = parts.filter(part => part.type === "text").map(part => part.text).join("\n");
  const images = parts.filter(part => part.type === "image_url").length;
  return estimateTokens(JSON.stringify({ role: message.role, tool_calls: message.tool_calls })) + estimateTokens(text) + images * IMAGE_TOKENS;
}
export function estimateMessagesTokens(messages: ChatMessage[]) {
  return messages.reduce((sum, message) => sum + messageTokens(message), 0);
}
