use std::path::PathBuf;
use std::sync::LazyLock;

use axum::Router;
use axum::body::to_bytes;
use axum::extract::{Path, Query, Request, State};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use axum::routing::any;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::original;
use crate::units::direct;

static SENSITIVE_MEMORY: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"-----BEGIN [A-Z ]*PRIVATE KEY-----", "私钥内容"),
        (r"\b(?:sk|rk|pk|ghp|glpat)[-_][A-Za-z0-9_-]{16,}\b", "疑似 API 密钥"),
        (
            r"(?i)(?:api[_-]?key|secret|passwd|password|access[_-]?token|authorization|bearer)\s*[:=]\s*\S+",
            "疑似凭据键值对",
        ),
        (
            r"(?:密码|口令|密钥|身份证|银行卡|社保号|护照号)\s*[:：=]?\s*\S{4,}",
            "疑似凭据或个人身份信息",
        ),
        (r"\b\d{16,19}\b", "疑似银行卡号"),
        (r"\b1[3-9]\d{9}\b", "疑似手机号"),
        (r"\b[\w.+-]+@[\w-]+\.[\w.]{2,}\b", "疑似邮箱地址"),
    ]
    .into_iter()
    .map(|(pattern, reason)| (Regex::new(pattern).expect("memory sensitivity regex"), reason))
    .collect()
});
static MEMORY_FILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(?:[\w\u{4e00}-\u{9fa5}.-]+/)+[\w\u{4e00}-\u{9fa5}.-]+\.[a-z0-9]{1,6}\b|\b[\w-]+\.(?:md|txt|json|log|ts|tsx|js|mjs|py|html|csv|xlsx|pdf|png)\b"#,
    )
    .expect("memory file regex")
});
static NON_WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\s\p{P}\p{S}]+").expect("memory normalize regex"));

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/kb", any(kb_root))
        .route("/api/kb/{id}", any(kb_item))
        .route("/api/kb/{id}/{action}", any(kb_action))
        .route("/api/memory", any(memory_root))
        .route("/api/memory/", any(memory_root))
        .route("/api/memory/{id}", any(memory_item))
        .route("/api/tools/catalog", any(tools_catalog))
        .route("/api/tools/sources/{source}", any(tools_source))
        .route("/api/mcp/servers", any(mcp_servers))
        .route("/api/mcp/servers/{*rest}", any(mcp_servers))
        .route("/api/workflows", any(workflows))
        .route("/api/workflows/{*rest}", any(workflows))
        .route("/api/crews", any(workflows))
        .route("/api/crews/{*rest}", any(workflows))
        .route("/api/push/subscribe", any(push_subscribe))
        .route("/api/push/unsubscribe", any(push_unsubscribe))
        .route("/api/export", any(export))
}

async fn push_subscribe(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let device_id = request
        .headers()
        .get("x-nexcore-mobile-device")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let Some(input) = json_body(request).await else {
        return invalid_json();
    };
    let subscription = input
        .get("subscription")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let endpoint = subscription
        .get("endpoint")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 1500);
    let Some(endpoint) = endpoint else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "Push endpoint 须为 1–1500 个字符",
        );
    };
    let Ok(url) = url::Url::parse(endpoint) else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_PUSH_ENDPOINT",
            "Push endpoint 必须是有效 URL",
        );
    };
    if url.scheme() != "https" {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_PUSH_ENDPOINT",
            "Web Push endpoint 必须使用 HTTPS",
        );
    }
    let keys = subscription
        .get("keys")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let p256dh = keys
        .get("p256dh")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 500);
    let auth = keys
        .get("auth")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 500);
    let (Some(p256dh), Some(auth)) = (p256dh, auth) else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "Push p256dh 与 auth 不能为空",
        );
    };
    let id = format!("push-{}", &hash(endpoint.to_string())[..24]);
    let record = Map::from_iter([
        ("id".into(), json!(id)),
        ("endpoint".into(), json!(endpoint)),
        ("keys".into(), json!({"p256dh": p256dh, "auth": auth})),
        ("deviceId".into(), json!(device_id)),
        ("createdAt".into(), json!(now_ms())),
        ("lastError".into(), json!("")),
    ]);
    let store = state.runtime.store();
    let saved = match store.put("push_subscriptions", record) {
        Ok(saved) => saved,
        Err(error) => return local_error(&error),
    };
    let _ = store.event(
        "audit",
        "push.subscribed",
        json!({"subscriptionId": id, "deviceId": device_id}),
    );
    direct::json_response(direct::envelope(saved))
}

async fn push_unsubscribe(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::DELETE || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let device_id = request
        .headers()
        .get("x-nexcore-mobile-device")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let Some(input) = json_body(request).await else {
        return invalid_json();
    };
    let Some(endpoint) = input.get("endpoint").and_then(Value::as_str) else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "Push endpoint 须为 1–1500 个字符",
        );
    };
    let id = format!("push-{}", &hash(endpoint.to_string())[..24]);
    let store = state.runtime.store();
    if let Err(error) = store.remove("push_subscriptions", &id) {
        return local_error(&error);
    }
    let _ = store.event(
        "audit",
        "push.unsubscribed",
        json!({"subscriptionId": id, "deviceId": device_id}),
    );
    direct::json_response(direct::envelope(json!({"removed": id})))
}

async fn export(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let store = state.runtime.store();
    let Ok(runs) = store.list("runs") else {
        return local_error("读取运行记录失败");
    };
    let data = json!({
        "exportedAt": chrono::Utc::now().to_rfc3339(),
        "version": env!("CARGO_PKG_VERSION"),
        "sessions": store.list("sessions").unwrap_or_default(),
        "messages": store.list("messages").unwrap_or_default(),
        "agents": store.list("agents").unwrap_or_default(),
        "workflows": store.list("workflows").unwrap_or_default(),
        "memories": store.list("memory").unwrap_or_default(),
        "runs": runs.into_iter().map(direct::public_run).collect::<Vec<_>>(),
        "usage": store.list("usage").unwrap_or_default(),
        "contextVersions": store.list("context_versions").unwrap_or_default()
    });
    direct::json_response(direct::envelope(redact_export(data)))
}

fn redact_export(value: Value) -> Value {
    match value {
        Value::Array(values) => Value::Array(values.into_iter().map(redact_export).collect()),
        Value::Object(values) => Value::Object(
            values
                .into_iter()
                .map(|(key, value)| {
                    let lower = key.to_ascii_lowercase();
                    let secret = [
                        "apikey",
                        "api_key",
                        "token",
                        "secret",
                        "password",
                        "authorization",
                    ]
                    .iter()
                    .any(|name| lower.contains(name));
                    (
                        key,
                        if secret {
                            json!("[REDACTED]")
                        } else {
                            redact_export(value)
                        },
                    )
                })
                .collect(),
        ),
        value => value,
    }
}

