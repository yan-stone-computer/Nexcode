use std::collections::BTreeMap;

use core_store_rs::Result;
use serde_json::{Map, Value, json};

#[derive(Clone, Debug)]
pub struct StreamDelta {
    pub kind: String,
    pub text: String,
}

#[derive(Clone, Debug)]
pub struct Completion {
    pub message: Value,
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub estimated: bool,
    pub thinking: i64,
    pub reasoning: String,
    pub finish_reason: String,
    pub bytes: usize,
}

#[derive(Default)]
struct ToolCallState {
    id: String,
    name: String,
    arguments: String,
}

pub struct SseCompletionParser {
    buffer: Vec<u8>,
    content: String,
    reasoning: String,
    input_tokens: f64,
    output_tokens: f64,
    estimated: bool,
    finished: bool,
    finish_reason: String,
    thinking: i64,
    calls: BTreeMap<u32, ToolCallState>,
    bytes: usize,
}

impl Default for SseCompletionParser {
    fn default() -> Self {
        Self {
            buffer: Vec::new(),
            content: String::new(),
            reasoning: String::new(),
            input_tokens: 0.0,
            output_tokens: 0.0,
            estimated: true,
            finished: false,
            finish_reason: "stop".into(),
            thinking: 0,
            calls: BTreeMap::new(),
            bytes: 0,
        }
    }
}

impl SseCompletionParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn feed(
        &mut self,
        chunk: &[u8],
        now_ms: i64,
        started_at_ms: i64,
    ) -> Result<Vec<StreamDelta>> {
        self.bytes += chunk.len();
        self.buffer.extend_from_slice(chunk);
        let mut deltas = Vec::new();
        while let Some((index, length)) = boundary(&self.buffer) {
            let event = self.buffer[..index].to_vec();
            self.buffer.drain(..index + length);
            let text =
                String::from_utf8(event).map_err(|_| "模型返回了无效的 UTF-8 流".to_string())?;
            let data = text
                .split('\n')
                .map(|line| line.strip_suffix('\r').unwrap_or(line))
                .filter_map(|line| line.strip_prefix("data:"))
                .map(str::trim_start)
                .collect::<Vec<_>>()
                .join("\n");
            if !data.is_empty() {
                self.receive(&data, now_ms, started_at_ms, &mut deltas)?;
            }
        }
        Ok(deltas)
    }

    pub fn finish(self) -> Result<Completion> {
        if !self.finished {
            return Err("模型连接提前关闭。已保留检查点，可手动恢复".into());
        }
        let calls = self
            .calls
            .into_values()
            .map(|call| {
                json!({
                    "id": call.id,
                    "type": "function",
                    "function": {"name": call.name, "arguments": call.arguments}
                })
            })
            .collect::<Vec<_>>();
        let mut message = Map::new();
        message.insert("role".into(), Value::String("assistant".into()));
        message.insert(
            "content".into(),
            if self.content.is_empty() {
                Value::Null
            } else {
                Value::String(self.content)
            },
        );
        if !calls.is_empty() {
            message.insert("tool_calls".into(), Value::Array(calls));
        }
        Ok(Completion {
            message: Value::Object(message),
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            estimated: self.estimated,
            thinking: self.thinking,
            reasoning: self.reasoning,
            finish_reason: self.finish_reason,
            bytes: self.bytes,
        })
    }

    fn receive(
        &mut self,
        data: &str,
        now_ms: i64,
        started_at_ms: i64,
        deltas: &mut Vec<StreamDelta>,
    ) -> Result<()> {
        if data == "[DONE]" {
            self.finished = true;
            return Ok(());
        }
        let packet: Value =
            serde_json::from_str(data).map_err(|_| "模型返回了无效的 JSON 流".to_string())?;
        if packet.get("error").is_some_and(|error| !error.is_null()) {
            return Err("模型在流式响应中报告错误".into());
        }
        if let Some(usage) = packet.get("usage") {
            self.input_tokens = number(usage.get("prompt_tokens")).unwrap_or(0.0);
            self.output_tokens = number(usage.get("completion_tokens")).unwrap_or(0.0);
            self.estimated = false;
        }
        let choice = packet
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|choices| choices.first());
        if let Some(reason) = choice
            .and_then(|choice| choice.get("finish_reason"))
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty())
        {
            if !matches!(reason, "stop" | "tool_calls" | "length") {
                return Err(format!("模型提前停止（{reason}），未标记为完成"));
            }
            self.finish_reason = reason.into();
            self.finished = true;
        }
        let delta = choice.and_then(|choice| choice.get("delta"));
        if let Some(reasoning) = delta
            .and_then(|delta| delta.get("reasoning_content"))
            .and_then(Value::as_str)
        {
            self.reasoning.push_str(reasoning);
            deltas.push(StreamDelta {
                kind: "reasoning".into(),
                text: reasoning.into(),
            });
        }
        if let Some(content) = delta
            .and_then(|delta| delta.get("content"))
            .and_then(Value::as_str)
        {
            if self.thinking == 0 {
                self.thinking = now_ms - started_at_ms;
            }
            self.content.push_str(content);
            deltas.push(StreamDelta {
                kind: "content".into(),
                text: content.into(),
            });
        }
        if let Some(parts) = delta
            .and_then(|delta| delta.get("tool_calls"))
            .and_then(Value::as_array)
        {
            for part in parts {
                let index = part
                    .get("index")
                    .and_then(Value::as_u64)
                    .filter(|index| *index <= 31)
                    .ok_or_else(|| "模型返回的工具调用数量超限".to_string())?
                    as u32;
                let call = self.calls.entry(index).or_default();
                if let Some(id) = part.get("id").and_then(Value::as_str) {
                    call.id.push_str(id);
                }
                if let Some(function) = part.get("function") {
                    if let Some(name) = function.get("name").and_then(Value::as_str) {
                        call.name.push_str(name);
                    }
                    if let Some(arguments) = function.get("arguments").and_then(Value::as_str) {
                        call.arguments.push_str(arguments);
                    }
                }
            }
        }
        Ok(())
    }
}

