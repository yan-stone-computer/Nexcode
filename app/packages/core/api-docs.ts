/**
 * 内置官方 API 文档目录。
 *
 * 目的：让软件里的模型在回答「这个模型怎么接 / 多少钱 / 有哪些模型 / 去哪申请 Key」时，
 * 先拿到**确定的官方链接**，而不是凭记忆编一个地址。目录离线可用；需要页面正文时再由
 * `builtin_web_fetch` 打开链接。所有条目只放官方站点，不放第三方教程。
 */
export type ApiDoc = {
  id: string;
  name: string;
  aliases: string[];
  docs: string;
  pricing?: string;
  models?: string;
  keys?: string;
  note: string;
};

export const API_DOCS: ApiDoc[] = [
  { id: "deepseek", name: "DeepSeek", aliases: ["深度求索", "deepseek-flash", "deepseek-v4", "deepseek-chat"], docs: "https://api-docs.deepseek.com/", pricing: "https://api-docs.deepseek.com/quick_start/pricing", models: "https://api-docs.deepseek.com/quick_start/pricing", keys: "https://platform.deepseek.com/api_keys", note: "OpenAI 兼容；价目页区分高峰/非高峰与缓存命中/未命中，单价是美元/百万 token。" },
  { id: "siliconflow", name: "硅基流动 SiliconFlow", aliases: ["siliconflow", "硅基", "glm-4-9b", "sensevoice"], docs: "https://docs.siliconflow.cn/", pricing: "https://siliconflow.cn/pricing", models: "https://docs.siliconflow.cn/cn/api-reference/models/get-model-list", keys: "https://cloud.siliconflow.cn/me/account/ak", note: "国内直连；价格页标「免费」的模型费用为 0，有固定限额。国内站用 .cn 域名。" },
  { id: "agnes", name: "Agnes AI", aliases: ["agnes", "agnes-3.0-flash", "agnes-2.5-flash", "agnes-image-2.5-flash"], docs: "https://www.agnes-ai.cn/doc/quick-start", models: "https://wiki.agnes-ai.cn/zh-Hans/docs/overview", keys: "https://platform.agnes-ai.cn", note: "中国站 OpenAI 兼容地址是 https://api.agnes-ai.cn/v1；免费模型现价以官方文档为准。" },
  { id: "zhipu", name: "智谱 BigModel", aliases: ["zhipu", "bigmodel", "glm", "glm-4.7-flash", "智谱"], docs: "https://docs.bigmodel.cn/", pricing: "https://open.bigmodel.cn/pricing", models: "https://docs.bigmodel.cn/cn/guide/start/model-overview", keys: "https://open.bigmodel.cn/usercenter/apikeys", note: "国内站兼容路径是 /api/paas/v4；免费 Flash 档以文档为准。" },
  { id: "kimi", name: "Kimi / Moonshot", aliases: ["kimi", "moonshot", "月之暗面"], docs: "https://platform.moonshot.cn/docs", pricing: "https://platform.moonshot.cn/docs/pricing/chat", keys: "https://platform.moonshot.cn/console/api-keys", note: "OpenAI 兼容；模型名与上下文以官方文档为准。" },
  { id: "qwen", name: "通义千问 / 阿里云百炼", aliases: ["qwen", "dashscope", "百炼", "通义", "qwen-vl"], docs: "https://help.aliyun.com/zh/model-studio/", models: "https://help.aliyun.com/zh/model-studio/getting-started/models", keys: "https://bailian.console.aliyun.com/", note: "OpenAI 兼容模式地址通常是 https://dashscope.aliyuncs.com/compatible-mode/v1；视觉模型要单独勾「图像理解」。" },
  { id: "openai", name: "OpenAI", aliases: ["openai", "gpt-4o", "gpt-5", "o3"], docs: "https://platform.openai.com/docs", pricing: "https://openai.com/api/pricing/", models: "https://platform.openai.com/docs/models", keys: "https://platform.openai.com/api-keys", note: "官方 Chat Completions 与 Responses 两套接口；本应用走 OpenAI 兼容的 /chat/completions。" },
  { id: "gemini", name: "Google Gemini", aliases: ["gemini", "google", "aistudio", "gemini-3.8-flash"], docs: "https://ai.google.dev/gemini-api/docs", pricing: "https://ai.google.dev/gemini-api/docs/pricing", models: "https://ai.google.dev/gemini-api/docs/models", keys: "https://aistudio.google.com/apikey", note: "OpenAI 兼容层地址是 https://generativelanguage.googleapis.com/v1beta/openai；免费层条款看官方。" },
  { id: "groq", name: "Groq", aliases: ["groq", "gpt-oss", "groqcloud"], docs: "https://console.groq.com/docs", pricing: "https://groq.com/pricing/", models: "https://console.groq.com/docs/models", keys: "https://console.groq.com/keys", note: "OpenAI 兼容；免费档限额按模型在控制台显示。" },
  { id: "mistral", name: "Mistral AI", aliases: ["mistral", "codestral", "mixtral"], docs: "https://docs.mistral.ai/", pricing: "https://mistral.ai/pricing", models: "https://docs.mistral.ai/getting-started/models/models_overview/", keys: "https://console.mistral.ai/api-keys", note: "OpenAI 兼容；免费模式的数据使用条款可在控制台调整。" },
  { id: "cloudflare", name: "Cloudflare Workers AI", aliases: ["cloudflare", "workers-ai", "neurons"], docs: "https://developers.cloudflare.com/workers-ai/", pricing: "https://developers.cloudflare.com/workers-ai/platform/pricing/", models: "https://developers.cloudflare.com/workers-ai/models/", note: "地址里要换成自己的账户 ID；免费额度按 Neurons 计。" },
  { id: "openrouter", name: "OpenRouter", aliases: ["openrouter", "openrouter/free"], docs: "https://openrouter.ai/docs", models: "https://openrouter.ai/models", keys: "https://openrouter.ai/keys", note: "一个 Key 打通多家；带 :free 的模型免费但限额会变，以官网为准。" },
  { id: "ollama", name: "Ollama", aliases: ["ollama", "本机", "localhost:11434"], docs: "https://docs.ollama.com/", models: "https://ollama.com/library", note: "本机 OpenAI 兼容地址 http://127.0.0.1:11434/v1；模型名要带版本号。" },
  { id: "lmstudio", name: "LM Studio", aliases: ["lmstudio", "lm-studio", "localhost:1234"], docs: "https://lmstudio.ai/docs", models: "https://lmstudio.ai/models", note: "先打开 Developer → Start Server，默认端口 1234。" },
  { id: "vllm", name: "vLLM", aliases: ["vllm", "openai-compatible-server"], docs: "https://docs.vllm.ai/", models: "https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html", note: "默认监听 8000；模型标识就是启动时给的 HuggingFace 仓库名。" },
  { id: "llamacpp", name: "llama.cpp", aliases: ["llama.cpp", "llama-server", "gguf"], docs: "https://github.com/ggml-org/llama.cpp/tree/master/tools/server", note: "用 llama-server 起服务；/v1/models 常只回一个占位名。" },
  { id: "anthropic", name: "Anthropic Claude", aliases: ["anthropic", "claude"], docs: "https://docs.anthropic.com/", pricing: "https://www.anthropic.com/pricing", keys: "https://console.anthropic.com/settings/keys", note: "原生 Messages API；本应用需要经 OpenAI 兼容代理接入。" },
  { id: "xai", name: "xAI Grok", aliases: ["xai", "grok"], docs: "https://docs.x.ai/", pricing: "https://x.ai/api", keys: "https://console.x.ai/", note: "OpenAI 兼容；模型名与区域可用性看官方。" },
  { id: "nvidia", name: "NVIDIA NIM", aliases: ["nvidia", "nim", "build.nvidia.com"], docs: "https://docs.nvidia.com/nim/", models: "https://build.nvidia.com/", note: "适合试模型；免费 credits 与限额按 build 平台显示。" },
  { id: "cohere", name: "Cohere", aliases: ["cohere", "command-r"], docs: "https://docs.cohere.com/", pricing: "https://cohere.com/pricing", keys: "https://dashboard.cohere.com/api-keys", note: "有 OpenAI 兼容层；试用 Key 有调用上限。" },
  { id: "minimax", name: "MiniMax", aliases: ["minimax", "abab", "海螺"], docs: "https://platform.minimaxi.com/document", keys: "https://platform.minimaxi.com/user-center/basic-information/interface-key", note: "国内站；模型与接口版本以文档为准。" },
  { id: "baidu", name: "百度千帆", aliases: ["baidu", "qianfan", "文心", "ernie"], docs: "https://cloud.baidu.com/doc/qianfan-api/", keys: "https://console.bce.baidu.com/qianfan/", note: "千帆提供 OpenAI 兼容接口；具体路径看文档。" },
  { id: "tencent", name: "腾讯混元", aliases: ["tencent", "hunyuan", "混元"], docs: "https://cloud.tencent.com/document/product/1729", keys: "https://console.cloud.tencent.com/hunyuan/api-key", note: "混元有 OpenAI 兼容接口；地域与模型名看文档。" },
  { id: "xfyun", name: "讯飞星火", aliases: ["xfyun", "spark", "星火"], docs: "https://www.xfyun.cn/doc/spark/", keys: "https://console.xfyun.cn/", note: "星火有 OpenAI 兼容接口；实名与限额看控制台。" },
  { id: "volcengine", name: "火山方舟", aliases: ["volcengine", "ark", "豆包", "doubao"], docs: "https://www.volcengine.com/docs/82379", keys: "https://console.volcengine.com/ark", note: "豆包模型走方舟；模型 ID 与接入点看控制台。" },
  { id: "stepfun", name: "阶跃星辰 StepFun", aliases: ["stepfun", "step", "阶跃"], docs: "https://platform.stepfun.com/docs", keys: "https://platform.stepfun.com/interface-key", note: "OpenAI 兼容；模型名看文档。" },
  { id: "lingyi", name: "零一万物 01.AI", aliases: ["lingyi", "yi", "零一万物"], docs: "https://platform.lingyiwanwu.com/docs", keys: "https://platform.lingyiwanwu.com/apikeys", note: "OpenAI 兼容；模型与价格看控制台。" },
  { id: "baichuan", name: "百川智能", aliases: ["baichuan", "百川"], docs: "https://platform.baichuan-ai.com/docs", keys: "https://platform.baichuan-ai.com/console/apikey", note: "OpenAI 兼容；模型名看文档。" }
];

/** 按名称/别名/模型名做包含匹配；打分只用于排序，不改变「只返回官方链接」这条边界。 */
export function searchApiDocs(query: string, limit = 6): ApiDoc[] {
  const text = String(query || "").trim().toLowerCase();
  if (!text) return API_DOCS.slice(0, Math.max(1, Math.min(10, limit)));
  const tokens = text.split(/[\s,，、/]+/).filter(Boolean);
  return API_DOCS
    .map(item => {
      const haystack = `${item.name} ${item.aliases.join(" ")} ${item.id}`.toLowerCase();
      let score = 0;
      if (haystack.includes(text)) score += 10;
      for (const token of tokens) if (token && haystack.includes(token)) score += 3;
      if (item.name.toLowerCase().startsWith(text)) score += 5;
      return { item, score };
    })
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
    .slice(0, Math.max(1, Math.min(10, limit)))
    .map(entry => entry.item);
}