async fn workflows(State(state): State<AppState>, request: Request) -> Response {
    if !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let path = request.uri().path();
    let (collection, prefix) = if path == "/api/workflows" || path.starts_with("/api/workflows/") {
        ("workflows", "/api/workflows")
    } else {
        ("crews", "/api/crews")
    };
    let parts = path
        .strip_prefix(prefix)
        .unwrap_or("")
        .trim_matches('/')
        .split('/')
        .filter(|part| !part.is_empty())
        .map(|part| {
            percent_encoding::percent_decode_str(part)
                .decode_utf8_lossy()
                .into_owned()
        })
        .collect::<Vec<_>>();
    let store = state.runtime.store();
    if parts.is_empty() {
        return match request.method().clone() {
            Method::GET => match store.list(collection) {
                Ok(items) => direct::json_response(direct::envelope(Value::Array(items))),
                Err(error) => local_error(&error),
            },
            Method::POST => save_workflow(state, collection, None, request).await,
            _ => original::proxy(State(state), request).await,
        };
    }
    let id = &parts[0];
    if parts.get(1).is_some_and(|action| action == "run") && request.method() == Method::POST {
        return run_workflow(state, collection, id, request).await;
    }
    if parts.get(1).is_some_and(|action| action == "nodes")
        && parts.get(3).is_some_and(|action| action == "trial")
        && request.method() == Method::POST
    {
        let Some(index) = parts.get(2).and_then(|value| value.parse::<usize>().ok()) else {
            return direct::error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "节点序号超出范围",
            );
        };
        let Some(input) = json_body(request).await else {
            return invalid_json();
        };
        let Some(definition) = store.get(collection, id).ok().flatten() else {
            return not_found();
        };
        let from = input
            .get("from")
            .and_then(|value| {
                value
                    .as_f64()
                    .or_else(|| value.as_str().and_then(|value| value.parse::<f64>().ok()))
            })
            .map(|value| value.max(0.0) as usize)
            .unwrap_or(index);
        if from > index {
            return direct::error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "起始节点序号不能晚于目标节点",
            );
        }
        let sample = input
            .get("input")
            .and_then(Value::as_str)
            .unwrap_or("样本输入")
            .chars()
            .take(20_000)
            .collect::<String>();
        let previous = input
            .get("previous")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(20_000)
            .collect::<String>();
        let provider = input
            .get("providerId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        return match crate::units::chat::workflow_node_trial(
            &state,
            &definition,
            index,
            sample,
            previous,
            provider,
            from,
        )
        .await
        {
            Ok(result) => direct::json_response(direct::envelope(result)),
            Err(error) => {
                direct::error_response(StatusCode::BAD_REQUEST, "INVALID_WORKFLOW", &error)
            }
        };
    }
    if parts.get(1).is_some_and(|action| action == "nodes")
        || (parts.get(1).is_some_and(|action| action == "versions") && parts.len() > 2)
    {
        return original::proxy(State(state), request).await;
    }
    if parts.get(1).is_some_and(|action| action == "versions") && request.method() == Method::GET {
        let versions = match store.list("workflow_versions") {
            Ok(versions) => versions,
            Err(error) => return local_error(&error),
        };
        let mut items = versions
            .into_iter()
            .filter(|version| {
                version.get("workflowId").and_then(Value::as_str) == Some(id.as_str())
                    && version.get("collection").and_then(Value::as_str) == Some(collection)
            })
            .filter_map(|version| {
                let definition = version.get("definition")?;
                Some(json!({
                    "id": version.get("id").cloned().unwrap_or(Value::Null),
                    "version": definition.get("version").cloned().unwrap_or(Value::Null),
                    "name": definition.get("name").cloned().unwrap_or(Value::Null),
                    "nodes": definition.get("nodes").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
                    "createdAt": version.get("createdAt").cloned().unwrap_or(Value::Null)
                }))
            })
            .collect::<Vec<_>>();
        items.sort_by(|left, right| {
            right
                .get("version")
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                .partial_cmp(&left.get("version").and_then(Value::as_f64).unwrap_or(0.0))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        return direct::json_response(direct::envelope(Value::Array(items)));
    }
    if parts.get(1).is_some_and(|action| action == "restore") && request.method() == Method::POST {
        let Some(input) = json_body(request).await else {
            return invalid_json();
        };
        let Some(version_id) = input.get("versionId").and_then(Value::as_str) else {
            return direct::error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "版本须为 1–100 个字符",
            );
        };
        let Some(version) = store.get("workflow_versions", version_id).ok().flatten() else {
            return not_found();
        };
        if version.get("workflowId").and_then(Value::as_str) != Some(id.as_str())
            || version.get("collection").and_then(Value::as_str) != Some(collection)
        {
            return direct::error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_VERSION",
                "版本不属于此工作流",
            );
        }
        let Some(current) = store.get(collection, id).ok().flatten() else {
            return not_found();
        };
        let mut restored = version
            .get("definition")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        restored.insert("id".into(), json!(id));
        restored.insert(
            "version".into(),
            json!(
                current
                    .get("version")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
                    + 1.0
            ),
        );
        return match store.put(collection, restored.clone()) {
            Ok(saved) => {
                let _ = store.put(
                    "workflow_versions",
                    Map::from_iter([
                        ("workflowId".into(), json!(id)),
                        ("collection".into(), json!(collection)),
                        ("definition".into(), saved.clone()),
                    ]),
                );
                direct::json_response(direct::envelope(saved))
            }
            Err(error) => local_error(&error),
        };
    }
    if request.method() == Method::POST && parts.len() == 1 {
        return save_workflow(state, collection, Some(id), request).await;
    }
    original::proxy(State(state), request).await
}

async fn run_workflow(
    state: AppState,
    collection: &'static str,
    id: &str,
    request: Request,
) -> Response {
    let Some(input) = json_body(request).await else {
        return invalid_json();
    };
    let store = state.runtime.store();
    let Some(definition) = store.get(collection, id).ok().flatten() else {
        return not_found();
    };
    let Some(message) = input
        .get("message")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 40_000)
    else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "任务输入须为 1–40000 个字符",
        );
    };
    let node_ids = definition
        .get("nodes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|node| node.get("id").and_then(Value::as_str))
        .collect::<std::collections::HashSet<_>>();
    let breakpoints = input
        .get("breakpoints")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| node_ids.contains(id))
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let env_keys = state.env_keys.clone();
    let created = state.runtime.create_routed(
        core_runtime_rs::RoutedRunRequest {
            message: message.to_string(),
            session_id: None,
            project_id: None,
            agent_id: None,
            requested_provider: input
                .get("providerId")
                .and_then(Value::as_str)
                .map(str::to_string),
            kind: Some(if collection == "crews" {
                "crew".into()
            } else {
                "workflow".into()
            }),
            attachments: vec![],
            files: vec![],
            breakpoints,
            definition: Some(definition),
            workspace: None,
            access_mode: None,
            computer_mode: None,
            request_key: None,
            fingerprint_source: Value::Object(input),
        },
        |provider| {
            provider
                .get("keyEnv")
                .and_then(Value::as_str)
                .is_some_and(|name| env_keys.contains_key(name))
        },
    );
    match created {
        Ok(created) => {
            crate::units::chat::pump(state);
            let body = direct::envelope(direct::public_run(created.run));
            let mut response = direct::json_response(body);
            *response.status_mut() = StatusCode::ACCEPTED;
            response
        }
        Err(error) => direct::error_response(StatusCode::BAD_REQUEST, "INVALID_WORKFLOW", &error),
    }
}

