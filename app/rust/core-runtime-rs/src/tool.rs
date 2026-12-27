use std::time::Duration;

use async_trait::async_trait;
use core_store_rs::Result;
use serde_json::{Map, Value, json};

use crate::Runtime;
use crate::create::fingerprint;

const TOOL_FAILURE_LIMIT: u32 = 3;
const TOOL_MESSAGE_LIMIT: usize = 24_000;

pub struct ToolExecution {
    pub output: Value,
    pub duration_ms: i64,
}

#[async_trait]
pub trait ToolExecutor: Send + Sync {
    async fn execute(&self, run: &Value, tool: &Value, args: &Map<String, Value>) -> ToolExecution;
}

pub struct ToolLoopResult {
    pub executed: usize,
    pub waiting_approval: bool,
}

impl Runtime {
    pub async fn consume_tool_calls(
        &self,
        run: &mut Value,
        catalog: &[Value],
        executor: &dyn ToolExecutor,
    ) -> Result<ToolLoopResult> {
        let run_id = run
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "运行记录缺少 id".to_string())?
            .to_string();
        let limit = number(
            run.get("settings")
                .and_then(|settings| settings.get("maxToolCalls")),
        )
        .unwrap_or(8.0)
        .max(1.0) as usize;
        let mut pending = run
            .get("pending")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if pending.len() > limit {
            let skipped = pending.split_off(limit);
            self.store().event(
                &run_id,
                "tool.limit",
                json!({
                    "requested": pending.len() + skipped.len(),
                    "limit": limit,
                    "skipped": skipped.len(),
                    "tools": skipped.iter().filter_map(|call| call.get("function")?.get("name")?.as_str()).collect::<Vec<_>>()
                }),
            )?;
            for call in skipped {
                append_tool_message(
                    run,
                    call.get("id").and_then(Value::as_str).unwrap_or(""),
                    json!({"skipped": true, "reason": format!("单轮工具调用上限为 {limit} 个，这一个未执行。请单独再发起一次。")}),
                );
            }
            set_pending(run, pending.clone());
            self.persist_run(run, catalog)?;
        }

