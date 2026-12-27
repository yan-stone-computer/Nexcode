import { complete, secrets } from "./provider.ts";
import { plainText } from "./types.ts";
import type { Provider, Settings } from "./types.ts";
import { USD_TO_CNY } from "./pricing.ts";

/**
 * 用大模型 + 联网搜索核对单价。
 *
 * 为什么要有这一层：内置快照和 DeepSeek 页面解析只覆盖已经核对过的模型；用户自己接的长尾模型
 * 没有解析器，但也不该永远只能手填。这里让一个内置免费模型去搜官方价目页、只从**搜索结果里的页面**
 * 提取价格，并把来源 URL 原样回传。
 *
 * 三条防幻觉的硬约束：
 *   1. 没有搜索 Key / 没有联网授权就直说做不了，不靠模型记忆报价格；
 *   2. 模型给出的 `source` 必须能在搜索结果里找到（原文匹配），否则整条结果丢弃；
 *   3. 数字必须有限、非负、在合理范围内；美元按快照汇率换算，人民币原样采用。
 * 这样得到的是「模型核对」而不是「官网价」，界面会分开标，不冒充官方快照。
 */
export type ModelPrice = { input: number; output: number; source: string; asOf: string; note: string; helper: string };

export async function lookupPriceWithModel(options: {
  model: string;
  vendor: string;
  helper: Provider;
  settings: Settings;
  signal?: AbortSignal;
}): Promise<{ price: ModelPrice } | { reason: string }> {
  const key = secrets.get("search") || String(process.env.NEXCORE_SEARCH_KEY || process.env.EXA_API_KEY || "");
  if (!options.settings.network) return { reason: "联网未授权：打开「允许外部网络」后才能让模型去官方页面核对" };
  if (!key) return { reason: "没有配置联网搜索 Key（Exa）：设置 → 隐私与网络里填一把，模型才能去查官方价目页" };
  const query = `${options.model} ${options.vendor} 官方 API 定价 输入 输出 每百万 tokens pricing`;
  let response: Response;
  try {
    response = await fetch("https://api.exa.ai/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key, Accept: "application/json" },
      body: JSON.stringify({ query, type: "auto", numResults: 6, contents: { highlights: true } }),
      signal: options.signal ?? AbortSignal.timeout(45_000)
    });
  } catch {
    return { reason: "联网搜索没有连上，稍后再试" };
  }
  if (!response.ok) return { reason: `联网搜索返回 HTTP ${response.status}，这次没有拿到可核对的页面` };
  const payload = await response.json() as { results?: { title?: string; url?: string; highlights?: string[] }[] };
  const results = (payload.results || []).filter(item => item.url).slice(0, 6).map(item => ({
    title: item.title || "(无标题)",
    url: String(item.url),
    highlights: (item.highlights || []).join(" ").replace(/\s+/g, " ").slice(0, 700)
  }));
  if (!results.length) return { reason: "没有搜到官方价目页，请手动填写或换一个更准确的模型名" };
  const today = new Date().toISOString().slice(0, 10);
  const prompt = [
    "你是 API 价格核对员。只根据下面给出的搜索结果回答，不要使用记忆补全。",
    "只输出一个 JSON 对象（不要 Markdown、不要解释），格式：",
    '{"found":true,"input":0,"output":0,"currency":"CNY","source":"https://…","asOf":"YYYY-MM-DD","note":"依据哪句话"}',
    "价格单位必须是每百万 token；页面写美元就 currency=USD 并照抄美元数字，不要自己换算；找不到明确报价就输出 {\"found\":false,\"reason\":\"…\"}。",
    "source 必须逐字来自下面某条搜索结果的 url，不能编造。"
  ].join("\n");
  const body = [
    `模型：${options.model}`,
    `厂商：${options.vendor}`,
    `今天：${today}`,
    "搜索结果：",
    ...results.map((item, index) => `${index + 1}. ${item.title}\nURL: ${item.url}\n摘录: ${item.highlights || "（无摘录）"}`)
  ].join("\n");
  let completion;
  try {
    completion = await complete(options.helper, { ...options.settings, outputTokens: 600 }, [
      { role: "system", content: prompt },
      { role: "user", content: body }
    ], [], options.signal ?? AbortSignal.timeout(90_000), () => { /* 这里只看最终 JSON，不展示中间流 */ });
  } catch (error) {
    return { reason: `核对模型调用失败：${error instanceof Error ? error.message : "未知错误"}` };
  }
  const text = plainText(completion.message.content) || "";
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) return { reason: "核对模型没有返回可解析的 JSON，这次不采用" };
  let data: Record<string, unknown>;
  try { data = JSON.parse(json) as Record<string, unknown>; }
  catch { return { reason: "核对模型返回的 JSON 不合法，这次不采用" }; }
  if (data.found !== true) return { reason: String(data.reason || "模型没有在搜索结果里找到明确报价") };
  const input = Number(data.input), output = Number(data.output);
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0 || input > 10000 || output > 10000) {
    return { reason: "模型给出的价格数字不合理，这次不采用" };
  }
  const currency = String(data.currency || "CNY").toUpperCase();
  if (currency !== "CNY" && currency !== "USD") return { reason: `不认识的币种「${currency}」，这次不采用` };
  const source = String(data.source || "");
  if (!results.some(item => item.url === source)) return { reason: "模型给出的来源不在搜索结果里，已拒绝采用（防止编造来源）" };
  const factor = currency === "USD" ? USD_TO_CNY : 1;
  const round = (value: number) => Number((value * factor).toFixed(4));
  return {
    price: {
      input: round(input), output: round(output), source,
      asOf: /^\d{4}-\d{2}-\d{2}$/.test(String(data.asOf)) ? String(data.asOf) : today,
      note: `由「${options.helper.name}」联网核对，只从搜索结果里的官方页面提取；${String(data.note || "").slice(0, 200)}`,
      helper: options.helper.name
    }
  };
}
