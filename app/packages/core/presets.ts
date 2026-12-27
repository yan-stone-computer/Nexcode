import type { ModelCapability } from "./types.ts";

/**
 * 内置预设目录（文档 8.2 第 562 行：目录来源优先级为「内置预设 → 供应商接口实时拉取 →
 * 用户自定义覆盖」，用户覆盖不修改内置数据）。
 *
 * 这里预置的只有**地址、建议的环境变量名与能力标签**：
 *
 * - **一律不含密钥。** 产品不内置任何模型端点，也就不存在任何预置密钥；
 *   免费预设只给地址与申请入口，Key 由使用者自己申请后填写。
 * - **一律不预填单价。** 单价写错等于预算护栏算错，而且用户看不出来——宁可让人去官网抄一次，
 *   也不要替他把「未知」填成「免费」。
 * - **不预填模型名。** 各家的模型名换代极快，写死在预设里，等它下线的那天，
 *   用户会先怀疑这个应用坏了。示例名只放进输入框的 placeholder，真正的名字靠
 *   「拉取模型列表」（POST /api/providers/models）或他自己填。
 */
export type ProviderPreset = {
  id: string;
  name: string;
  baseUrl: string;
  /** 仅作输入框的示例提示，不是可用性承诺。 */
  sampleModel: string;
  /** 建议的环境变量名，界面会填进「或使用环境变量」一栏；留空表示这类服务通常不需要密钥。 */
  keyEnv: string;
  capabilities: ModelCapability[];
  contextWindow?: number;
  /** 本机服务：无需密钥、不受隐私模式限制（与 provider.endpoint 的口径一致）。 */
  local: boolean;
  /** 单价与最新模型名以这一处为准。 */
  docs: string;
  note: string;
  /** 有长期免费额度（单价填 0/0 之后，「免费模型Auto」会把它纳入候选）。 */
  free?: boolean;
  /** 申请 Key 的入口。免费预设必须给出这一条，否则用户拿不到密钥。 */
  applyUrl?: string;
};