async fn save_workflow(
    state: AppState,
    collection: &'static str,
    id: Option<&str>,
    request: Request,
) -> Response {
    let Some(input) = json_body(request).await else {
        return invalid_json();
    };
    let store = state.runtime.store();
    let old = match id {
        Some(id) => match store.get(collection, id) {
            Ok(Some(value)) => Some(value),
            Ok(None) => return not_found(),
            Err(error) => return local_error(&error),
        },
        None => None,
    };
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 100);
    let Some(name) = name else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_WORKFLOW",
            "工作流名称须为 1–100 个字符",
        );
    };
    let Some(nodes) = input.get("nodes").and_then(Value::as_array).cloned() else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_WORKFLOW",
            "串行工作流须包含 2–20 个节点",
        );
    };
    if let Err(error) = validate_workflow(name, &nodes) {
        return direct::error_response(StatusCode::BAD_REQUEST, "INVALID_WORKFLOW", &error);
    }
    for node in &nodes {
        if let Some(agent_id) = node.get("agentId").and_then(Value::as_str)
            && store.get("agents", agent_id).ok().flatten().is_none()
        {
            return not_found();
        }
    }
    let mut workflow = Map::new();
    if let Some(id) = id {
        workflow.insert("id".into(), json!(id));
    }
    workflow.insert("name".into(), json!(name));
    workflow.insert("nodes".into(), Value::Array(nodes));
    workflow.insert(
        "version".into(),
        json!(
            old.as_ref()
                .and_then(|workflow| workflow.get("version"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0)
                + 1.0
        ),
    );
    let saved = match store.put(collection, workflow) {
        Ok(saved) => saved,
        Err(error) => return local_error(&error),
    };
    let workflow_id = saved.get("id").and_then(Value::as_str).unwrap_or("");
    let _ = store.put(
        "workflow_versions",
        Map::from_iter([
            ("workflowId".into(), json!(workflow_id)),
            ("collection".into(), json!(collection)),
            ("definition".into(), saved.clone()),
        ]),
    );
    direct::json_response(direct::envelope(saved))
}

fn validate_workflow(name: &str, nodes: &[Value]) -> Result<(), String> {
    if name.encode_utf16().count() > 100 {
        return Err("工作流名称须为 1–100 个字符".into());
    }
    if nodes.len() < 2 || nodes.len() > 20 {
        return Err("串行工作流须包含 2–20 个节点".into());
    }
    if nodes
        .first()
        .and_then(|node| node.get("type"))
        .and_then(Value::as_str)
        != Some("start")
        || nodes
            .last()
            .and_then(|node| node.get("type"))
            .and_then(Value::as_str)
            != Some("end")
    {
        return Err("工作流必须以开始节点起始、结束节点收尾".into());
    }
    let allowed_tools = [
        "builtin_kb_search",
        "builtin_xerj_search",
        "builtin_read_file",
        "builtin_list_files",
        "builtin_code_check",
        "builtin_review_rules",
        "builtin_memory_search",
        "builtin_skill_read",
    ];
    let mut ids = std::collections::HashSet::new();
    for (index, node) in nodes.iter().enumerate() {
        let id = node.get("id").and_then(Value::as_str).unwrap_or("");
        let label = node.get("label").and_then(Value::as_str).unwrap_or("");
        let kind = node.get("type").and_then(Value::as_str).unwrap_or("");
        if id.is_empty()
            || id.encode_utf16().count() > 80
            || label.is_empty()
            || label.encode_utf16().count() > 100
            || !ids.insert(id.to_string())
            || !matches!(
                kind,
                "start"
                    | "end"
                    | "model"
                    | "knowledge"
                    | "approval"
                    | "tool"
                    | "condition"
                    | "loop"
            )
            || (kind == "start" && index != 0)
            || (kind == "end" && index + 1 != nodes.len())
        {
            return Err("节点标识重复或节点类型不支持".into());
        }
        let prompt = node.get("prompt").and_then(Value::as_str).unwrap_or("");
        if prompt.encode_utf16().count() > 8_000 {
            return Err("节点提示须为不超过 8000 字符的文本".into());
        }
        if node
            .get("when")
            .and_then(Value::as_str)
            .is_some_and(|value| value.encode_utf16().count() > 200)
        {
            return Err("条件文本须为不超过 200 字符的字符串".into());
        }
        if let Some(repeat) = node.get("repeat").and_then(Value::as_f64)
            && !(1.0..=20.0).contains(&repeat)
        {
            return Err("循环次数须为 1–20 之间的数字".into());
        }
        if let Some(agent_id) = node.get("agentId").and_then(Value::as_str)
            && agent_id.encode_utf16().count() > 80
        {
            return Err("节点绑定的智能体标识不合法".into());
        }
        if kind == "tool" {
            let tool = node.get("tool").and_then(Value::as_str).unwrap_or("");
            if !allowed_tools.contains(&tool) {
                return Err(format!(
                    "工具节点只能调用流程允许的只读工具：{}",
                    allowed_tools.join("、")
                ));
            }
        }
    }
    Ok(())
}

