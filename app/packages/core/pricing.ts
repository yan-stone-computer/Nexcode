/**
 * 单价参考：把「这个模型多少钱」这件事尽量自动化，但**绝不编数字**。
 *
 * 用户的原话是「单价你自己爬虫获取啊」。做法分两层：
 * ① **内置快照**：本仓库从官方价目页抄下来的报价，带来源链接与抄录日期（快照会过期，所以要带日期）；
 * ② **实时读取**：联网时去官方价目页把当前报价解析出来（页面结构变了就如实说「没读到」）。
 *
 * 三条刻意的约束：
 * - **找不到就说找不到**。宁可让人手填，也不给一个看起来像真的数字——错的单价会让预算护栏失效。
 * - **单位与口径写清楚**。官方价目页按美元、且分「高峰/非高峰」「缓存命中/未命中」，
 *   这里统一换算成人民币/百万 token，并给出各档位，让用户自己选哪一档更贴他的用法。
 * - **汇率是快照**。USD→CNY 用的是写在这里的估算值，界面上会写明「按 X 估算，可手动改」。
 */
import { AppError } from "./types.ts";

/** 换算用的汇率快照。写死一个数不理想，但比「假装知道实时汇率」诚实：界面上会写明并允许手改。 */
export const USD_TO_CNY = 7.1;
export const RATE_NOTE = `按 1 美元 ≈ ${USD_TO_CNY} 元换算（快照汇率，可手动改）`;

export type PriceTier = { label: string; input: number; output: number; usd?: { input: number; output: number } };
export type PriceHint = {
  model: string;
  input: number;
  output: number;
  currency: "CNY";
  tiers: PriceTier[];
  source: string;
  sourceLabel: string;
  asOf: string;
  live: boolean;
  /** 价格是怎么来的：official = 官方页面/快照；model = 模型联网核对（界面分开标，不冒充官网价）。 */
  verifiedBy?: "official" | "model";
  note: string;
};

type Snapshot = { models: string[]; tier: string; input: number; output: number };
/** 单位统一是「美元 / 百万 token」，与官方价目页一致；换算在下面统一做。 */
const DEEPSEEK_SNAPSHOT = {
  source: "https://api-docs.deepseek.com/quick_start/pricing",
  sourceLabel: "DeepSeek 官方价目页（Models & Pricing）",
  asOf: "2026-10-14",
  tiers: [
    { label: "高峰 · 缓存未命中", input: 0.3, output: 1.2 },
    { label: "非高峰 · 缓存未命中", input: 0.15, output: 0.6 },
    { label: "高峰 · 缓存命中", input: 0.006, output: 1.2 },
    { label: "非高峰 · 缓存命中", input: 0.003, output: 0.6 }
  ],
  models: {
    "deepseek-flash": [
      { label: "高峰 · 缓存未命中", input: 0.3, output: 1.2 },
      { label: "非高峰 · 缓存未命中", input: 0.15, output: 0.6 },
      { label: "高峰 · 缓存命中", input: 0.006, output: 1.2 },
      { label: "非高峰 · 缓存命中", input: 0.003, output: 0.6 }
    ],
    "deepseek-v4-pro": [
      { label: "高峰 · 缓存未命中", input: 1.32, output: 3.96 },
      { label: "非高峰 · 缓存未命中", input: 0.66, output: 1.98 },
      { label: "高峰 · 缓存命中", input: 0.044, output: 3.96 },
      { label: "非高峰 · 缓存命中", input: 0.022, output: 1.98 }
    ]
  } as Record<string, { label: string; input: number; output: number }[]>
};

/**
 * 内置端点的**人民币官方价**快照（不经过美元换算）。
 *
 * 为什么单独一张表：硅基流动与 Agnes 的价目页本来就以人民币计价，硬套美元换算会多一层误差；
 * 而且 Agnes 现在的「免费」是推广期现价，原价是 ¥0.35/¥1.00——两个都要写出来，
 * 默认采用现价（用户当下真实账单），但档位里保留原价，推广结束后能一眼看到该改哪一档。
 * 只有内置端点会命中这张表；用户自己的端点不会被自动套用。
 */