        let mut executed = 0;
        while !pending.is_empty() {
            let call = pending[0].clone();
            let call_id = call
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let name = call
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let raw_args = call
                .get("function")
                .and_then(|function| function.get("arguments"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let args = match parse_args(raw_args) {
                Ok(args) => args,
                Err(()) => {
                    let truncated = !raw_args.trim_end().ends_with('}');
                    self.store().event(
                        &run_id,
                        "tool.invalid_arguments",
                        json!({
                            "tool": name,
                            "bytes": raw_args.encode_utf16().count(),
                            "truncated": truncated,
                            "preview": one_line(raw_args, 200)
                        }),
                    )?;
                    increment_failure(run, &format!("{name}:invalid"));
                    let total = number(run.get("invalidToolCalls")).unwrap_or(0.0) as u32 + 1;
                    run.as_object_mut()
                        .unwrap_or(&mut Map::new())
                        .insert("invalidToolCalls".into(), json!(total));
                    if total >= 6
                        && run.get("toolingDisabled").and_then(Value::as_bool) != Some(true)
                    {
                        run.as_object_mut()
                            .unwrap_or(&mut Map::new())
                            .insert("toolingDisabled".into(), Value::Bool(true));
                        self.store().event(
                            &run_id,
                            "tools.disabled",
                            json!({"reason": "工具参数连续出错，已停用工具，改为文字回答", "totalBad": total}),
                        )?;
                        append_checkpoint(
                            run,
                            json!({"role": "user", "content": "工具调用连续出错，本轮的工具体已停用。请直接用文字回答用户的问题，不要再调用工具。"}),
                        );
                    }
                    append_tool_message(
                        run,
                        &call_id,
                        json!({
                            "error": format!(
                                "工具参数不是合法 JSON（收到 {} 个字符{}）。请把这次要写的内容拆成更小的几块分次写入，或改用更短的实现，然后重新发起调用。",
                                raw_args.encode_utf16().count(),
                                if truncated { "，结尾不完整，像是被截断" } else { "" }
                            ),
                            "argumentsPreview": slice_utf16(raw_args, 160)
                        }),
                    );
                    pending.remove(0);
                    set_pending(run, pending.clone());
                    self.persist_run(run, catalog)?;
                    continue;
                }
            };
            let Some(tool) = catalog
                .iter()
                .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name.as_str()))
                .cloned()
            else {
                self.store()
                    .event(&run_id, "tool.unknown", json!({"tool": name}))?;
                append_tool_message(
                    run,
                    &call_id,
                    json!({"error": format!("工具「{name}」不存在。技能不是工具；请使用已注入的技能正文和本轮实际提供的工具继续回答。")}),
                );
                pending.remove(0);
                set_pending(run, pending.clone());
                self.persist_run(run, catalog)?;
                continue;
            };
            if let Err(message) = validate_arguments(&tool, &args) {
                let key = failure_key(&name, &args);
                let failures = increment_failure(run, &key);
                let tripped = failures >= TOOL_FAILURE_LIMIT;
                self.store().event(
                    &run_id,
                    "tool.invalid_arguments",
                    json!({
                        "tool": name,
                        "operation": key,
                        "received": args.keys().collect::<Vec<_>>(),
                        "reason": message,
                        "failures": failures
                    }),
                )?;
                if tripped {
                    self.store().event(
                        &run_id,
                        "tool.breaker",
                        json!({"tool": name, "operation": key, "failures": failures, "limit": TOOL_FAILURE_LIMIT}),
                    )?;
                }
                append_process_tool(
                    run,
                    json!({
                        "tool": name,
                        "risk": 0,
                        "duration": 0,
                        "args": brief(&args),
                        "ok": false,
                        "summary": message
                    }),
                );
                append_tool_message(
                    run,
                    &call_id,
                    json!({
                        "error": format!(
                            "{message}{}",
                            if tripped {
                                format!("。同一个操作已经连续失败 {failures} 次，本次运行里不再执行它，请换一条路或直接把结论说清楚。")
                            } else {
                                "。请补齐参数后重新发起这次调用。".into()
                            }
                        )
                    }),
                );
                pending.remove(0);
                set_pending(run, pending.clone());
                self.persist_run(run, catalog)?;
                continue;
            }

            let risk = number(tool.get("risk")).unwrap_or(0.0);
            let key = fingerprint(&name, &Value::Object(args.clone()))?;
            let receipt_id = format!("{run_id}:{key}");
            let idempotent = tool.get("idempotent").and_then(Value::as_bool) == Some(true);
            let prior = if idempotent {
                self.store().get("receipts", &receipt_id)?
            } else {
                None
            };
            let (output, _receipt, duration_ms) = if let Some(receipt) = prior {
                self.store().event(
                    &run_id,
                    "tool.reused",
                    json!({"tool": name, "receiptId": receipt_id}),
                )?;
                (
                    receipt.get("result").cloned().unwrap_or(Value::Null),
                    Some(receipt),
                    number(
                        self.store()
                            .get("receipts", &receipt_id)?
                            .as_ref()
                            .and_then(|r| r.get("duration")),
                    )
                    .unwrap_or(0.0) as i64,
                )
            } else {
                let failures = number(
                    run.get("toolFailures")
                        .and_then(|failures| failures.get(&name)),
                )
                .unwrap_or(0.0) as u32;
                if failures >= TOOL_FAILURE_LIMIT {
                    let output = json!({
                        "error": format!("「{name}」的当前操作已连续失败 {failures} 次，本次未执行。请改用其它操作，或把失败原因说清楚让用户重新发起运行。")
                    });
                    self.store().event(
                        &run_id,
                        "tool.breaker",
                        json!({"tool": name, "operation": name, "failures": failures, "limit": TOOL_FAILURE_LIMIT}),
                    )?;
                    (output, None, 0)
                } else {
                    if risk >= 2.0
                        && !self
                            .approval(run, &key, &name, Value::Object(args.clone()))?
                            .allowed
                    {
                        *run = self.store().require("runs", &run_id)?;
                        return Ok(ToolLoopResult {
                            executed,
                            waiting_approval: true,
                        });
                    }
                    let logged = if tool.get("sensitive").and_then(Value::as_bool) == Some(true) {
                        json!({"redacted": true, "keys": args.keys().collect::<Vec<_>>()})
                    } else {
                        Value::Object(args.clone())
                    };
                    self.store().event(
                        &run_id,
                        "tool.call",
                        json!({"tool": name, "args": logged, "digest": key, "risk": risk}),
                    )?;
                    let mut intent = Map::new();
                    intent.insert("id".into(), Value::String(receipt_id.clone()));
                    intent.insert("runId".into(), Value::String(run_id.clone()));
                    intent.insert("tool".into(), Value::String(name.clone()));
                    intent.insert("args".into(), logged);
                    self.store().put("intents", intent)?;
                    let result = if name == "builtin_xerj_search" {
                        ToolExecution {
                            output: crate::xerj_tools::search(self.store(), &args)
                                .await
                                .unwrap_or_else(|error| json!({"error": error})),
                            duration_ms: 0,
                        }
                    } else if let Some(output) =
                        crate::store_tools::execute(self.store(), run, &name, &args)?
                    {
                        ToolExecution {
                            output: output.unwrap_or_else(|error| json!({"error": error})),
                            duration_ms: 0,
                        }
                    } else {
                        let timeout_ms = tool_timeout(run, &tool);
                        match tokio::time::timeout(
                            Duration::from_millis(timeout_ms),
                            executor.execute(run, &tool, &args),
                        )
                        .await
                        {
                            Ok(result) => result,
                            Err(_) => ToolExecution {
                                output: json!({
                                    "error": format!(
                                        "「{name}」执行超过 {timeout_ms} 毫秒仍未返回，已放弃等待。可改用其它工具，或把这次失败说清楚让用户重新发起。"
                                    )
                                }),
                                duration_ms: timeout_ms as i64,
                            },
                        }
                    };
                    let persisted = if tool.get("sensitive").and_then(Value::as_bool) == Some(true)
                    {
                        json!({"redacted": true, "note": "结果含凭据或一次性秘密，未写入回执与运行轨迹"})
                    } else {
                        result.output.clone()
                    };
                    let mut receipt = Map::new();
                    receipt.insert("id".into(), Value::String(receipt_id.clone()));
                    receipt.insert("runId".into(), Value::String(run_id.clone()));
                    receipt.insert("tool".into(), Value::String(name.clone()));
                    receipt.insert("result".into(), persisted.clone());
                    receipt.insert("duration".into(), json!(result.duration_ms));
                    let receipt = self.store().put("receipts", receipt)?;
                    self.store().event(
                        &run_id,
                        "tool.result",
                        json!({
                            "tool": name,
                            "receiptId": receipt_id,
                            "duration": result.duration_ms,
                            "result": slice_utf16(&persisted.to_string(), 1800)
                        }),
                    )?;
                    (result.output, Some(receipt), result.duration_ms)
                }
            };
            let output = stamp_citations(run, &name, output);
            let failed = tool_failed(&output);
            let failures = if failed {
                increment_failure(run, &name)
            } else {
                set_failure(run, &name, 0)
            };
            append_process_tool(
                run,
                json!({
                    "tool": name,
                    "risk": risk,
                    "duration": duration_ms,
                    "args": brief(&args),
                    "ok": !failed,
                    "summary": summarize(&output),
                    "detail": if tool.get("sensitive").and_then(Value::as_bool) == Some(true) {
                        "结果包含凭据，已脱敏，不在过程记录中展开。".into()
                    } else {
                        slice_utf16(&serde_json::to_string_pretty(&output).unwrap_or_default(), 6000)
                    },
                    "receipt": receipt_id
                }),
            );
            self.store().event(
                &run_id,
                "process.tool",
                run.get("process")
                    .and_then(Value::as_array)
                    .and_then(|process| process.last())
                    .and_then(|step| step.get("tools"))
                    .and_then(Value::as_array)
                    .and_then(|tools| tools.last())
                    .cloned()
                    .unwrap_or(Value::Null),
            )?;
            append_tool_message(run, &call_id, tool_message(&receipt_id, &name, &output));
            pending.remove(0);
            set_pending(run, pending.clone());
            self.persist_run(run, catalog)?;
            executed += 1;
            let _ = failures;
        }
        Ok(ToolLoopResult {
            executed,
            waiting_approval: false,
        })
    }

    fn persist_run(&self, run: &Value, catalog: &[Value]) -> Result<Value> {
        let mut persisted = object(run);
        let sensitive = catalog
            .iter()
            .filter(|tool| tool.get("sensitive").and_then(Value::as_bool) == Some(true))
            .filter_map(|tool| tool.get("name").and_then(Value::as_str))
            .collect::<Vec<_>>();
        if let Some(checkpoint) = persisted
            .get_mut("checkpoint")
            .and_then(Value::as_array_mut)
        {
            for message in checkpoint {
                if message.get("role").and_then(Value::as_str) != Some("tool") {
                    continue;
                }
                let Some(content) = message.get("content").and_then(Value::as_str) else {
                    continue;
                };
                let Ok(mut payload) = serde_json::from_str::<Value>(content) else {
                    continue;
                };
                let tool = payload.get("tool").and_then(Value::as_str).unwrap_or("");
                if sensitive.contains(&tool)
                    && payload
                        .get("result")
                        .and_then(|result| result.get("redacted"))
                        .and_then(Value::as_bool)
                        != Some(true)
                {
                    let receipt = payload.get("receiptId").cloned().unwrap_or(Value::Null);
                    payload = json!({
                        "receiptId": receipt,
                        "tool": tool,
                        "result": {
                            "redacted": true,
                            "note": "敏感工具结果仅在当前运行内可用，未持久化"
                        }
                    });
                    if let Some(object) = message.as_object_mut() {
                        object.insert("content".into(), Value::String(payload.to_string()));
                    }
                }
            }
        }
        if let Some(pending) = persisted.get_mut("pending").and_then(Value::as_array_mut) {
            for call in pending {
                let Some(name) = call
                    .get("function")
                    .and_then(|function| function.get("name"))
                    .and_then(Value::as_str)
                else {
                    continue;
                };
                if sensitive.contains(&name)
                    && let Some(function) = call.get_mut("function").and_then(Value::as_object_mut)
                {
                    function.insert(
                        "arguments".into(),
                        Value::String(
                            json!({"redacted": true, "note": "敏感工具参数未持久化"}).to_string(),
                        ),
                    );
                }
            }
        }
        self.store().put("runs", persisted)
    }
}