async fn mcp_servers(State(state): State<AppState>, request: Request) -> Response {
    if !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let path = request.uri().path();
    let rest = path
        .strip_prefix("/api/mcp/servers")
        .unwrap_or("")
        .trim_matches('/');
    let parts = rest
        .split('/')
        .filter(|part| !part.is_empty())
        .map(|part| {
            percent_encoding::percent_decode_str(part)
                .decode_utf8_lossy()
                .into_owned()
        })
        .collect::<Vec<_>>();
    let store = state.runtime.store();
    if parts.is_empty() {
        return match request.method().clone() {
            Method::GET => match store.list("mcp_servers") {
                Ok(servers) => direct::json_response(direct::envelope(Value::Array(servers))),
                Err(error) => local_error(&error),
            },
            Method::POST => {
                let Some(input) = json_body(request).await else {
                    return invalid_json();
                };
                let Some(name) = input
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 80)
                else {
                    return direct::error_response(
                        StatusCode::BAD_REQUEST,
                        "INVALID_INPUT",
                        "名称须为 1–80 个字符",
                    );
                };
                let Some(url) = input
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 500)
                else {
                    return direct::error_response(
                        StatusCode::BAD_REQUEST,
                        "INVALID_INPUT",
                        "MCP 地址须为 1–500 个字符",
                    );
                };
                if let Err(error) = validate_mcp_url(url) {
                    return direct::error_response(
                        StatusCode::BAD_REQUEST,
                        "INVALID_INPUT",
                        &error,
                    );
                }
                let record = Map::from_iter([
                    ("name".into(), json!(name)),
                    ("url".into(), json!(url)),
                    ("transport".into(), json!("Streamable HTTP")),
                    ("status".into(), json!("not_tested")),
                    ("tools".into(), json!([])),
                    ("enabled".into(), json!(false)),
                ]);
                match store.put("mcp_servers", record) {
                    Ok(saved) => direct::json_response(direct::envelope(saved)),
                    Err(error) => local_error(&error),
                }
            }
            _ => original::proxy(State(state), request).await,
        };
    }
    let id = &parts[0];
    if parts.get(1).is_some_and(|action| action == "test") {
        if request.method() != Method::POST {
            return original::proxy(State(state), request).await;
        }
        return match crate::units::mcp::test_server(store, id).await {
            Ok(saved) => direct::json_response(direct::envelope(saved)),
            Err(error) => {
                let (code, message) = error
                    .split_once(':')
                    .unwrap_or(("MCP_ERROR", error.as_str()));
                direct::error_response(StatusCode::BAD_GATEWAY, code, message)
            }
        };
    }
    let Some(mut config) = store.get("mcp_servers", id).ok().flatten() else {
        return not_found();
    };
    match request.method().clone() {
        Method::POST if parts.len() == 1 => {
            let Some(input) = json_body(request).await else {
                return invalid_json();
            };
            let Some(enabled) = input.get("enabled").and_then(Value::as_bool) else {
                return direct::error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "enabled 须为布尔值",
                );
            };
            if let Some(object) = config.as_object_mut() {
                object.insert("enabled".into(), json!(enabled));
            }
            let saved = match store.put(
                "mcp_servers",
                config.as_object().cloned().unwrap_or_default(),
            ) {
                Ok(saved) => saved,
                Err(error) => return local_error(&error),
            };
            let _ = store.event(
                "audit",
                "mcp.server.enabled",
                json!({"serverId": id, "enabled": enabled}),
            );
            direct::json_response(direct::envelope(saved))
        }
        Method::POST if parts.get(1).is_some_and(|action| action == "tools") && parts.len() > 2 => {
            let remote = parts[2..].join("/");
            let Some(input) = json_body(request).await else {
                return invalid_json();
            };
            let Some(allowed) = input.get("allowed").and_then(Value::as_bool) else {
                return direct::error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "allowed 须为布尔值",
                );
            };
            let Some(tools) = config.get_mut("tools").and_then(Value::as_array_mut) else {
                return direct::error_response(
                    StatusCode::NOT_FOUND,
                    "NOT_FOUND",
                    "这个 MCP 工具不在已探测目录里",
                );
            };
            let Some(tool) = tools
                .iter_mut()
                .find(|tool| tool.get("name").and_then(Value::as_str) == Some(remote.as_str()))
            else {
                return direct::error_response(
                    StatusCode::NOT_FOUND,
                    "NOT_FOUND",
                    "这个 MCP 工具不在已探测目录里",
                );
            };
            if let Some(object) = tool.as_object_mut() {
                object.insert("allowed".into(), json!(allowed));
            }
            let saved = match store.put(
                "mcp_servers",
                config.as_object().cloned().unwrap_or_default(),
            ) {
                Ok(saved) => saved,
                Err(error) => return local_error(&error),
            };
            let _ = store.event(
                "audit",
                "mcp.tool.policy",
                json!({"serverId": id, "tool": remote, "allowed": allowed}),
            );
            direct::json_response(direct::envelope(saved))
        }
        _ => original::proxy(State(state), request).await,
    }
}

fn validate_mcp_url(raw: &str) -> Result<(), String> {
    let url = url::Url::parse(raw).map_err(|_| "MCP 地址必须是完整 URL".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("MCP 地址只支持 HTTP(S)".into());
    }
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err("MCP 地址不能包含凭据或片段".into());
    }
    let local = url
        .host_str()
        .is_some_and(|host| matches!(host, "127.0.0.1" | "localhost" | "::1"));
    if url.scheme() == "http" && !local {
        return Err("远程 MCP 地址必须使用 HTTPS".into());
    }
    Ok(())
}

async fn tools_catalog(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match tool_registry(&state) {
        Ok(tools) => direct::json_response(direct::envelope(Value::Array(tools))),
        Err(error) => local_error(&error),
    }
}

async fn tools_source(
    State(state): State<AppState>,
    Path(source): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::POST || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if !matches!(source.as_str(), "builtin" | "plugin" | "mcp") {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "来源只能是 builtin、plugin 或 mcp",
        );
    }
    let Some(input) = json_body(request).await else {
        return invalid_json();
    };
    let Some(enabled) = input.get("enabled").and_then(Value::as_bool) else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "enabled 须为布尔值",
        );
    };
    let store = state.runtime.store();
    let saved = match store.put(
        "tool_sources",
        Map::from_iter([
            ("id".into(), json!(source)),
            ("enabled".into(), json!(enabled)),
        ]),
    ) {
        Ok(saved) => saved,
        Err(error) => return local_error(&error),
    };
    let source_note = source_info(&source);
    let _ = store.event(
        "audit",
        "tools.source",
        json!({
            "source": source,
            "enabled": enabled,
            "tools": tool_registry(&state)
                .map(|tools| tools.into_iter().filter(|tool| tool.get("source").and_then(Value::as_str) == Some(source.as_str())).count())
                .unwrap_or(0)
        }),
    );
    direct::json_response(direct::envelope(json!({
        "source": source,
        "label": source_note.0,
        "note": source_note.1,
        "enabled": saved.get("enabled").and_then(Value::as_bool).unwrap_or(enabled)
    })))
}

