use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use core_runtime_rs::{LocalToolExecutor, ToolExecution, ToolExecutor};
use core_store_rs::Store;
use rmcp::ServiceExt;
use rmcp::model::{CallToolRequestParams, ContentBlock};
use rmcp::transport::{
    StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use url::Url;

struct Binding {
    name: String,
    server_id: String,
    server_name: String,
    server_url: String,
    remote_name: String,
    description: String,
    properties: Map<String, Value>,
    required: Vec<Value>,
    enabled: bool,
}

fn bindings(store: &Store) -> Vec<Binding> {
    let source_enabled = store
        .get("tool_sources", "mcp")
        .ok()
        .flatten()
        .and_then(|record| record.get("enabled").and_then(Value::as_bool))
        != Some(false);
    store
        .list("mcp_servers")
        .unwrap_or_default()
        .into_iter()
        .flat_map(|server| {
            let server_id = server
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let server_name = server
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let server_url = server
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let server_enabled =
                source_enabled && server.get("enabled").and_then(Value::as_bool) == Some(true);
            server
                .get("tools")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter_map(move |remote| {
                    let remote_name = remote.get("name").and_then(Value::as_str)?.to_string();
                    let slug = format!("mcp_{server_id}_{remote_name}")
                        .chars()
                        .map(|character| {
                            if character.is_ascii_alphanumeric() || matches!(character, '_' | '-') {
                                character
                            } else {
                                '_'
                            }
                        })
                        .take(55)
                        .collect::<String>();
                    let digest = digest(
                        "mcp-tool",
                        &json!({"remote": remote_name, "server": server_id}),
                    );
                    let properties = remote
                        .get("inputSchema")
                        .and_then(|schema| schema.get("properties"))
                        .and_then(Value::as_object)
                        .map(|properties| {
                            properties
                                .iter()
                                .map(|(key, value)| {
                                    let property = value.as_object().cloned().unwrap_or_default();
                                    let kind = property
                                        .get("type")
                                        .and_then(Value::as_str)
                                        .filter(|kind| {
                                            matches!(
                                                *kind,
                                                "string"
                                                    | "number"
                                                    | "integer"
                                                    | "boolean"
                                                    | "array"
                                                    | "object"
                                            )
                                        })
                                        .unwrap_or("string");
                                    let mut output = Map::new();
                                    output.insert("type".into(), json!(kind));
                                    output.insert(
                                        "description".into(),
                                        json!(
                                            property
                                                .get("description")
                                                .and_then(Value::as_str)
                                                .unwrap_or("由 MCP 服务声明")
                                        ),
                                    );
                                    if let Some(values) =
                                        property.get("enum").and_then(Value::as_array).filter(
                                            |values| values.iter().all(|value| value.is_string()),
                                        )
                                    {
                                        output.insert("enum".into(), Value::Array(values.clone()));
                                    }
                                    (key.clone(), Value::Object(output))
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let required = remote
                        .get("inputSchema")
                        .and_then(|schema| schema.get("required"))
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(Value::as_str)
                                .map(|value| json!(value))
                                .collect()
                        })
                        .unwrap_or_default();
                    Some(Binding {
                        name: format!("{slug}_{}", &digest[..8]),
                        server_id: server_id.clone(),
                        server_name: server_name.clone(),
                        server_url: server_url.clone(),
                        remote_name,
                        description: remote
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("上游未提供说明")
                            .to_string(),
                        properties,
                        required,
                        enabled: server_enabled
                            && remote.get("allowed").and_then(Value::as_bool) == Some(true),
                    })
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

pub(crate) fn append_granted_tools(
    store: &Store,
    agent_tools: &HashSet<&str>,
    output: &mut Vec<Value>,
) {
    output.extend(
        bindings(store)
            .into_iter()
            .filter(|binding| binding.enabled && agent_tools.contains(binding.name.as_str()))
            .map(|binding| {
                json!({
                    "name": binding.name,
                    "id": format!("mcp.{}.{}", binding.server_name, binding.remote_name),
                    "group": binding.server_name,
                    "description": binding.description,
                    "properties": binding.properties,
                    "required": binding.required,
                    "risk": 2,
                    "sensitive": false,
                    "source": "mcp"
                })
            }),
    );
}

pub(crate) async fn execute(
    store: &Store,
    name: &str,
    arguments: Map<String, Value>,
) -> Result<Value, String> {
    let binding = bindings(store)
        .into_iter()
        .find(|binding| binding.name == name)
        .ok_or_else(|| "UNKNOWN_TOOL:MCP 工具不存在".to_string())?;
    if !binding.enabled {
        return Err("TOOL_SOURCE_DISABLED:这个 MCP 工具尚未获得执行授权".into());
    }
    let network = store
        .settings()
        .ok()
        .and_then(|settings| settings.get("network").and_then(Value::as_bool))
        == Some(true);
    let url = validate_url(&binding.server_url, network)?;
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(url.to_string()),
    );
    let client = tokio::time::timeout(Duration::from_secs(15), ().serve(transport))
        .await
        .map_err(|_| "MCP_CONNECT_TIMEOUT:MCP 服务握手超时".to_string())?
        .map_err(|error| format!("MCP_UNREACHABLE:{error}"))?;
    let result = tokio::time::timeout(
        Duration::from_secs(30),
        client.call_tool(
            CallToolRequestParams::new(binding.remote_name.clone()).with_arguments(arguments),
        ),
    )
    .await
    .map_err(|_| "MCP_TIMEOUT:MCP 工具调用超过 30 秒".to_string())?
    .map_err(|error| format!("MCP_TOOL_ERROR:{error}"))?;
    let content = result.content.iter().map(content_block).collect::<Vec<_>>();
    let output = json!({
        "server": binding.server_name,
        "tool": binding.remote_name,
        "content": content,
        "structuredContent": result.structured_content
    });
    let _ = client.cancel().await;
    if result.is_error == Some(true) {
        let text = content
            .iter()
            .filter(|item| item.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n");
        let text = text.chars().take(2000).collect::<String>();
        return Err(format!(
            "MCP_TOOL_ERROR:{}",
            if text.is_empty() {
                "MCP 工具返回失败"
            } else {
                &text
            }
        ));
    }
    let _ = binding.server_id;
    Ok(output)
}

pub(crate) async fn test_server(store: &Store, server_id: &str) -> Result<Value, String> {
    let config = store
        .get("mcp_servers", server_id)?
        .ok_or_else(|| "NOT_FOUND:请求的记录不存在".to_string())?;
    let raw_url = config.get("url").and_then(Value::as_str).unwrap_or("");
    let network = store
        .settings()
        .ok()
        .and_then(|settings| settings.get("network").and_then(Value::as_bool))
        == Some(true);
    let url = validate_url(raw_url, network)?;
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(url.to_string()),
    );
    let client = tokio::time::timeout(Duration::from_secs(12), ().serve(transport))
        .await
        .map_err(|_| "MCP_CONNECT_TIMEOUT:MCP 服务握手超时".to_string())?
        .map_err(|error| format!("MCP_UNREACHABLE:{error}"))?;
    let tools = tokio::time::timeout(Duration::from_secs(12), client.list_tools(None))
        .await
        .map_err(|_| "MCP_TIMEOUT:MCP 工具目录读取超时".to_string())?
        .map_err(|error| format!("MCP_HTTP:{error}"))?;
    let previous = config
        .get("tools")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let tool_rows = tools
        .tools
        .into_iter()
        .map(|tool| {
            let allowed = previous.iter().any(|item| {
                item.get("name").and_then(Value::as_str) == Some(tool.name.as_ref())
                    && item.get("allowed").and_then(Value::as_bool) == Some(true)
            });
            json!({
                "name": tool.name,
                "description": tool.description,
                "inputSchema": tool.input_schema,
                "allowed": allowed
            })
        })
        .collect::<Vec<_>>();
    let mut next = config.as_object().cloned().unwrap_or_default();
    next.insert("status".into(), json!("connected"));
    next.insert("tools".into(), Value::Array(tool_rows));
    next.insert(
        "catalogRevision".into(),
        json!(uuid::Uuid::new_v4().to_string()),
    );
    next.insert(
        "checkedAt".into(),
        json!(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis())
                .unwrap_or(0)
        ),
    );
    let saved = store.put("mcp_servers", next)?;
    let _ = client.cancel().await;
    Ok(saved)
}

fn content_block(block: &ContentBlock) -> Value {
    match block {
        ContentBlock::Text(text) => json!({
            "type": "text",
            "text": text.text.chars().take(20_000).collect::<String>()
        }),
        ContentBlock::Image(image) => json!({
            "type": "image",
            "mimeType": image.mime_type,
            "bytes": decoded_bytes(&image.data)
        }),
        ContentBlock::Audio(audio) => json!({
            "type": "audio",
            "mimeType": audio.mime_type,
            "bytes": decoded_bytes(&audio.data)
        }),
        ContentBlock::Resource(resource) => json!({
            "type": "resource",
            "resource": serde_json::to_value(&resource.resource).unwrap_or(Value::Null)
        }),
        ContentBlock::ResourceLink(resource) => json!({
            "type": "resource",
            "resource": serde_json::to_value(resource).unwrap_or(Value::Null)
        }),
        _ => json!({"type": "unknown"}),
    }
}

fn decoded_bytes(data: &str) -> usize {
    base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map(|value| value.len())
        .unwrap_or_else(|_| data.len())
}

fn validate_url(raw: &str, network: bool) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "MCP_URL:MCP 地址必须是完整 URL".to_string())?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "::1"));
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !(url.scheme() == "https" || (loopback && url.scheme() == "http"))
    {
        return Err("MCP_URL:MCP 远程地址必须使用 HTTPS，且不能包含凭据或片段".into());
    }
    if !network && !loopback {
        return Err("NETWORK_DISABLED:隐私模式禁止访问远程 MCP 服务".into());
    }
    Ok(url)
}

fn digest(name: &str, args: &Value) -> String {
    let canonical = args
        .as_object()
        .map(|object| {
            let mut keys = object.keys().collect::<Vec<_>>();
            keys.sort();
            let mut sorted = Map::new();
            for key in keys {
                sorted.insert(key.clone(), object[key].clone());
            }
            Value::Object(sorted)
        })
        .unwrap_or(Value::Null);
    let mut hasher = Sha256::new();
    hasher.update(name.as_bytes());
    hasher.update(serde_json::to_string(&canonical).unwrap_or_default());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(crate) struct McpToolExecutor {
    pub(crate) inner: LocalToolExecutor,
    pub(crate) store: Arc<Store>,
}

#[async_trait]
impl ToolExecutor for McpToolExecutor {
    async fn execute(&self, run: &Value, tool: &Value, args: &Map<String, Value>) -> ToolExecution {
        let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
        if !name.starts_with("mcp_") {
            return self.inner.execute(run, tool, args).await;
        }
        let started = std::time::Instant::now();
        let output = match execute(&self.store, name, args.clone()).await {
            Ok(output) => output,
            Err(error) => json!({"error": error}),
        };
        ToolExecution {
            output,
            duration_ms: started.elapsed().as_millis() as i64,
        }
    }
}
