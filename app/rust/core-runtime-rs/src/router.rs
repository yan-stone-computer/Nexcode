use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;

use core_store_rs::Result;
use regex::Regex;
use serde_json::{Map, Value, json};
use url::Url;

use crate::Runtime;

pub const FREE_AUTO: &str = "auto:free";

// ponytail: this pure routing slice duplicates task helpers in the N-API-bound
// core-foundation-rs crate; extract a shared pure crate before routing becomes authoritative.
static FRESH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        "(最新|实时|新闻|刚刚|刚才|发生了什么|出了什么事|有什么新闻|最近发布|新版本|更新日志|目前(的)?(价格|版本|政策|排名|比分|赛程|天气)|截至)",
    )
    .expect("fresh")
});
static TODAY_EVENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(今天|今日)[^。\\n]{0,16}(发生|新闻|大事|消息|怎么样|怎么|天气|汇率|股价|比分|赛程|发布|行情)")
        .expect("today event")
});
static LOOKUP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(查一下|查查|搜一下|搜索|搜搜|帮我查|帮我搜|联网|网上|有没有|官网|文档|资料)")
        .expect("lookup")
});
static FRESH_OBJECT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)(价格|多少钱|版本|发布|政策|天气|汇率|股价|赛程|比分|排名|模型|API|接口|更新)")
        .expect("fresh object")
});
static CODE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)(代码|函数|文件|项目|仓库|报错|bug|修复|实现|重构|接口|测试|脚本|页面|网页|网站|组件|游戏|数据库|sql|api|部署|编译|安装包|依赖|npm|python|javascript|typescript|html|css|java|rust)")
        .expect("code")
});
static CODE_ACTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(写|改|修|做|建|生成|检查|审查|运行|跑|调试|优化|重构|实现)").expect("code action")
});
static IMAGE_ACTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)(生成|画|绘制|做|设计|出)[^。\\n]{0,12}(图|图片|海报|封面|logo|图标|插画|头像|壁纸|插画)")
        .expect("image action")
});
static IMAGE_DIRECT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)(文生图|图生图|生图|出图|画一张|画个|画一幅)").expect("image direct")
});
static REASONING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        "(分析|推理|论证|证明|方案|架构|设计|权衡|比较|对比|为什么|规划|拆解|评估|优化|取舍)",
    )
    .expect("reasoning")
});
static DOCS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)(api\\s*文档|接口文档|官方文档|文档链接|模型列表|价目|价格页|申请\\s*key|接入文档|api.?docs|pricing|models)")
        .expect("docs")
});
static HARD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(架构|重构|从零|完整|整个|系统|多步|并行|部署|迁移|性能|安全|并发|协议|论文|报告)")
        .expect("hard")
});
static LOCAL_MEMORY_QUERY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?i)(?:(?:刚才|之前|上一轮).{0,24}(?:约定|代号|记忆|说过|要求)|(?:项目|长期|共享).{0,12}(?:记忆|约定|代号))")
        .expect("local memory")
});
static FREE_GATEWAY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("(?i)^freellmapi(?:\\s|·|-)").expect("free gateway"));
static WINDOW: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("(?i)^(\\d+(?:\\.\\d+)?)\\s*([km])?$").expect("window"));
static TIER_THREE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(agnes-3|deepseek|qwen3|qwen2\\.5|gpt-5|gpt-4|claude|gemini-3|gpt-oss)")
        .expect("tier three")
});
static TIER_TWO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(glm-4\\.7|glm-4\\.6|mistral|llama-3\\.3|glm-4-9b|glm-z1)").expect("tier two")
});

#[derive(Clone, Debug)]
pub struct TaskProfile {
    pub kind: String,
    pub execution_mode: String,
    pub difficulty: u8,
    pub needs_tools: bool,
    pub needs_fresh_info: bool,
    pub needs_image: bool,
    pub needs_vision: bool,
    pub needs_docs: bool,
    pub tokens: f64,
    pub baseline_window: f64,
    pub reasons: Vec<String>,
}

impl TaskProfile {
    pub fn to_value(&self) -> Value {
        json!({
            "kind": self.kind,
            "executionMode": self.execution_mode,
            "difficulty": self.difficulty,
            "needsTools": self.needs_tools,
            "needsFreshInfo": self.needs_fresh_info,
            "needsImage": self.needs_image,
            "needsVision": self.needs_vision,
            "needsDocs": self.needs_docs,
            "tokens": self.tokens,
            "baselineWindow": self.baseline_window,
            "reasons": self.reasons
        })
    }
}

#[derive(Clone, Debug)]
pub struct RouteStat {
    pub id: String,
    pub latency_ms: f64,
    pub samples: u32,
    pub failures: u32,
    pub last_at: i64,
}