fn parse_args(raw: &str) -> std::result::Result<Map<String, Value>, ()> {
    let value: Value =
        serde_json::from_str(if raw.trim().is_empty() { "{}" } else { raw }).map_err(|_| ())?;
    value.as_object().cloned().ok_or(())
}

fn validate_arguments(tool: &Value, args: &Map<String, Value>) -> std::result::Result<(), String> {
    let schema = tool
        .get("parameters")
        .or_else(|| {
            tool.get("function")
                .and_then(|function| function.get("parameters"))
        })
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let required = schema
        .get("required")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let missing = required
        .iter()
        .filter_map(Value::as_str)
        .filter(|key| {
            args.get(*key)
                .is_none_or(|value| value.is_null() || value.as_str() == Some(""))
        })
        .collect::<Vec<_>>();
    if !missing.is_empty() {
        return Err(format!("缺少必填参数：{}", missing.join("、")));
    }
    if schema.get("additionalProperties").and_then(Value::as_bool) != Some(true)
        && let Some(properties) = schema.get("properties").and_then(Value::as_object)
    {
        let extra = args
            .keys()
            .filter(|key| !properties.contains_key(*key))
            .cloned()
            .collect::<Vec<_>>();
        if !extra.is_empty() {
            return Err(format!("包含未声明参数：{}", extra.join("、")));
        }
    }
    Ok(())
}

fn append_tool_message(run: &mut Value, call_id: &str, value: Value) {
    append_checkpoint(
        run,
        json!({
            "role": "tool",
            "tool_call_id": call_id,
            "content": value.to_string()
        }),
    );
}

fn append_checkpoint(run: &mut Value, message: Value) {
    if let Some(object) = run.as_object_mut() {
        let checkpoint = object
            .entry("checkpoint")
            .or_insert_with(|| json!([]))
            .as_array_mut();
        if let Some(checkpoint) = checkpoint {
            checkpoint.push(message);
        }
    }
}

fn append_process_tool(run: &mut Value, record: Value) {
    if let Some(process) = run
        .as_object_mut()
        .and_then(|object| object.get_mut("process"))
        .and_then(Value::as_array_mut)
        && let Some(step) = process.last_mut().and_then(Value::as_object_mut)
        && let Some(tools) = step
            .entry("tools")
            .or_insert_with(|| json!([]))
            .as_array_mut()
    {
        tools.push(record);
    }
}

fn set_pending(run: &mut Value, pending: Vec<Value>) {
    if let Some(object) = run.as_object_mut() {
        object.insert("pending".into(), Value::Array(pending));
    }
}

fn increment_failure(run: &mut Value, key: &str) -> u32 {
    let failures = run.as_object_mut().and_then(|object| {
        object
            .entry("toolFailures")
            .or_insert_with(|| json!({}))
            .as_object_mut()
    });
    if let Some(failures) = failures {
        let count = number(failures.get(key)).unwrap_or(0.0) as u32 + 1;
        failures.insert(key.into(), json!(count));
        count
    } else {
        1
    }
}

fn set_failure(run: &mut Value, key: &str, value: u32) -> u32 {
    if let Some(failures) = run.as_object_mut().and_then(|object| {
        object
            .entry("toolFailures")
            .or_insert_with(|| json!({}))
            .as_object_mut()
    }) {
        failures.insert(key.into(), json!(value));
    }
    value
}

fn failure_key(tool: &str, args: &Map<String, Value>) -> String {
    if tool == "builtin_computer" {
        let mode = args
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("invalid");
        format!("{tool}:{mode}")
    } else {
        tool.into()
    }
}

fn tool_failed(value: &Value) -> bool {
    value.get("error").and_then(Value::as_str).is_some()
}

fn tool_message(receipt_id: &str, tool: &str, result: &Value) -> Value {
    let full = json!({"receiptId": receipt_id, "tool": tool, "result": result});
    let text = full.to_string();
    if text.encode_utf16().count() <= TOOL_MESSAGE_LIMIT {
        full
    } else {
        json!({
            "receiptId": receipt_id,
            "tool": tool,
            "truncated": true,
            "characters": text.encode_utf16().count(),
            "preview": slice_utf16(&result.to_string(), TOOL_MESSAGE_LIMIT - 1200),
            "note": "结果过长，已返回可解析的预览。需要核对原文时用 builtin_context_ref 读取这个 receiptId；文件类工具请分块读取。"
        })
    }
}