fn tool_registry(state: &AppState) -> Result<Vec<Value>, String> {
    let store = state.runtime.store();
    let settings = store.settings()?;
    let override_timeout = settings
        .get("toolTimeoutMs")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let builtin_enabled = store
        .get("tool_sources", "builtin")?
        .and_then(|record| record.get("enabled").and_then(Value::as_bool))
        != Some(false);
    let mut health = std::collections::BTreeMap::<String, (u64, u64, f64, f64)>::new();
    for receipt in store.list("receipts")? {
        let name = receipt.get("tool").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let entry = health.entry(name.into()).or_default();
        entry.0 += 1;
        if receipt
            .get("result")
            .and_then(|result| result.get("error"))
            .and_then(Value::as_str)
            .is_some()
        {
            entry.1 += 1;
        }
        entry.2 += receipt
            .get("duration")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        entry.3 = entry.3.max(
            receipt
                .get("createdAt")
                .and_then(Value::as_f64)
                .unwrap_or(0.0),
        );
    }
    let mut tools = Vec::new();
    for tool in crate::units::chat::TOOLS.iter() {
        let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
        let timeout = tool.get("timeout").cloned().unwrap_or_else(|| json!({}));
        let default_timeout = timeout.get("ms").and_then(Value::as_f64).unwrap_or(0.0);
        let max_timeout = timeout.get("max").and_then(Value::as_f64).unwrap_or(0.0);
        let effective = if override_timeout > 0.0 {
            override_timeout
        } else {
            default_timeout
        }
        .max(1.0)
        .min(max_timeout);
        let risk = tool.get("risk").and_then(Value::as_f64).unwrap_or(0.0);
        let (calls, failures, total_ms, last_used) = health.get(name).copied().unwrap_or_default();
        let risk_label = match risk as i64 {
            0 => "只读",
            1 => "低风险",
            2 => "需人工审批",
            _ => "高风险",
        };
        let gated = match name {
            "builtin_run_command" => Some("shell"),
            "builtin_computer" => Some("computer"),
            _ => None,
        };
        tools.push(catalog_entry(CatalogEntry {
            id: tool.get("id").cloned().unwrap_or(Value::Null),
            name,
            group: tool.get("group").cloned().unwrap_or(Value::Null),
            description: tool.get("description").cloned().unwrap_or(Value::Null),
            source: "builtin",
            source_label: "内置工具",
            enabled: builtin_enabled,
            scope: tool.get("scope").cloned().unwrap_or(Value::Null),
            risk: tool.get("risk").cloned().unwrap_or(json!(0)),
            risk_label,
            approval: risk >= 2.0,
            timeout: json!({
                "ms": timeout.get("ms").cloned().unwrap_or(json!(0)),
                "max": timeout.get("max").cloned().unwrap_or(json!(0))
            }),
            effective_timeout: effective,
            idempotent: tool.get("idempotent").cloned().unwrap_or(json!(false)),
            cost_hint: tool.get("costHint").cloned().unwrap_or(Value::Null),
            renderer: tool.get("renderer").cloned().unwrap_or(Value::Null),
            scriptable: tool.get("scriptable").cloned().unwrap_or(json!(false)),
            returns: tool.get("returns").cloned().unwrap_or(Value::Null),
            sensitive: tool
                .get("sensitive")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            toolbox: is_toolbox_tool(name),
            declared: true,
            gated,
            parameters: json!({
                "type": "object",
                "properties": tool.get("properties").cloned().unwrap_or_else(|| json!({})),
                "required": tool.get("required").cloned().unwrap_or_else(|| json!([])),
                "additionalProperties": false
            }),
            health: json!({
                "calls": calls,
                "failures": failures,
                "failureRate": if calls == 0 { Value::from(0) } else { json!((failures as f64 / calls as f64 * 1000.0).round() / 1000.0) },
                "avgMs": if calls == 0 { Value::from(0) } else { json!((total_ms / calls as f64).round()) },
                "lastUsedAt": if last_used == 0.0 { Value::Null } else { json!(last_used) }
            }),
        }));
    }
    let mcp_enabled = store
        .get("tool_sources", "mcp")?
        .and_then(|record| record.get("enabled").and_then(Value::as_bool))
        != Some(false);
    for server in store.list("mcp_servers")? {
        let server_id = server.get("id").and_then(Value::as_str).unwrap_or("");
        let server_name = server.get("name").and_then(Value::as_str).unwrap_or("");
        for remote in server
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let remote_name = remote.get("name").and_then(Value::as_str).unwrap_or("");
            if remote_name.is_empty() {
                continue;
            }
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
            let digest = hash(format!(
                "mcp-tool{}",
                json!({"remote": remote_name, "server": server_id})
            ));
            let name = format!("{slug}_{}", &digest[..8]);
            let schema = remote
                .get("inputSchema")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let properties = schema
                .get("properties")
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
                            (
                                key.clone(),
                                json!({
                                    "type": kind,
                                    "description": property.get("description").and_then(Value::as_str).unwrap_or("由 MCP 服务声明")
                                }),
                            )
                        })
                        .collect::<Map<String, Value>>()
                })
                .unwrap_or_default();
            let required = schema
                .get("required")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let enabled = mcp_enabled
                && server.get("enabled").and_then(Value::as_bool) == Some(true)
                && remote.get("allowed").and_then(Value::as_bool) == Some(true);
            let (calls, failures, total_ms, last_used) =
                health.get(&name).copied().unwrap_or_default();
            tools.push(catalog_entry(CatalogEntry {
                id: json!(format!("mcp.{server_name}.{remote_name}")),
                name: &name,
                group: json!(server_name),
                description: json!(remote.get("description").and_then(Value::as_str).unwrap_or("上游未提供说明")),
                source: "mcp",
                source_label: "MCP 服务工具",
                enabled,
                scope: json!("网络"),
                risk: json!(2),
                risk_label: "需人工审批",
                approval: true,
                timeout: json!({"ms": 15000, "max": 60000}),
                effective_timeout: if override_timeout > 0.0 { override_timeout.clamp(1.0, 60000.0) } else { 15000.0 },
                idempotent: json!(false),
                cost_hint: json!("由上游服务计费，本机无法预估"),
                renderer: json!("文本"),
                scriptable: json!(false),
                returns: json!("MCP CallToolResult：content 数组，可能附带 structuredContent；isError=true 时按工具失败处理"),
                sensitive: false,
                toolbox: false,
                declared: false,
                gated: None,
                parameters: json!({
                    "type": "object",
                    "properties": properties,
                    "required": required,
                    "additionalProperties": schema.get("additionalProperties").and_then(Value::as_bool) == Some(true)
                }),
                health: json!({
                    "calls": calls,
                    "failures": failures,
                    "failureRate": if calls == 0 { Value::from(0) } else { json!((failures as f64 / calls as f64 * 1000.0).round() / 1000.0) },
                    "avgMs": if calls == 0 { Value::from(0) } else { json!((total_ms / calls as f64).round()) },
                    "lastUsedAt": if last_used == 0.0 { Value::Null } else { json!(last_used) }
                }),
            }));
        }
    }
    Ok(tools)
}

struct CatalogEntry<'a> {
    id: Value,
    name: &'a str,
    group: Value,
    description: Value,
    source: &'a str,
    source_label: &'a str,
    enabled: bool,
    scope: Value,
    risk: Value,
    risk_label: &'a str,
    approval: bool,
    timeout: Value,
    effective_timeout: f64,
    idempotent: Value,
    cost_hint: Value,
    renderer: Value,
    scriptable: Value,
    returns: Value,
    sensitive: bool,
    toolbox: bool,
    declared: bool,
    gated: Option<&'a str>,
    parameters: Value,
    health: Value,
}