export const PRESETS: ProviderPreset[] = [
  /**
   * 免费模型（长期免费额度，申请即用，多数不需要信用卡）。
   *
   * 这一组存在的原因：内置模型已下线，用户要自己配端点。这几家是 2026 年 9-10 月仍在提供
   * 长期免费额度的主流选择（限额与名单会变，以官网为准）。把单价填 0 / 0 并启用之后，
   * 对话里的「免费模型Auto」就会把它们纳入候选。
   *
   * 数据边界的实话也写在 note 里：免费层通常会用你的输入改进产品，敏感内容别往这儿送。
   */
  {
    id: "free-gemini", name: "Google AI Studio（Gemini）", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    sampleModel: "gemini-3.8-flash", keyEnv: "GEMINI_API_KEY", capabilities: ["chat", "vision"], local: false,
    free: true, applyUrl: "https://aistudio.google.com/apikey",
    docs: "https://ai.google.dev/gemini-api/docs/rate-limits",
    note: "长期免费额度，不需要信用卡；限额按项目在 AI Studio 里显示。免费层的内容可能被用于改进产品（欧洲经济区/英国/瑞士除外），敏感内容别放。默认模型名按官方现在的 GA 版本填（gemini-3.8-flash）；2.5 系列只对老用户开放，新项目别用。名字对不上就用下面的「拉取模型列表」看当前可用的那个。"
  },
  {
    id: "free-openrouter-vision", name: "OpenRouter 免费视觉模型", baseUrl: "https://openrouter.ai/api/v1",
    sampleModel: "nvidia/nemotron-3.5-super-vl:free", keyEnv: "OPENROUTER_API_KEY", capabilities: ["chat", "vision"], contextWindow: 1000000, local: false,
    free: true, applyUrl: "https://openrouter.ai/keys",
    docs: "https://openrouter.ai/models?fmt=cards&input_modalities=image",
    note: "作为 Agnes 限流时的免费备用层。当前目录里可用的零价视觉模型包括 nvidia/nemotron-3.5-super-vl:free、google/gemma-4-26b-a4b-it:free、thinkingmachines/inkling:free；免费名单会轮换，以模型列表为准。需要自己的 OpenRouter Key，免费层有频率与每日次数限制。"
  },
  {
    id: "free-groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1",
    sampleModel: "openai/gpt-oss-120b", keyEnv: "GROQ_API_KEY", capabilities: ["chat"], local: false,
    free: true, applyUrl: "https://console.groq.com/keys",
    docs: "https://console.groq.com/docs/rate-limits",
    note: "长期免费额度、不需要信用卡：每个模型约 30 请求/分、1000 请求/天、20 万 token/天。默认不用你的数据训练。速度很快，适合短任务与工具调用密集的活。"
  },
  {
    id: "free-cloudflare", name: "Cloudflare Workers AI", baseUrl: "https://api.cloudflare.com/client/v4/accounts/你的账户ID/ai/v1",
    sampleModel: "@cf/openai/gpt-oss-120b", keyEnv: "CLOUDFLARE_API_TOKEN", capabilities: ["chat"], local: false,
    free: true, applyUrl: "https://dash.cloudflare.com/profile/api-tokens",
    docs: "https://developers.cloudflare.com/workers-ai/platform/pricing/",
    note: "每天 10,000 Neurons 的免费额度，不需要信用卡；不使用你的内容训练。**地址里的「你的账户ID」要换成你自己的**（控制台右侧能看到），否则请求会 404。"
  },
  {
    id: "free-mistral", name: "Mistral AI", baseUrl: "https://api.mistral.ai/v1",
    sampleModel: "mistral-small-latest", keyEnv: "MISTRAL_API_KEY", capabilities: ["chat"], local: false,
    free: true, applyUrl: "https://console.mistral.ai/api-keys",
    docs: "https://docs.mistral.ai/deployment/laplateforme/tier/",
    note: "Free 模式每月约 $10 额度，不需要信用卡；具体限额在控制台里看。**免费模式默认会用你的数据训练**，可以在控制台关掉。"
  },
  /**
   * 国内直连的两家：不需要代理，注册 + 实名后就能用，而且都有**长期免费**的模型。
   * 硅基流动还是少数把**语音识别**也做成免费模型的平台——本应用的语音输入/音频转写正好用得上。
   */
  {
    id: "free-siliconflow", name: "硅基流动 SiliconFlow（国内直连）", baseUrl: "https://api.siliconflow.cn/v1",
    sampleModel: "THUDM/GLM-4-9B-0414", keyEnv: "SILICONFLOW_API_KEY", capabilities: ["chat"], local: false,
    free: true, applyUrl: "https://cloud.siliconflow.cn/me/account/ak",
    docs: "https://siliconflow.cn/pricing",
    note: "国内直连、不需要代理；注册并完成实名后，价格页标「免费」的模型调用费用为 0（免费模型的限额是固定值，超了返回 429）。当前免费的对话模型有 THUDM/GLM-4-9B-0414、THUDM/GLM-Z1-9B-0414。**它还有免费的语音识别**：在「语音识别」端点里填同一个 Key、地址 https://api.siliconflow.cn/v1、模型 FunAudioLLM/SenseVoiceSmall（或 TeleAI/TeleSpeechASR、Qwen/Qwen3-ASR-1.7B）。模型会轮换，用「拉取模型列表」核实。"
  },
  {
    id: "free-zhipu", name: "智谱 BigModel（国内直连）", baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    sampleModel: "glm-4.7-flash", keyEnv: "ZHIPU_API_KEY", capabilities: ["chat"], local: false,
    free: true, applyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    docs: "https://docs.bigmodel.cn/cn/guide/models/free/glm-4.5-flash",
    note: "国内直连；免费的 Flash 档长期开放（128K 上下文、支持思考模式与工具调用），注册并实名后直接创建 Key 即可。旧的 glm-4.5-flash 已标注下线并自动路由到 glm-4.7-flash，新配置直接填 glm-4.7-flash。国内站兼容路径是 /api/paas/v4，本应用已按这个前缀拼。"
  },
  {
    id: "local-ollama", name: "本机 · Ollama", baseUrl: "http://127.0.0.1:11434/v1",
    sampleModel: "qwen2.5:7b", keyEnv: "", capabilities: ["chat"], local: true,
    docs: "https://ollama.com/library",
    note: "先 `ollama pull` 一个模型，模型名用 `ollama list` 里列出的那一个（要连版本号一起写）。本机服务不出网，隐私模式下也能用。"
  },
  {
    id: "local-lmstudio", name: "本机 · LM Studio", baseUrl: "http://127.0.0.1:1234/v1",
    sampleModel: "qwen2.5-7b-instruct", keyEnv: "", capabilities: ["chat"], local: true,
    docs: "https://lmstudio.ai/docs/local-server",
    note: "在 LM Studio 里先打开 Developer → Start Server。模型标识就是它界面上加载的那个模型的完整名字。"
  },
  {
    id: "local-vllm", name: "本机 · vLLM", baseUrl: "http://127.0.0.1:8000/v1",
    sampleModel: "Qwen/Qwen2.5-7B-Instruct", keyEnv: "", capabilities: ["chat"], local: true,
    docs: "https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html",
    note: "`vllm serve <模型>` 默认监听 8000 端口。模型标识是启动时给的那个 HuggingFace 仓库名。"
  },
  {
    id: "local-llamacpp", name: "本机 · llama.cpp", baseUrl: "http://127.0.0.1:8080/v1",
    sampleModel: "local-model", keyEnv: "", capabilities: ["chat"], local: true,
    docs: "https://github.com/ggml-org/llama.cpp/tree/master/tools/server",
    note: "用 `llama-server` 起服务。它自己那个 /v1/models 通常只回一个占位名，照着填即可。"
  },
  {
    id: "cloud-deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1",
    sampleModel: "deepseek-flash", keyEnv: "DEEPSEEK_API_KEY", capabilities: ["chat"], local: false,
    docs: "https://platform.deepseek.com/api-docs/pricing",
    note: "单价与模型名以官网价目表为准，请照抄填入下面的两个单价栏，否则预算护栏会少算。"
  },
  {
    id: "cloud-moonshot", name: "月之暗面 Kimi", baseUrl: "https://api.moonshot.cn/v1",
    sampleModel: "kimi-k2-0905-preview", keyEnv: "MOONSHOT_API_KEY", capabilities: ["chat"], local: false,
    docs: "https://platform.moonshot.cn/docs/pricing/chat",
    note: "部分 Kimi 模型支持图像输入，若你选的模型支持，请额外勾上「图像理解」。"
  },
  {
    id: "cloud-zhipu", name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    sampleModel: "glm-4-plus", keyEnv: "ZHIPU_API_KEY", capabilities: ["chat"], local: false,
    docs: "https://open.bigmodel.cn/pricing",
    note: "智谱的 OpenAI 兼容路径是 /api/paas/v4，与本应用默认拼的 /chat/completions 拼接后即为 /api/paas/v4/chat/completions。"
  },
  {
    id: "cloud-dashscope", name: "通义千问", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    sampleModel: "qwen-plus", keyEnv: "DASHSCOPE_API_KEY", capabilities: ["chat"], local: false,
    docs: "https://help.aliyun.com/zh/model-studio/models",
    note: "走的是「兼容模式」端点；qwen-vl 系列支持图像输入，用它们时请勾上「图像理解」。"
  },
  {
    id: "cloud-siliconflow", name: "硅基流动 SiliconFlow", baseUrl: "https://api.siliconflow.cn/v1",
    sampleModel: "Qwen/Qwen2.5-7B-Instruct", keyEnv: "SILICONFLOW_API_KEY", capabilities: ["chat"], local: false,
    docs: "https://cloud.siliconflow.cn/models",
    note: "同一个 base URL 下既有对话模型也有向量与重排模型，本应用只当对话模型用。"
  },
  {
    id: "cloud-openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1",
    sampleModel: "openrouter/free", keyEnv: "OPENROUTER_API_KEY", capabilities: ["chat"], local: false,
    free: true, applyUrl: "https://openrouter.ai/keys",
    docs: "https://openrouter.ai/models",
    note: "带「:free」后缀的模型长期免费，也可以直接填 openrouter/free 让它自己挑一个；约 20 请求/分，每天 50 次（充过 $10 之后 1000 次）。免费名单会轮换，哪天某个不能用了就换下一个。模型名带供应商前缀，例如 openai/gpt-4o-mini。"
  }
];