fn summarize(value: &Value) -> String {
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        return slice_utf16(error, 200);
    }
    if let Some(array) = value.as_array() {
        return format!("返回 {} 条", array.len());
    }
    if let Some(note) = value
        .get("note")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return slice_utf16(note, 200);
    }
    if let Some(content) = value.get("content") {
        return format!(
            "读取到 {} 字符",
            content.as_str().map(str::len).unwrap_or(0)
        );
    }
    if let Some(path) = value.get("path").and_then(Value::as_str) {
        return format!("结果路径：{path}");
    }
    let keys = value
        .as_object()
        .map(|object| {
            object
                .keys()
                .take(6)
                .cloned()
                .collect::<Vec<_>>()
                .join("、")
        })
        .unwrap_or_default();
    if keys.is_empty() {
        "（空结果）".into()
    } else {
        keys
    }
}

fn brief(args: &Map<String, Value>) -> String {
    slice_utf16(
        &args
            .iter()
            .map(|(key, value)| {
                let text = value
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| value.to_string());
                format!("{key}={}", slice_utf16(&text, 60))
            })
            .collect::<Vec<_>>()
            .join("  "),
        160,
    )
}

fn one_line(value: &str, max: usize) -> String {
    slice_utf16(&value.split_whitespace().collect::<Vec<_>>().join(" "), max)
}

fn slice_utf16(value: &str, max: usize) -> String {
    let mut output = String::new();
    let mut length = 0;
    for character in value.chars() {
        let size = character.len_utf16();
        if length + size > max {
            break;
        }
        output.push(character);
        length += size;
    }
    output
}

fn object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn tool_timeout(run: &Value, tool: &Value) -> u64 {
    let timeout = tool.get("timeout");
    let default = number(tool.get("effectiveTimeout"))
        .or_else(|| number(timeout.and_then(|value| value.get("ms"))))
        .unwrap_or(60_000.0);
    let maximum = number(timeout.and_then(|value| value.get("max"))).unwrap_or(default.max(1.0));
    let override_timeout = number(
        run.get("settings")
            .and_then(|settings| settings.get("toolTimeoutMs")),
    )
    .filter(|value| *value > 0.0);
    override_timeout
        .unwrap_or(default)
        .clamp(1.0, maximum.max(1.0))
        .round() as u64
}

fn stamp_citations(run: &mut Value, tool: &str, mut output: Value) -> Value {
    if !matches!(tool, "builtin_kb_search" | "builtin_xerj_search") {
        return output;
    }
    let Some(hits) = output.as_array_mut() else {
        return output;
    };
    let mut citations = run
        .get("citations")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for hit in hits {
        let id = hit.get("id").cloned().unwrap_or(Value::Null);
        let index = citations
            .iter()
            .position(|citation| citation.get("id") == Some(&id))
            .unwrap_or_else(|| {
                citations.push(hit.clone());
                citations.len() - 1
            });
        hit["citation"] = Value::String(format!("[K{}]", index + 1));
    }
    if let Some(object) = run.as_object_mut() {
        object.insert("citations".into(), Value::Array(citations));
    }
    output
}

#[cfg(test)]
mod tests {
    use std::fs;

    use core_store_rs::Store;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use uuid::Uuid;

    use super::*;

    struct Mock;
    struct JsonTool;
    struct Slow;

    #[async_trait]
    impl ToolExecutor for Mock {
        async fn execute(
            &self,
            _run: &Value,
            _tool: &Value,
            args: &Map<String, Value>,
        ) -> ToolExecution {
            ToolExecution {
                output: json!({"echo": args.get("text").cloned().unwrap_or(Value::Null)}),
                duration_ms: 5,
            }
        }
    }

    #[async_trait]
    impl ToolExecutor for JsonTool {
        async fn execute(
            &self,
            _run: &Value,
            _tool: &Value,
            args: &Map<String, Value>,
        ) -> ToolExecution {
            let parsed: Value =
                serde_json::from_str(args.get("text").and_then(Value::as_str).unwrap_or(""))
                    .unwrap();
            let mode = args.get("mode").and_then(Value::as_str).unwrap_or("pretty");
            let result = if mode == "minify" {
                parsed.to_string()
            } else {
                serde_json::to_string_pretty(&parsed).unwrap()
            };
            let shape = if let Some(array) = parsed.as_array() {
                format!("数组 · {} 项", array.len())
            } else if let Some(object) = parsed.as_object() {
                format!("对象 · {} 个键", object.len())
            } else if parsed.is_null() {
                "null".into()
            } else {
                "单值".into()
            };
            ToolExecution {
                output: json!({
                    "mode": mode,
                    "result": result,
                    "characters": result.encode_utf16().count(),
                    "shape": shape
                }),
                duration_ms: 1,
            }
        }
    }

    #[async_trait]
    impl ToolExecutor for Slow {
        async fn execute(
            &self,
            _run: &Value,
            _tool: &Value,
            _args: &Map<String, Value>,
        ) -> ToolExecution {
            tokio::time::sleep(Duration::from_millis(50)).await;
            ToolExecution {
                output: json!({"late": true}),
                duration_ms: 50,
            }
        }
    }