fn catalog_entry(entry: CatalogEntry<'_>) -> Value {
    let mut output = Map::new();
    output.insert("id".into(), entry.id);
    output.insert("name".into(), json!(entry.name));
    output.insert("group".into(), entry.group);
    output.insert("description".into(), entry.description);
    output.insert("source".into(), json!(entry.source));
    output.insert("sourceLabel".into(), json!(entry.source_label));
    output.insert("enabled".into(), json!(entry.enabled));
    output.insert("scope".into(), entry.scope);
    output.insert("risk".into(), entry.risk);
    output.insert("riskLabel".into(), json!(entry.risk_label));
    output.insert("approval".into(), json!(entry.approval));
    output.insert("timeout".into(), entry.timeout);
    output.insert("effectiveTimeout".into(), json!(entry.effective_timeout));
    output.insert("idempotent".into(), entry.idempotent);
    output.insert("costHint".into(), entry.cost_hint);
    output.insert("renderer".into(), entry.renderer);
    output.insert("scriptable".into(), entry.scriptable);
    output.insert("returns".into(), entry.returns);
    output.insert("sensitive".into(), json!(entry.sensitive));
    output.insert("toolbox".into(), json!(entry.toolbox));
    output.insert("declared".into(), json!(entry.declared));
    if let Some(gated) = entry.gated {
        output.insert("gated".into(), json!(gated));
    }
    output.insert("parameters".into(), entry.parameters);
    output.insert("health".into(), entry.health);
    direct::js_numbers(Value::Object(output))
}

fn is_toolbox_tool(name: &str) -> bool {
    matches!(
        name,
        "builtin_text_stats"
            | "builtin_text_convert"
            | "builtin_timestamp"
            | "builtin_hash"
            | "builtin_json"
            | "builtin_random"
            | "builtin_password"
            | "builtin_jwt"
    )
}

fn source_info(source: &str) -> (&'static str, &'static str) {
    match source {
        "plugin" => ("插件工具", "技能模板当前是纯文本，未声明可执行工具"),
        "mcp" => ("MCP 服务工具", "来自你添加的 HTTP 服务 · 执行权限保持关闭"),
        _ => ("内置工具", "随内核提供 · 权限边界固定，不可扩权"),
    }
}

async fn kb_root(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match state.runtime.store().list("documents") {
        Ok(documents) => direct::json_response(direct::envelope(Value::Array(
            documents
                .into_iter()
                .map(|document| {
                    let mut object = document.as_object().cloned().unwrap_or_default();
                    object.remove("content");
                    Value::Object(object)
                })
                .collect(),
        ))),
        Err(error) => local_error(&error),
    }
}

async fn kb_item(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    let store = state.runtime.store();
    match (request.method().clone(), id.as_str()) {
        (Method::POST, "import") => {
            if !direct::can_serve(&state, &request) {
                return original::proxy(State(state), request).await;
            }
            let Some(input) = json_body(request).await else {
                return invalid_json();
            };
            let Some(title) = input
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 200)
            else {
                return direct::error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "标题须为 1–200 个字符",
                );
            };
            let Some(content) = input
                .get("content")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 1_000_000)
            else {
                return direct::error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "文档正文须为 1–1000000 个字符",
                );
            };
            match store.import_document(title, content) {
                Ok(document) => direct::json_response(direct::envelope(document)),
                Err(error) => local_error(&error),
            }
        }
        (Method::POST, "search") => {
            if !direct::can_serve(&state, &request) {
                return original::proxy(State(state), request).await;
            }
            let Some(input) = json_body(request).await else {
                return invalid_json();
            };
            let Some(query) = input
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 500)
            else {
                return direct::error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "检索词须为 1–500 个字符",
                );
            };
            match store.search(query, 6, false) {
                Ok(results) => direct::json_response(direct::envelope(Value::Array(results))),
                Err(error) => local_error(&error),
            }
        }
        (Method::GET, _) => {
            if !direct::can_serve(&state, &request) {
                return original::proxy(State(state), request).await;
            }
            match store.get("documents", &id) {
                Ok(Some(document)) => direct::json_response(direct::envelope(document)),
                Ok(None) => not_found(),
                Err(error) => local_error(&error),
            }
        }
        (Method::PUT, _) => {
            if !direct::can_serve(&state, &request) {
                return original::proxy(State(state), request).await;
            }
            let Some(input) = json_body(request).await else {
                return invalid_json();
            };
            let Some(base_version) = input.get("baseVersion").and_then(Value::as_i64) else {
                return direct::error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "baseVersion 必须是当前文档版本号",
                );
            };
            let Some(title) = input
                .get("title")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 200)
            else {
                return direct::error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "标题须为 1–200 个字符",
                );
            };
            let Some(content) = input
                .get("content")
                .and_then(Value::as_str)
                .filter(|value| value.encode_utf16().count() <= 1_000_000)
            else {
                return direct::error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "文档正文最多 1000000 个字符",
                );
            };
            let author = input
                .get("author")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or("本机用户")
                .chars()
                .take(80)
                .collect::<String>();
            match store.update_document(&id, title, content, base_version, &author) {
                Ok(document) => direct::json_response(direct::envelope(document)),
                Err(error) if error.contains("版本") => {
                    direct::error_response(StatusCode::CONFLICT, "DOCUMENT_CONFLICT", &error)
                }
                Err(error) => local_error(&error),
            }
        }
        (Method::DELETE, _) => {
            if !direct::can_serve(&state, &request) {
                return original::proxy(State(state), request).await;
            }
            if store.get("documents", &id).ok().flatten().is_none() {
                return not_found();
            }
            match store.delete_document(&id) {
                Ok(()) => direct::json_response(direct::envelope(json!({"deleted": id}))),
                Err(error) => local_error(&error),
            }
        }
        _ => original::proxy(State(state), request).await,
    }
}

async fn kb_action(
    State(state): State<AppState>,
    Path((id, action)): Path<(String, String)>,
    request: Request,
) -> Response {
    if request.method() != Method::GET
        || action != "versions"
        || !direct::can_serve(&state, &request)
    {
        return original::proxy(State(state), request).await;
    }
    match state.runtime.store().document_versions(&id) {
        Ok(versions) => direct::json_response(direct::envelope(Value::Array(versions))),
        Err(error) => local_error(&error),
    }
}

