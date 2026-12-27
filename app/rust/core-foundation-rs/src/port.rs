//! Pure foundation functions from `packages/core/`.

#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::sync::LazyLock;

use chrono::Utc;
use regex::Regex;
use serde_json::{Map, Number, Value, json};
use url::Url;

use crate::utf16;

const IMAGE_TOKENS: f64 = 1600.0;
static WHITESPACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("whitespace"));
static WINDOW_VALUE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^([0-9]+(?:\.[0-9]+)?)\s*([km])?$").expect("window value"));
static CONTEXT_KEYS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(context_window|context_length|contextwindow|contextlength|max_context_length|maxcontextlength|max_input_tokens|maxinputtokens|max_model_len|maxmodellen)$")
        .expect("context keys")
});
static FRESH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(最新|实时|新闻|刚刚|刚才|发生了什么|出了什么事|有什么新闻|最近发布|新版本|更新日志|目前(的)?(价格|版本|政策|排名|比分|赛程|天气)|截至)")
        .expect("fresh")
});
static TODAY_EVENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(今天|今日)[^。\n]{0,16}(发生|新闻|大事|消息|怎么样|怎么|天气|汇率|股价|比分|赛程|发布|行情)")
        .expect("today")
});
static LOOKUP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(查一下|查查|搜一下|搜索|搜搜|帮我查|帮我搜|联网|网上|有没有|官网|文档|资料)")
        .expect("lookup")
});
static FRESH_OBJECT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(价格|多少钱|版本|发布|政策|天气|汇率|股价|赛程|比分|排名|模型|API|接口|更新)")
        .expect("fresh object")
});
static CODE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(代码|函数|文件|项目|仓库|报错|bug|修复|实现|重构|接口|测试|脚本|页面|网页|网站|组件|游戏|数据库|sql|api|部署|编译|安装包|依赖|npm|python|javascript|typescript|html|css|java|rust)")
        .expect("code")
});
static CODE_ACTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(写|改|修|做|建|生成|检查|审查|运行|跑|调试|优化|重构|实现)").expect("code action")
});
static IMAGE_ACTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(生成|画|绘制|做|设计|出)[^。\n]{0,12}(图|图片|海报|封面|logo|图标|插画|头像|壁纸|插画)")
        .expect("image action")
});
static IMAGE_DIRECT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(文生图|图生图|生图|出图|画一张|画个|画一幅)").expect("image direct")
});
static REASONING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(分析|推理|论证|证明|方案|架构|设计|权衡|比较|对比|为什么|规划|拆解|评估|优化|取舍)",
    )
    .expect("reasoning")
});
static DOCS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(api\s*文档|接口文档|官方文档|文档链接|模型列表|价目|价格页|申请\s*key|接入文档|api.?docs|pricing|models)")
        .expect("docs")
});
static HARD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(架构|重构|从零|完整|整个|系统|多步|并行|部署|迁移|性能|安全|并发|协议|论文|报告)")
        .expect("hard")
});
static MODEL_TIER_3: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(agnes-3|deepseek|qwen3|qwen2\.5|gpt-5|gpt-4|claude|gemini-3|gpt-oss)")
        .expect("tier3")
});
static MODEL_TIER_2: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(glm-4\.7|glm-4\.6|mistral|llama-3\.3|glm-4-9b|glm-z1)").expect("tier2")
});
static TERM: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[a-z0-9_]+|[\p{Script=Han}]+").expect("terms"));
static HAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Script=Han}").expect("han"));
static REDACT_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"sk-[A-Za-z0-9_-]{16,}",
        r"AKIA[0-9A-Z]{16}",
        r"gh[pousr]_[A-Za-z0-9]{20,}",
        r"xox[baprs]-[A-Za-z0-9-]{10,}",
        r"(?s)-----BEGIN (?:RSA |OPENSSH |EC |PGP )?PRIVATE KEY-----.*?-----END (?:RSA |OPENSSH |EC |PGP )?PRIVATE KEY-----",
        r"(?i)\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*",
        r"(?i)([?&](?:api[_-]?key|access[_-]?token|token|key)=)[^&#\s]+",
        r#"(?i)\b((?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*)["']?[^"'\s,;]{8,}"#,
    ]
    .into_iter()
    .map(|pattern| Regex::new(pattern).expect("redaction pattern"))
    .collect()
});