    fn setup() -> (std::path::PathBuf, Runtime) {
        let directory =
            std::env::temp_dir().join(format!("nexcore-runtime-tool-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let runtime =
            Runtime::from_store_at(store, directory.join("workspace"), true, 1_000).unwrap();
        let run = json!({
            "id": "run-tool",
            "status": "running",
            "settings": {"maxToolCalls": 3},
            "pending": [
                {"id": "call-1", "type": "function", "function": {"name": "echo", "arguments": "{\"text\":\"hi\"}"}},
                {"id": "call-2", "type": "function", "function": {"name": "echo", "arguments": "{}"}},
                {"id": "call-3", "type": "function", "function": {"name": "missing", "arguments": "{}"}}
            ],
            "checkpoint": [],
            "process": [{"seq": 1, "tools": []}],
            "toolFailures": {}
        });
        runtime.store().put("runs", object(&run)).unwrap();
        (directory, runtime)
    }

    #[tokio::test]
    async fn consumes_valid_invalid_and_unknown_tool_calls() {
        let (directory, runtime) = setup();
        let mut run = runtime.store().require("runs", "run-tool").unwrap();
        let catalog = vec![json!({
            "name": "echo",
            "risk": 0,
            "idempotent": true,
            "parameters": {
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
                "additionalProperties": false
            }
        })];
        let result = runtime
            .consume_tool_calls(&mut run, &catalog, &Mock)
            .await
            .unwrap();
        assert_eq!(result.executed, 1);
        assert!(!result.waiting_approval);
        assert_eq!(run["pending"], json!([]));
        assert_eq!(run["checkpoint"].as_array().unwrap().len(), 3);
        assert_eq!(run["process"][0]["tools"].as_array().unwrap().len(), 2);
        assert_eq!(runtime.store().list("receipts").unwrap().len(), 1);
        assert_eq!(
            runtime
                .store()
                .trace("run-tool", 0)
                .unwrap()
                .iter()
                .filter(|event| event["type"] == json!("tool.unknown"))
                .count(),
            1
        );
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn abandons_tool_results_after_the_declared_timeout() {
        let (directory, runtime) = setup();
        let mut run = json!({
            "id": "run-slow",
            "status": "running",
            "settings": {"maxToolCalls": 1},
            "pending": [{
                "id": "call-slow",
                "type": "function",
                "function": {"name": "slow", "arguments": "{}"}
            }],
            "checkpoint": [],
            "process": [{"seq": 1, "tools": []}],
            "toolFailures": {}
        });
        runtime.store().put("runs", object(&run)).unwrap();
        let catalog = vec![json!({
            "name": "slow",
            "risk": 0,
            "idempotent": true,
            "timeout": {"ms": 5, "max": 10},
            "parameters": {
                "type": "object",
                "properties": {},
                "required": [],
                "additionalProperties": false
            }
        })];
        runtime
            .consume_tool_calls(&mut run, &catalog, &Slow)
            .await
            .unwrap();
        let receipt = runtime
            .store()
            .list("receipts")
            .unwrap()
            .into_iter()
            .find(|receipt| receipt["runId"] == json!("run-slow"))
            .unwrap();
        assert!(
            receipt["result"]["error"]
                .as_str()
                .unwrap()
                .contains("超过 5 毫秒")
        );
        assert_ne!(receipt["result"]["late"], json!(true));
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn routes_store_backed_tools_before_the_workspace_executor() {
        let (directory, runtime) = setup();
        runtime
            .store()
            .put(
                "memory",
                object(&json!({"id": "memory-1", "content": "蓝白风格", "status": "active"})),
            )
            .unwrap();
        let mut run = json!({
            "id": "run-store",
            "status": "running",
            "settings": {"maxToolCalls": 1},
            "pending": [{
                "id": "call-memory",
                "type": "function",
                "function": {
                    "name": "builtin_memory_search",
                    "arguments": "{\"query\":\"蓝白\"}"
                }
            }],
            "checkpoint": [],
            "process": [{"seq": 1, "tools": []}],
            "toolFailures": {}
        });
        runtime.store().put("runs", object(&run)).unwrap();
        let catalog = vec![json!({
            "name": "builtin_memory_search",
            "risk": 0,
            "idempotent": true,
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
                "additionalProperties": false
            }
        })];
        runtime
            .consume_tool_calls(&mut run, &catalog, &Slow)
            .await
            .unwrap();
        let receipt = runtime
            .store()
            .list("receipts")
            .unwrap()
            .into_iter()
            .find(|receipt| receipt["runId"] == json!("run-store"))
            .unwrap();
        assert_eq!(receipt["result"][0]["id"], json!("memory-1"));
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn risky_tool_waits_for_approval_then_executes() {
        let (directory, runtime) = setup();
        let catalog = vec![json!({
            "name": "echo",
            "risk": 2,
            "idempotent": true,
            "parameters": {
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
                "additionalProperties": false
            }
        })];
        let mut run = runtime.store().require("runs", "run-tool").unwrap();
        let waiting = runtime
            .consume_tool_calls(&mut run, &catalog, &Mock)
            .await
            .unwrap();
        assert!(waiting.waiting_approval);
        let approval = runtime
            .store()
            .list("approvals")
            .unwrap()
            .into_iter()
            .find(|approval| approval["tool"] == json!("echo"))
            .unwrap();
        runtime
            .approve_at(
                "run-tool",
                approval["id"].as_str().unwrap(),
                "approved",
                "once",
                2_000_000,
            )
            .unwrap();
        let mut run = runtime.store().require("runs", "run-tool").unwrap();
        let result = runtime
            .consume_tool_calls(&mut run, &catalog, &Mock)
            .await
            .unwrap();
        assert!(result.executed >= 1);
        assert_eq!(runtime.store().list("receipts").unwrap().len(), 1);
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    #[ignore = "run by tests/node-tool-interop.mjs against Node Runtime.tools()"]
    async fn node_tool_interop() {
        let directory = std::path::PathBuf::from(
            std::env::var_os("NEXCORE_TOOL_INTEROP_DIR").expect("tool interop directory"),
        );
        let baseline: Value = serde_json::from_slice(
            &fs::read(directory.join("tool-baseline.json")).expect("tool baseline"),
        )
        .expect("tool baseline json");
        let runtime = Runtime::from_store_at(
            Store::open(&directory).unwrap(),
            directory.join("workspace"),
            true,
            1_000,
        )
        .unwrap();
        let mut run = json!({
            "id": "rust-tool-run",
            "kind": "chat",
            "status": "running",
            "accessMode": "ask",
            "agentId": "assistant",
            "agent": {"name": "通用助手", "tools": ["builtin_json"]},
            "settings": {"maxToolCalls": 8, "toolLoading": "all", "toolTimeoutMs": 0},
            "pending": [{
                "id": "call-json",
                "type": "function",
                "function": {
                    "name": "builtin_json",
                    "arguments": serde_json::to_string(&json!({
                        "text": "{\"b\":2,\"a\":1}",
                        "mode": "pretty"
                    })).unwrap()
                }
            }],
            "checkpoint": [],
            "process": [{"seq": 1, "tools": []}],
            "toolFailures": {},
            "citations": [],
            "computerMode": false
        });
        runtime.store().put("runs", object(&run)).unwrap();
        let catalog = vec![json!({
            "name": "builtin_json",
            "risk": 0,
            "idempotent": true,
            "parameters": {
                "type": "object",
                "properties": {
                    "text": {"type": "string"},
                    "mode": {"type": "string", "enum": ["pretty", "minify"]}
                },
                "required": ["text", "mode"],
                "additionalProperties": false
            }
        })];
        runtime
            .consume_tool_calls(&mut run, &catalog, &JsonTool)
            .await
            .unwrap();
        let saved = runtime.store().require("runs", "rust-tool-run").unwrap();
        let receipt = runtime
            .store()
            .list("receipts")
            .unwrap()
            .into_iter()
            .find(|receipt| receipt["runId"] == json!("rust-tool-run"))
            .unwrap();
        assert_eq!(receipt["result"], baseline["receiptResult"]);
        let checkpoint: Value =
            serde_json::from_str(saved["checkpoint"][0]["content"].as_str().unwrap()).unwrap();
        assert_eq!(checkpoint["tool"], baseline["checkpoint"]["tool"]);
        assert_eq!(checkpoint["result"], baseline["checkpoint"]["result"]);
        assert_eq!(saved["pending"], baseline["pending"]);
        assert_eq!(
            saved["process"][0]["tools"][0]["summary"],
            baseline["processTool"]["summary"]
        );
        assert_eq!(
            saved["process"][0]["tools"][0]["args"],
            baseline["processTool"]["args"]
        );

        let mut stats_run = json!({
            "id": "rust-stats-run",
            "kind": "chat",
            "status": "running",
            "accessMode": "ask",
            "agentId": "assistant",
            "agent": {"name": "通用助手", "tools": ["builtin_text_stats"]},
            "settings": {"maxToolCalls": 8, "toolLoading": "all", "toolTimeoutMs": 0},
            "pending": [{
                "id": "call-stats",
                "type": "function",
                "function": {
                    "name": "builtin_text_stats",
                    "arguments": serde_json::to_string(&json!({"text": "你好 world\n\n第二段😀"})).unwrap()
                }
            }],
            "checkpoint": [],
            "process": [{"seq": 1, "tools": []}],
            "toolFailures": {},
            "citations": [],
            "computerMode": false
        });
        runtime.store().put("runs", object(&stats_run)).unwrap();
        let stats_catalog = vec![json!({
            "name": "builtin_text_stats",
            "risk": 0,
            "idempotent": true,
            "parameters": {
                "type": "object",
                "properties": {"text": {"type": "string"}},
                "required": ["text"],
                "additionalProperties": false
            }
        })];
        runtime
            .consume_tool_calls(&mut stats_run, &stats_catalog, &crate::PureToolExecutor)
            .await
            .unwrap();
        let stats_saved = runtime.store().require("runs", "rust-stats-run").unwrap();
        let stats_receipt = runtime
            .store()
            .list("receipts")
            .unwrap()
            .into_iter()
            .find(|receipt| receipt["runId"] == json!("rust-stats-run"))
            .unwrap();
        assert_eq!(stats_receipt["result"], baseline["stats"]["receiptResult"]);
        let stats_checkpoint: Value =
            serde_json::from_str(stats_saved["checkpoint"][0]["content"].as_str().unwrap())
                .unwrap();
        assert_eq!(
            stats_checkpoint["tool"],
            baseline["stats"]["checkpoint"]["tool"]
        );
        assert_eq!(
            stats_checkpoint["result"],
            baseline["stats"]["checkpoint"]["result"]
        );
        for (index, item) in baseline["extra"].as_array().unwrap().iter().enumerate() {
            let tool = item["tool"].as_str().unwrap();
            let args = item["args"].clone();
            let run_id = format!("rust-extra-{index}");
            let mut extra_run = json!({
                "id": run_id,
                "kind": "chat",
                "status": "running",
                "accessMode": "ask",
                "agentId": "assistant",
                "agent": {"name": "通用助手", "tools": [tool]},
                "settings": {"maxToolCalls": 8, "toolLoading": "all", "toolTimeoutMs": 0},
                "pending": [{
                    "id": format!("call-extra-{index}"),
                    "type": "function",
                    "function": {
                        "name": tool,
                        "arguments": args.to_string()
                    }
                }],
                "checkpoint": [],
                "process": [{"seq": 1, "tools": []}],
                "toolFailures": {},
                "citations": [],
                "computerMode": false
            });
            runtime.store().put("runs", object(&extra_run)).unwrap();
            let properties = match tool {
                "builtin_text_convert" => {
                    json!({"text": {"type": "string"}, "operation": {"type": "string"}})
                }
                "builtin_hash" => {
                    json!({"text": {"type": "string"}, "operation": {"type": "string"}})
                }
                _ => json!({"token": {"type": "string"}}),
            };
            let required = match tool {
                "builtin_text_convert" | "builtin_hash" => json!(["text", "operation"]),
                _ => json!(["token"]),
            };
            let catalog = vec![json!({
                "name": tool,
                "risk": 0,
                "idempotent": true,
                "sensitive": matches!(tool, "builtin_hash" | "builtin_jwt"),
                "parameters": {
                    "type": "object",
                    "properties": properties,
                    "required": required,
                    "additionalProperties": false
                }
            })];
            runtime
                .consume_tool_calls(&mut extra_run, &catalog, &crate::PureToolExecutor)
                .await
                .unwrap();
            let saved = runtime.store().require("runs", &run_id).unwrap();
            let receipt = runtime
                .store()
                .list("receipts")
                .unwrap()
                .into_iter()
                .find(|receipt| receipt["runId"] == json!(run_id))
                .unwrap();
            assert_eq!(receipt["result"], item["receipt"]);
            let checkpoint: Value =
                serde_json::from_str(saved["checkpoint"][0]["content"].as_str().unwrap()).unwrap();
            assert_eq!(checkpoint["result"], item["checkpoint"]);
        }
        let workspace_executor =
            crate::WorkspaceToolExecutor::new(directory.join("workspace"), false, false, true);
        for (index, item) in baseline["workspace"].as_array().unwrap().iter().enumerate() {
            let tool = item["tool"].as_str().unwrap();
            let args = item["args"].clone();
            let run_id = format!("rust-workspace-{index}");
            let mut workspace_run = json!({
                "id": run_id,
                "kind": "chat",
                "status": "running",
                "accessMode": "ask",
                "agentId": "assistant",
                "agent": {"name": "通用助手", "tools": [tool]},
                "settings": {"maxToolCalls": 8, "toolLoading": "all", "toolTimeoutMs": 0},
                "pending": [{
                    "id": format!("call-workspace-{index}"),
                    "type": "function",
                    "function": {"name": tool, "arguments": args.to_string()}
                }],
                "checkpoint": [],
                "process": [{"seq": 1, "tools": []}],
                "toolFailures": {},
                "citations": [],
                "computerMode": false
            });
            runtime.store().put("runs", object(&workspace_run)).unwrap();
            let (properties, required) = if tool == "builtin_list_files" {
                (json!({"path": {"type": "string"}}), json!([]))
            } else {
                (
                    json!({
                        "path": {"type": "string"},
                        "offset": {"type": "number"},
                        "limit": {"type": "number"}
                    }),
                    json!(["path"]),
                )
            };
            let catalog = vec![json!({
                "name": tool,
                "risk": 0,
                "idempotent": true,
                "parameters": {
                    "type": "object",
                    "properties": properties,
                    "required": required,
                    "additionalProperties": false
                }
            })];
            runtime
                .consume_tool_calls(&mut workspace_run, &catalog, &workspace_executor)
                .await
                .unwrap();
            let saved = runtime.store().require("runs", &run_id).unwrap();
            let receipt = runtime
                .store()
                .list("receipts")
                .unwrap()
                .into_iter()
                .find(|receipt| receipt["runId"] == json!(run_id))
                .unwrap();
            assert_eq!(receipt["result"], item["receipt"]);
            let checkpoint: Value =
                serde_json::from_str(saved["checkpoint"][0]["content"].as_str().unwrap()).unwrap();
            assert_eq!(checkpoint["result"], item["checkpoint"]);
        }
        let rust_workspace = directory.join("rust-workspace");
        fs::create_dir_all(&rust_workspace).unwrap();
        let writer = crate::WorkspaceToolExecutor::new(&rust_workspace, false, false, true);
        let write_tool = json!({"name": "builtin_write_file"});
        let edit_tool = json!({"name": "builtin_edit_file"});
        let create_args = Map::from_iter([
            ("path".into(), json!("nested/node.txt")),
            ("content".into(), json!("第一行\n第二行")),
        ]);
        let created = writer
            .execute(&json!({}), &write_tool, &create_args)
            .await
            .output;
        assert_eq!(created, baseline["write"]["create"]);
        let append_args = Map::from_iter([
            ("path".into(), json!("nested/node.txt")),
            ("content".into(), json!("\n第三行")),
            ("append".into(), json!(true)),
        ]);
        let appended = writer
            .execute(&json!({}), &write_tool, &append_args)
            .await
            .output;
        assert_eq!(appended, baseline["write"]["append"]);
        let edit_args = Map::from_iter([
            ("path".into(), json!("nested/node.txt")),
            ("oldText".into(), json!("第二行")),
            ("newText".into(), json!("第二段")),
        ]);
        let edited = writer
            .execute(&json!({}), &edit_tool, &edit_args)
            .await
            .output;
        assert_eq!(edited, baseline["write"]["edit"]);
        assert_eq!(
            fs::read_to_string(rust_workspace.join("nested/node.txt")).unwrap(),
            "第一行\n第二段\n第三行"
        );
        let api_docs = crate::PureToolExecutor
            .execute(
                &json!({}),
                &json!({"name": "builtin_api_docs"}),
                &Map::from_iter([("query".into(), json!(" DeepSeek "))]),
            )
            .await
            .output;
        assert_eq!(api_docs, baseline["apiDocs"]);

        let render_workspace = directory.join("rust-render-workspace");
        fs::create_dir_all(&render_workspace).unwrap();
        fs::write(
            render_workspace.join("frame.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#2563eb"/><circle cx="200" cy="150" r="60" fill="white"/></svg>"##,
        )
        .unwrap();
        let render = crate::WorkspaceToolExecutor::new(&render_workspace, false, false, true)
            .execute(
                &json!({}),
                &json!({"name": "builtin_render_preview"}),
                &Map::from_iter([
                    ("path".into(), json!("frame.svg")),
                    ("out".into(), json!("preview.png")),
                    ("width".into(), json!(400)),
                    ("height".into(), json!(300)),
                    ("timeMs".into(), json!(0)),
                ]),
            )
            .await
            .output;
        assert_eq!(render, baseline["renderPreview"]);

        let command_workspace = directory.join("rust-command-workspace");
        fs::create_dir_all(&command_workspace).unwrap();
        fs::write(
            command_workspace.join("tool-command.js"),
            [
                "const fs = require(\"node:fs\");",
                "fs.writeFileSync(\"made.txt\", \"ok\");",
                "if (process.env.NEXCORE_TEST_SECRET) {",
                "  process.stderr.write(\"secret leaked\");",
                "  process.exit(9);",
                "}",
                "process.stdout.write(\"hello from command\");",
                "process.stderr.write(\"warn\");",
                "process.exit(7);",
            ]
            .join("\n"),
        )
        .unwrap();
        let command_executor =
            crate::WorkspaceToolExecutor::new(&command_workspace, false, false, true);
        let command_args = Map::from_iter([
            ("command".into(), json!("node tool-command.js")),
            ("cwd".into(), json!(".")),
            ("timeoutMs".into(), json!(10_000)),
        ]);
        let command = command_executor
            .execute(
                &json!({}),
                &json!({"name": "builtin_run_command"}),
                &command_args,
            )
            .await
            .output;
        let changed_files = command["changedFiles"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                json!({
                    "path": row["path"].as_str().unwrap().replace('\\', "/"),
                    "added": row["added"],
                    "removed": row["removed"],
                    "bytes": row["bytes"]
                })
            })
            .collect::<Vec<_>>();
        assert_eq!(
            json!({
                "command": command["command"],
                "cwd": command["cwd"],
                "exitCode": command["exitCode"],
                "timedOut": command["timedOut"],
                "stdout": command["stdout"],
                "stderr": command["stderr"],
                "note": command["note"],
                "changedFiles": changed_files
            }),
            baseline["command"]
        );

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let fixture = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0_u8; 2048];
                let count = socket.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..count]);
                if request.starts_with("POST /search ") {
                    let body = r#"{
                        "results": [
                            {
                                "title": "Rust",
                                "url": "https://example.com/rust",
                                "publishedDate": "2026-11-23T12:00:00Z",
                                "author": "Ferris",
                                "highlights": [" one \n two ", "second", "third"]
                            },
                            {
                                "title": "",
                                "url": "https://example.com/second",
                                "highlights": []
                            }
                        ]
                    }"#;
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    socket.write_all(response.as_bytes()).await.unwrap();
                } else if request.starts_with("GET /start ") {
                    socket
                        .write_all(
                            b"HTTP/1.1 302 Found\r\nLocation: /page\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await
                        .unwrap();
                } else {
                    let body = "<html><style>x</style><body>Hello &amp; <b>world</b><script>bad()</script></body></html>";
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    socket.write_all(response.as_bytes()).await.unwrap();
                }
            }
        });
        let mut fetched =
            crate::network_tools::fetch(&format!("http://{address}/start"), Some(500.0), true)
                .await
                .unwrap();
        fetched["url"] = json!(
            fetched["url"]
                .as_str()
                .unwrap()
                .replace(&format!("http://{address}"), "http://fixture")
        );
        assert_eq!(fetched, baseline["webFetch"]);