async fn memory_root(State(state): State<AppState>, request: Request) -> Response {
    if !matches!(*request.method(), Method::GET | Method::POST)
        || !direct::can_serve(&state, &request)
    {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::GET {
        return match state.runtime.store().list("memory") {
            Ok(memories) => direct::json_response(direct::envelope(Value::Array(
                memories
                    .into_iter()
                    .filter(|item| item.get("status").and_then(Value::as_str) != Some("deleted"))
                    .collect(),
            ))),
            Err(error) => local_error(&error),
        };
    }
    let Some(input) = json_body(request).await else {
        return invalid_json();
    };
    write_memory(&state, None, input)
}

async fn memory_item(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<WorkspaceQuery>,
    request: Request,
) -> Response {
    if !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let store = state.runtime.store();
    match (request.method().clone(), id.as_str()) {
        (Method::GET, "log") => match store.list("memory_log") {
            Ok(items) => direct::json_response(direct::envelope(Value::Array(items))),
            Err(error) => local_error(&error),
        },
        (Method::GET, "recall") => match store.recall_logs(100, query.workspace.as_deref()) {
            Ok(items) => direct::json_response(direct::envelope(Value::Array(items))),
            Err(error) => local_error(&error),
        },
        (Method::GET, "graph") => {
            let workspace = query
                .workspace
                .clone()
                .unwrap_or_else(|| state.workspace.to_string_lossy().into_owned());
            match (
                store.memory_nodes(&workspace),
                store.memory_edges(&workspace),
            ) {
                (Ok(nodes), Ok(edges)) => direct::json_response(direct::envelope(json!({
                    "workspace": workspace,
                    "nodes": nodes,
                    "edges": edges
                }))),
                (Err(error), _) | (_, Err(error)) => local_error(&error),
            }
        }
        (Method::GET, "trash") => match store.list("memory_trash") {
            Ok(mut items) => {
                items.sort_by(|left, right| {
                    right
                        .get("evictedAt")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0)
                        .partial_cmp(&left.get("evictedAt").and_then(Value::as_f64).unwrap_or(0.0))
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                direct::json_response(direct::envelope(Value::Array(items)))
            }
            Err(error) => local_error(&error),
        },
        (Method::DELETE, "trash") => {
            for item in store.list("memory_trash").unwrap_or_default() {
                if let Some(id) = item.get("id").and_then(Value::as_str) {
                    let _ = store.remove("memory_trash", id);
                }
            }
            direct::json_response(direct::envelope(json!({
                "cleared": store.list("memory_trash").map(|items| items.is_empty()).unwrap_or(false)
            })))
        }
        (Method::GET, _) => match store.list("memory") {
            Ok(items) => direct::json_response(direct::envelope(Value::Array(
                items
                    .into_iter()
                    .filter(|item| item.get("status").and_then(Value::as_str) != Some("deleted"))
                    .collect(),
            ))),
            Err(error) => local_error(&error),
        },
        (Method::POST, _) => {
            let Some(input) = json_body(request).await else {
                return invalid_json();
            };
            write_memory(&state, Some(&id), input)
        }
        (Method::DELETE, _) => {
            let Some(mut item) = store.get("memory", &id).ok().flatten() else {
                return not_found();
            };
            if let Some(object) = item.as_object_mut() {
                object.insert("status".into(), json!("deleted"));
                object.insert("pinned".into(), json!(false));
                object.insert("validTo".into(), json!(now_ms()));
            }
            match store.put("memory", item.as_object().cloned().unwrap_or_default()) {
                Ok(_) => direct::json_response(direct::envelope(json!({
                    "deleted": id,
                    "soft": true
                }))),
                Err(error) => local_error(&error),
            }
        }
        _ => original::proxy(State(state), request).await,
    }
}

fn write_memory(state: &AppState, id: Option<&str>, input: Map<String, Value>) -> Response {
    let Some(content) = input
        .get("content")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 4000)
    else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "记忆内容须为 1–4000 个字符",
        );
    };
    if let Some(reason) = sensitive(content) {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "SECRET_DENIED",
            &format!("记忆不可包含疑似敏感信息（{reason}）"),
        );
    }
    let Some(layer) = input
        .get("layer")
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "L1" | "L2" | "L3"))
    else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "请选择 L1、L2 或 L3",
        );
    };
    let store = state.runtime.store();
    let previous = id.and_then(|id| store.get("memory", id).ok().flatten());
    if id.is_some() && previous.is_none() {
        return not_found();
    }
    let Some(topic) = input
        .get("topic")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 100)
    else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "主题须为 1–100 个字符",
        );
    };
    let requested_workspace = input
        .get("workspace")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            previous
                .as_ref()
                .and_then(|item| item.get("workspace"))
                .and_then(Value::as_str)
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| state.workspace.clone());
    if !requested_workspace.is_dir() {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_WORKSPACE",
            "工作区不存在或不是目录",
        );
    }
    let workspace = match memory_workspace_guard(&state.data_dir, &requested_workspace) {
        Ok(path) => path,
        Err(error) => {
            return direct::error_response(StatusCode::BAD_REQUEST, "INVALID_WORKSPACE", &error);
        }
    };
    let default_importance = if layer == "L3"
        || [
            "一定记住",
            "必须",
            "禁止",
            "不得",
            "验收",
            "架构决策",
            "核心规范",
        ]
        .iter()
        .any(|needle| content.contains(needle))
    {
        9.0
    } else if layer == "L2"
        || ["决定", "方案", "约定", "要求", "依赖"]
            .iter()
            .any(|needle| content.contains(needle))
    {
        7.0
    } else {
        4.0
    };
    let importance = input
        .get("importance")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .map(|value| value.clamp(0.0, 10.0))
        .unwrap_or(default_importance);
    let pinned = input
        .get("pinned")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| {
            [
                "一定记住",
                "务必记住",
                "长期记住",
                "硬约束",
                "必须遵守",
                "不得违反",
            ]
            .iter()
            .any(|needle| content.contains(needle))
                || previous
                    .as_ref()
                    .and_then(|item| item.get("pinned"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
        });
    let status = if input.get("status").and_then(Value::as_str) == Some("suppressed") {
        "suppressed"
    } else {
        "active"
    };
    let mut record = Map::new();
    if let Some(id) = id {
        record.insert("id".into(), json!(id));
    }
    record.insert("topic".into(), json!(topic));
    record.insert("layer".into(), json!(layer));
    record.insert("content".into(), json!(content));
    record.insert(
        "source".into(),
        previous
            .as_ref()
            .and_then(|item| item.get("source"))
            .cloned()
            .unwrap_or_else(|| json!("用户手动确认")),
    );
    record.insert(
        "confidence".into(),
        previous
            .as_ref()
            .and_then(|item| item.get("confidence"))
            .cloned()
            .unwrap_or_else(|| json!(1)),
    );
    record.insert("importance".into(), json!(importance));
    record.insert("pinned".into(), json!(pinned));
    record.insert("status".into(), json!(status));
    for key in [
        "useCount",
        "accessCount",
        "lastAccessedAt",
        "sourceRunId",
        "sourceMessageId",
        "sourceReceiptId",
    ] {
        if let Some(value) = previous.as_ref().and_then(|item| item.get(key)) {
            record.insert(key.into(), value.clone());
        }
    }
    record.insert(
        "validFrom".into(),
        previous
            .as_ref()
            .and_then(|item| item.get("validFrom"))
            .cloned()
            .unwrap_or_else(|| json!(now_ms())),
    );
    if let Some(value) = previous.as_ref().and_then(|item| item.get("validTo")) {
        record.insert("validTo".into(), value.clone());
    }
    record.insert(
        "workspace".into(),
        json!(workspace.to_string_lossy().into_owned()),
    );
    let saved = match store.put("memory", record) {
        Ok(saved) => saved,
        Err(error) => return local_error(&error),
    };
    if let Err(error) = index_memory_graph(store, &saved) {
        return local_error(&error);
    }
    direct::json_response(direct::envelope(saved))
}