#[derive(Clone, Debug)]
pub struct ProviderScore {
    pub score: f64,
    pub notes: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct RankedProvider {
    pub provider: Value,
    pub score: f64,
    pub notes: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct AutoRoute {
    pub provider: Value,
    pub ranked: Vec<RankedProvider>,
    pub using_paid_fallback: bool,
}

#[derive(Clone, Debug)]
pub struct RoutingRequest {
    pub message: String,
    pub images: usize,
    pub history_tokens: f64,
    pub requested_provider: Option<String>,
    pub agent_provider: String,
}

#[derive(Clone, Debug)]
pub struct PreflightResult {
    pub task: TaskProfile,
    pub provider: Value,
    pub auto: Option<AutoRoute>,
}

#[derive(Clone, Debug)]
struct ModelContext {
    context_window: f64,
    source: String,
    source_label: String,
    source_url: String,
    as_of: String,
}

impl Runtime {
    pub fn note_route_result(&self, provider_id: &str, duration_ms: f64, ok: bool) -> Result<()> {
        self.note_route_result_at(provider_id, duration_ms, ok, now_ms())
    }

    pub fn note_route_result_at(
        &self,
        provider_id: &str,
        duration_ms: f64,
        ok: bool,
        now_ms: i64,
    ) -> Result<()> {
        if provider_id.is_empty() {
            return Ok(());
        }
        let previous = self.store().get("router_stats", provider_id)?;
        if !ok {
            let mut next = Map::new();
            next.insert("id".into(), Value::String(provider_id.into()));
            next.insert(
                "latencyMs".into(),
                previous
                    .as_ref()
                    .and_then(|value| value.get("latencyMs"))
                    .cloned()
                    .unwrap_or_else(|| json!(0)),
            );
            next.insert(
                "samples".into(),
                previous
                    .as_ref()
                    .and_then(|value| value.get("samples"))
                    .cloned()
                    .unwrap_or_else(|| json!(0)),
            );
            next.insert(
                "failures".into(),
                json!(
                    previous
                        .as_ref()
                        .and_then(|value| number(value.get("failures")))
                        .unwrap_or(0.0) as i64
                        + 1
                ),
            );
            next.insert("lastAt".into(), json!(now_ms));
            self.store().put("router_stats", next)?;
            return Ok(());
        }
        if !duration_ms.is_finite() || duration_ms <= 0.0 {
            return Ok(());
        }
        let previous_samples = previous
            .as_ref()
            .and_then(|value| number(value.get("samples")))
            .unwrap_or(0.0);
        let samples = (previous_samples + 1.0).min(9999.0) as i64;
        let latency = if previous_samples > 0.0 {
            (previous
                .as_ref()
                .and_then(|value| number(value.get("latencyMs")))
                .unwrap_or(0.0)
                * 0.7
                + duration_ms * 0.3)
                .round()
        } else {
            duration_ms.round()
        };
        let mut next = Map::new();
        next.insert("id".into(), Value::String(provider_id.into()));
        next.insert("latencyMs".into(), json!(latency));
        next.insert("samples".into(), json!(samples));
        next.insert("failures".into(), json!(0));
        next.insert("lastAt".into(), json!(now_ms));
        self.store().put("router_stats", next)?;
        Ok(())
    }

    pub fn preflight<F>(&self, request: RoutingRequest, has_key: F) -> Result<PreflightResult>
    where
        F: Fn(&Value) -> bool,
    {
        let settings = self.store().settings()?;
        let baseline = number(settings.get("contextWindow")).unwrap_or(65_536.0);
        let message = request
            .message
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let message_tokens = (request.message.trim().len() as f64 / 2.0).ceil();
        let mut task = classify_task(
            &request.message,
            request.images,
            Some(message_tokens + request.history_tokens + request.images as f64 * 1600.0),
            Some(baseline),
        );
        if LOCAL_MEMORY_QUERY.is_match(&message) {
            task.needs_fresh_info = false;
            task.needs_tools = false;
            task.execution_mode = "direct".into();
        }

        let requested = request.requested_provider.filter(|value| !value.is_empty());
        let agent_provider = request.agent_provider;
        let wants_auto = requested.as_deref() == Some(FREE_AUTO)
            || (requested.is_none() && agent_provider == FREE_AUTO);
        let auto = if wants_auto {
            Some(self.pick_auto_provider(&task, &has_key)?)
        } else {
            None
        };
        let vision_provider = if request.images == 0 {
            ""
        } else {
            settings
                .get("visionProvider")
                .and_then(Value::as_str)
                .unwrap_or("")
        };
        let routed_can_chat = self
            .store()
            .get("providers", vision_provider)
            .ok()
            .flatten()
            .is_some_and(|provider| has_capability(&provider, "chat"));
        let provider_id = auto
            .as_ref()
            .and_then(|route| route.provider.get("id"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or(requested)
            .filter(|value| !value.is_empty())
            .or_else(|| (!agent_provider.is_empty()).then_some(agent_provider))
            .or_else(|| routed_can_chat.then(|| vision_provider.to_string()));
        let provider = if let Some(auto) = &auto {
            auto.provider.clone()
        } else {
            self.select_provider(provider_id.as_deref(), "chat", false, &has_key)?
        };
        Ok(PreflightResult {
            task,
            provider: with_model_context(&provider, baseline),
            auto,
        })
    }

    fn select_provider<F>(
        &self,
        id: Option<&str>,
        capability: &str,
        allow_auto_only: bool,
        has_key: &F,
    ) -> Result<Value>
    where
        F: Fn(&Value) -> bool,
    {
        let provider = if let Some(id) = id {
            self.store().require("providers", id)?
        } else {
            let mut candidates = self
                .store()
                .list("providers")?
                .into_iter()
                .filter(|provider| {
                    enabled(provider)
                        && has_capability(provider, capability)
                        && !auto_only(provider)
                })
                .collect::<Vec<_>>();
            candidates.sort_by(|left, right| {
                number(right.get("updatedAt"))
                    .unwrap_or(0.0)
                    .partial_cmp(&number(left.get("updatedAt")).unwrap_or(0.0))
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| id_of(left).cmp(id_of(right)))
            });
            candidates
                .into_iter()
                .next()
                .ok_or_else(|| "请先配置并启用一个模型供应商".to_string())?
        };
        if !enabled(&provider) {
            return Err("请先配置并启用一个模型供应商".into());
        }
        if auto_only(&provider) && !allow_auto_only {
            return Err("免费模型只能通过「免费模型Auto」按任务自动路由，不能单独选择".into());
        }
        if !has_capability(&provider, capability) {
            return Err(format!(
                "该模型未声明「{}」能力，不能用于此处",
                capability_label(capability)
            ));
        }
        assert_provider_key(&provider, has_key)?;
        Ok(provider)
    }

    fn route_stats(&self) -> Result<BTreeMap<String, RouteStat>> {
        let mut stats = BTreeMap::new();
        for provider in self.store().list("providers")? {
            let id = id_of(&provider);
            if let Some(saved) = self.store().get("router_stats", id)? {
                let samples = number(saved.get("samples")).unwrap_or(0.0) as u32;
                let failures = number(saved.get("failures")).unwrap_or(0.0) as u32;
                if samples > 0 || failures > 0 {
                    stats.insert(
                        id.into(),
                        RouteStat {
                            id: id.into(),
                            latency_ms: number(saved.get("latencyMs")).unwrap_or(0.0),
                            samples,
                            failures,
                            last_at: number(saved.get("lastAt")).unwrap_or(0.0) as i64,
                        },
                    );
                }
            }
        }
        Ok(stats)
    }

    fn free_providers<F>(&self, has_key: &F) -> Result<Vec<Value>>
    where
        F: Fn(&Value) -> bool,
    {
        let baseline = number(self.store().settings()?.get("contextWindow")).unwrap_or(65_536.0);
        let mut providers = self
            .store()
            .list("providers")?
            .into_iter()
            .filter(|provider| {
                enabled(provider)
                    && price(provider, "inputPrice") == Some(0.0)
                    && price(provider, "outputPrice") == Some(0.0)
                    && has_capability(provider, "chat")
                    && auto_key_ready(provider, has_key)
            })
            .map(|provider| with_model_context(&provider, baseline))
            .collect::<Vec<_>>();
        providers.sort_by(|left, right| {
            number(right.get("contextWindow"))
                .unwrap_or(0.0)
                .partial_cmp(&number(left.get("contextWindow")).unwrap_or(0.0))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    number(right.get("updatedAt"))
                        .unwrap_or(0.0)
                        .partial_cmp(&number(left.get("updatedAt")).unwrap_or(0.0))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| id_of(left).cmp(id_of(right)))
        });
        Ok(providers)
    }

    fn paid_providers<F>(&self, has_key: &F) -> Result<Vec<Value>>
    where
        F: Fn(&Value) -> bool,
    {
        let baseline = number(self.store().settings()?.get("contextWindow")).unwrap_or(65_536.0);
        Ok(self
            .store()
            .list("providers")?
            .into_iter()
            .filter(|provider| {
                enabled(provider)
                    && has_capability(provider, "chat")
                    && !(price(provider, "inputPrice") == Some(0.0)
                        && price(provider, "outputPrice") == Some(0.0))
                    && auto_key_ready(provider, has_key)
            })
            .map(|provider| with_model_context(&provider, baseline))
            .collect())
    }

    fn pick_auto_provider<F>(&self, task: &TaskProfile, has_key: &F) -> Result<AutoRoute>
    where
        F: Fn(&Value) -> bool,
    {
        let stats = self.route_stats()?;
        let mut free = rank_providers(&self.free_providers(has_key)?, task, &stats);
        free.sort_by_key(|item| free_priority(item, &stats));
        let paid = rank_providers(&self.paid_providers(has_key)?, task, &stats);
        let fallback = self
            .store()
            .settings()?
            .get("fallback")
            .and_then(Value::as_array)
            .cloned();
        let order = fallback
            .unwrap_or_default()
            .into_iter()
            .filter_map(|value| value.as_str().map(str::to_string))
            .enumerate()
            .map(|(index, id)| (id, index))
            .collect::<HashMap<_, _>>();
        let mut paid = paid;
        paid.sort_by_key(|item| {
            order
                .get(
                    item.provider
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                )
                .copied()
                .unwrap_or(usize::MAX)
        });
        let using_paid_fallback = free.is_empty();
        let mut ranked = free;
        ranked.extend(paid);
        let provider = ranked
            .first()
            .map(|item| item.provider.clone())
            .ok_or_else(|| {
                let all = self.store().list("providers").unwrap_or_default();
                let reason = if all.is_empty() {
                    "还没有添加任何模型"
                } else {
                    "没有已启用、Key 已就位、具备对话能力的免费或用户模型"
                };
                format!(
                    "Auto 当前{reason}。请启用一个用户模型，或到「模型供应商」添加免费预设并填写 Key。"
                )
            })?;
        Ok(AutoRoute {
            provider,
            ranked,
            using_paid_fallback,
        })
    }
}

pub fn classify_task(
    input: &str,
    images: usize,
    tokens: Option<f64>,
    baseline_window: Option<f64>,
) -> TaskProfile {
    let text = input.split_whitespace().collect::<Vec<_>>().join(" ");
    let needs_vision = images > 0;
    let needs_image = IMAGE_ACTION.is_match(&text) || IMAGE_DIRECT.is_match(&text);
    let needs_fresh_info = FRESH.is_match(&text)
        || TODAY_EVENT.is_match(&text)
        || (LOOKUP.is_match(&text) && FRESH_OBJECT.is_match(&text));
    let needs_docs = DOCS.is_match(&text);
    let code = CODE.is_match(&text) && (CODE_ACTION.is_match(&text) || utf16_len(&text) > 40);
    let reasoning = REASONING.is_match(&text);
    let mut reasons = Vec::new();
    let kind = if needs_vision {
        reasons.push("带图：需要会看图的模型".into());
        "vision"
    } else if needs_image {
        reasons.push("要出图：由图像模型执行，主模型负责组织提示词".into());
        "chat"
    } else if needs_fresh_info {
        reasons.push("问的是最新/实时信息：必须先联网搜".into());
        "research"
    } else if code {
        reasons.push("代码/文件任务：需要工具与工作区".into());
        "code"
    } else if reasoning {
        reasons.push("需要分析/权衡：优先上下文与推理能力".into());
        "reasoning"
    } else {
        reasons.push("普通对话：优先响应速度".into());
        "chat"
    };
    let length = utf16_len(&text);
    let mut difficulty = if length >= 600 {
        3
    } else if length >= 160 {
        2
    } else {
        1
    };
    if matches!(kind, "research" | "code" | "vision") {
        difficulty = difficulty.max(2);
    }
    if difficulty >= 2 && HARD.is_match(&text) && length >= 120 {
        difficulty = 3;
    }
    if difficulty == 2 && (needs_fresh_info || code) && length >= 400 {
        difficulty = 3;
    }
    reasons.push(format!("难度 {difficulty}/3"));
    if needs_docs {
        reasons.push("查官方 API 文档/价目：先用内置链接目录".into());
    }
    let execution_mode = if !needs_vision
        && !needs_image
        && !needs_fresh_info
        && !needs_docs
        && !HARD.is_match(&text)
        && length < 180
    {
        "direct"
    } else {
        "planned"
    };
    reasons.push(
        if execution_mode == "direct" {
            "简单任务：直接执行，不额外规划"
        } else {
            "复杂任务：允许一次轻量计划与验证"
        }
        .into(),
    );
    TaskProfile {
        kind: kind.into(),
        execution_mode: execution_mode.into(),
        difficulty,
        needs_tools: matches!(kind, "research" | "code")
            || needs_image
            || needs_vision
            || needs_docs,
        needs_fresh_info,
        needs_image,
        needs_vision,
        needs_docs,
        tokens: tokens
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or_else(|| estimate_tokens(&text) + images as f64 * 1600.0)
            .max(1.0),
        baseline_window: baseline_window
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or(65_536.0)
            .max(2_000.0),
        reasons,
    }
}

pub fn describe_task(task: &TaskProfile) -> String {
    let label = match task.kind.as_str() {
        "research" => "最新信息/联网",
        "code" => "代码与文件",
        "reasoning" => "分析推理",
        "vision" => "看图",
        _ => "普通对话",
    };
    format!(
        "{label} · {} · 难度 {}/3{}{}",
        if task.execution_mode == "direct" {
            "快速路径"
        } else {
            "计划路径"
        },
        task.difficulty,
        if task.needs_tools {
            " · 需要工具"
        } else {
            ""
        },
        if task.needs_image {
            " · 要出图"
        } else {
            ""
        }
    )
}

pub fn score_provider(
    provider: &Value,
    task: &TaskProfile,
    stat: Option<&RouteStat>,
) -> ProviderScore {
    let window = window_of(provider, task.baseline_window);
    let need = task.tokens + if task.needs_vision { 14_000.0 } else { 4_000.0 };
    let window_ratio = window / need.max(1.0);
    let tier = model_tier(&model_of(provider));
    let strength = clamp(
        (window.max(8000.0) / 8000.0).log2() / 7.0 + (tier - 1.0) * 0.12,
        0.0,
        1.5,
    );
    let latency = stat
        .filter(|stat| stat.samples > 0)
        .map(|stat| stat.latency_ms)
        .unwrap_or(1400.0);
    let speed = clamp(1.35 - latency / 6000.0, 0.2, 1.2);
    let tool = tier / 3.0;
    let vision = if has_capability(provider, "vision") {
        0.12
    } else {
        0.0
    };
    let failure_penalty = (stat.map(|stat| stat.failures as f64).unwrap_or(0.0) * 0.15).min(0.45);
    let (mut speed_weight, mut strength_weight, mut tool_weight) = (0.55, 0.25, 0.2);
    if task.difficulty == 2 {
        (speed_weight, strength_weight, tool_weight) = (0.3, 0.45, 0.25);
    }
    if task.difficulty == 3 {
        (speed_weight, strength_weight, tool_weight) = (0.15, 0.6, 0.25);
    }
    match task.kind.as_str() {
        "research" => (speed_weight, strength_weight, tool_weight) = (0.2, 0.45, 0.35),
        "code" => (speed_weight, strength_weight, tool_weight) = (0.2, 0.5, 0.3),
        "vision" => (speed_weight, strength_weight, tool_weight) = (0.25, 0.5, 0.25),
        _ => {}
    }
    let score = 100.0
        * (speed_weight * speed + strength_weight * strength + tool_weight * tool + vision)
        - failure_penalty * 100.0;
    let mut notes = vec![
        format!("{}K 上下文", (window / 1000.0).round()),
        format!("模型档位 {}/3", tier as u8),
    ];
    if window_ratio < 1.0 {
        notes.push("窗口偏紧".into());
    }
    if let Some(stat) = stat.filter(|stat| stat.samples > 0) {
        notes.push(format!(
            "实测 {:.1}s（{} 次）",
            latency / 1000.0,
            stat.samples
        ));
    } else {
        notes.push("还没有本机耗时样本".into());
    }
    if has_capability(provider, "vision") {
        notes.push("会看图".into());
    }
    ProviderScore {
        score: round(score),
        notes,
    }
}

pub fn rank_providers(
    providers: &[Value],
    task: &TaskProfile,
    stats: &BTreeMap<String, RouteStat>,
) -> Vec<RankedProvider> {
    let pool = providers
        .iter()
        .filter(|provider| has_capability(provider, "chat"))
        .cloned()
        .collect::<Vec<_>>();
    let reserve = if task.needs_vision { 12_000.0 } else { 2_000.0 };
    let mut fits = pool
        .iter()
        .filter(|provider| window_of(provider, task.baseline_window) >= task.tokens + reserve)
        .cloned()
        .collect::<Vec<_>>();
    if fits.is_empty() {
        fits = pool;
        fits.sort_by(|left, right| {
            window_of(right, task.baseline_window)
                .partial_cmp(&window_of(left, task.baseline_window))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    let mut ranked = fits
        .into_iter()
        .map(|provider| {
            let score = score_provider(&provider, task, stats.get(id_of(&provider)));
            RankedProvider {
                provider,
                score: score.score,
                notes: score.notes,
            }
        })
        .collect::<Vec<_>>();
    ranked.sort_by(|left, right| {
        right
            .score
            .partial_cmp(&left.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| id_of(&left.provider).cmp(id_of(&right.provider)))
    });
    ranked
}

pub fn window_of(provider: &Value, baseline: f64) -> f64 {
    resolve_model_context(provider, baseline).context_window
}

pub fn with_model_context(provider: &Value, fallback: f64) -> Value {
    let resolved = resolve_model_context(provider, fallback);
    let mut output = object(provider);
    output.insert("contextWindow".into(), json!(resolved.context_window));
    output.insert("contextWindowSource".into(), Value::String(resolved.source));
    output.insert(
        "contextWindowSourceLabel".into(),
        Value::String(resolved.source_label),
    );
    output.insert(
        "contextWindowSourceUrl".into(),
        Value::String(resolved.source_url),
    );
    output.insert("contextWindowAsOf".into(), Value::String(resolved.as_of));
    Value::Object(output)
}

fn resolve_model_context(provider: &Value, fallback: f64) -> ModelContext {
    let source = provider
        .get("contextWindowSource")
        .and_then(Value::as_str)
        .unwrap_or("");
    if matches!(source, "user" | "official" | "metadata") {
        let window = valid_window(provider.get("contextWindow"));
        if window > 0.0 {
            return ModelContext {
                context_window: window,
                source: source.into(),
                source_label: provider
                    .get("contextWindowSourceLabel")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .unwrap_or(if source == "user" {
                        "手动覆盖"
                    } else {
                        "供应商元数据"
                    })
                    .into(),
                source_url: provider
                    .get("contextWindowSourceUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
                as_of: provider
                    .get("contextWindowAsOf")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .into(),
            };
        }
    }
    if let Some(found) = snapshot_model_context(&model_of(provider)) {
        return found;
    }
    let declared = valid_window(provider.get("contextWindow"));
    if declared > 0.0 {
        return ModelContext {
            context_window: declared,
            source: "metadata".into(),
            source_label: "已保存的模型窗口".into(),
            source_url: provider
                .get("contextWindowSourceUrl")
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
            as_of: provider
                .get("contextWindowAsOf")
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
        };
    }
    let fallback_window = valid_window(Some(&json!(fallback)));
    ModelContext {
        context_window: if fallback_window == 0.0 {
            65_536.0
        } else {
            fallback_window
        },
        source: "fallback".into(),
        source_label: "全局兜底".into(),
        source_url: String::new(),
        as_of: String::new(),
    }
}

fn snapshot_model_context(model: &str) -> Option<ModelContext> {
    let (window, label, url, date) = match model.trim().to_lowercase().as_str() {
        "deepseek-chat" | "deepseek-reasoner" => (
            1_048_576.0,
            "DeepSeek 官方模型目录（兼容旧名）",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        "deepseek-flash" | "deepseek-v4-pro" => (
            1_048_576.0,
            "DeepSeek 官方模型目录",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        "deepseek-v4-flash" | "deepseek-v4-flash-vision-exp" => (
            1_048_576.0,
            "DeepSeek 官方模型目录（旧名）",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        "agnes-3.0-flash" => (
            512_000.0,
            "Agnes 官方模型文档",
            "https://www.agnes-ai.cn/doc/quick-start",
            "2026-10-17",
        ),
        "agnes-2.5-flash" => (
            16_000.0,
            "Agnes 官方模型文档",
            "https://www.agnes-ai.cn/doc/quick-start",
            "2026-10-17",
        ),
        "agnes-2.5-pro" => (
            1_000_000.0,
            "Agnes 官方模型文档",
            "https://www.agnes-ai.cn/doc/quick-start",
            "2026-10-17",
        ),
        "thudm/glm-4-9b-0414" | "thudm/glm-z1-9b-0414" => (
            131_072.0,
            "硅基流动模型目录",
            "https://siliconflow.cn/pricing",
            "2026-10-17",
        ),
        _ => return None,
    };
    Some(ModelContext {
        context_window: window,
        source: "official".into(),
        source_label: label.into(),
        source_url: url.into(),
        as_of: date.into(),
    })
}

fn valid_window(value: Option<&Value>) -> f64 {
    let number = match value {
        Some(Value::String(value)) => {
            let Some(captures) = WINDOW.captures(value.trim()) else {
                return 0.0;
            };
            let base = captures[1].parse::<f64>().unwrap_or(0.0);
            let scale = match captures.get(2).map(|value| value.as_str().to_lowercase()) {
                Some(value) if value == "m" => 1_000_000.0,
                Some(value) if value == "k" => 1_000.0,
                _ => 1.0,
            };
            base * scale
        }
        Some(value) => number(Some(value)).unwrap_or(0.0),
        None => 0.0,
    };
    if number.is_finite() && (2_000.0..=20_000_000.0).contains(&number) {
        number.round()
    } else {
        0.0
    }
}

fn model_tier(model: &str) -> f64 {
    let name = model.to_lowercase();
    if TIER_THREE.is_match(&name) {
        3.0
    } else if TIER_TWO.is_match(&name) {
        2.0
    } else {
        1.0
    }
}

fn free_priority(item: &RankedProvider, stats: &BTreeMap<String, RouteStat>) -> i32 {
    let model = model_of(&item.provider).to_lowercase();
    let name = item
        .provider
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let id = id_of(&item.provider);
    if model == "auto" && FREE_GATEWAY.is_match(name) {
        if stats.get(id).is_some_and(|stat| stat.failures > 0) {
            3
        } else {
            -1
        }
    } else if model == "agnes-3.0-flash" {
        0
    } else if model == "agnes-2.5-flash" {
        1
    } else {
        2
    }
}

fn auto_key_ready(provider: &Value, has_key: &impl Fn(&Value) -> bool) -> bool {
    is_local_base(
        provider
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or(""),
    ) || has_key(provider)
        || provider
            .get("keyEnv")
            .and_then(Value::as_str)
            .filter(|key| !key.is_empty())
            .is_some_and(|key| std::env::var_os(key).is_some())
}

fn assert_provider_key(provider: &Value, has_key: &impl Fn(&Value) -> bool) -> Result<()> {
    let local = is_local_base(
        provider
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    let bypass = provider.get("builtin").and_then(Value::as_bool) != Some(true)
        && provider
            .get("keyEnv")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty);
    if local || bypass || has_key(provider) {
        return Ok(());
    }
    Err(format!(
        "{} 还没有 API Key：点它的「编辑」填一次即可（密钥加密保存在本机）。没有 Key 的话，先点「去官网申请」拿到自己的再回来填。",
        provider
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("模型供应商")
    ))
}

pub(crate) fn is_local_base(base: &str) -> bool {
    Url::parse(base)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .is_some_and(|host| host == "127.0.0.1" || host == "[::1]" || host == "::1")
}

fn enabled(provider: &Value) -> bool {
    provider.get("enabled").and_then(Value::as_bool) == Some(true)
}

fn has_capability(provider: &Value, capability: &str) -> bool {
    provider
        .get("capabilities")
        .and_then(Value::as_array)
        .filter(|values| !values.is_empty())
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .any(|value| value == capability)
        })
        .unwrap_or(capability == "chat")
}

fn auto_only(provider: &Value) -> bool {
    price(provider, "inputPrice") == Some(0.0)
        && price(provider, "outputPrice") == Some(0.0)
        && (provider.get("builtin").and_then(Value::as_bool) == Some(true)
            || model_of(provider).trim().eq_ignore_ascii_case("auto"))
}

fn capability_label(capability: &str) -> &str {
    match capability {
        "vision" => "图像理解",
        "image" => "图像生成",
        "asr" => "音频转写",
        _ => "对话",
    }
}

pub(crate) fn estimate_tokens(text: &str) -> f64 {
    (utf16_len(text) as f64 * 0.75).ceil() + 200.0
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn id_of(provider: &Value) -> &str {
    provider.get("id").and_then(Value::as_str).unwrap_or("")
}

fn model_of(provider: &Value) -> String {
    provider
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn price(provider: &Value, key: &str) -> Option<f64> {
    number(provider.get(key))
}

fn number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn clamp(value: f64, low: f64, high: f64) -> f64 {
    value.min(high).max(low)
}

fn round(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

fn object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_research_code_vision_and_images() {
        assert_eq!(
            classify_task("今天发生什么事了", 0, None, None).kind,
            "research"
        );
        assert_eq!(
            classify_task("帮我写一个贪吃蛇网页", 0, None, None).kind,
            "code"
        );
        assert_eq!(
            classify_task("这张图里写了什么", 1, None, None).kind,
            "vision"
        );
        assert!(classify_task("帮我画一张赛博朋克风格的海报", 0, None, None).needs_image);
        assert!(classify_task("DeepSeek 的官方 API 文档和价格页在哪", 0, None, None).needs_docs);
    }

    #[test]
    fn ranks_large_multimodal_provider_first_for_research() {
        let task = classify_task("今天发生什么事了", 0, None, None);
        let providers = vec![
            json!({"id": "small", "model": "glm-4-9b", "capabilities": ["chat"], "contextWindow": 131072}),
            json!({"id": "multimodal", "model": "agnes-3.0-flash", "capabilities": ["chat", "vision"], "contextWindow": 512000}),
        ];
        let stats = BTreeMap::from([(
            "small".into(),
            RouteStat {
                id: "small".into(),
                latency_ms: 400.0,
                samples: 9,
                failures: 0,
                last_at: 1,
            },
        )]);
        assert_eq!(
            rank_providers(&providers, &task, &stats)[0].provider["id"],
            json!("multimodal")
        );
    }

    #[test]
    fn model_context_preserves_numeric_fallback_and_parses_string_windows() {
        let fallback = with_model_context(&json!({"id": "unknown", "model": "unknown"}), 32_000.0);
        assert_eq!(fallback["contextWindow"].as_f64(), Some(32_000.0));

        let declared = with_model_context(
            &json!({
                "id": "declared",
                "model": "unknown",
                "contextWindow": "128K",
                "contextWindowSource": "metadata"
            }),
            65_536.0,
        );
        assert_eq!(declared["contextWindow"].as_f64(), Some(128_000.0));
    }

    #[test]
    #[ignore = "run by tests/node-router-interop.mjs against Node router baselines"]
    fn router_interop_with_node() {
        let directory = std::path::PathBuf::from(
            std::env::var_os("NEXCORE_ROUTER_INTEROP_DB").expect("router interop database"),
        );
        let baseline: Value = serde_json::from_slice(
            &std::fs::read(directory.join("router-baseline.json")).expect("router baseline"),
        )
        .expect("router baseline json");
        for case in baseline["cases"].as_array().expect("cases") {
            let task = classify_task(
                case["message"].as_str().unwrap_or(""),
                case["images"].as_u64().unwrap_or(0) as usize,
                case.get("tokens").and_then(Value::as_f64),
                case.get("baselineWindow").and_then(Value::as_f64),
            );
            let expected = &case["expected"];
            assert_eq!(task.kind, expected["kind"].as_str().unwrap());
            assert_eq!(
                task.execution_mode,
                expected["executionMode"].as_str().unwrap()
            );
            assert_eq!(
                task.difficulty as u64,
                expected["difficulty"].as_u64().unwrap()
            );
            assert_eq!(task.needs_tools, expected["needsTools"].as_bool().unwrap());
            assert_eq!(
                task.needs_fresh_info,
                expected["needsFreshInfo"].as_bool().unwrap()
            );
            assert_eq!(task.needs_image, expected["needsImage"].as_bool().unwrap());
            assert_eq!(
                task.needs_vision,
                expected["needsVision"].as_bool().unwrap()
            );
            assert_eq!(task.needs_docs, expected["needsDocs"].as_bool().unwrap());
            assert_eq!(task.tokens, expected["tokens"].as_f64().unwrap());
            assert_eq!(
                task.baseline_window,
                expected["baselineWindow"].as_f64().unwrap()
            );
            assert_eq!(task.reasons, string_array(&expected["reasons"]));
        }

        let providers = baseline["providers"].as_array().expect("providers").clone();
        let task = classify_task("今天发生什么事了", 0, None, None);
        let stats = baseline["stats"]
            .as_object()
            .expect("stats")
            .iter()
            .map(|(id, stat)| {
                (
                    id.clone(),
                    RouteStat {
                        id: id.clone(),
                        latency_ms: stat["latencyMs"].as_f64().unwrap_or(0.0),
                        samples: stat["samples"].as_u64().unwrap_or(0) as u32,
                        failures: stat["failures"].as_u64().unwrap_or(0) as u32,
                        last_at: stat["lastAt"].as_i64().unwrap_or(0),
                    },
                )
            })
            .collect::<BTreeMap<_, _>>();
        let ranked = rank_providers(&providers, &task, &stats);
        assert_eq!(
            ranked
                .iter()
                .map(|item| id_of(&item.provider))
                .collect::<Vec<_>>(),
            baseline["rankedIds"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
        );

        let runtime = Runtime::from_store_at(
            core_store_rs::Store::open(&directory).unwrap(),
            directory.join("workspace"),
            true,
            900_000,
        )
        .unwrap();
        let first = runtime
            .preflight(
                RoutingRequest {
                    message: "你好".into(),
                    images: 0,
                    history_tokens: 0.0,
                    requested_provider: Some(FREE_AUTO.into()),
                    agent_provider: String::new(),
                },
                |_| false,
            )
            .unwrap();
        assert_eq!(id_of(&first.provider), baseline["auto"]["picked"]);
        assert_eq!(
            first
                .auto
                .as_ref()
                .unwrap()
                .ranked
                .iter()
                .map(|item| id_of(&item.provider))
                .collect::<Vec<_>>(),
            string_array(&baseline["auto"]["considered"])
        );
        assert_eq!(
            first.auto.as_ref().unwrap().using_paid_fallback,
            baseline["auto"]["paidFallback"].as_bool().unwrap()
        );

        let mut gateway_stat = Map::new();
        gateway_stat.insert("id".into(), json!("gateway"));
        gateway_stat.insert("latencyMs".into(), json!(1400));
        gateway_stat.insert("samples".into(), json!(0));
        gateway_stat.insert("failures".into(), json!(1));
        gateway_stat.insert("lastAt".into(), json!(1));
        runtime.store().put("router_stats", gateway_stat).unwrap();
        let after_failure = runtime
            .preflight(
                RoutingRequest {
                    message: "你好".into(),
                    images: 0,
                    history_tokens: 0.0,
                    requested_provider: Some(FREE_AUTO.into()),
                    agent_provider: String::new(),
                },
                |_| false,
            )
            .unwrap();
        assert_eq!(
            id_of(&after_failure.provider),
            baseline["afterFailure"]["picked"]
        );
        assert_eq!(
            after_failure
                .auto
                .as_ref()
                .unwrap()
                .ranked
                .iter()
                .map(|item| id_of(&item.provider))
                .collect::<Vec<_>>(),
            string_array(&baseline["afterFailure"]["considered"])
        );
        runtime
            .store()
            .remove("router_stats", "stats-test")
            .unwrap();
        runtime
            .note_route_result_at("stats-test", 1234.0, true, 1)
            .unwrap();
        runtime
            .note_route_result_at("stats-test", 800.0, true, 2)
            .unwrap();
        runtime
            .note_route_result_at("stats-test", 1.0, false, 3)
            .unwrap();
        let stat = runtime
            .store()
            .require("router_stats", "stats-test")
            .unwrap();
        assert_eq!(stat["latencyMs"], baseline["routeStat"]["latencyMs"]);
        assert_eq!(stat["samples"], baseline["routeStat"]["samples"]);
        assert_eq!(stat["failures"], baseline["routeStat"]["failures"]);
    }

    fn string_array(value: &Value) -> Vec<String> {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    }
}