        let search_executor =
            crate::WorkspaceToolExecutor::new(&rust_workspace, false, false, true)
                .with_network(true, true)
                .with_search(format!("http://{address}"), "secret");
        let searched = search_executor
            .execute(
                &json!({}),
                &json!({"name": "builtin_web_search"}),
                &Map::from_iter([
                    ("query".into(), json!(" rust ")),
                    ("count".into(), json!(1)),
                    ("freshness".into(), json!("day")),
                    ("domains".into(), json!("example.com, docs.rs")),
                ]),
            )
            .await
            .output;
        assert_eq!(searched, baseline["webSearch"]);
        fixture.await.unwrap();

        let review = writer
            .execute(
                &json!({}),
                &json!({"name": "builtin_review_rules"}),
                &Map::from_iter([(
                    "files".into(),
                    json!("src/a.ts\nREADME.md,lib/x.rs src/a.ts"),
                )]),
            )
            .await
            .output;
        assert_eq!(review, baseline["reviewRules"]);

        let git_executor =
            crate::WorkspaceToolExecutor::new(directory.join("git-workspace"), false, false, true);
        let git_diff = git_executor
            .execute(
                &json!({}),
                &json!({"name": "builtin_git_diff"}),
                &Map::from_iter([("scope".into(), json!("workspace"))]),
            )
            .await
            .output;
        assert_eq!(git_diff, baseline["gitDiff"]);

