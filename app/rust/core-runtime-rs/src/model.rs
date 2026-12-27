use std::time::Duration;

use core_store_rs::{Result, Store};
use futures_util::StreamExt;
use reqwest::redirect::Policy;
use serde_json::{Map, Value, json};
use url::Url;

use crate::Runtime;
use crate::router::is_local_base;
use crate::router::{window_of, with_model_context};
use crate::stream::{Completion, SseCompletionParser, StreamDelta};

pub struct CompletionResponse {
    pub completion: Completion,
    pub deltas: Vec<StreamDelta>,
}

pub async fn complete(
    provider: &Value,
    messages: &[Value],
    tools: &[Value],
    output_tokens: f64,
    network: bool,
    api_key: Option<&str>,
) -> Result<CompletionResponse> {
    let url = endpoint(provider, network)?;
    let key = api_key
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| {
            provider
                .get("keyEnv")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .and_then(|name| std::env::var(name).ok())
        });
    assert_provider_key(provider, key.as_deref())?;
    let mut body = Map::new();
    body.insert(
        "model".into(),
        provider.get("model").cloned().unwrap_or(Value::Null),
    );
    body.insert("messages".into(), Value::Array(messages.to_vec()));
    body.insert("stream".into(), Value::Bool(true));
    body.insert("stream_options".into(), json!({"include_usage": true}));
    body.insert("max_tokens".into(), numeric(output_tokens));
    if !tools.is_empty() {
        body.insert("tools".into(), Value::Array(tools.to_vec()));
    }
    let started = now_ms();
    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|error| error.to_string())?;
    let mut request = client
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .json(&Value::Object(body));
    if let Some(key) = key.as_deref() {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    if !status.is_success() {
        let reason = upstream_reason(response.text().await.unwrap_or_default());
        let code = status.as_u16();
        if code == 400 && has_inline_image(messages) {
            return Err(format!(
                "模型请求失败：HTTP 400。本轮附的是本地图片（以 base64 内嵌），有些端点只接受公网可访问的图片链接。请改用 https 图片地址，或换一个支持图像理解的模型{reason}"
            ));
        }
        return Err(format!(
            "模型请求失败：HTTP {code}{}{}",
            if reason.is_empty() {
                "。请检查模型名、API Key 和服务额度".into()
            } else {
                reason
            },
            balance_hint(code, "")
        ));
    }
    let mut stream = response.bytes_stream();
    let mut parser = SseCompletionParser::new();
    let mut deltas = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| error.to_string())?;
        deltas.extend(parser.feed(&chunk, now_ms(), started)?);
    }
    let mut completion = parser.finish()?;
    if completion.estimated {
        completion.input_tokens = estimate_messages_tokens(messages);
        let content = completion
            .message
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("");
        let calls = completion
            .message
            .get("tool_calls")
            .cloned()
            .unwrap_or_else(|| json!([]));
        completion.output_tokens = estimate_tokens(&format!(
            "{content}{}",
            serde_json::to_string(&calls).map_err(|error| error.to_string())?
        ));
    }
    Ok(CompletionResponse { completion, deltas })
}