fn object(value: &Value) -> &Map<String, Value> {
    static EMPTY: LazyLock<Map<String, Value>> = LazyLock::new(Map::new);
    value.as_object().unwrap_or(&EMPTY)
}

fn js_string(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).unwrap_or("").to_string()
}

fn js_display(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(value)) => value.clone(),
        Some(Value::Number(value)) => value.to_string(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(Value::Null) | None => String::new(),
        Some(value) => serde_json::to_string(value).unwrap_or_default(),
    }
}

fn js_number(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(value)) => value.as_f64().unwrap_or(f64::NAN),
        Some(Value::Bool(value)) => {
            if *value {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::String(value)) => value.trim().parse().unwrap_or(f64::NAN),
        Some(Value::Null) => 0.0,
        _ => f64::NAN,
    }
}

fn numeric(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn num(value: f64) -> Value {
    if value.is_finite()
        && value.fract() == 0.0
        && value >= i64::MIN as f64
        && value <= i64::MAX as f64
    {
        Value::Number(Number::from(value as i64))
    } else {
        Value::Number(Number::from_f64(value).unwrap_or_else(|| Number::from(0)))
    }
}

fn js_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn model_key(model: &str) -> String {
    model.trim().to_lowercase()
}

fn valid_window(value: &Value) -> f64 {
    let parsed = if let Some(value) = value.as_str() {
        WINDOW_VALUE
            .captures(value.trim())
            .and_then(|captures| {
                let base = captures.get(1)?.as_str().parse::<f64>().ok()?;
                let scale = match captures.get(2).map(|value| value.as_str().to_lowercase()) {
                    Some(unit) if unit == "m" => 1_000_000.0,
                    Some(unit) if unit == "k" => 1_000.0,
                    _ => 1.0,
                };
                Some(base * scale)
            })
            .unwrap_or(f64::NAN)
    } else {
        js_number(Some(value))
    };
    if parsed.is_finite() && (2_000.0..=20_000_000.0).contains(&parsed) {
        parsed.round()
    } else {
        0.0
    }
}

fn context_hint(window: f64, source: &str, label: &str, url: &str, as_of: &str) -> Value {
    json!({
        "contextWindow": num(window),
        "source": source,
        "sourceLabel": label,
        "sourceUrl": url,
        "asOf": as_of
    })
}

fn snapshot(model: &str) -> Option<Value> {
    let values: [(&str, f64, &str, &str, &str); 11] = [
        (
            "deepseek-chat",
            1_048_576.0,
            "DeepSeek 官方模型目录（兼容旧名）",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        (
            "deepseek-reasoner",
            1_048_576.0,
            "DeepSeek 官方模型目录（兼容旧名）",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        (
            "deepseek-flash",
            1_048_576.0,
            "DeepSeek 官方模型目录",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        (
            "deepseek-v4-flash",
            1_048_576.0,
            "DeepSeek 官方模型目录（旧名）",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        (
            "deepseek-v4-flash-vision-exp",
            1_048_576.0,
            "DeepSeek 官方模型目录（旧名）",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        (
            "deepseek-v4-pro",
            1_048_576.0,
            "DeepSeek 官方模型目录",
            "https://api-docs.deepseek.com/api/list-models.md",
            "2026-11-12",
        ),
        (
            "agnes-3.0-flash",
            512_000.0,
            "Agnes 官方模型文档",
            "https://www.agnes-ai.cn/doc/quick-start",
            "2026-10-17",
        ),
        (
            "agnes-2.5-flash",
            16_000.0,
            "Agnes 官方模型文档",
            "https://www.agnes-ai.cn/doc/quick-start",
            "2026-10-17",
        ),
        (
            "agnes-2.5-pro",
            1_000_000.0,
            "Agnes 官方模型文档",
            "https://www.agnes-ai.cn/doc/quick-start",
            "2026-10-17",
        ),
        (
            "thudm/glm-4-9b-0414",
            131_072.0,
            "硅基流动模型目录",
            "https://siliconflow.cn/pricing",
            "2026-10-17",
        ),
        (
            "thudm/glm-z1-9b-0414",
            131_072.0,
            "硅基流动模型目录",
            "https://siliconflow.cn/pricing",
            "2026-10-17",
        ),
    ];
    values
        .into_iter()
        .find(|(name, ..)| *name == model_key(model))
        .map(|(_, window, label, url, as_of)| context_hint(window, "official", label, url, as_of))
}

fn message_token_count(message: &Value) -> f64 {
    let Some(content) = object(message).get("content").and_then(Value::as_array) else {
        return estimate_tokens_value(&serde_json::to_string(message).unwrap_or_default());
    };
    let body = content
        .iter()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
        .map(|part| part.get("text").and_then(Value::as_str).unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n");
    let images = content
        .iter()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("image_url"))
        .count() as f64;
    let mut summary = Map::new();
    summary.insert(
        "role".into(),
        Value::String(js_string(object(message).get("role"))),
    );
    if let Some(calls) = object(message).get("tool_calls") {
        summary.insert("tool_calls".into(), calls.clone());
    }
    estimate_tokens_value(&serde_json::to_string(&Value::Object(summary)).unwrap_or_default())
        + estimate_tokens_value(&body)
        + images * IMAGE_TOKENS
}

fn estimate_tokens_value(value: &str) -> f64 {
    (value.len() as f64 / 2.0).ceil()
}

fn model_tier(model: &str) -> f64 {
    let model = model.to_lowercase();
    if MODEL_TIER_3.is_match(&model) {
        3.0
    } else if MODEL_TIER_2.is_match(&model) {
        2.0
    } else {
        1.0
    }
}

fn clamp(value: f64, low: f64, high: f64) -> f64 {
    high.min(low.max(value))
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

fn node_label(nodes: &[Value]) -> String {
    nodes
        .iter()
        .map(|node| js_display(node.get("label")))
        .collect::<Vec<_>>()
        .join(" → ")
}

/// Port of `snapshotModelContext`.
pub fn snapshot_model_context(model: String) -> Result<Option<Value>, String> {
    Ok(snapshot(&model))
}

/// Port of `parseModelContext`.
pub fn parse_model_context(payload: Value, model: String) -> Result<Option<Value>, String> {
    let rows = payload
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| payload.get("models").and_then(Value::as_array))
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let wanted = model_key(&model);
    let Some(row) = rows.iter().find(|item| {
        let id = item
            .get("id")
            .or_else(|| item.get("model"))
            .and_then(Value::as_str)
            .unwrap_or("");
        model_key(id) == wanted
    }) else {
        return Ok(None);
    };
    let mut queue = VecDeque::from([(row, 0usize)]);
    while let Some((current, depth)) = queue.pop_front() {
        if depth > 3 {
            continue;
        }
        if let Some(map) = current.as_object() {
            for (key, value) in map {
                let leaf = key.rsplit('.').next().unwrap_or(key);
                if CONTEXT_KEYS.is_match(leaf) {
                    let window = valid_window(value);
                    if window > 0.0 {
                        let today = Utc::now().format("%Y-%m-%d").to_string();
                        return Ok(Some(context_hint(
                            window,
                            "metadata",
                            "供应商 /models 元数据",
                            "",
                            &today,
                        )));
                    }
                }
                if value.is_object() {
                    queue.push_back((value, depth + 1));
                }
            }
        }
    }
    Ok(None)
}

/// Port of `resolveModelContext`.
pub fn resolve_model_context(provider: Value, fallback: f64) -> Result<Value, String> {
    let source = provider
        .get("contextWindowSource")
        .and_then(Value::as_str)
        .unwrap_or("");
    if source == "user" || source == "official" || source == "metadata" {
        let window = provider
            .get("contextWindow")
            .map(valid_window)
            .unwrap_or(0.0);
        if window > 0.0 {
            return Ok(context_hint(
                window,
                source,
                if source == "user" {
                    "手动覆盖"
                } else if source == "official" {
                    provider
                        .get("contextWindowSourceLabel")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .unwrap_or("供应商元数据")
                } else {
                    provider
                        .get("contextWindowSourceLabel")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                        .unwrap_or("供应商元数据")
                },
                provider
                    .get("contextWindowSourceUrl")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
                provider
                    .get("contextWindowAsOf")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            ));
        }
    }
    if let Some(found) = snapshot(provider.get("model").and_then(Value::as_str).unwrap_or("")) {
        return Ok(found);
    }
    let declared = provider
        .get("contextWindow")
        .map(valid_window)
        .unwrap_or(0.0);
    if declared > 0.0 {
        return Ok(context_hint(
            declared,
            "metadata",
            "已保存的模型窗口",
            provider
                .get("contextWindowSourceUrl")
                .and_then(Value::as_str)
                .unwrap_or(""),
            provider
                .get("contextWindowAsOf")
                .and_then(Value::as_str)
                .unwrap_or(""),
        ));
    }
    let fallback = valid_window(&num(fallback));
    Ok(context_hint(
        if fallback == 0.0 { 65_536.0 } else { fallback },
        "fallback",
        "全局兜底",
        "",
        "",
    ))
}

/// Port of `withModelContext`.
pub fn with_model_context(provider: Value, fallback: f64) -> Result<Value, String> {
    let resolved = resolve_model_context(provider.clone(), fallback)?;
    let mut output = object(&provider).clone();
    output.insert("contextWindow".into(), resolved["contextWindow"].clone());
    output.insert("contextWindowSource".into(), resolved["source"].clone());
    output.insert(
        "contextWindowSourceLabel".into(),
        resolved["sourceLabel"].clone(),
    );
    output.insert(
        "contextWindowSourceUrl".into(),
        resolved["sourceUrl"].clone(),
    );
    output.insert("contextWindowAsOf".into(), resolved["asOf"].clone());
    Ok(Value::Object(output))
}

/// Port of `isLocalBase`.
pub fn is_local_base(base_url: String) -> Result<bool, String> {
    Ok(Url::parse(&base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .is_some_and(|host| host == "127.0.0.1" || host == "[::1]" || host == "::1"))
}

/// Port of `endpoint`.
pub fn endpoint(provider: Value, network: bool) -> Result<Value, String> {
    let base = provider
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut url = Url::parse(base).map_err(|_| "模型地址必须是完整的 HTTP(S) URL".to_string())?;
    let local = is_local_base(base.to_string())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("地址不可包含凭据、查询参数或片段".into());
    }
    if !(url.scheme() == "https" || (local && url.scheme() == "http")) {
        return Err("远程端点必须使用 HTTPS；本地请使用 127.0.0.1".into());
    }
    if !network && !local {
        return Err("隐私模式禁止外部网络。请在设置中明确开启联网后重试".into());
    }
    url.set_fragment(None);
    // URL objects expose no enumerable own properties to the shadow comparator.
    Ok(json!({}))
}

/// Port of `estimateTokens`.
pub fn estimate_tokens(value: String) -> Result<Value, String> {
    Ok(num(estimate_tokens_value(&value)))
}

/// Port of `messageTokens`.
pub fn message_tokens(message: Value) -> Result<f64, String> {
    Ok(message_token_count(&message))
}

/// Port of `estimateMessagesTokens`.
pub fn estimate_messages_tokens(messages: Vec<Value>) -> Result<Value, String> {
    Ok(num(messages.iter().map(message_token_count).sum::<f64>()))
}

/// Port of `redactText`.
pub fn redact_text(value: String) -> Result<String, String> {
    let mut next = value;
    for (index, pattern) in REDACT_PATTERNS.iter().enumerate() {
        next = if index == 6 || index == 7 {
            pattern
                .replace_all(&next, |captures: &regex::Captures<'_>| {
                    format!(
                        "{}<redacted>",
                        captures.get(1).map(|value| value.as_str()).unwrap_or("")
                    )
                })
                .to_string()
        } else {
            pattern
                .replace_all(&next, |captures: &regex::Captures<'_>| {
                    let byte_offset = captures.get(0).map(|value| value.start()).unwrap_or(0);
                    let offset = utf16::utf16_offset(&next, byte_offset);
                    if offset == 0 {
                        "<redacted>".to_string()
                    } else {
                        format!("{offset}<redacted>")
                    }
                })
                .to_string()
        };
    }
    Ok(next)
}

/// Port of `classifyTask`.
pub fn classify_task(input: String, options: Option<Value>) -> Result<Value, String> {
    let options = options.unwrap_or_else(|| json!({}));
    let raw = input.replace('\0', "");
    let normalized = WHITESPACE.replace_all(&raw, " ").trim().to_string();
    let images = js_number(options.get("images")).max(0.0);
    let needs_vision = images > 0.0;
    let needs_image = IMAGE_ACTION.is_match(&normalized) || IMAGE_DIRECT.is_match(&normalized);
    let needs_fresh = FRESH.is_match(&normalized)
        || TODAY_EVENT.is_match(&normalized)
        || (LOOKUP.is_match(&normalized) && FRESH_OBJECT.is_match(&normalized));
    let needs_docs = DOCS.is_match(&normalized);
    let code = CODE.is_match(&normalized)
        && (CODE_ACTION.is_match(&normalized) || js_len(&normalized) > 40);
    let reasoning = REASONING.is_match(&normalized);
    let mut reasons = Vec::<String>::new();
    let (kind, mut difficulty): (&str, f64) = if needs_vision {
        reasons.push("带图：需要会看图的模型".into());
        ("vision", 1.0)
    } else if needs_image {
        reasons.push("要出图：由图像模型执行，主模型负责组织提示词".into());
        ("chat", 1.0)
    } else if needs_fresh {
        reasons.push("问的是最新/实时信息：必须先联网搜".into());
        ("research", 1.0)
    } else if code {
        reasons.push("代码/文件任务：需要工具与工作区".into());
        ("code", 1.0)
    } else if reasoning {
        reasons.push("需要分析/权衡：优先上下文与推理能力".into());
        ("reasoning", 1.0)
    } else {
        reasons.push("普通对话：优先响应速度".into());
        ("chat", 1.0)
    };
    let length = js_len(&normalized);
    if length >= 160 {
        difficulty = 2.0;
    }
    if length >= 600 {
        difficulty = 3.0;
    }
    if matches!(kind, "research" | "code" | "vision") {
        difficulty = difficulty.max(2.0);
    }
    if difficulty >= 2.0 && HARD.is_match(&normalized) && length >= 120 {
        difficulty = 3.0;
    }
    if difficulty == 2.0 && (needs_fresh || code) && length >= 400 {
        difficulty = 3.0;
    }
    reasons.push(format!("难度 {difficulty:.0}/3"));
    if needs_docs {
        reasons.push("查官方 API 文档/价目：先用内置链接目录".into());
    }
    let execution = if !needs_vision
        && !needs_image
        && !needs_fresh
        && !needs_docs
        && !HARD.is_match(&normalized)
        && length < 180
    {
        "direct"
    } else {
        "planned"
    };
    reasons.push(
        if execution == "direct" {
            "简单任务：直接执行，不额外规划"
        } else {
            "复杂任务：允许一次轻量计划与验证"
        }
        .into(),
    );
    let estimated = (length as f64 * 0.75).ceil() + 200.0;
    let tokens = js_number(options.get("tokens"));
    let baseline = js_number(options.get("baselineWindow"));
    Ok(json!({
        "kind": kind,
        "executionMode": execution,
        "difficulty": num(difficulty),
        "needsTools": matches!(kind, "research" | "code" | "vision") || needs_image || needs_docs,
        "needsFreshInfo": needs_fresh,
        "needsImage": needs_image,
        "needsVision": needs_vision,
        "needsDocs": needs_docs,
        "tokens": num(1.0_f64.max(if !tokens.is_finite() || tokens == 0.0 { estimated + images * IMAGE_TOKENS } else { tokens })),
        "baselineWindow": num(2000.0_f64.max(if !baseline.is_finite() || baseline == 0.0 { 65_536.0 } else { baseline })),
        "reasons": reasons
    }))
}

/// Port of `windowOf`.
pub fn window_of(provider: Value, baseline: f64) -> Result<f64, String> {
    Ok(numeric(resolve_model_context(provider, baseline)?.get("contextWindow")).unwrap_or(0.0))
}

/// Port of `scoreProvider`.
pub fn score_provider(provider: Value, task: Value, stat: Option<Value>) -> Result<Value, String> {
    let notes = Vec::<String>::new();
    let baseline = numeric(task.get("baselineWindow")).unwrap_or(65_536.0);
    let window = window_of(provider.clone(), baseline)?;
    let tokens = numeric(task.get("tokens")).unwrap_or(0.0);
    let needs_vision = task
        .get("needsVision")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let need = tokens + if needs_vision { 14_000.0 } else { 4_000.0 };
    let window_ratio = window / need.max(1.0);
    let model = provider.get("model").and_then(Value::as_str).unwrap_or("");
    let tier = model_tier(model);
    let strength = clamp(
        ((window.max(8_000.0) / 8_000.0).log2() / 7.0) + (tier - 1.0) * 0.12,
        0.0,
        1.5,
    );
    let samples = stat
        .as_ref()
        .and_then(|value| numeric(value.get("samples")))
        .unwrap_or(0.0);
    let latency = if samples > 0.0 {
        stat.as_ref()
            .and_then(|value| numeric(value.get("latencyMs")))
            .unwrap_or(0.0)
    } else {
        1400.0
    };
    let speed = clamp(1.35 - latency / 6000.0, 0.2, 1.2);
    let tool = tier / 3.0;
    let capabilities = provider.get("capabilities").and_then(Value::as_array);
    let vision = if capabilities
        .map(|values| values.iter().any(|value| value.as_str() == Some("vision")))
        .unwrap_or(false)
    {
        0.12
    } else {
        0.0
    };
    let failures = stat
        .as_ref()
        .and_then(|value| numeric(value.get("failures")))
        .unwrap_or(0.0);
    let failure_penalty = 0.45_f64.min(failures * 0.15);
    let difficulty = numeric(task.get("difficulty")).unwrap_or(1.0);
    let kind = task.get("kind").and_then(Value::as_str).unwrap_or("chat");
    let (mut speed_w, mut strength_w, mut tool_w) = (0.55, 0.25, 0.2);
    if difficulty == 2.0 {
        (speed_w, strength_w, tool_w) = (0.3, 0.45, 0.25);
    } else if difficulty == 3.0 {
        (speed_w, strength_w, tool_w) = (0.15, 0.6, 0.25);
    }
    if kind == "research" {
        (speed_w, strength_w, tool_w) = (0.2, 0.45, 0.35);
    } else if kind == "code" {
        (speed_w, strength_w, tool_w) = (0.2, 0.5, 0.3);
    } else if kind == "vision" {
        (speed_w, strength_w, tool_w) = (0.25, 0.5, 0.25);
    }
    let score = 100.0 * (speed_w * speed + strength_w * strength + tool_w * tool + vision)
        - failure_penalty * 100.0;
    let mut output_notes = notes;
    output_notes.push(format!("{:.0}K 上下文", (window / 1000.0).round()));
    output_notes.push(format!("模型档位 {tier:.0}/3"));
    if window_ratio < 1.0 {
        output_notes.push("窗口偏紧".into());
    }
    if samples > 0.0 {
        output_notes.push(format!("实测 {:.1}s（{samples:.0} 次）", latency / 1000.0));
    } else {
        output_notes.push("还没有本机耗时样本".into());
    }
    if capabilities
        .map(|values| values.iter().any(|value| value.as_str() == Some("vision")))
        .unwrap_or(false)
    {
        output_notes.push("会看图".into());
    }
    Ok(json!({"score": num(round3(score)), "notes": output_notes}))
}

/// Port of `rankProviders`.
pub fn rank_providers(
    providers: Vec<Value>,
    task: Value,
    stats: Option<Value>,
) -> Result<Vec<Value>, String> {
    let pool = providers
        .into_iter()
        .filter(|provider| {
            provider
                .get("capabilities")
                .and_then(Value::as_array)
                .map(|items| items.iter().any(|item| item.as_str() == Some("chat")))
                .unwrap_or(true)
        })
        .collect::<Vec<_>>();
    let needs_vision = task
        .get("needsVision")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let baseline = numeric(task.get("baselineWindow")).unwrap_or(65_536.0);
    let token_need =
        numeric(task.get("tokens")).unwrap_or(0.0) + if needs_vision { 12_000.0 } else { 2_000.0 };
    let fits = pool
        .iter()
        .filter(|provider| window_of((*provider).clone(), baseline).unwrap_or(0.0) >= token_need)
        .cloned()
        .collect::<Vec<_>>();
    let mut usable = if fits.is_empty() {
        let mut sorted = pool;
        sorted.sort_by(|left, right| {
            window_of(right.clone(), baseline)
                .unwrap_or(0.0)
                .partial_cmp(&window_of(left.clone(), baseline).unwrap_or(0.0))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        sorted
    } else {
        fits
    };
    let mut ranked = Vec::with_capacity(usable.len());
    let stats_map = stats.as_ref().map(object);
    for provider in usable.drain(..) {
        let id = provider.get("id").and_then(Value::as_str).unwrap_or("");
        let stat = stats_map.and_then(|map| map.get(id)).cloned();
        let score = score_provider(provider.clone(), task.clone(), stat)?;
        ranked.push(json!({
            "provider": provider,
            "score": score["score"].clone(),
            "notes": score["notes"].clone()
        }));
    }
    ranked.sort_by(|left, right| {
        numeric(right.get("score"))
            .unwrap_or(0.0)
            .partial_cmp(&numeric(left.get("score")).unwrap_or(0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                js_display(left.get("provider").and_then(|value| value.get("id"))).cmp(&js_display(
                    right.get("provider").and_then(|value| value.get("id")),
                ))
            })
    });
    Ok(ranked)
}

/// Port of `describeTask`.
pub fn describe_task(task: Value) -> Result<String, String> {
    let labels = [
        ("chat", "普通对话"),
        ("research", "最新信息/联网"),
        ("code", "代码与文件"),
        ("reasoning", "分析推理"),
        ("vision", "看图"),
    ];
    let kind = task.get("kind").and_then(Value::as_str).unwrap_or("chat");
    let label = labels
        .iter()
        .find(|(name, _)| *name == kind)
        .map(|(_, label)| *label)
        .unwrap_or("普通对话");
    Ok(format!(
        "{label} · {} · 难度 {:.0}/3{}{}",
        if task.get("executionMode").and_then(Value::as_str) == Some("direct") {
            "快速路径"
        } else {
            "计划路径"
        },
        numeric(task.get("difficulty")).unwrap_or(1.0),
        if task.get("needsTools").and_then(Value::as_bool) == Some(true) {
            " · 需要工具"
        } else {
            ""
        },
        if task.get("needsImage").and_then(Value::as_bool) == Some(true) {
            " · 要出图"
        } else {
            ""
        }
    ))
}

/// Port of `terms`.
pub fn terms(value: String) -> Result<Vec<String>, String> {
    let lowered = value.to_lowercase();
    let parts = TERM
        .find_iter(&lowered)
        .map(|found| found.as_str())
        .collect::<Vec<_>>();
    let mut output = Vec::new();
    for part in parts {
        let units = utf16::units(part);
        if HAN.is_match(part) && units.len() > 1 {
            for index in 0..units.len() - 1 {
                output.push(utf16::slice(&units, index, index + 2));
            }
        } else {
            output.push(part.to_string());
        }
    }
    Ok(output)
}

/// Port of `isAutoRouteEndpoint`.
pub fn is_auto_route_endpoint(provider: Value) -> Result<Value, String> {
    let input = js_number(provider.get("inputPrice"));
    let output = js_number(provider.get("outputPrice"));
    let builtin = provider.get("builtin").and_then(Value::as_bool) == Some(true);
    let model = provider
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_lowercase();
    Ok(Value::Bool(
        input == 0.0 && output == 0.0 && (builtin || model == "auto"),
    ))
}

/// Port of `text`.
pub fn text(value: Value, name: String, max: Option<f64>) -> Result<String, String> {
    let max = max.unwrap_or(10_000.0);
    let Some(value) = value.as_str() else {
        return Err(format!("{name}须为 1–{max:.0} 个字符"));
    };
    if value.trim().is_empty() || js_len(value) > max as usize {
        return Err(format!("{name}须为 1–{max:.0} 个字符"));
    }
    Ok(value.trim().to_string())
}

/// Port of `plainText`.
pub fn plain_text(content: Value) -> Result<String, String> {
    if let Some(value) = content.as_str() {
        return Ok(value.to_string());
    }
    if let Some(parts) = content.as_array() {
        return Ok(parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .map(|part| part.get("text").and_then(Value::as_str).unwrap_or(""))
            .collect::<Vec<_>>()
            .join("\n"));
    }
    Ok(String::new())
}

/// Port of `number`.
pub fn number(value: Value, name: String, min: f64, max: f64) -> Result<f64, String> {
    let Some(value) = value.as_f64().filter(|value| value.is_finite()) else {
        return Err(format!("{name} 须在 {min}–{max} 之间"));
    };
    if value < min || value > max {
        return Err(format!("{name} 须在 {min}–{max} 之间"));
    }
    Ok(value)
}

/// Port of `diffWorkflow`.
pub fn diff_workflow(from: Value, to: Value) -> Result<Vec<Value>, String> {
    let mut changes = Vec::new();
    let from_name = js_display(from.get("name"));
    let to_name = js_display(to.get("name"));
    if from_name != to_name {
        changes.push(json!({
            "kind": "renamed",
            "label": to_name,
            "detail": format!("工作流名称：{from_name} → {to_name}")
        }));
    }
    let from_nodes = from
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let to_nodes = to
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let before = from_nodes
        .iter()
        .filter_map(|node| {
            node.get("id")
                .map(|id| (js_display(Some(id)), node.clone()))
        })
        .collect::<HashMap<_, _>>();
    let after = to_nodes
        .iter()
        .filter_map(|node| {
            node.get("id")
                .map(|id| (js_display(Some(id)), node.clone()))
        })
        .collect::<HashMap<_, _>>();
    let fields = [
        ("type", "类型"),
        ("label", "名称"),
        ("prompt", "节点指令"),
        ("agentId", "绑定智能体"),
    ];
    for node in &to_nodes {
        let id = js_display(node.get("id"));
        let label = js_display(node.get("label"));
        let Some(old) = before.get(&id) else {
            changes.push(json!({
                "kind": "added",
                "label": label,
                "detail": format!("新增 {} 节点「{}」", js_display(node.get("type")), label)
            }));
            continue;
        };
        for (field, field_name) in fields {
            let left = js_display(old.get(field));
            let right = js_display(node.get(field));
            if left != right {
                changes.push(json!({
                    "kind": "changed",
                    "label": label,
                    "detail": format!(
                        "「{}」的{}：{} → {}",
                        label,
                        field_name,
                        if left.is_empty() { "（空）" } else { &left },
                        if right.is_empty() { "（空）" } else { &right }
                    )
                }));
            }
        }
    }
    for node in &from_nodes {
        let id = js_display(node.get("id"));
        if !after.contains_key(&id) {
            let label = js_display(node.get("label"));
            changes.push(json!({
                "kind": "removed",
                "label": label,
                "detail": format!("删除 {} 节点「{}」", js_display(node.get("type")), label)
            }));
        }
    }
    let kept_from = from_nodes
        .iter()
        .filter(|node| {
            let id = js_display(node.get("id"));
            before.contains_key(&id) && after.contains_key(&id)
        })
        .cloned()
        .collect::<Vec<_>>();
    let kept_to = to_nodes
        .iter()
        .filter(|node| {
            let id = js_display(node.get("id"));
            before.contains_key(&id) && after.contains_key(&id)
        })
        .cloned()
        .collect::<Vec<_>>();
    let left = node_label(&kept_from);
    let right = node_label(&kept_to);
    if left != right {
        changes.push(json!({
            "kind": "reordered",
            "label": "节点顺序",
            "detail": format!("节点顺序：{left} 变为 {right}")
        }));
    }
    Ok(changes)
}