const CNY_SNAPSHOT: Record<string, {
  tiers: { label: string; input: number; output: number }[];
  source: string;
  sourceLabel: string;
  asOf: string;
  note: string;
}> = {
  "thudm/glm-4-9b-0414": {
    tiers: [{ label: "免费档", input: 0, output: 0 }],
    source: "https://siliconflow.cn/pricing", sourceLabel: "硅基流动价格页", asOf: "2026-10-17",
    note: "硅基流动价格页标为「免费」的模型，调用费用为 0；免费档有固定限额，超出会返回 429。"
  },
  "thudm/glm-z1-9b-0414": {
    tiers: [{ label: "免费档", input: 0, output: 0 }],
    source: "https://siliconflow.cn/pricing", sourceLabel: "硅基流动价格页", asOf: "2026-10-17",
    note: "硅基流动价格页标为「免费」的模型，调用费用为 0；免费档有固定限额，超出会返回 429。"
  },
  "agnes-3.0-flash": {
    tiers: [{ label: "推广现价", input: 0, output: 0 }, { label: "原价", input: 0.35, output: 1 }],
    source: "https://www.agnes-ai.cn/doc/quick-start", sourceLabel: "Agnes 官方模型文档", asOf: "2026-10-17",
    note: "默认采用推广现价 ¥0/¥0；原价为输入 ¥0.35 / 输出 ¥1.00 每百万 token。推广结束后请点「校正单价」或按原价改。"
  },
  "agnes-2.5-flash": {
    tiers: [{ label: "推广现价", input: 0, output: 0 }, { label: "原价", input: 0.35, output: 1 }],
    source: "https://www.agnes-ai.cn/doc/quick-start", sourceLabel: "Agnes 官方模型文档", asOf: "2026-10-17",
    note: "默认采用推广现价 ¥0/¥0；原价为输入 ¥0.35 / 输出 ¥1.00 每百万 token。推广结束后请点「校正单价」或按原价改。"
  },
  "agnes-2.5-pro": {
    tiers: [{ label: "标准价", input: 3, output: 6 }],
    source: "https://www.agnes-ai.cn/doc/quick-start", sourceLabel: "Agnes 官方模型文档", asOf: "2026-10-17",
    note: "付费模型，按输入 ¥3.00 / 输出 ¥6.00 每百万 token 计费；账号余额为 0 时调用会返回 403。"
  }
};

/**
 * 从官方价目页的**纯文本**里把某几个模型的报价读出来。
 *
 * 只认 DeepSeek 那一页的结构（MODEL → 各仓位列 → PRICING → 命中/未命中 → 高峰/非高峰），
 * 因为这是唯一一个已经核对过的页面。页面改版时这里会读不到——那就返回空，由调用方如实告诉用户，
 * 而不是硬凑一组数字出来。
 */
export function parseDeepSeekPricing(plain: string): Record<string, { label: string; input: number; output: number }[]> {
  const tokens = plain.split(/[|\n]/).map(item => item.trim()).filter(Boolean);
  const modelAt = tokens.findIndex(item => item === "MODEL");
  if (modelAt < 0) return {};
  const models: string[] = [];
  for (let index = modelAt + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (/^BASE URL/i.test(token)) break;
    if (/^\(|^[\u4e00-\u9fa5]/.test(token)) continue;
    if (/^[a-z0-9][a-z0-9._-]{2,}$/i.test(token)) models.push(token);
  }
  if (!models.length) return {};
  /** 表格里同一行横着排各模型：把「标签……」后面第 1…N 个数字依次配给各模型。 */
  const collect = (startAt: number, count: number): string[] => {
    const found: string[] = [];
    for (let index = startAt; index < tokens.length && found.length < count; index++) {
      const value = tokens[index];
      if (/^\$?\d+(\.\d+)?$/.test(value)) found.push(value.replace("$", ""));
      else if (value === "PEAK" || value === "OFF-PEAK") continue;
      else if (/^(1M |Concurrency|FEATURES|MODEL)/i.test(value)) break;
    }
    return found;
  };
  const label = (text: string) => {
    const at = tokens.indexOf(text);
    return at < 0 ? [] : collect(at + 1, models.length);
  };
  const miss: Record<string, string[]> = { "高峰": [], "非高峰": [] };
  const hit: Record<string, string[]> = { "高峰": [], "非高峰": [] };
  const output: Record<string, string[]> = { "高峰": [], "非高峰": [] };
  // 逐段扫描：认到「(CACHE MISS)」之后的 PEAK / OFF-PEAK 是未命中价；命中价同理；输出只分高峰/非高峰。
  let section = "";
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (/^1M INPUT TOKENS$/.test(token)) {
      const next = tokens[index + 1] || "";
      if (/CACHE HIT/i.test(next)) section = "hit";
      else if (/CACHE MISS/i.test(next)) section = "miss";
      continue;
    }
    if (/^1M OUTPUT TOKENS$/.test(token)) { section = "output"; continue; }
    if (/^Concurrency/i.test(token)) section = "";
    if (section && (token === "PEAK" || token === "OFF-PEAK")) {
      const values = collect(index + 1, models.length);
      const bucket = token === "PEAK" ? "高峰" : "非高峰";
      if (section === "miss") miss[bucket] = values;
      else if (section === "hit") hit[bucket] = values;
      else if (section === "output") output[bucket] = values;
    }
  }
  const result: Record<string, { label: string; input: number; output: number }[]> = {};
  models.forEach((model, index) => {
    const tiers = [
      { label: "高峰 · 缓存未命中", input: Number(miss["高峰"][index]), output: Number(output["高峰"][index]) },
      { label: "非高峰 · 缓存未命中", input: Number(miss["非高峰"][index]), output: Number(output["非高峰"][index]) },
      { label: "高峰 · 缓存命中", input: Number(hit["高峰"][index]), output: Number(output["高峰"][index]) },
      { label: "非高峰 · 缓存命中", input: Number(hit["非高峰"][index]), output: Number(output["非高峰"][index]) }
    ].filter(item => Number.isFinite(item.input) && Number.isFinite(item.output) && item.input >= 0);
    if (tiers.length) result[model] = tiers;
  });
  return result;
}