impl Runtime {
    pub async fn model_once<F>(
        &self,
        run: &mut Value,
        messages: &[Value],
        tools: &[Value],
        count_step: bool,
        api_key: F,
    ) -> Result<Completion>
    where
        F: Fn(&Value) -> Option<String>,
    {
        let live = self.store().settings()?;
        let network = live.get("network").and_then(Value::as_bool) == Some(true);
        let baseline_window = number(live.get("contextWindow")).unwrap_or(65_536.0);
        let settings = run
            .get("settings")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let selected = run
            .get("provider")
            .and_then(|provider| provider.get("id"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .or_else(|| {
                run.get("providerId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .ok_or_else(|| "运行记录缺少模型供应商".to_string())?;
        let mut chain = vec![selected];
        if let Some(fallback) = settings.get("fallback").and_then(Value::as_array) {
            chain.extend(
                fallback
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string),
            );
        }
        let mut seen = std::collections::HashSet::new();
        chain.retain(|id| seen.insert(id.clone()));
        let providers = chain
            .iter()
            .filter_map(|id| self.store().get("providers", id).ok().flatten())
            .filter(|provider| {
                provider.get("enabled").and_then(Value::as_bool) == Some(true) && has_chat(provider)
            })
            .map(|provider| with_model_context(&provider, baseline_window))
            .collect::<Vec<_>>();
        let input_estimate = estimate_messages_tokens(messages)
            + estimate_tokens(&serde_json::to_string(tools).unwrap_or_default());
        let mut failure = String::new();
        let mut failed_host = String::new();
        let run_id = run
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "运行记录缺少 id".to_string())?
            .to_string();
        for (index, provider) in providers.iter().enumerate() {
            let window = window_of(provider, baseline_window);
            if input_estimate + 1.0 > window {
                failure = format!(
                    "本轮上下文需要约 {} token，超过 {} 的 {} token 窗口",
                    input_estimate + 1.0,
                    provider.get("model").and_then(Value::as_str).unwrap_or(""),
                    window
                );
                self.store().event(
                    &run_id,
                    "run.fallback.skipped",
                    json!({
                        "model": provider.get("model").cloned().unwrap_or(Value::Null),
                        "reason": "context window too small",
                        "requiredTokens": input_estimate + 1.0,
                        "contextWindow": window,
                        "next": providers.get(index + 1).and_then(|next| next.get("model")).cloned().unwrap_or(Value::Null)
                    }),
                )?;
                continue;
            }
            let host = provider
                .get("baseUrl")
                .and_then(Value::as_str)
                .and_then(|url| Url::parse(url).ok())
                .and_then(|url| url.host_str().map(str::to_string))
                .unwrap_or_default();
            let model = provider.get("model").and_then(Value::as_str).unwrap_or("");
            let free = provider_price(provider, "inputPrice") == 0.0
                && provider_price(provider, "outputPrice") == 0.0;
            let agnes_fallback = free
                && matches!(
                    model.to_lowercase().as_str(),
                    "agnes-3.0-flash" | "agnes-2.5-flash"
                );
            if index > 0 && host == failed_host && !agnes_fallback {
                self.store().event(
                    &run_id,
                    "run.fallback.skipped",
                    json!({
                        "model": model,
                        "reason": "与刚失败的供应商同一地址，跳过以避免同一故障域连续重试"
                    }),
                )?;
                continue;
            }
            let output_setting = number(settings.get("outputTokens")).unwrap_or(8192.0);
            let output_tokens = 128.0_f64
                .max(output_setting.min((window * 0.3).floor()))
                .min(window - input_estimate)
                .max(1.0);
            preflight_budget(self.store(), run, provider, &live, input_estimate, 1.0)?;
            preflight_budget(
                self.store(),
                run,
                provider,
                &live,
                input_estimate,
                output_tokens,
            )?;
            let agent = run
                .get("agent")
                .and_then(|agent| agent.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let mut step_start = Map::new();
            step_start.insert(
                "seq".into(),
                numeric(number(run.get("steps")).unwrap_or(0.0) + 1.0),
            );
            step_start.insert("agent".into(), Value::String(agent.into()));
            step_start.insert("model".into(), Value::String(model.into()));
            if !count_step {
                step_start.insert("retry".into(), Value::Bool(true));
            }
            self.store()
                .event(&run_id, "step.start", Value::Object(step_start))?;
            let started = now_ms();
            let provider_key = api_key(provider);
            match complete(
                provider,
                messages,
                tools,
                output_tokens,
                network,
                provider_key.as_deref(),
            )
            .await
            {
                Ok(response) => {
                    let duration = now_ms() - started;
                    let first_delta =
                        (response.completion.thinking > 0).then_some(response.completion.thinking);
                    self.record_model_completion(
                        run,
                        provider,
                        &response.completion,
                        count_step,
                        duration,
                        first_delta,
                    )?;
                    return Ok(response.completion);
                }
                Err(message) => {
                    let code = provider_error_code(&message);
                    let recoverable = matches!(code, "PROVIDER_HTTP" | "PROVIDER_UNREACHABLE")
                        || (free
                            && matches!(
                                code,
                                "PROVIDER_TIMEOUT"
                                    | "STREAM_INTERRUPTED"
                                    | "INCOMPLETE_OUTPUT"
                                    | "INVALID_STREAM"
                                    | "PROVIDER_STREAM_ERROR"
                            ));
                    if !recoverable {
                        return Err(message);
                    }
                    failure = message.clone();
                    failed_host = host;
                    self.note_route_result(
                        provider.get("id").and_then(Value::as_str).unwrap_or(""),
                        0.0,
                        false,
                    )?;
                    if free && index + 1 < providers.len() {
                        self.store().event(
                            &run_id,
                            "message.reset",
                            json!({"reason": "免费模型流中断，切换到下一个免费模型"}),
                        )?;
                    }
                    self.store().event(
                        &run_id,
                        "run.fallback",
                        json!({
                            "from": model,
                            "code": code,
                            "reason": message,
                            "next": providers.get(index + 1).and_then(|next| next.get("model")).cloned().unwrap_or(Value::Null)
                        }),
                    )?;
                }
            }
        }
        if failure.is_empty() {
            Err("没有可用的模型供应商，请先在模型页启用一个".into())
        } else {
            Err(failure)
        }
    }

    pub fn record_model_completion(
        &self,
        run: &mut Value,
        provider: &Value,
        completion: &Completion,
        count_step: bool,
        duration_ms: i64,
        first_delta_ms: Option<i64>,
    ) -> Result<Value> {
        let run_id = run
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "运行记录缺少 id".to_string())?
            .to_string();
        let provider_id = provider.get("id").and_then(Value::as_str).unwrap_or("");
        let model = provider
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mut next = object(run);
        if next.get("providerId").and_then(Value::as_str) != Some(provider_id) {
            next.insert("providerId".into(), Value::String(provider_id.into()));
            next.insert("model".into(), Value::String(model.clone()));
            next.insert("provider".into(), provider.clone());
            self.store().event(
                &run_id,
                "run.switched",
                json!({
                    "provider": provider.get("name").cloned().unwrap_or(Value::Null),
                    "model": model
                }),
            )?;
        }
        let input_tokens = completion.input_tokens.max(0.0);
        let output_tokens = completion.output_tokens.max(0.0);
        let cost = (input_tokens * provider_price(provider, "inputPrice")
            + output_tokens * provider_price(provider, "outputPrice"))
            / 1_000_000.0;
        let steps = number(next.get("steps")).unwrap_or(0.0) + if count_step { 1.0 } else { 0.0 };
        let tokens = number(next.get("tokens")).unwrap_or(0.0) + input_tokens + output_tokens;
        let total_cost = number(next.get("cost")).unwrap_or(0.0) + cost;
        next.insert("steps".into(), numeric(steps));
        next.insert("tokens".into(), numeric(tokens));
        next.insert("cost".into(), json!(total_cost));
        let plan = completion
            .message
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("");
        let mut process = next
            .get("process")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut step = Map::new();
        step.insert("seq".into(), numeric(steps));
        step.insert("model".into(), Value::String(model.clone()));
        step.insert("duration".into(), json!(duration_ms));
        if !count_step {
            step.insert("retry".into(), Value::Bool(true));
        }
        step.insert("thinking".into(), json!(completion.thinking));
        step.insert(
            "reasoning".into(),
            Value::String(completion.reasoning.clone()),
        );
        step.insert("plan".into(), Value::String(plan.into()));
        step.insert("tokens".into(), json!(input_tokens + output_tokens));
        step.insert("cost".into(), json!(cost));
        step.insert("tools".into(), json!([]));
        process.push(Value::Object(step));
        next.insert("process".into(), Value::Array(process));

        let usage = {
            let mut usage = Map::new();
            usage.insert("runId".into(), Value::String(run_id.clone()));
            usage.insert(
                "provider".into(),
                provider.get("name").cloned().unwrap_or(Value::Null),
            );
            usage.insert("model".into(), Value::String(model));
            usage.insert(
                "agentId".into(),
                next.get("agentId").cloned().unwrap_or(Value::Null),
            );
            usage.insert("inputTokens".into(), json!(input_tokens));
            usage.insert("outputTokens".into(), json!(output_tokens));
            usage.insert("cost".into(), json!(cost));
            usage.insert("estimated".into(), Value::Bool(completion.estimated));
            usage.insert(
                "unpriced".into(),
                Value::Bool(
                    provider_price(provider, "inputPrice") == 0.0
                        && provider_price(provider, "outputPrice") == 0.0,
                ),
            );
            usage.insert("duration".into(), json!(duration_ms));
            usage
        };
        let saved = self.store().transact(|transaction| {
            let saved = transaction.put("runs", next)?;
            transaction.put("usage", usage)?;
            Ok(saved)
        })?;
        *run = saved.clone();
        self.store().event(
            &run_id,
            "usage.tick",
            json!({
                "tokens": tokens,
                "cost": total_cost,
                "daily": self.store().today_cost()?,
                "estimated": completion.estimated
            }),
        )?;
        self.note_route_result(
            provider_id,
            first_delta_ms.unwrap_or(duration_ms) as f64,
            true,
        )?;
        Ok(saved)
    }
}

fn endpoint(provider: &Value, network: bool) -> Result<Url> {
    let raw = provider
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    let url = Url::parse(raw).map_err(|_| "模型地址必须是完整的 HTTP(S) URL".to_string())?;
    let local = is_local_base(raw);
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("地址不可包含凭据、查询参数或片段".into());
    }
    if url.scheme() != "https" && !(local && url.scheme() == "http") {
        return Err("远程端点必须使用 HTTPS；本地请使用 127.0.0.1".into());
    }
    if !network && !local {
        return Err("隐私模式禁止外部网络。请在设置中明确开启联网后重试".into());
    }
    let mut path = url.path().trim_end_matches('/').to_string();
    path.push_str("/chat/completions");
    let mut output = url;
    output.set_path(&path);
    Ok(output)
}

fn preflight_budget(
    store: &Store,
    run: &Value,
    provider: &Value,
    live: &Value,
    input_estimate: f64,
    output_tokens: f64,
) -> Result<()> {
    let window = window_of(
        provider,
        run.get("settings")
            .and_then(|settings| settings.get("contextWindow"))
            .and_then(Value::as_f64)
            .unwrap_or(65_536.0),
    );
    if input_estimate + output_tokens > window {
        return Err(format!(
            "本轮上下文超过 {} 的 {} token 窗口，请缩短输入或换用更大窗口的模型",
            provider.get("model").and_then(Value::as_str).unwrap_or(""),
            window
        ));
    }
    let maximum = (input_estimate * provider_price(provider, "inputPrice")
        + output_tokens * provider_price(provider, "outputPrice"))
        / 1_000_000.0;
    let cost = number(run.get("cost")).unwrap_or(0.0);
    let budget = number(
        run.get("settings")
            .and_then(|settings| settings.get("budget")),
    )
    .unwrap_or(1.0);
    if cost + maximum > budget {
        return Err("下一轮预估费用将超过单次预算，已在调用前停止".into());
    }
    let spent = store.today_cost()?;
    let daily = number(live.get("dailyBudget")).unwrap_or(20.0);
    if spent + maximum > daily {
        return Err(format!(
            "今日已花费 ¥{spent:.4}，本轮预估将超过单日预算 ¥{daily}。请在设置中调整，或等到明天继续"
        ));
    }
    Ok(())
}

fn provider_error_code(message: &str) -> &'static str {
    if message.starts_with("模型请求失败：HTTP") {
        "PROVIDER_HTTP"
    } else if message.contains("超时") || message.to_lowercase().contains("timed out") {
        "PROVIDER_TIMEOUT"
    } else if message.contains("连接") {
        "PROVIDER_UNREACHABLE"
    } else if message.contains("提前停止") {
        "INCOMPLETE_OUTPUT"
    } else if message.contains("无效的 JSON") || message.contains("无效的 UTF-8") {
        "INVALID_STREAM"
    } else if message.contains("流式响应中报告错误") {
        "PROVIDER_STREAM_ERROR"
    } else if message.contains("连接提前关闭") {
        "STREAM_INTERRUPTED"
    } else if message.contains("工具调用数量超限") {
        "TOOL_LIMIT"
    } else {
        "PROVIDER_ERROR"
    }
}

fn has_chat(provider: &Value) -> bool {
    provider
        .get("capabilities")
        .and_then(Value::as_array)
        .filter(|values| !values.is_empty())
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .any(|value| value == "chat")
        })
        .unwrap_or(true)
}