/**
 * 本机模型服务的常见监听位置。文档 8.1 的「本地推理」一行明确要求「支持一键探测本地端口」——
 * 让用户自己去猜「我那个服务到底监听哪个端口」是这条需求想解决的问题。
 *
 * 探测只发一个 GET /v1/models，而且只打 127.0.0.1：它读的是本机自己开的服务，
 * 不扩大任何暴露面（与 provider.endpoint 允许本地 http 的理由同一条）。
 */
export const LOCAL_SERVICES: { name: string; baseUrl: string }[] = [
  { name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
  { name: "vLLM", baseUrl: "http://127.0.0.1:8000/v1" },
  { name: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" },
  { name: "Jan", baseUrl: "http://127.0.0.1:1337/v1" },
  { name: "text-generation-webui", baseUrl: "http://127.0.0.1:5000/v1" },
  { name: "Xinference", baseUrl: "http://127.0.0.1:9997/v1" }
];

export type ProbeResult = {
  name: string;
  baseUrl: string;
  /** 端口上有东西在应答。注意：这**不等于**它是一个 OpenAI 兼容端点，所以还要看 models。 */
  reachable: boolean;
  models: string[];
  note: string;
};

/**
 * 并发探测全部本机端口。单个服务 1.5 秒超时，整体耗时就是最慢的那一个（约 1.5 秒），
 * 串行探测七个端口最坏要十秒，用户会以为界面卡死。
 *
 * 三种结果分开报，不合并成一句「没找到」：端口没人听（连接被拒）、有人听但不是 OpenAI 兼容
 * 端点（回了非 2xx）、有人听且给了模型列表。中间那种最常见（比如把 Ollama 的原生端口当成
 * 兼容端点），合并掉的话用户只会得到「没检测到」，然后继续猜。
 */
export async function probeLocal(): Promise<ProbeResult[]> {
  return Promise.all(LOCAL_SERVICES.map(async item => {
    try {
      const response = await fetch(item.baseUrl + "/models", { signal: AbortSignal.timeout(1500), redirect: "error" });
      if (!response.ok) return { ...item, reachable: true, models: [], note: `端口有服务应答，但 /v1/models 返回 HTTP ${response.status}——它可能不是 OpenAI 兼容端点` };
      const data = await response.json() as { data?: { id?: unknown }[] };
      const models = (data.data || []).map(row => String(row.id ?? "")).filter(Boolean).slice(0, 200);
      return { ...item, reachable: true, models, note: models.length ? "" : "端点在线，但没有返回任何模型——先加载或拉取一个模型再试" };
    } catch {
      return { ...item, reachable: false, models: [], note: "" };
    }
  }));
}