        let mut kb_run = json!({
            "id": "rust-kb-run",
            "kind": "chat",
            "status": "running",
            "accessMode": "ask",
            "agentId": "assistant",
            "agent": {"name": "通用助手", "tools": ["builtin_kb_search"]},
            "settings": {"maxToolCalls": 8, "toolLoading": "all", "toolTimeoutMs": 0},
            "pending": [{
                "id": "call-kb",
                "type": "function",
                "function": {
                    "name": "builtin_kb_search",
                    "arguments": serde_json::to_string(&json!({"query": "nexcore-kb-alpha"})).unwrap()
                }
            }],
            "checkpoint": [],
            "process": [{"seq": 1, "tools": []}],
            "toolFailures": {},
            "citations": [],
            "computerMode": false
        });
        runtime.store().put("runs", object(&kb_run)).unwrap();
        let kb_catalog = vec![json!({
            "name": "builtin_kb_search",
            "risk": 0,
            "idempotent": true,
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
                "additionalProperties": false
            }
        })];
        runtime
            .consume_tool_calls(&mut kb_run, &kb_catalog, &Slow)
            .await
            .unwrap();
        let saved_kb = runtime.store().require("runs", "rust-kb-run").unwrap();
        let kb_receipt = runtime
            .store()
            .list("receipts")
            .unwrap()
            .into_iter()
            .find(|receipt| receipt["runId"] == json!("rust-kb-run"))
            .unwrap();
        assert_eq!(
            json!({
                "receiptResult": kb_receipt["result"],
                "checkpointResult": serde_json::from_str::<Value>(
                    saved_kb["checkpoint"][0]["content"].as_str().unwrap()
                ).unwrap()["result"],
                "citations": saved_kb["citations"]
            }),
            baseline["kb"]
        );

        let store_run = json!({"id": "store-run", "files": ["file-1"]});
        let store_tool = |name: &str, args: Map<String, Value>| {
            crate::store_tools::execute(runtime.store(), &store_run, name, &args)
                .unwrap()
                .unwrap()
                .unwrap()
        };
        let store_tools = json!({
            "memory": store_tool(
                "builtin_memory_search",
                Map::from_iter([("query".into(), json!("蓝白"))])
            ),
            "upload": store_tool(
                "builtin_read_upload",
                Map::from_iter([
                    ("id".into(), json!("file-1")),
                    ("offset".into(), json!(2)),
                    ("limit".into(), json!(200))
                ])
            ),
            "context": store_tool(
                "builtin_context_ref",
                Map::from_iter([("receipt".into(), json!("store-run:ref"))])
            ),
            "skillBody": store_tool(
                "builtin_skill_read",
                Map::from_iter([("skill".into(), json!("测试技能"))])
            ),
            "skillResource": store_tool(
                "builtin_skill_read",
                Map::from_iter([
                    ("skill".into(), json!("测试技能")),
                    ("path".into(), json!("refs/a.md"))
                ])
            )
        });
        assert_eq!(store_tools, baseline["storeTools"]);

        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let xerj_fixture = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0_u8; 4096];
                let count = socket.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..count]);
                let body = if request.contains("_hub") {
                    r#"{"corpora":[{"slug":"repo","best_score":3.5,"licence_spdx":"MIT","best_hit":{"file":"src/lib.rs","line":"12","text":"hub passage","licence_warning":"check notice"}}]}"#
                } else {
                    r#"{"hits":{"hits":[{"_index":"ax-code","_id":"doc-1","_score":2.5,"_source":{"path":"src/main.rs","text":"local passage","start_line":"7"}}]}}"#
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let config = runtime.store().get("xerj", "config").unwrap().unwrap();
        let mut config = object(&config);
        config.insert("baseUrl".into(), json!(format!("http://{address}")));
        runtime.store().put("xerj", config).unwrap();
        let xerj = json!({
            "local": crate::xerj_tools::search(
                runtime.store(),
                &Map::from_iter([("query".into(), json!("main"))])
            ).await.unwrap(),
            "hub": crate::xerj_tools::search(
                runtime.store(),
                &Map::from_iter([
                    ("query".into(), json!("hub")),
                    ("mode".into(), json!("hub"))
                ])
            ).await.unwrap()
        });
        assert_eq!(xerj, baseline["xerj"]);
        xerj_fixture.await.unwrap();
    }
}