fn assert_provider_key(provider: &Value, key: Option<&str>) -> Result<()> {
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
    if local || bypass || key.is_some_and(|value| !value.is_empty()) {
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

fn upstream_reason(raw: String) -> String {
    let clipped = raw.chars().take(800).collect::<String>();
    let message = serde_json::from_str::<Value>(&clipped)
        .ok()
        .and_then(|value| {
            value
                .get("error")?
                .get("message")?
                .as_str()
                .map(str::to_string)
        })
        .unwrap_or(clipped);
    let flat = message.split_whitespace().collect::<Vec<_>>().join(" ");
    let flat = flat.chars().take(200).collect::<String>();
    if flat.is_empty() {
        String::new()
    } else {
        format!("：{flat}")
    }
}

fn balance_hint(status: u16, reason: &str) -> &'static str {
    let insufficient = status == 402
        || [
            "insufficient_balance",
            "insufficient balance",
            "insufficient_quota",
            "insufficient quota",
            "余额不足",
            "额度不足",
            "quota exceeded",
        ]
        .iter()
        .any(|needle| reason.to_lowercase().contains(needle));
    if insufficient {
        "。这是供应商账户的余额/额度问题，不是软件故障：去供应商控制台充值，或在底部模型下拉里切换为「免费模型Auto」（内置的 Agnes / 硅基流动免费端点不花这个账户的钱）"
    } else if matches!(status, 401 | 403) {
        "。如果是内置或刚接入的端点，去「模型供应商」点它的「编辑」填一次 API Key（密钥加密保存在本机）"
    } else {
        ""
    }
}

fn has_inline_image(messages: &[Value]) -> bool {
    messages.iter().any(|message| {
        message
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|parts| {
                parts.iter().any(|part| {
                    part.get("type").and_then(Value::as_str) == Some("image_url")
                        && part
                            .get("image_url")
                            .and_then(|value| value.get("url"))
                            .and_then(Value::as_str)
                            .is_some_and(|url| url.starts_with("data:"))
                })
            })
    })
}