const toHint = (model: string, tiers: { label: string; input: number; output: number }[], live: boolean, source: string, sourceLabel: string, asOf: string): PriceHint => {
  /** 默认取**最贵那一档**：宁可把预算估高，也不要让护栏失效。 */
  const worst = [...tiers].sort((a, b) => (b.input + b.output) - (a.input + a.output))[0];
  const convert = (value: number) => Number((value * USD_TO_CNY).toFixed(4));
  return {
    model, input: convert(worst.input), output: convert(worst.output), currency: "CNY",
    tiers: tiers.map(tier => ({ label: tier.label, input: convert(tier.input), output: convert(tier.output), usd: { input: tier.input, output: tier.output } })),
    source, sourceLabel, asOf, live, verifiedBy: "official",
    note: `${RATE_NOTE}。默认填的是最贵那一档（${worst.label}），要按自己的用法改就选下面其他档位。报价是美元/百万 token：${tiers.map(tier => `${tier.label} $${tier.input}/${tier.output}`).join("；")}`
  };
};

/** 内置快照查询：离线时也能用，代价是可能过期（返回里带 asOf）。 */
export function snapshotPrice(model: string): PriceHint | null {
  const name = model.trim().toLowerCase();
  const cny = CNY_SNAPSHOT[name];
  if (cny) {
    const current = cny.tiers[0];
    return {
      model, input: current.input, output: current.output, currency: "CNY",
      // 人民币快照不再伪造一个 usd 字段：单位就是 CNY，界面直接显示 input/output。
      tiers: cny.tiers.map(tier => ({ ...tier })),
      source: cny.source, sourceLabel: cny.sourceLabel, asOf: cny.asOf, live: false, verifiedBy: "official",
      note: `${cny.note} 来源：${cny.sourceLabel}（${cny.asOf}）。`
    };
  }
  const tiers = DEEPSEEK_SNAPSHOT.models[name];
  return tiers ? toHint(model, tiers, false, DEEPSEEK_SNAPSHOT.source, DEEPSEEK_SNAPSHOT.sourceLabel, DEEPSEEK_SNAPSHOT.asOf) : null;
}

/**
 * 联网去官方价目页读一次当前报价。
 *
 * 目前只实现了 DeepSeek 那一页（结构与已核对的一致）；其他厂商没有已验证的解析器，
 * 所以这里**不猜**：直接返回 null，由调用方回落到快照或让用户手填。
 */
export async function livePrice(model: string, signal = AbortSignal.timeout(20_000)): Promise<PriceHint | null> {
  const name = model.trim().toLowerCase();
  if (!/^deepseek/.test(name)) return null;
  const response = await fetch(DEEPSEEK_SNAPSHOT.source, { headers: { "User-Agent": "NexcoreWork/0.1 (+local assistant)" }, redirect: "follow", signal });
  if (!response.ok) throw new AppError("PRICE_FETCH", `读取官方价目页返回 HTTP ${response.status}`, 502);
  const plain = (await response.text())
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "|")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ");
  const parsed = parseDeepSeekPricing(plain);
  const tiers = parsed[name];
  if (!tiers?.length) return null;
  const today = new Date().toISOString().slice(0, 10);
  return toHint(model, tiers, true, DEEPSEEK_SNAPSHOT.source, DEEPSEEK_SNAPSHOT.sourceLabel, today);
}