fn memory_workspace_guard(
    data_dir: &std::path::Path,
    raw: &std::path::Path,
) -> Result<PathBuf, String> {
    let target = std::path::absolute(raw).map_err(|error| error.to_string())?;
    let mut roots = vec![
        std::path::absolute(data_dir).map_err(|error| error.to_string())?,
        std::path::absolute(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.."))
            .map_err(|error| error.to_string())?,
    ];
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        roots.push(std::path::absolute(PathBuf::from(home)).map_err(|error| error.to_string())?);
    }
    if target.parent().is_none()
        || roots
            .iter()
            .any(|root| *root == target || root.starts_with(&target))
    {
        return Err("这是应用数据目录、程序目录或用户主目录（或其上级），不能操作".into());
    }
    let metadata =
        std::fs::symlink_metadata(&target).map_err(|_| "工作区目录已经不存在".to_string())?;
    if metadata.file_type().is_symlink() {
        return Err("工作区是符号链接，已拒绝操作以避免误删链接目标".into());
    }
    if !metadata.is_dir() {
        return Err("工作区路径不是目录".into());
    }
    Ok(target)
}

pub(super) fn index_memory_graph(
    store: &core_store_rs::Store,
    record: &Value,
) -> Result<(), String> {
    let workspace = record
        .get("workspace")
        .and_then(Value::as_str)
        .unwrap_or("");
    if workspace.is_empty() {
        return Ok(());
    }
    let now = now_ms();
    let memory_id = record.get("id").and_then(Value::as_str).unwrap_or("");
    let topic = record.get("topic").and_then(Value::as_str).unwrap_or("");
    let content = record.get("content").and_then(Value::as_str).unwrap_or("");
    let primary_type = memory_node_type(topic, content);
    let primary_id = node_id(workspace, primary_type, topic);
    let importance = record
        .get("importance")
        .and_then(Value::as_f64)
        .unwrap_or(4.0);
    let mut nodes = vec![json!({
        "id": primary_id,
        "workspace": workspace,
        "type": primary_type,
        "name": topic,
        "canonicalName": normalize(topic),
        "importance": importance,
        "lastSeenAt": now
    })];
    let workspace_id = node_id(workspace, "workspace", workspace);
    nodes.push(json!({
        "id": workspace_id,
        "workspace": workspace,
        "type": "workspace",
        "name": workspace,
        "canonicalName": normalize(workspace),
        "importance": 10,
        "lastSeenAt": now
    }));
    let mut edges = vec![json!({
        "id": edge_id(memory_id, &primary_id, "applies_to", &workspace_id),
        "workspace": workspace,
        "sourceNode": primary_id,
        "relation": "applies_to",
        "targetNode": workspace_id,
        "confidence": 1,
        "validFrom": record.get("validFrom").cloned().unwrap_or(json!(now)),
        "sourceMemoryId": memory_id
    })];
    if let Some(run_id) = record
        .get("sourceRunId")
        .or_else(|| record.get("runId"))
        .and_then(Value::as_str)
    {
        let run_node = node_id(workspace, "session", run_id);
        nodes.push(json!({
            "id": run_node,
            "workspace": workspace,
            "type": "session",
            "name": run_id,
            "canonicalName": normalize(run_id),
            "importance": 5,
            "lastSeenAt": now
        }));
        edges.push(json!({
            "id": edge_id(memory_id, &primary_id, "derived_from", &run_node),
            "workspace": workspace,
            "sourceNode": primary_id,
            "relation": "derived_from",
            "targetNode": run_node,
            "confidence": 1,
            "validFrom": record.get("validFrom").cloned().unwrap_or(json!(now)),
            "sourceMemoryId": memory_id
        }));
    }
    for matched in MEMORY_FILE.find_iter(content) {
        let name = matched.as_str();
        let file_node = node_id(workspace, "file", name);
        nodes.push(json!({
            "id": file_node,
            "workspace": workspace,
            "type": "file",
            "name": name,
            "canonicalName": normalize(name),
            "importance": 6,
            "lastSeenAt": now
        }));
        edges.push(json!({
            "id": edge_id(memory_id, &primary_id, "references", &file_node),
            "workspace": workspace,
            "sourceNode": primary_id,
            "relation": "references",
            "targetNode": file_node,
            "confidence": record.get("confidence").and_then(Value::as_f64).unwrap_or(0.6),
            "validFrom": record.get("validFrom").cloned().unwrap_or(json!(now)),
            "sourceMemoryId": memory_id
        }));
    }
    nodes.sort_by(|left, right| {
        left.get("id")
            .and_then(Value::as_str)
            .cmp(&right.get("id").and_then(Value::as_str))
    });
    nodes.dedup_by(|left, right| left.get("id") == right.get("id"));
    store.replace_memory_graph(memory_id, &nodes, &edges)
}

fn memory_node_type(topic: &str, content: &str) -> &'static str {
    let text = format!("{topic} {content}");
    if ["约束", "必须", "禁止", "不得", "不能", "仅可"]
        .iter()
        .any(|value| text.contains(value))
    {
        "constraint"
    } else if ["决策", "决定", "采用", "选择", "方案"]
        .iter()
        .any(|value| text.contains(value))
    {
        "decision"
    } else if ["需求", "验收", "目标", "要求"]
        .iter()
        .any(|value| text.contains(value))
    {
        "requirement"
    } else if ["错误", "失败", "异常", "报错"]
        .iter()
        .any(|value| text.contains(value))
    {
        "error"
    } else if ["任务", "待办", "续跑"]
        .iter()
        .any(|value| text.contains(value))
    {
        "task"
    } else if MEMORY_FILE.is_match(content) {
        "artifact"
    } else {
        "decision"
    }
}

fn node_id(workspace: &str, kind: &str, name: &str) -> String {
    format!(
        "node:{}",
        &hash(format!("{workspace}\0{kind}\0{}", normalize(name)))[..24]
    )
}

fn edge_id(memory: &str, source: &str, relation: &str, target: &str) -> String {
    format!(
        "edge:{}",
        &hash(format!("{memory}\0{source}\0{relation}\0{target}"))[..24]
    )
}

fn hash(value: String) -> String {
    let digest = Sha256::digest(value.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn normalize(value: &str) -> String {
    NON_WORD.replace_all(&value.to_lowercase(), "").into_owned()
}

fn sensitive(value: &str) -> Option<&'static str> {
    SENSITIVE_MEMORY
        .iter()
        .find(|(pattern, _)| pattern.is_match(value))
        .map(|(_, reason)| *reason)
}

async fn json_body(request: Request) -> Option<Map<String, Value>> {
    let (_, body) = request.into_parts();
    let bytes = to_bytes(body, 2_000_001).await.ok()?;
    if bytes.is_empty() {
        return Some(Map::new());
    }
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value.as_object().cloned())
}

fn invalid_json() -> Response {
    direct::error_response(
        StatusCode::BAD_REQUEST,
        "INVALID_JSON",
        "请求必须是 JSON 对象",
    )
}

fn not_found() -> Response {
    direct::error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在")
}

fn local_error(error: &str) -> Response {
    direct::error_response(StatusCode::INTERNAL_SERVER_ERROR, "LOCAL_DATA_ERROR", error)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Deserialize, Default)]
struct WorkspaceQuery {
    workspace: Option<String>,
}