fn estimate_messages_tokens(messages: &[Value]) -> f64 {
    messages
        .iter()
        .map(|message| {
            if let Some(parts) = message.get("content").and_then(Value::as_array) {
                let text = parts
                    .iter()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|part| part.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n");
                let images = parts
                    .iter()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("image_url"))
                    .count() as f64;
                let mut metadata = Map::new();
                metadata.insert(
                    "role".into(),
                    message.get("role").cloned().unwrap_or(Value::Null),
                );
                if let Some(calls) = message.get("tool_calls") {
                    metadata.insert("tool_calls".into(), calls.clone());
                }
                estimate_tokens(
                    &serde_json::to_string(&Value::Object(metadata)).unwrap_or_default(),
                ) + estimate_tokens(&text)
                    + images * 1600.0
            } else {
                estimate_tokens(&serde_json::to_string(message).unwrap_or_default())
            }
        })
        .sum()
}

fn estimate_tokens(value: &str) -> f64 {
    (value.len() as f64 / 2.0).ceil()
}

fn provider_price(provider: &Value, key: &str) -> f64 {
    number(provider.get(key)).unwrap_or(0.0)
}

fn number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn numeric(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use core_store_rs::Store;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn records_completion_cost_usage_process_and_route_latency() {
        let directory =
            std::env::temp_dir().join(format!("nexcore-runtime-model-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let runtime =
            Runtime::from_store_at(store, directory.join("workspace"), true, 1_000).unwrap();
        let mut run = json!({
            "id": "run-model",
            "agentId": "assistant",
            "providerId": "old-provider",
            "model": "old-model",
            "status": "running",
            "steps": 0,
            "tokens": 0,
            "cost": 0,
            "process": []
        });
        runtime.store().put("runs", object(&run)).unwrap();
        let provider = json!({
            "id": "provider",
            "name": "Provider",
            "model": "new-model",
            "inputPrice": 2,
            "outputPrice": 4
        });
        let completion = Completion {
            message: json!({"role": "assistant", "content": "完成"}),
            input_tokens: 1_000.0,
            output_tokens: 500.0,
            estimated: false,
            thinking: 250,
            reasoning: "想一想".into(),
            finish_reason: "stop".into(),
            bytes: 100,
        };
        let saved = runtime
            .record_model_completion(&mut run, &provider, &completion, true, 2_000, Some(800))
            .unwrap();
        assert_eq!(saved["steps"], json!(1));
        assert_eq!(saved["tokens"], json!(1_500));
        assert_eq!(saved["cost"].as_f64(), Some(0.004));
        assert_eq!(saved["providerId"], json!("provider"));
        assert_eq!(saved["model"], json!("new-model"));
        assert_eq!(saved["process"][0]["thinking"], json!(250));
        assert_eq!(runtime.store().list("usage").unwrap().len(), 1);
        assert_eq!(
            runtime
                .store()
                .trace("run-model", 0)
                .unwrap()
                .last()
                .unwrap()["type"],
            json!("usage.tick")
        );
        assert_eq!(
            runtime.store().require("router_stats", "provider").unwrap()["latencyMs"].as_f64(),
            Some(800.0)
        );
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    #[ignore = "run by tests/node-model-interop.mjs against Node modelOnce()"]
    async fn node_model_interop() -> Result<()> {
        let directory = std::path::PathBuf::from(
            std::env::var_os("NEXCORE_MODEL_INTEROP_DIR").expect("model interop directory"),
        );
        let baseline: Value = serde_json::from_slice(
            &fs::read(directory.join("model-baseline.json")).expect("model baseline"),
        )
        .map_err(|error| error.to_string())?;
        let runtime = Runtime::from_store_at(
            Store::open(&directory).unwrap(),
            directory.join("workspace"),
            true,
            1_000,
        )
        .unwrap();
        let base_url = baseline["baseUrl"].as_str().unwrap();
        for (id, model, window) in [
            ("r-first", "agnes-3.0-flash", 512_000),
            ("r-second", "agnes-2.5-flash", 16_000),
        ] {
            let mut provider = Map::new();
            provider.insert("id".into(), json!(id));
            provider.insert("name".into(), json!(id));
            provider.insert("model".into(), json!(model));
            provider.insert("baseUrl".into(), json!(base_url));
            provider.insert("keyEnv".into(), json!(""));
            provider.insert("builtin".into(), json!(false));
            provider.insert("enabled".into(), json!(true));
            provider.insert("capabilities".into(), json!(["chat"]));
            provider.insert("inputPrice".into(), json!(0));
            provider.insert("outputPrice".into(), json!(0));
            provider.insert("contextWindow".into(), json!(window));
            runtime.store().put("providers", provider).unwrap();
        }
        let first = runtime.store().require("providers", "r-first").unwrap();
        let mut run = json!({
            "id": "rust-model-run",
            "providerId": "r-first",
            "provider": first,
            "model": "agnes-3.0-flash",
            "agent": {"name": "通用助手"},
            "agentId": "assistant",
            "status": "running",
            "steps": 0,
            "tokens": 0,
            "cost": 0,
            "process": [],
            "settings": {
                "contextWindow": 65536,
                "outputTokens": 4096,
                "budget": 100,
                "fallback": ["r-second"]
            }
        });
        runtime.store().put("runs", object(&run)).unwrap();
        let completion = runtime
            .model_once(
                &mut run,
                &[json!({"role": "user", "content": "hello"})],
                &[],
                true,
                |_| None,
            )
            .await
            .unwrap();
        assert_eq!(completion.message, baseline["completion"]["message"]);
        assert_eq!(
            completion.input_tokens,
            baseline["completion"]["inputTokens"].as_f64().unwrap()
        );
        assert_eq!(
            completion.output_tokens,
            baseline["completion"]["outputTokens"].as_f64().unwrap()
        );
        let saved = runtime.store().require("runs", "rust-model-run").unwrap();
        assert_eq!(saved["providerId"], json!("r-second"));
        assert_eq!(saved["model"], json!("agnes-2.5-flash"));
        assert_eq!(saved["steps"], baseline["run"]["steps"]);
        assert_eq!(saved["tokens"], baseline["run"]["tokens"]);
        assert_eq!(saved["cost"].as_f64(), baseline["run"]["cost"].as_f64());
        assert_eq!(saved["process"].as_array().unwrap().len(), 1);
        let events = runtime
            .store()
            .trace("rust-model-run", 0)
            .unwrap()
            .into_iter()
            .map(|event| event["type"].as_str().unwrap_or("").to_string())
            .collect::<Vec<_>>();
        for event in ["step.start", "message.reset", "run.fallback", "usage.tick"] {
            assert!(events.iter().any(|value| value == event), "missing {event}");
        }
        assert_eq!(
            runtime
                .store()
                .list("usage")
                .unwrap()
                .into_iter()
                .filter(|usage| usage["runId"] == json!("rust-model-run"))
                .count(),
            baseline["usage"].as_u64().unwrap() as usize
        );
        assert_eq!(
            runtime.store().require("router_stats", "r-first").unwrap()["failures"],
            baseline["firstFailures"]
        );
        assert_eq!(
            runtime.store().require("router_stats", "r-second").unwrap()["samples"],
            baseline["secondSamples"]
        );
        assert_eq!(
            runtime.store().require("router_stats", "r-second").unwrap()["failures"],
            baseline["secondFailures"]
        );
        Ok(())
    }
}