fn boundary(buffer: &[u8]) -> Option<(usize, usize)> {
    for index in 0..buffer.len() {
        if buffer[index..].starts_with(b"\r\n\r\n") {
            return Some((index, 4));
        }
        if buffer[index..].starts_with(b"\n\n") {
            return Some((index, 2));
        }
    }
    None
}

fn number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::complete;

    #[test]
    fn parses_reasoning_content_tools_usage_and_split_events() {
        let chunks = [
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"思\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"你",
            "好\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call\",\"function\":{\"name\":\"echo\",\"arguments\":\"{\\\"x\\\":\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"finish_reason\":\"tool_calls\",\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"1}\"}}]}}],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":5}}\n\n",
            "data: [DONE]\n\n",
        ];
        let mut parser = SseCompletionParser::new();
        let mut deltas = Vec::new();
        for chunk in chunks {
            deltas.extend(parser.feed(chunk.as_bytes(), 50, 10).unwrap());
        }
        let completion = parser.finish().unwrap();
        assert_eq!(completion.message["content"], json!("你好"));
        assert_eq!(completion.reasoning, "思");
        assert_eq!(completion.input_tokens, 4.0);
        assert_eq!(completion.output_tokens, 5.0);
        assert_eq!(completion.finish_reason, "tool_calls");
        assert_eq!(
            completion.message["tool_calls"][0]["function"]["arguments"],
            json!("{\"x\":1}")
        );
        assert_eq!(
            deltas
                .iter()
                .filter(|delta| delta.kind == "content")
                .map(|delta| delta.text.as_str())
                .collect::<String>(),
            "你好"
        );
    }

    #[test]
    fn rejects_invalid_or_unfinished_streams() {
        let mut parser = SseCompletionParser::new();
        assert!(parser.feed(b"data: nope\n\n", 1, 0).is_err());
        let parser = SseCompletionParser::new();
        assert!(parser.finish().unwrap_err().contains("模型连接提前关闭"));
    }

    #[tokio::test]
    #[ignore = "run by tests/node-stream-interop.mjs against Node complete()"]
    async fn node_stream_interop() -> Result<()> {
        let directory = std::path::PathBuf::from(
            std::env::var_os("NEXCORE_STREAM_INTEROP_DIR").expect("stream interop directory"),
        );
        let baseline: Value = serde_json::from_slice(
            &std::fs::read(directory.join("stream-baseline.json")).expect("stream baseline"),
        )
        .map_err(|error| error.to_string())?;
        let mut parser = SseCompletionParser::new();
        let mut deltas = Vec::new();
        for chunk in baseline["chunks"].as_array().unwrap() {
            let bytes = chunk
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_u64)
                .map(|byte| byte as u8)
                .collect::<Vec<_>>();
            deltas.extend(parser.feed(&bytes, 10, 0)?);
        }
        let completion = parser.finish()?;
        assert_eq!(completion.message, baseline["completion"]["message"]);
        assert_eq!(
            completion.input_tokens,
            baseline["completion"]["inputTokens"].as_f64().unwrap()
        );
        assert_eq!(
            completion.output_tokens,
            baseline["completion"]["outputTokens"].as_f64().unwrap()
        );
        assert_eq!(
            completion.estimated,
            baseline["completion"]["estimated"].as_bool().unwrap()
        );
        assert_eq!(
            completion.reasoning,
            baseline["completion"]["reasoning"].as_str().unwrap()
        );
        assert_eq!(
            completion.finish_reason,
            baseline["completion"]["finishReason"].as_str().unwrap()
        );
        assert_eq!(
            completion.bytes,
            baseline["completion"]["bytes"].as_u64().unwrap() as usize
        );
        assert_eq!(
            deltas
                .iter()
                .map(|delta| json!({"kind": delta.kind, "text": delta.text}))
                .collect::<Vec<_>>(),
            baseline["deltas"].as_array().unwrap().clone()
        );

        let provider = json!({
            "id": "local-stream",
            "name": "Local Stream",
            "baseUrl": std::env::var("NEXCORE_STREAM_INTEROP_URL")
                .expect("stream interop url"),
            "model": "test-model",
            "enabled": true,
            "keyEnv": "",
            "builtin": false,
            "capabilities": ["chat"]
        });
        let response = complete(
            &provider,
            &[json!({"role": "user", "content": "hi"})],
            &[],
            4096.0,
            true,
            None,
        )
        .await?;
        assert_eq!(
            response.completion.message,
            baseline["completion"]["message"]
        );
        assert_eq!(
            response.completion.input_tokens,
            baseline["completion"]["inputTokens"].as_f64().unwrap()
        );
        assert_eq!(
            response.completion.output_tokens,
            baseline["completion"]["outputTokens"].as_f64().unwrap()
        );
        assert_eq!(
            response.completion.finish_reason,
            baseline["completion"]["finishReason"].as_str().unwrap()
        );
        assert_eq!(
            response
                .deltas
                .iter()
                .map(|delta| json!({"kind": delta.kind, "text": delta.text}))
                .collect::<Vec<_>>(),
            baseline["deltas"].as_array().unwrap().clone()
        );
        Ok(())
    }
}
