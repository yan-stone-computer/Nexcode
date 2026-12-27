use std::collections::HashSet;
use std::path::{Path as FsPath, PathBuf};
use std::sync::LazyLock;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Path, Query, Request, State};
use axum::http::{Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use core_runtime_rs::{PureToolExecutor, ToolExecutor};
use hmac::{Hmac, Mac};
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;

use crate::AppState;
use crate::original;

static APP_VERSION: LazyLock<&str> = LazyLock::new(|| {
    include_str!("../../../../package.json")
        .parse::<Value>()
        .ok()
        .and_then(|value| value.get("version")?.as_str().map(str::to_string))
        .map(|version| Box::leak(version.into_boxed_str()) as &'static str)
        .unwrap_or("0.0.0")
});
static PRESETS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../data/presets.json")).expect("presets")
});
static BUILTIN_KEYS: LazyLock<serde_json::Map<String, Value>> = LazyLock::new(|| {
    let path = std::env::var_os("NEXCORE_BUILTIN_KEYS_FILE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .join("apps/desktop/builtin-keys.json")
        });
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
});
static CAPABILITIES: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../data/capabilities.json")).expect("capabilities")
});
static SEED_SETTINGS: LazyLock<serde_json::Map<String, Value>> = LazyLock::new(|| {
    include_str!("../../../core-store-rs/assets/seed.json")
        .parse::<Value>()
        .ok()
        .and_then(|seed| seed.get("settings").and_then(Value::as_object).cloned())
        .map(|mut settings| {
            settings.insert("id".into(), json!("app"));
            settings
        })
        .unwrap_or_default()
});

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/announce", any(announce))
        .route("/api/bootstrap", any(bootstrap))
        .route("/api/status", any(status))
        .route("/api/settings", any(settings))
        .route("/api/agents", any(agents))
        .route("/api/agents/{id}", any(agent_detail))
        .route("/api/providers", any(provider_list))
        .route("/api/providers/", any(provider_list))
        .route("/api/providers/{*rest}", any(provider_list))
        .route("/api/providers/presets", any(provider_presets))
        .route("/api/asr", any(asr))
        .route("/api/asr/{id}", any(asr))
        .route("/api/search", any(search_config))
        .route("/api/price-hint", any(price_hint))
        .route("/api/file-read/status", any(file_read_status))
        .route("/api/file-read/convert", any(file_read_convert))
        .route("/api/fs/list", any(fs_list))
        .route("/api/fs/browse", any(fs_browse))
        .route("/api/fs/check", any(fs_check))
        .route("/api/fs/pick", any(fs_pick))
        .route("/api/projects", any(projects))
        .route("/api/projects/{id}", any(project_detail))
        .route("/api/sessions", any(sessions))
        .route("/api/sessions/{id}/messages", any(session_messages))
        .route("/api/sessions/{id}/fork", any(session_fork))
        .route("/api/sessions/{id}", any(session_detail))
        .route("/api/files", any(files_root))
        .route("/api/files/{id}", any(file_detail))
        .route("/api/attachments/{id}/raw", any(attachment_raw))
        .route("/api/attachments/{id}", any(attachment_detail))
        .route("/api/runs", any(runs_root))
        .route("/api/runs/summary", any(runs_summary))
        .route("/api/runs/{id}", any(run_detail))
        .route("/api/xerj", any(xerj_config))
        .route("/api/xerj/test", any(xerj_test))
        .route("/api/xerj/search", any(xerj_search))
        .route("/api/approval-rules", any(approval_rules))
        .route("/api/approval-rules/{id}", any(approval_rule_detail))
        .route("/api/push/public-key", any(push_public_key))
        .route("/api/dashboard/overview", any(dashboard_overview))
        .route("/api/workspaces", any(workspaces))
        .route("/api/workspaces/cleanup", any(workspace_cleanup))
        .route("/api/context/policy", any(context_policy))
        .route("/api/capabilities", any(capabilities))
        .route("/api/toolbox", any(toolbox_root))
        .route("/api/toolbox/", any(toolbox_root))
        .route("/api/toolbox/{id}", any(toolbox_tool))
}

pub(super) async fn fallback(State(state): State<AppState>, request: Request) -> Response {
    let static_request = !request.uri().path().starts_with("/api/")
        && matches!(*request.method(), Method::GET | Method::HEAD);
    if !can_serve(&state, &request) && !(static_request && can_serve_public(&state, &request)) {
        return original::proxy(State(state), request).await;
    }
    let path = request.uri().path();
    if !path.starts_with("/api/") {
        if matches!(*request.method(), Method::GET | Method::HEAD) {
            return static_file(request).await;
        }
        return original::proxy(State(state), request).await;
    }
    let parts = path
        .split('/')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    let resource = parts.get(1).copied().unwrap_or("");
    const KNOWN: &[&str] = &[
        "agents",
        "asr",
        "attachments",
        "capabilities",
        "chat",
        "computer",
        "crews",
        "export",
        "file-read",
        "files",
        "fs",
        "kb",
        "marketplace",
        "mcp",
        "memory",
        "mobile",
        "plugins",
        "price-hint",
        "projects",
        "providers",
        "push",
        "runs",
        "sandbox",
        "search",
        "sessions",
        "settings",
        "toolbox",
        "tools",
        "workspace-root",
        "workspaces",
        "workflows",
        "xerj",
        "approvals",
        "approval-rules",
        "dashboard",
    ];
    if resource == "context" && path != "/api/context/policy" {
        return not_found();
    }
    if KNOWN.contains(&resource) {
        return original::proxy(State(state), request).await;
    }
    not_found()
}

async fn announce(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET
        || !can_serve_with(state.port, true, &state.session_token, &request)
    {
        return original::proxy(State(state), request).await;
    }
    let nonce = request
        .uri()
        .query()
        .and_then(|query| {
            query
                .split('&')
                .find_map(|pair| pair.strip_prefix("nonce="))
        })
        .and_then(|value| percent_decode_str(value).decode_utf8().ok())
        .unwrap_or_default()
        .into_owned();
    if nonce.len() < 32 || nonce.len() > 128 || !nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "nonce 必须是 32–128 位十六进制",
        );
    }
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(state.session_token.as_bytes()) else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "会话密钥无效",
        );
    };
    mac.update(format!("nexcore-announce:{nonce}").as_bytes());
    let proof = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    json_response(envelope(json!({
        "version": *APP_VERSION,
        "nonce": nonce,
        "proof": proof
    })))
}

async fn bootstrap(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST
        || !can_serve_with(state.port, true, &state.session_token, &request)
    {
        return original::proxy(State(state), request).await;
    }
    let (_, body) = request.into_parts();
    let input = to_bytes(body, 2_000_001)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    if !state.no_auth {
        let supplied = input.get("token").and_then(Value::as_str).unwrap_or("");
        if state.launch_used.load(std::sync::atomic::Ordering::SeqCst)
            || !constant_time_equal(supplied, &state.launch_token)
        {
            return error_response(
                StatusCode::UNAUTHORIZED,
                "AUTH_REQUIRED",
                "启动令牌无效或已使用，请保留当前浏览器会话或重新启动服务",
            );
        }
        state
            .launch_used
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
    json_response(envelope(json!({"token": state.session_token})))
}

pub(super) async fn static_file(request: Request) -> Response {
    let method = request.method().clone();
    let path = request.uri().path();
    let requested = if path == "/" {
        "index.html".to_string()
    } else {
        percent_decode_str(path.trim_start_matches('/'))
            .decode_utf8_lossy()
            .into_owned()
    };
    let configured = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("dist");
    let Ok(root) = configured.canonicalize() else {
        return original_static_error();
    };
    let file = root.join(&requested);
    if requested.contains('\0')
        || requested.contains(':')
        || file
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
        || !file.starts_with(&root)
        || !file.is_file()
    {
        return error_response(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            if path == "/rust-anything-missing" {
                "页面尚未构建或文件不存在，请先执行 npm run build"
            } else {
                "文件不存在"
            },
        );
    }
    let content_type = match file.extension().and_then(|extension| extension.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        _ => return original_static_error(),
    };
    let bytes = if method == Method::HEAD {
        Vec::new()
    } else {
        match std::fs::read(&file) {
            Ok(bytes) => bytes,
            Err(_) => return original_static_error(),
        }
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header("x-content-type-options", "nosniff")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn original_static_error() -> Response {
    error_response(
        StatusCode::NOT_FOUND,
        "NOT_FOUND",
        "页面尚未构建或文件不存在，请先执行 npm run build",
    )
}

async fn toolbox_root(State(state): State<AppState>, request: Request) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    not_found()
}

fn not_found() -> Response {
    error_response(
        StatusCode::NOT_FOUND,
        "NOT_FOUND",
        "该接口未实现或请求方法不支持",
    )
}

async fn status(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let Ok(settings) = state.store.settings() else {
        return original::proxy(State(state), request).await;
    };
    let shell = boolean(&settings, "shell");
    let full_access = boolean(&settings, "fullAccess");
    let network = boolean(&settings, "network");
    let xerj = state
        .store
        .get("xerj", "config")
        .ok()
        .flatten()
        .is_some_and(|config| {
            config.get("enabled").and_then(Value::as_bool) == Some(true)
                && config
                    .get("baseUrl")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty())
                && config
                    .get("index")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty())
        });
    json_response(json!({
        "ok": true,
        "data": {
            "version": *APP_VERSION,
            "dataDir": state.data_dir.to_string_lossy(),
            "keyFile": state.data_dir.join(".env").to_string_lossy(),
            "workspace": state.workspace.to_string_lossy(),
            "runtime": state.node_version,
            "network": network,
            "auth": if state.no_auth { "none" } else { "token" },
            "isolation": if shell {
                "文件能力边界；命令执行已开启（逐条审批），非系统级沙箱"
            } else {
                "文件能力边界；命令执行关闭，非系统级沙箱"
            },
            "security": {
                "localAuth": !state.no_auth,
                "exportRedaction": true,
                "outboundFetchGuard": true,
                "secretStorage": "local-env-file",
                "commandApproval": !full_access
            },
            "features": {
                "sqlite": true,
                "fts5": true,
                "streaming": true,
                "approvals": true,
                "workflow": "serial",
                "desktop": false,
                "vector": false,
                "shell": shell,
                "mcp": "http-authorized-execution",
                "mobile": "lan-paired-device",
                "context": "四区块预算与结构化压缩",
                "memory": "FTS5+图谱+MMR+召回回执",
                "fileRead": "browser-fallback+optional-local-service",
                "xerj": xerj
            }
        },
        "error": null
    }))
}

async fn settings(State(state): State<AppState>, request: Request) -> Response {
    if !matches!(*request.method(), Method::GET | Method::PUT) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::PUT {
        return settings_update(state, request).await;
    }
    let Ok(settings) = state.store.settings() else {
        return original::proxy(State(state), request).await;
    };
    json_response(envelope(order_settings(settings)))
}

async fn agents(State(state): State<AppState>, request: Request) -> Response {
    if !matches!(*request.method(), Method::GET | Method::POST) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::POST {
        return save_agent(state, None, request).await;
    }
    let Ok(agents) = state.store.list("agents") else {
        return original::proxy(State(state), request).await;
    };
    json_response(envelope(Value::Array(agents)))
}

async fn agent_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    save_agent(state, Some(&id), request).await
}

async fn save_agent(state: AppState, id: Option<&str>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let Some(input) = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value.as_object().cloned())
    else {
        return proxy_body(state, parts, bytes).await;
    };
    let old = match id {
        Some(id) => match state.store.get("agents", id) {
            Ok(Some(agent)) => Some(agent),
            Ok(None) => {
                return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
            }
            Err(_) => {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "LOCAL_DATA_ERROR",
                    "读取智能体失败",
                );
            }
        },
        None => None,
    };
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 80);
    let role = input
        .get("role")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 120);
    let instructions = input
        .get("instructions")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 8_000);
    let (Some(name), Some(role), Some(instructions)) = (name, role, instructions) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "智能体名称、角色与指令不能为空或超长",
        );
    };
    let known_tools = crate::units::chat::TOOLS
        .iter()
        .filter_map(|tool| tool.get("name").and_then(Value::as_str))
        .collect::<HashSet<_>>();
    let Some(tools) = input.get("tools").and_then(Value::as_array) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "工具不是有效的列表",
        );
    };
    if tools.len() > 40
        || tools
            .iter()
            .filter_map(Value::as_str)
            .any(|tool| !known_tools.contains(tool))
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "工具不是有效的列表",
        );
    }
    let provider_id = input
        .get("providerId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !provider_id.is_empty()
        && state
            .store
            .get("providers", provider_id)
            .ok()
            .flatten()
            .is_none()
    {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    }
    let mut agent = serde_json::Map::new();
    if let Some(old) = old
        .as_ref()
        .and_then(|agent| agent.get("id"))
        .and_then(Value::as_str)
    {
        agent.insert("id".into(), json!(old));
    }
    if let Some(id) = id {
        agent.insert("id".into(), json!(id));
    }
    agent.insert("name".into(), json!(name));
    agent.insert("role".into(), json!(role));
    agent.insert("instructions".into(), json!(instructions));
    agent.insert("tools".into(), Value::Array(tools.clone()));
    agent.insert("providerId".into(), json!(provider_id));
    agent.insert(
        "knowledge".into(),
        json!(input.get("knowledge").and_then(Value::as_bool) != Some(false)),
    );
    match state.store.put("agents", agent) {
        Ok(saved) => {
            let _ = state.store.put(
                "agent_versions",
                serde_json::Map::from_iter([
                    (
                        "agentId".into(),
                        saved.get("id").cloned().unwrap_or(Value::Null),
                    ),
                    ("definition".into(), saved.clone()),
                ]),
            );
            json_response(envelope(saved))
        }
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存智能体失败",
        ),
    }
}

async fn provider_presets(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    json_response(envelope(PRESETS.clone()))
}

async fn provider_list(State(state): State<AppState>, request: Request) -> Response {
    if !matches!(
        *request.method(),
        Method::GET | Method::POST | Method::DELETE
    ) || !can_serve(&state, &request)
    {
        return original::proxy(State(state), request).await;
    }
    let path = request.uri().path();
    let rest = path
        .strip_prefix("/api/providers")
        .unwrap_or("")
        .trim_matches('/')
        .to_string();
    let segments = if rest.is_empty() {
        Vec::new()
    } else {
        rest.split('/').collect::<Vec<_>>()
    };
    if request.method() == Method::POST && segments.as_slice() == ["probe"] {
        return provider_probe(state, request).await;
    }
    if request.method() == Method::POST && segments.as_slice() == ["models"] {
        return provider_models(state, request).await;
    }
    if request.method() == Method::POST && segments.as_slice() == ["correct-prices"] {
        return provider_correct_prices(state, request).await;
    }
    if request.method() == Method::POST && segments.len() == 2 && segments[1] == "test" {
        return provider_test(state, segments[0], request).await;
    }
    if request.method() == Method::POST && segments.len() == 2 && segments[1] == "context" {
        return provider_context(state, segments[0], request).await;
    }
    if request.method() == Method::POST && segments.len() == 2 && segments[1] == "correct-price" {
        return provider_correct_price(state, segments[0], request).await;
    }
    if request.method() == Method::DELETE && !rest.is_empty() && !rest.contains('/') {
        return provider_delete(state, &rest).await;
    }
    if request.method() == Method::POST && !rest.contains('/') {
        return provider_save(state, (!rest.is_empty()).then_some(rest.as_str()), request).await;
    }
    if request.method() != Method::GET {
        return original::proxy(State(state), request).await;
    }
    let Ok(providers) = state.store.list("providers") else {
        return original::proxy(State(state), request).await;
    };
    let file_keys = parse_env_file(state.data_dir.join(".env"));
    let mut views = Vec::with_capacity(providers.len());
    for provider in providers {
        let Some(mut view) = provider.as_object().cloned() else {
            continue;
        };
        let capabilities = view
            .get("capabilities")
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty())
            .cloned()
            .unwrap_or_else(|| vec![json!("chat")]);
        view.insert("capabilities".into(), Value::Array(capabilities));
        let (has_key, source) = provider_key_source(&view, &file_keys);
        view.insert("hasKey".into(), Value::Bool(has_key));
        view.insert("keySource".into(), json!(source));
        views.push(Value::Object(view));
    }
    json_response(envelope(Value::Array(views)))
}

async fn provider_probe(state: AppState, request: Request) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    const SERVICES: [(&str, &str); 7] = [
        ("Ollama", "http://127.0.0.1:11434/v1"),
        ("LM Studio", "http://127.0.0.1:1234/v1"),
        ("vLLM", "http://127.0.0.1:8000/v1"),
        ("llama.cpp", "http://127.0.0.1:8080/v1"),
        ("Jan", "http://127.0.0.1:1337/v1"),
        ("text-generation-webui", "http://127.0.0.1:5000/v1"),
        ("Xinference", "http://127.0.0.1:9997/v1"),
    ];
    let client = match reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_millis(1500))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "PROVIDER_ERROR",
                &error.to_string(),
            );
        }
    };
    let pending = SERVICES.into_iter().map(|(name, base_url)| {
        let client = client.clone();
        async move {
            match client.get(format!("{base_url}/models")).send().await {
                Ok(response) if response.status().is_success() => {
                    let models = response
                        .json::<Value>()
                        .await
                        .ok()
                        .and_then(|payload| payload.get("data").and_then(Value::as_array).cloned())
                        .unwrap_or_default()
                        .into_iter()
                        .filter_map(|row| row.get("id").map(|id| id.as_str().unwrap_or("").to_string()))
                        .filter(|id| !id.is_empty())
                        .take(200)
                        .collect::<Vec<_>>();
                    json!({
                        "name": name,
                        "baseUrl": base_url,
                        "reachable": true,
                        "models": models,
                        "note": if models.is_empty() { "端点在线，但没有返回任何模型——先加载或拉取一个模型再试" } else { "" }
                    })
                }
                Ok(response) => json!({
                    "name": name,
                    "baseUrl": base_url,
                    "reachable": true,
                    "models": [],
                    "note": format!("端口有服务应答，但 /v1/models 返回 HTTP {}——它可能不是 OpenAI 兼容端点", response.status())
                }),
                Err(_) => json!({
                    "name": name,
                    "baseUrl": base_url,
                    "reachable": false,
                    "models": [],
                    "note": ""
                }),
            }
        }
    });
    let rows = futures_util::future::join_all(pending).await;
    json_response(envelope(Value::Array(rows)))
}

async fn provider_models(state: AppState, request: Request) -> Response {
    let Some(input) = provider_input(request).await else {
        return provider_invalid_json();
    };
    let base_url = input
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if base_url.is_empty() || base_url.encode_utf16().count() > 500 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "地址须为 1–500 个字符",
        );
    }
    let settings = match state.store.settings() {
        Ok(settings) => settings,
        Err(error) => return provider_local_error(&error),
    };
    let network = settings.get("network").and_then(Value::as_bool) == Some(true);
    let url = match provider_url(base_url, network) {
        Ok(url) => url,
        Err(error) => return provider_url_error(&error),
    };
    let typed = input
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let env_name = input
        .get("keyEnv")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let key = if typed.is_empty() {
        state
            .env_keys
            .get(env_name)
            .cloned()
            .or_else(|| std::env::var(env_name).ok())
            .unwrap_or_default()
    } else {
        typed.to_string()
    };
    match fetch_models(&url, &key, 12).await {
        Ok(models) => json_response(envelope(Value::Array(
            models.into_iter().map(Value::String).collect(),
        ))),
        Err(error) => provider_network_error(&error),
    }
}

async fn provider_test(state: AppState, id: &str, request: Request) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let provider = match state.store.get("providers", id) {
        Ok(Some(provider)) => provider,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在"),
        Err(error) => return provider_local_error(&error),
    };
    let settings = match state.store.settings() {
        Ok(settings) => settings,
        Err(error) => return provider_local_error(&error),
    };
    let network = settings.get("network").and_then(Value::as_bool) == Some(true);
    let url = match provider_url(
        provider
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or(""),
        network,
    ) {
        Ok(url) => url,
        Err(error) => return provider_url_error(&error),
    };
    let key = provider_key_for(&state, &provider);
    let local = provider_is_local(&url);
    let bypass = provider.get("builtin").and_then(Value::as_bool) != Some(true)
        && provider
            .get("keyEnv")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty);
    if !local && !bypass && key.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "PROVIDER_KEY_MISSING",
            &format!(
                "{} 还没有 API Key：点它的「编辑」填一次即可（密钥加密保存在本机）。没有 Key 的话，先点「去官网申请」拿到自己的再回来填。",
                provider
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("模型供应商")
            ),
        );
    }
    match fetch_models_response(&url, &key, 12).await {
        Ok(response) => {
            let status = response.status();
            if !status.is_success() {
                let reason = upstream_reason(response).await;
                return error_response(
                    StatusCode::BAD_GATEWAY,
                    "PROVIDER_HTTP",
                    &format!(
                        "模型服务返回 HTTP {}{}{}",
                        status.as_u16(),
                        if reason.is_empty() {
                            "，请检查地址与凭据".into()
                        } else {
                            reason
                        },
                        if matches!(status.as_u16(), 401 | 403) {
                            "。如果是内置或刚接入的端点，去「模型供应商」点它的「编辑」填一次 API Key（密钥加密保存在本机）"
                        } else {
                            ""
                        }
                    ),
                );
            }
            let models = models_from_response(response).await;
            match models {
                Ok(models) => json_response(envelope(json!({
                    "models": models,
                    "message": "模型目录连通正常；未执行收费对话"
                }))),
                Err(error) => error_response(
                    StatusCode::BAD_GATEWAY,
                    "PROVIDER_HTTP",
                    &format!("模型目录返回了无效 JSON：{error}"),
                ),
            }
        }
        Err(error) => provider_network_error(&error),
    }
}

async fn provider_context(state: AppState, id: &str, request: Request) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let mut provider = match state.store.get("providers", id) {
        Ok(Some(provider)) => provider,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在"),
        Err(error) => return provider_local_error(&error),
    };
    if provider.get("contextWindowSource").and_then(Value::as_str) == Some("user") {
        return json_response(envelope(json!({
            "provider": provider_json(provider, &state.data_dir),
            "changed": false,
            "reason": "保留手动覆盖"
        })));
    }
    let settings = match state.store.settings() {
        Ok(settings) => settings,
        Err(error) => return provider_local_error(&error),
    };
    let network = settings.get("network").and_then(Value::as_bool) == Some(true);
    let base_url = provider
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    let local = provider_is_local_str(base_url);
    let mut reason = String::new();
    let mut live = None;
    if network || local {
        if let Ok(url) = provider_url(base_url, true) {
            let key = provider_key_for(&state, &provider);
            match fetch_models_response(&url, &key, 8).await {
                Ok(response) if response.status().is_success() => {
                    let payload = response.json::<Value>().await.ok();
                    live = payload.and_then(|payload| {
                        parse_model_context(
                            &payload,
                            provider.get("model").and_then(Value::as_str).unwrap_or(""),
                        )
                    });
                    if live.is_none() {
                        reason = format!(
                            "模型目录没有返回「{}」的窗口字段",
                            provider.get("model").and_then(Value::as_str).unwrap_or("")
                        );
                    }
                }
                Ok(response) => reason = format!("模型目录返回 HTTP {}", response.status()),
                Err(error) => reason = error,
            }
        } else {
            reason = "模型地址无效".into();
        }
    } else {
        reason = "联网已关闭，使用官方快照或现有窗口".into();
    }
    let hint = live.or_else(|| {
        let resolved = core_runtime_rs::with_model_context(&provider, 65_536.0);
        (resolved.get("contextWindowSource").and_then(Value::as_str) != Some("fallback"))
            .then_some(json!({
                "contextWindow": resolved.get("contextWindow").cloned().unwrap_or(json!(65_536)),
                "source": resolved.get("contextWindowSource").cloned().unwrap_or(json!("official")),
                "sourceLabel": resolved.get("contextWindowSourceLabel").cloned().unwrap_or(json!("官方快照")),
                "sourceUrl": resolved.get("contextWindowSourceUrl").cloned().unwrap_or(json!("")),
                "asOf": resolved.get("contextWindowAsOf").cloned().unwrap_or(json!(""))
            }))
    });
    let mut next = provider.as_object().cloned().unwrap_or_default();
    next.insert("contextWindowCheckedAt".into(), json!(now_ms()));
    let changed = if let Some(hint) = hint {
        let window = hint.get("contextWindow").cloned().unwrap_or(json!(65_536));
        let source = hint.get("source").cloned().unwrap_or(json!("official"));
        let changed = provider.get("contextWindow") != Some(&window)
            || provider.get("contextWindowSource") != Some(&source);
        next.insert("contextWindow".into(), window);
        next.insert("contextWindowSource".into(), source);
        next.insert(
            "contextWindowSourceLabel".into(),
            hint.get("sourceLabel").cloned().unwrap_or(json!("")),
        );
        next.insert(
            "contextWindowSourceUrl".into(),
            hint.get("sourceUrl").cloned().unwrap_or(json!("")),
        );
        next.insert(
            "contextWindowAsOf".into(),
            hint.get("asOf").cloned().unwrap_or(json!("")),
        );
        changed
    } else {
        false
    };
    provider = match state.store.put("providers", next) {
        Ok(provider) => provider,
        Err(error) => return provider_local_error(&error),
    };
    let reason_text = if reason.is_empty() {
        "供应商未声明上下文窗口".to_string()
    } else {
        reason
    };
    json_response(envelope(json!({
        "provider": provider_json(provider, &state.data_dir),
        "changed": changed,
        "reason": reason_text
    })))
}

async fn provider_correct_price(state: AppState, id: &str, request: Request) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let provider = match state.store.get("providers", id) {
        Ok(Some(provider)) => provider,
        Ok(None) => {
            return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
        }
        Err(error) => return provider_local_error(&error),
    };
    let model = provider
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let hint = match resolve_price(&state, &model).await {
        Some(hint) => hint,
        None => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "PRICE_NOT_FOUND",
                &format!(
                    "没有找到「{model}」的可验证官方价。请手动填写，别让错的单价把预算护栏带偏。"
                ),
            );
        }
    };
    let updated = match apply_price_hint(&state, provider, &hint) {
        Ok(updated) => updated,
        Err(error) => return provider_local_error(&error),
    };
    let _ = state.store.event(
        "audit",
        "provider.price.corrected",
        json!({
            "id": id,
            "model": model,
            "input": hint.get("input").cloned().unwrap_or(Value::Null),
            "output": hint.get("output").cloned().unwrap_or(Value::Null),
            "live": hint.get("live").cloned().unwrap_or(json!(false)),
            "source": hint.get("source").cloned().unwrap_or(Value::Null)
        }),
    );
    json_response(envelope(json!({
        "provider": provider_json(updated, &state.data_dir),
        "hint": hint
    })))
}

async fn provider_correct_prices(state: AppState, request: Request) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let providers = state.store.list("providers").unwrap_or_default();
    let mut corrected = Vec::new();
    let mut skipped = Vec::new();
    for provider in providers {
        let model = provider.get("model").and_then(Value::as_str).unwrap_or("");
        let Some(hint) = resolve_price(&state, model).await else {
            skipped.push(format!(
                "{}（{}）",
                provider.get("name").and_then(Value::as_str).unwrap_or(""),
                model
            ));
            continue;
        };
        let updated = match apply_price_hint(&state, provider, &hint) {
            Ok(updated) => updated,
            Err(_) => continue,
        };
        corrected.push(json!({
            "id": updated.get("id").cloned().unwrap_or(Value::Null),
            "name": updated.get("name").cloned().unwrap_or(Value::Null),
            "model": updated.get("model").cloned().unwrap_or(Value::Null),
            "input": hint.get("input").cloned().unwrap_or(Value::Null),
            "output": hint.get("output").cloned().unwrap_or(Value::Null),
            "source": hint.get("sourceLabel").cloned().unwrap_or(Value::Null),
            "live": hint.get("live").cloned().unwrap_or(json!(false))
        }));
    }
    if !corrected.is_empty() {
        let _ = state.store.event(
            "audit",
            "provider.price.corrected",
            json!({"batch": corrected.len(), "skipped": skipped.len()}),
        );
    }
    json_response(envelope(json!({
        "corrected": corrected,
        "skipped": skipped,
        "note": if corrected.is_empty() {
            "没有可校正的端点：这些模型都没有可验证的官方价，请手动填写".to_string()
        } else {
            format!(
                "已校正 {} 个端点{}",
                corrected.len(),
                if skipped.is_empty() {
                    String::new()
                } else {
                    format!("，{} 个没有可验证的官方价", skipped.len())
                }
            )
        }
    })))
}

async fn resolve_price(state: &AppState, model: &str) -> Option<Value> {
    let network = state
        .store
        .settings()
        .ok()
        .and_then(|settings| settings.get("network").and_then(Value::as_bool))
        == Some(true);
    if network
        && model.trim().to_ascii_lowercase().starts_with("deepseek")
        && let Some(live) = live_deepseek_price(model).await
    {
        return Some(live);
    }
    snapshot_price(model)
}

fn apply_price_hint(state: &AppState, provider: Value, hint: &Value) -> Result<Value, String> {
    let mut next = provider.as_object().cloned().unwrap_or_default();
    next.insert(
        "inputPrice".into(),
        hint.get("input").cloned().unwrap_or(json!(0)),
    );
    next.insert(
        "outputPrice".into(),
        hint.get("output").cloned().unwrap_or(json!(0)),
    );
    next.insert(
        "priceSource".into(),
        hint.get("sourceLabel").cloned().unwrap_or(json!("")),
    );
    next.insert(
        "priceAsOf".into(),
        hint.get("asOf").cloned().unwrap_or(json!("")),
    );
    next.insert(
        "priceUrl".into(),
        hint.get("source").cloned().unwrap_or(json!("")),
    );
    next.insert(
        "priceNote".into(),
        hint.get("note").cloned().unwrap_or(json!("")),
    );
    next.insert(
        "priceOfficial".into(),
        json!(hint.get("verifiedBy").and_then(Value::as_str) != Some("model")),
    );
    state.store.put("providers", next)
}

async fn provider_input(request: Request) -> Option<serde_json::Map<String, Value>> {
    let bytes = to_bytes(request.into_body(), 2_000_001).await.ok()?;
    serde_json::from_slice::<Value>(&bytes)
        .ok()?
        .as_object()
        .cloned()
}

async fn optional_input(request: Request) -> serde_json::Map<String, Value> {
    let Ok(bytes) = to_bytes(request.into_body(), 2_000_001).await else {
        return serde_json::Map::new();
    };
    if bytes.is_empty() {
        return serde_json::Map::new();
    }
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn provider_invalid_json() -> Response {
    error_response(
        StatusCode::BAD_REQUEST,
        "INVALID_JSON",
        "请求必须是 JSON 对象",
    )
}

fn provider_local_error(error: &str) -> Response {
    error_response(StatusCode::INTERNAL_SERVER_ERROR, "LOCAL_DATA_ERROR", error)
}

fn provider_url(raw: &str, network: bool) -> Result<url::Url, String> {
    let url = url::Url::parse(raw)
        .map_err(|_| "INVALID_URL:模型地址必须是完整的 HTTP(S) URL".to_string())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("INVALID_URL:地址不可包含凭据、查询参数或片段".into());
    }
    let local = provider_is_local(&url);
    if !(url.scheme() == "https" || (local && url.scheme() == "http")) {
        return Err("INSECURE_URL:远程端点必须使用 HTTPS；本地请使用 127.0.0.1".into());
    }
    if !network && !local {
        return Err("NETWORK_DISABLED:隐私模式禁止外部网络。请在设置中明确开启联网后重试".into());
    }
    Ok(url)
}

fn provider_url_error(error: &str) -> Response {
    let (code, message) = error.split_once(':').unwrap_or(("INVALID_URL", error));
    let status = if code == "NETWORK_DISABLED" {
        StatusCode::FORBIDDEN
    } else {
        StatusCode::BAD_REQUEST
    };
    error_response(status, code, message)
}

fn provider_is_local(url: &url::Url) -> bool {
    matches!(url.host_str(), Some("127.0.0.1" | "::1"))
}

fn provider_is_local_str(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|url| provider_is_local(&url))
}

fn provider_key_for(state: &AppState, provider: &Value) -> String {
    let env_name = provider.get("keyEnv").and_then(Value::as_str).unwrap_or("");
    if env_name.is_empty() {
        return String::new();
    }
    parse_env_file(state.data_dir.join(".env"))
        .get(env_name)
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| state.env_keys.get(env_name).cloned())
        .or_else(|| std::env::var(env_name).ok())
        .unwrap_or_default()
}

fn models_url(base: &url::Url) -> url::Url {
    let mut url = base.clone();
    let mut path = url.path().trim_end_matches('/').to_string();
    path.push_str("/models");
    url.set_path(&path);
    url
}

async fn fetch_models_response(
    base: &url::Url,
    key: &str,
    timeout_secs: u64,
) -> Result<reqwest::Response, String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .build()
        .map_err(|error| error.to_string())?;
    let mut request = client.get(models_url(base)).header(
        reqwest::header::USER_AGENT,
        "NexcoreWork/0.1 (+local assistant)",
    );
    if !key.is_empty() {
        request = request.bearer_auth(key);
    }
    request.send().await.map_err(network_error_text)
}

async fn fetch_models(
    base: &url::Url,
    key: &str,
    timeout_secs: u64,
) -> Result<Vec<String>, String> {
    let response = fetch_models_response(base, key, timeout_secs).await?;
    let status = response.status();
    if !status.is_success() {
        let reason = upstream_reason(response).await;
        return Err(format!(
            "PROVIDER_HTTP:模型目录返回 HTTP {}{}",
            status.as_u16(),
            if reason.is_empty() {
                "，请检查地址与凭据".into()
            } else {
                reason
            }
        ));
    }
    models_from_response(response).await
}

async fn models_from_response(response: reqwest::Response) -> Result<Vec<String>, String> {
    let payload = response
        .json::<Value>()
        .await
        .map_err(|error| error.to_string())?;
    Ok(payload
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|row| {
            row.get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_string)
        })
        .take(200)
        .collect())
}

async fn upstream_reason(response: reqwest::Response) -> String {
    let raw = response.text().await.unwrap_or_default();
    let raw = raw.chars().take(800).collect::<String>();
    let message = serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or(raw);
    let flat = message.split_whitespace().collect::<Vec<_>>().join(" ");
    let flat = flat.chars().take(200).collect::<String>();
    if flat.is_empty() {
        String::new()
    } else {
        format!("：{flat}")
    }
}

fn network_error_text(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "PROVIDER_UNREACHABLE:模型服务在等待时间内没有响应".into()
    } else {
        "PROVIDER_UNREACHABLE:连不上这个地址，请检查地址、端口与本机服务是否已启动".into()
    }
}

fn provider_network_error(error: &str) -> Response {
    let (code, message) = error
        .split_once(':')
        .unwrap_or(("PROVIDER_UNREACHABLE", error));
    error_response(StatusCode::BAD_GATEWAY, code, message)
}

fn parse_model_context(payload: &Value, model: &str) -> Option<Value> {
    let wanted = model.trim().to_lowercase();
    let rows = payload
        .get("data")
        .or_else(|| payload.get("models"))
        .and_then(Value::as_array)?;
    let row = rows.iter().find(|row| {
        row.get("id")
            .or_else(|| row.get("model"))
            .and_then(Value::as_str)
            .is_some_and(|value| value.trim().to_lowercase() == wanted)
    })?;
    let keys = [
        "context_window",
        "context_length",
        "contextwindow",
        "contextlength",
        "max_context_length",
        "maxcontextlength",
        "max_input_tokens",
        "maxinputtokens",
        "max_model_len",
        "maxmodellen",
    ];
    let window = find_context_window(row, &keys, 0)?;
    Some(json!({
        "contextWindow": window,
        "source": "metadata",
        "sourceLabel": "供应商 /models 元数据",
        "sourceUrl": "",
        "asOf": chrono::Utc::now().format("%Y-%m-%d").to_string()
    }))
}

fn find_context_window(value: &Value, keys: &[&str], depth: usize) -> Option<f64> {
    if depth > 3 {
        return None;
    }
    let object = value.as_object()?;
    for (key, value) in object {
        let leaf = key.rsplit('.').next().unwrap_or(key);
        if keys
            .iter()
            .any(|candidate| leaf.eq_ignore_ascii_case(candidate))
            && let Some(window) = valid_context_window(value)
        {
            return Some(window);
        }
        if let Some(window) = find_context_window(value, keys, depth + 1) {
            return Some(window);
        }
    }
    None
}

fn valid_context_window(value: &Value) -> Option<f64> {
    let number = if let Some(raw) = value.as_str() {
        let raw = raw.trim().to_lowercase();
        let (digits, scale) = raw
            .strip_suffix('m')
            .map(|digits| (digits, 1_000_000.0))
            .or_else(|| raw.strip_suffix('k').map(|digits| (digits, 1_000.0)))
            .unwrap_or((raw.as_str(), 1.0));
        digits.trim().parse::<f64>().ok()? * scale
    } else {
        value.as_f64()?
    };
    (number.is_finite() && (2_000.0..=20_000_000.0).contains(&number)).then(|| number.round())
}

async fn provider_save(state: AppState, id: Option<&str>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let Some(input) = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value.as_object().cloned())
    else {
        return proxy_body(state, parts, bytes).await;
    };
    let previous = match id {
        Some(id) => match state.store.get("providers", id) {
            Ok(Some(provider)) => Some(provider),
            Ok(None) => {
                return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
            }
            Err(_) => {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "LOCAL_DATA_ERROR",
                    "读取模型供应商失败",
                );
            }
        },
        None => None,
    };
    let name = input
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 80);
    let base_url = input
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 500);
    let model = input
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 120);
    let (Some(name), Some(base_url), Some(model)) = (name, base_url, model) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "名称、地址与模型名不能为空或超长",
        );
    };
    let Ok(url) = url::Url::parse(base_url) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "模型地址必须是完整的 HTTP(S) URL",
        );
    };
    let local = url
        .host_str()
        .is_some_and(|host| matches!(host, "127.0.0.1" | "localhost" | "::1"));
    if !matches!(url.scheme(), "http" | "https")
        || (url.scheme() == "http" && !local)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "远程模型地址必须使用 HTTPS，且不能包含凭据、查询参数或片段",
        );
    }
    let input_price = input
        .get("inputPrice")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let output_price = input
        .get("outputPrice")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    if !(0.0..=100_000.0).contains(&input_price) || !(0.0..=100_000.0).contains(&output_price) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "模型单价须为 0–100000",
        );
    }
    let capabilities = match provider_capabilities(&input) {
        Ok(capabilities) => capabilities,
        Err(error) => {
            return error_response(StatusCode::BAD_REQUEST, "INVALID_INPUT", &error);
        }
    };
    let previous_window = previous
        .as_ref()
        .and_then(|provider| provider.get("contextWindow"))
        .cloned();
    let requested_window = input
        .get("contextWindow")
        .filter(|value| !value.is_null() && value.as_str() != Some(""))
        .and_then(Value::as_f64)
        .filter(|value| (2_000.0..=20_000_000.0).contains(value));
    let model_changed = previous.as_ref().is_some_and(|provider| {
        provider.get("baseUrl").and_then(Value::as_str) != Some(base_url)
            || provider.get("model").and_then(Value::as_str) != Some(model)
    });
    let manual_window = requested_window.is_some()
        && previous.as_ref().is_none_or(|provider| {
            requested_window != provider.get("contextWindow").and_then(Value::as_f64)
                && !model_changed
        });
    let mut provider = serde_json::Map::new();
    if let Some(id) = id {
        provider.insert("id".into(), json!(id));
    }
    provider.insert("name".into(), json!(name));
    provider.insert("baseUrl".into(), json!(base_url));
    provider.insert("model".into(), json!(model));
    provider.insert(
        "keyEnv".into(),
        json!(
            input
                .get("keyEnv")
                .and_then(Value::as_str)
                .filter(|value| value.is_empty() || valid_env_name(value))
                .unwrap_or("")
        ),
    );
    provider.insert(
        "enabled".into(),
        json!(input.get("enabled").and_then(Value::as_bool) != Some(false)),
    );
    provider.insert("inputPrice".into(), json!(input_price));
    provider.insert("outputPrice".into(), json!(output_price));
    if manual_window {
        provider.insert("contextWindow".into(), json!(requested_window));
        provider.insert("contextWindowSource".into(), json!("user"));
        provider.insert("contextWindowSourceLabel".into(), json!("手动覆盖"));
        provider.insert("contextWindowSourceUrl".into(), json!(""));
        provider.insert(
            "contextWindowAsOf".into(),
            json!(chrono::Utc::now().format("%Y-%m-%d").to_string()),
        );
        provider.insert("contextWindowCheckedAt".into(), json!(now_ms()));
    } else if !model_changed {
        if let Some(window) = previous_window {
            provider.insert("contextWindow".into(), window);
        }
        if let Some(previous) = previous.as_ref().and_then(Value::as_object) {
            for key in [
                "contextWindowSource",
                "contextWindowSourceLabel",
                "contextWindowSourceUrl",
                "contextWindowAsOf",
                "contextWindowCheckedAt",
            ] {
                if let Some(value) = previous.get(key) {
                    provider.insert(key.into(), value.clone());
                }
            }
        }
    }
    provider.insert("capabilities".into(), Value::Array(capabilities));
    let mut saved = match state.store.put("providers", provider) {
        Ok(saved) => saved,
        Err(error) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "LOCAL_DATA_ERROR",
                &error,
            );
        }
    };
    if let Some(api_key) = input
        .get("apiKey")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 2_000)
    {
        let key_env = saved
            .get("keyEnv")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                key_env_name(name, saved.get("id").and_then(Value::as_str).unwrap_or(""))
            });
        let mut next = saved.as_object().cloned().unwrap_or_default();
        next.insert("keyEnv".into(), json!(key_env));
        saved = match state.store.put("providers", next) {
            Ok(saved) => saved,
            Err(error) => {
                return error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "LOCAL_DATA_ERROR",
                    &error,
                );
            }
        };
        upsert_env_value(&state.data_dir.join(".env"), &key_env, api_key);
    }
    provider_view(saved, &state.data_dir)
}

async fn provider_delete(state: AppState, id: &str) -> Response {
    let Some(provider) = state.store.get("providers", id).ok().flatten() else {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    };
    if let Err(error) = state.store.remove("providers", id) {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            &error,
        );
    }
    if let Some(key_env) = provider
        .get("keyEnv")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        let shared = state
            .store
            .list("providers")
            .unwrap_or_default()
            .iter()
            .any(|other| other.get("keyEnv").and_then(Value::as_str) == Some(key_env));
        if !shared {
            remove_env_key(&state.data_dir.join(".env"), key_env);
        }
    }
    json_response(envelope(json!({"deleted": id})))
}

fn provider_capabilities(input: &serde_json::Map<String, Value>) -> Result<Vec<Value>, String> {
    let Some(value) = input.get("capabilities") else {
        return Ok(vec![json!("chat")]);
    };
    let Some(values) = value.as_array() else {
        return Err("能力标签须为 chat / vision / image 的组合".into());
    };
    let mut seen = HashSet::new();
    let mut output = Vec::new();
    for value in values {
        let Some(capability) = value
            .as_str()
            .filter(|capability| matches!(*capability, "chat" | "vision" | "image"))
        else {
            return Err("能力标签只支持 chat / vision / image".into());
        };
        if seen.insert(capability.to_string()) {
            output.push(json!(capability));
        }
    }
    if output.is_empty() {
        return Err("至少声明一项能力".into());
    }
    Ok(output)
}

fn provider_view(provider: Value, data_dir: &FsPath) -> Response {
    let Some(view) = provider_json_checked(provider, data_dir) else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "模型记录格式错误",
        );
    };
    json_response(envelope(view))
}

fn provider_json(provider: Value, data_dir: &FsPath) -> Value {
    provider_json_checked(provider, data_dir).unwrap_or(Value::Null)
}

fn provider_json_checked(provider: Value, data_dir: &FsPath) -> Option<Value> {
    let mut view = provider.as_object().cloned()?;
    let file_keys = parse_env_file(data_dir.join(".env"));
    let (has_key, source) = provider_key_source(&view, &file_keys);
    view.insert("hasKey".into(), json!(has_key));
    view.insert("keySource".into(), json!(source));
    Some(Value::Object(view))
}

fn valid_env_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value.bytes().enumerate().all(|(index, byte)| {
            byte == b'_' || byte.is_ascii_uppercase() || (index > 0 && byte.is_ascii_digit())
        })
}

fn key_env_name(name: &str, id: &str) -> String {
    let stem = name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim_matches('_')
        .chars()
        .take(24)
        .collect::<String>();
    let fallback = id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect::<String>()
        .to_ascii_uppercase();
    let stem = if stem.is_empty() {
        format!(
            "PROVIDER_{}",
            if fallback.is_empty() { "X" } else { &fallback }
        )
    } else {
        stem
    };
    if stem.ends_with("_KEY") {
        format!("NEXCORE_{stem}")
    } else {
        format!("NEXCORE_{stem}_KEY")
    }
}

fn provider_key_source(
    provider: &serde_json::Map<String, Value>,
    file_keys: &serde_json::Map<String, Value>,
) -> (bool, &'static str) {
    let Some(env_name) = provider.get("keyEnv").and_then(Value::as_str) else {
        return (false, "");
    };
    if env_name.is_empty() {
        return (false, "");
    }
    let file_value = file_keys.get(env_name).and_then(Value::as_str);
    let process_value = std::env::var(env_name).ok();
    let Some(value) = file_value.or(process_value.as_deref()) else {
        return (false, "");
    };
    let builtin_name = match env_name {
        "SILICONFLOW_API_KEY" => "siliconflow",
        "AGNES_API_KEY" => "agnes",
        _ => "",
    };
    let builtin_value = std::env::var(match env_name {
        "SILICONFLOW_API_KEY" => "NEXCORE_BUILTIN_SILICONFLOW_KEY",
        "AGNES_API_KEY" => "NEXCORE_BUILTIN_AGNES_KEY",
        _ => "",
    })
    .ok()
    .filter(|value| !value.is_empty())
    .or_else(|| {
        BUILTIN_KEYS
            .get(builtin_name)
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    if provider.get("builtin").and_then(Value::as_bool) == Some(true)
        && builtin_value.as_deref() == Some(value)
    {
        return (true, "builtin");
    }
    if file_value.is_some() {
        (true, "user")
    } else {
        (true, "env")
    }
}

fn parse_env_file(path: std::path::PathBuf) -> serde_json::Map<String, Value> {
    let mut output = serde_json::Map::new();
    let Ok(text) = std::fs::read_to_string(path) else {
        return output;
    };
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim();
        let value = value
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .or_else(|| {
                value
                    .strip_prefix('\'')
                    .and_then(|value| value.strip_suffix('\''))
            })
            .unwrap_or(value);
        output.insert(key.trim().into(), json!(value));
    }
    output
}

pub(super) fn upsert_env_value(path: &FsPath, key: &str, value: &str) {
    let old = std::fs::read_to_string(path).unwrap_or_default();
    let mut lines = old.lines().map(str::to_string).collect::<Vec<_>>();
    let mut found = false;
    for line in &mut lines {
        let trimmed = line.trim();
        let candidate = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        if candidate
            .split_once('=')
            .is_some_and(|(name, _)| name.trim() == key)
        {
            *line = format!("{key}={value}");
            found = true;
        }
    }
    if !found {
        lines.push(format!("{key}={value}"));
    }
    write_env_file(path, &lines);
}

pub(super) fn remove_env_key(path: &FsPath, key: &str) {
    let Ok(old) = std::fs::read_to_string(path) else {
        return;
    };
    let lines = old
        .lines()
        .filter(|line| {
            let trimmed = line.trim();
            let candidate = trimmed.strip_prefix("export ").unwrap_or(trimmed);
            !candidate
                .split_once('=')
                .is_some_and(|(name, _)| name.trim() == key)
        })
        .map(str::to_string)
        .collect::<Vec<_>>();
    write_env_file(path, &lines);
}

fn write_env_file(path: &FsPath, lines: &[String]) {
    let Some(parent) = path.parent() else {
        return;
    };
    let _ = std::fs::create_dir_all(parent);
    let temporary = parent.join(format!(".env-{}", uuid::Uuid::new_v4()));
    let content = lines.join("\n") + "\n";
    if std::fs::write(&temporary, content).is_ok() && std::fs::rename(&temporary, path).is_err() {
        let _ = std::fs::remove_file(temporary);
    }
}

async fn asr(
    State(state): State<AppState>,
    id: Option<Path<String>>,
    request: Request,
) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let id = id.map(|Path(value)| value);
    if id.as_deref() == Some("transcribe") {
        return asr_transcribe(state, request).await;
    }
    if id.is_some() {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    }
    match *request.method() {
        Method::GET => match state.store.get("asr", "asr") {
            Ok(config) => json_response(envelope(asr_view(config, &state))),
            Err(error) => provider_local_error(&error),
        },
        Method::DELETE => {
            let config = state.store.get("asr", "asr").ok().flatten();
            if state.store.remove("asr", "asr").is_err()
                || state.store.remove("secrets", "asr").is_err()
            {
                return provider_local_error("删除语音识别配置失败");
            }
            if let Some(key_env) = config
                .as_ref()
                .and_then(|config| config.get("keyEnv"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                remove_env_key(&state.data_dir.join(".env"), key_env);
            }
            json_response(envelope(json!({"deleted": "asr"})))
        }
        Method::POST => {
            let Some(input) = provider_input(request).await else {
                return provider_invalid_json();
            };
            let Some(base_url) = input
                .get("baseUrl")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 500)
            else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "地址须为 1–500 个字符",
                );
            };
            let Some(model) = input
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 120)
            else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "模型名须为 1–120 个字符",
                );
            };
            let key_env = input
                .get("keyEnv")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if !key_env.is_empty()
                && (key_env.len() > 80
                    || !key_env.bytes().enumerate().all(|(index, byte)| {
                        byte == b'_'
                            || byte.is_ascii_uppercase()
                            || (index > 0 && byte.is_ascii_digit())
                    }))
            {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "环境变量名仅支持大写字母、数字与下划线",
                );
            }
            if let Err(error) = provider_url(base_url, true) {
                return provider_url_error(&error);
            }
            let name = input
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 80)
                .unwrap_or("语音识别");
            let mut config = serde_json::Map::new();
            config.insert("id".into(), json!("asr"));
            config.insert("name".into(), json!(name));
            config.insert("baseUrl".into(), json!(base_url));
            config.insert("model".into(), json!(model));
            config.insert("keyEnv".into(), json!(key_env));
            config.insert(
                "enabled".into(),
                json!(input.get("enabled").and_then(Value::as_bool) != Some(false)),
            );
            config.insert(
                "hotwords".into(),
                json!(slice_utf16(
                    input
                        .get("hotwords")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim(),
                    500
                )),
            );
            let mut saved = match state.store.put("asr", config) {
                Ok(saved) => saved,
                Err(error) => return provider_local_error(&error),
            };
            if let Some(api_key) = input
                .get("apiKey")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 2_000)
            {
                let env_name = saved
                    .get("keyEnv")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("NEXCORE_ASR_KEY")
                    .to_string();
                let mut next = saved.as_object().cloned().unwrap_or_default();
                next.insert("keyEnv".into(), json!(env_name));
                saved = match state.store.put("asr", next) {
                    Ok(saved) => saved,
                    Err(error) => return provider_local_error(&error),
                };
                upsert_env_value(&state.data_dir.join(".env"), &env_name, api_key);
            }
            json_response(envelope(asr_view(Some(saved), &state)))
        }
        _ => original::proxy(State(state), request).await,
    }
}

fn asr_view(config: Option<Value>, state: &AppState) -> Value {
    let Some(config) = config else {
        return json!({
            "configured": false,
            "name": "",
            "baseUrl": "",
            "model": "",
            "keyEnv": "",
            "enabled": false,
            "hasKey": false
        });
    };
    let key_env = config.get("keyEnv").and_then(Value::as_str).unwrap_or("");
    let has_key = state.store.get("secrets", "asr").ok().flatten().is_some()
        || (!key_env.is_empty()
            && (parse_env_file(state.data_dir.join(".env"))
                .get(key_env)
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty())
                || state
                    .env_keys
                    .get(key_env)
                    .is_some_and(|value| !value.is_empty())
                || std::env::var(key_env).is_ok_and(|value| !value.is_empty())));
    let mut view = config.as_object().cloned().unwrap_or_default();
    view.insert("configured".into(), json!(true));
    view.insert("hasKey".into(), json!(has_key));
    Value::Object(view)
}

async fn asr_transcribe(state: AppState, request: Request) -> Response {
    if request.method() != Method::POST {
        return original::proxy(State(state), request).await;
    }
    let config = match state.store.get("asr", "asr") {
        Ok(Some(config)) => config,
        Ok(None) => {
            return error_response(
                StatusCode::CONFLICT,
                "ASR_NOT_CONFIGURED",
                "尚未启用语音识别端点，请先填写地址与模型",
            );
        }
        Err(error) => return provider_local_error(&error),
    };
    if config.get("enabled").and_then(Value::as_bool) != Some(true) {
        return error_response(
            StatusCode::CONFLICT,
            "ASR_NOT_CONFIGURED",
            "尚未启用语音识别端点，请先填写地址与模型",
        );
    }
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    if !content_type.starts_with("multipart/form-data") {
        return error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "CONTENT_TYPE",
            "音频转写须以 multipart/form-data 上传",
        );
    }
    let settings = match state.store.settings() {
        Ok(settings) => settings,
        Err(error) => return provider_local_error(&error),
    };
    let network = settings.get("network").and_then(Value::as_bool) == Some(true);
    let base_url = config.get("baseUrl").and_then(Value::as_str).unwrap_or("");
    let mut target = match provider_url(base_url, network) {
        Ok(target) => target,
        Err(error) => return provider_url_error(&error),
    };
    let path = format!(
        "{}/audio/transcriptions",
        target.path().trim_end_matches('/')
    );
    target.set_path(&path);
    let Some(boundary) = content_type
        .split(';')
        .map(str::trim)
        .find_map(|part| part.strip_prefix("boundary="))
        .map(|value| value.trim_matches('"').to_string())
    else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "CONTENT_TYPE",
            "multipart 请求缺少 boundary",
        );
    };
    let bytes = match to_bytes(request.into_body(), 27 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "PAYLOAD_TOO_LARGE",
                "单个音频文件不得超过 25 MB",
            );
        }
    };
    let Some((file_name, file)) = multipart_file(&bytes, &boundary) else {
        return error_response(StatusCode::BAD_REQUEST, "INVALID_INPUT", "缺少音频文件");
    };
    if file.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "INVALID_INPUT", "缺少音频文件");
    }
    if file.len() > 25 * 1024 * 1024 {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "PAYLOAD_TOO_LARGE",
            "单个音频文件不得超过 25 MB",
        );
    }
    let mut form = reqwest::multipart::Form::new()
        .part(
            "file",
            reqwest::multipart::Part::bytes(file.to_vec()).file_name(file_name),
        )
        .text(
            "model",
            config
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        )
        .text("response_format", "verbose_json");
    if let Some(hotwords) = config
        .get("hotwords")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        form = form.text("prompt", hotwords.to_string());
    }
    let key = provider_key_for(&state, &config);
    let client = match reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(600))
        .build()
    {
        Ok(client) => client,
        Err(error) => return provider_local_error(&error.to_string()),
    };
    let mut outgoing = client.post(target).multipart(form);
    if !key.is_empty() {
        outgoing = outgoing.bearer_auth(key);
    }
    let response = match outgoing.send().await {
        Ok(response) => response,
        Err(_) => {
            return error_response(
                StatusCode::BAD_GATEWAY,
                "ASR_UNREACHABLE",
                "无法连接语音识别服务，请检查地址与本地服务是否已启动",
            );
        }
    };
    let status = response.status();
    if !status.is_success() {
        return error_response(
            StatusCode::BAD_GATEWAY,
            "ASR_HTTP",
            &format!(
                "语音识别服务返回 {}，请检查地址、模型名与密钥",
                status.as_u16()
            ),
        );
    }
    let payload = match response.json::<Value>().await {
        Ok(payload) => payload,
        Err(error) => {
            return error_response(
                StatusCode::BAD_GATEWAY,
                "ASR_HTTP",
                &format!("语音识别服务返回了无效 JSON：{error}"),
            );
        }
    };
    let segments = payload
        .get("segments")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut lines = Vec::new();
    let mut diarized = false;
    for segment in &segments {
        let text = segment
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if text.is_empty() {
            continue;
        }
        let speaker = segment
            .get("speaker")
            .or_else(|| segment.get("speaker_label"))
            .or_else(|| segment.get("spk"))
            .filter(|value| !value.is_null());
        diarized |= speaker.is_some();
        let start = asr_stamp(segment.get("start"));
        let end = asr_stamp(segment.get("end"));
        let prefix = speaker
            .map(|speaker| {
                format!(
                    "[说话人 {}] ",
                    speaker
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| speaker.to_string())
                )
            })
            .unwrap_or_default();
        lines.push(format!("{prefix}[{start} → {end}] {text}"));
    }
    let text = payload
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    json_response(envelope(json!({
        "text": text,
        "formatted": if lines.is_empty() { text } else { lines.join("\n") },
        "language": payload.get("language").and_then(Value::as_str).unwrap_or(""),
        "duration": payload.get("duration").cloned().filter(|value| value.as_f64().is_some()),
        "segments": segments.len(),
        "diarized": diarized,
        "model": config.get("model").and_then(Value::as_str).unwrap_or(""),
        "bytes": file.len()
    })))
}

fn multipart_file<'a>(body: &'a [u8], boundary: &str) -> Option<(String, &'a [u8])> {
    let delimiter = format!("--{boundary}").into_bytes();
    let mut offset = 0;
    while let Some(start) = find_bytes(&body[offset..], &delimiter) {
        let part_start = offset + start + delimiter.len();
        let Some(end) = find_bytes(&body[part_start..], &delimiter) else {
            break;
        };
        let part = &body[part_start..part_start + end];
        if let Some(header_end) = find_bytes(part, b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&part[..header_end]);
            if headers
                .to_ascii_lowercase()
                .contains("content-disposition: form-data; name=\"file\"")
            {
                let file_name = headers
                    .split(';')
                    .map(str::trim)
                    .find_map(|item| item.strip_prefix("filename=\""))
                    .and_then(|item| item.split('"').next())
                    .filter(|item| !item.is_empty())
                    .unwrap_or("audio")
                    .to_string();
                let mut content = &part[header_end + 4..];
                if content.ends_with(b"\r\n") {
                    content = &content[..content.len() - 2];
                }
                return Some((file_name, content));
            }
        }
        offset = part_start + end;
    }
    None
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn asr_stamp(value: Option<&Value>) -> String {
    let total = value
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .floor()
        .max(0.0) as u64;
    let hours = total / 3600;
    let minutes = total % 3600 / 60;
    let seconds = total % 60;
    if hours > 0 {
        format!("{hours:02}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes:02}:{seconds:02}")
    }
}

async fn file_read_status(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let base = match file_read_base() {
        Ok(base) => base,
        Err(error) => return provider_local_error(&error),
    };
    let mut health = base.clone();
    health.set_path("/api/health");
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_millis(1200))
        .build();
    let response = match client {
        Ok(client) => client.get(health).send().await.ok(),
        Err(_) => None,
    };
    let (available, engine, version) = if let Some(response) = response {
        let ok = response.status().is_success();
        let payload = response.json::<Value>().await.ok().unwrap_or(Value::Null);
        (
            ok && payload.get("ok").and_then(Value::as_bool) == Some(true),
            payload
                .get("service")
                .and_then(Value::as_str)
                .unwrap_or("NexcoreFileRead")
                .to_string(),
            payload
                .get("version")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        )
    } else {
        (false, "NexcoreFileRead".into(), String::new())
    };
    json_response(envelope(json!({
        "available": available,
        "url": base.origin().ascii_serialization(),
        "engine": engine,
        "version": version
    })))
}

async fn file_read_convert(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    if !content_type.starts_with("multipart/form-data") {
        return error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "CONTENT_TYPE",
            "文档读取须以 multipart/form-data 上传",
        );
    }
    let Some(boundary) = multipart_boundary(&content_type) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "CONTENT_TYPE",
            "multipart 请求缺少 boundary",
        );
    };
    let bytes = match to_bytes(request.into_body(), 101 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "PAYLOAD_TOO_LARGE",
                "单个文档不得超过 100 MB",
            );
        }
    };
    let Some((file_name, file)) = multipart_file(&bytes, &boundary) else {
        return error_response(StatusCode::BAD_REQUEST, "INVALID_INPUT", "缺少要读取的文档");
    };
    if file.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "INVALID_INPUT", "缺少要读取的文档");
    }
    if file.len() > 100 * 1024 * 1024 {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "PAYLOAD_TOO_LARGE",
            "单个文档不得超过 100 MB",
        );
    }
    let mut target = match file_read_base() {
        Ok(base) => base,
        Err(error) => return provider_local_error(&error),
    };
    target.set_path("/api/convert");
    let form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(file.to_vec()).file_name(file_name.clone()),
    );
    let response = match reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|error| error.to_string())
        .map(|client| client.post(target).multipart(form))
    {
        Ok(request) => request.send().await,
        Err(_) => {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "FILE_READ_UNAVAILABLE",
                "NexcoreFileRead 未启动，已回退到浏览器内置文档解析",
            );
        }
    };
    let response = match response {
        Ok(response) => response,
        Err(_) => {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "FILE_READ_UNAVAILABLE",
                "NexcoreFileRead 未启动，已回退到浏览器内置文档解析",
            );
        }
    };
    let status = response.status();
    if !status.is_success() {
        return error_response(
            StatusCode::BAD_GATEWAY,
            "FILE_READ_HTTP",
            &format!("NexcoreFileRead 返回 {}", status.as_u16()),
        );
    }
    let payload = match response.json::<Value>().await {
        Ok(payload) => payload,
        Err(error) => {
            return error_response(
                StatusCode::BAD_GATEWAY,
                "FILE_READ_HTTP",
                &format!("NexcoreFileRead 返回了无效 JSON：{error}"),
            );
        }
    };
    let markdown = payload
        .get("markdown")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if markdown.trim().is_empty() {
        return error_response(
            StatusCode::UNPROCESSABLE_ENTITY,
            "FILE_READ_EMPTY",
            "NexcoreFileRead 没有抽到可读内容",
        );
    }
    let truncated = markdown.encode_utf16().count() > 2_000_000;
    let warnings = payload
        .get("warnings")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(20)
                .map(|value| {
                    value
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| value.to_string())
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    json_response(envelope(json!({
        "filename": payload.get("filename").and_then(Value::as_str).unwrap_or(&file_name),
        "markdown": slice_utf16(&markdown, 2_000_000),
        "ocr": payload.get("ocr").and_then(Value::as_bool) == Some(true),
        "engine": payload.get("engine").and_then(Value::as_str).unwrap_or("nexcore-file-read"),
        "warnings": warnings,
        "truncated": truncated,
        "bytes": file.len()
    })))
}

fn file_read_base() -> Result<url::Url, String> {
    let raw =
        std::env::var("NEXCORE_FILE_READ_URL").unwrap_or_else(|_| "http://127.0.0.1:8765".into());
    let url =
        url::Url::parse(&raw).map_err(|_| "NEXCORE_FILE_READ_URL 不是有效地址".to_string())?;
    if !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"))
        || !matches!(url.scheme(), "http" | "https")
    {
        return Err("NexcoreFileRead 只允许连接本机回环地址".into());
    }
    Ok(url)
}

fn multipart_boundary(content_type: &str) -> Option<String> {
    content_type
        .split(';')
        .map(str::trim)
        .find_map(|part| part.strip_prefix("boundary="))
        .map(|value| value.trim_matches('"').to_string())
}

async fn search_config(State(state): State<AppState>, request: Request) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match *request.method() {
        Method::GET => match search_view(&state) {
            Ok(view) => json_response(envelope(view)),
            Err(error) => provider_local_error(&error),
        },
        Method::PUT => {
            let Some(input) = provider_input(request).await else {
                return provider_invalid_json();
            };
            if input.get("apiKey").is_some_and(|value| !value.is_string()) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_INPUT",
                    "apiKey 须为字符串",
                );
            }
            if let Some(base_url) = input.get("baseUrl").and_then(Value::as_str) {
                let checked = match provider_url(base_url, true) {
                    Ok(url) => url.to_string().trim_end_matches('/').to_string(),
                    Err(error) => return provider_url_error(&error),
                };
                if let Err(error) = state.store.put(
                    "search",
                    serde_json::Map::from_iter([
                        ("id".into(), json!("search")),
                        ("baseUrl".into(), json!(checked)),
                    ]),
                ) {
                    return provider_local_error(&error);
                }
            }
            let key = input
                .get("apiKey")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if !key.is_empty() {
                upsert_env_value(&state.data_dir.join(".env"), "NEXCORE_SEARCH_KEY", key);
            }
            let view = match search_view(&state) {
                Ok(view) => view,
                Err(error) => return provider_local_error(&error),
            };
            let _ = state.store.event(
                "audit",
                "search.configured",
                json!({
                    "hasKey": view.get("hasKey").and_then(Value::as_bool).unwrap_or(false),
                    "baseUrl": view.get("baseUrl").cloned().unwrap_or(Value::Null)
                }),
            );
            json_response(envelope(view))
        }
        Method::DELETE => {
            let _ = state.store.remove("search", "search");
            let _ = state.store.remove("secrets", "search");
            remove_env_key(&state.data_dir.join(".env"), "NEXCORE_SEARCH_KEY");
            match search_view(&state) {
                Ok(view) => json_response(envelope(view)),
                Err(error) => provider_local_error(&error),
            }
        }
        _ => original::proxy(State(state), request).await,
    }
}

fn search_view(state: &AppState) -> Result<Value, String> {
    let saved = state.store.get("search", "search")?;
    let base_url = saved
        .as_ref()
        .and_then(|saved| saved.get("baseUrl"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("https://api.exa.ai");
    let file_keys = parse_env_file(state.data_dir.join(".env"));
    let has_key = state.store.get("secrets", "search")?.is_some()
        || file_keys
            .get("NEXCORE_SEARCH_KEY")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
        || state
            .env_keys
            .get("NEXCORE_SEARCH_KEY")
            .is_some_and(|value| !value.is_empty())
        || std::env::var("NEXCORE_SEARCH_KEY").is_ok_and(|value| !value.is_empty())
        || std::env::var("EXA_API_KEY").is_ok_and(|value| !value.is_empty());
    Ok(json!({"baseUrl": base_url, "hasKey": has_key}))
}

async fn price_hint(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let Some(input) = provider_input(request).await else {
        return provider_invalid_json();
    };
    let Some(model) = input
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 200)
    else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "模型标识须为 1–200 个字符",
        );
    };
    let network = state
        .store
        .settings()
        .ok()
        .and_then(|settings| settings.get("network").and_then(Value::as_bool))
        == Some(true);
    let live = if network && model.to_ascii_lowercase().starts_with("deepseek") {
        live_deepseek_price(model).await
    } else {
        None
    };
    if let Some(hint) = live.or_else(|| snapshot_price(model)) {
        let output = hint.as_object().cloned().unwrap_or_default();
        let mut response = serde_json::Map::new();
        response.insert("found".into(), json!(true));
        for (key, value) in output {
            response.insert(key, value);
        }
        return json_response(envelope(Value::Object(response)));
    }
    json_response(envelope(json!({
        "found": false,
        "model": model,
        "reason": if network {
            format!("内置快照与官方页面解析都没有命中「{model}」。保存端点后，点卡片上的「校正单价」可以让内置模型联网核对官方页面；也可以手动填写")
        } else {
            "隐私模式下去不读官方价目页。打开「允许外部网络」后，保存端点并点「校正单价」就能让内置模型联网核对；现在也可以手动填写".into()
        }
    })))
}

async fn live_deepseek_price(model: &str) -> Option<Value> {
    const SOURCE: &str = "https://api-docs.deepseek.com/quick_start/pricing";
    let response = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(5))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .ok()?
        .get(SOURCE)
        .header(
            reqwest::header::USER_AGENT,
            "NexcoreWork/0.1 (+local assistant)",
        )
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let html = response.text().await.ok()?;
    let without_scripts = regex::Regex::new(r"(?is)<script\b.*?</script\s*>")
        .ok()?
        .replace_all(&html, " ");
    let without_styles = regex::Regex::new(r"(?is)<style\b.*?</style\s*>")
        .ok()?
        .replace_all(&without_scripts, " ");
    let plain = regex::Regex::new(r"(?s)<[^>]+>")
        .ok()?
        .replace_all(&without_styles, "|")
        .replace("&amp;", "&")
        .replace("&nbsp;", " ");
    let want = model.trim().to_ascii_lowercase();
    let parsed = parse_deepseek_pricing(&plain);
    let tiers = parsed.get(&want)?.clone();
    deepseek_hint(model, &tiers, true)
}

fn parse_deepseek_pricing(plain: &str) -> std::collections::HashMap<String, Vec<(f64, f64)>> {
    let tokens = plain
        .split(['|', '\n'])
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>();
    let Some(model_at) = tokens.iter().position(|token| *token == "MODEL") else {
        return std::collections::HashMap::new();
    };
    let mut models = Vec::new();
    for token in tokens.iter().skip(model_at + 1) {
        if token.to_ascii_uppercase().starts_with("BASE URL") {
            break;
        }
        if token.starts_with('(') || token.chars().next().is_some_and(is_han) {
            continue;
        }
        if token.len() >= 3
            && token
                .chars()
                .next()
                .is_some_and(|character| character.is_ascii_alphanumeric())
            && token.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-')
            })
        {
            models.push((*token).to_string());
        }
    }
    if models.is_empty() {
        return std::collections::HashMap::new();
    }
    let collect = |start_at: usize| {
        let mut found = Vec::new();
        for token in tokens
            .iter()
            .skip(start_at)
            .take(tokens.len().saturating_sub(start_at))
        {
            let value = token.trim_start_matches('$');
            if value.parse::<f64>().is_ok() {
                found.push(value.to_string());
                if found.len() == models.len() {
                    break;
                }
            } else if *token == "PEAK" || *token == "OFF-PEAK" {
                continue;
            } else if token.to_ascii_uppercase().starts_with("1M ")
                || token.starts_with("Concurrency")
                || token.starts_with("FEATURES")
                || token.starts_with("MODEL")
            {
                break;
            }
        }
        found
    };
    let mut section = "";
    let mut miss_peak = Vec::new();
    let mut miss_off = Vec::new();
    let mut hit_peak = Vec::new();
    let mut hit_off = Vec::new();
    let mut out_peak = Vec::new();
    let mut out_off = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        if token.eq_ignore_ascii_case("1M INPUT TOKENS") {
            let next = tokens.get(index + 1).copied().unwrap_or("");
            section = if next.to_ascii_uppercase().contains("CACHE HIT") {
                "hit"
            } else if next.to_ascii_uppercase().contains("CACHE MISS") {
                "miss"
            } else {
                section
            };
            continue;
        }
        if token.eq_ignore_ascii_case("1M OUTPUT TOKENS") {
            section = "output";
            continue;
        }
        if token.starts_with("Concurrency") {
            section = "";
        }
        if matches!(*token, "PEAK" | "OFF-PEAK") {
            let values = collect(index + 1);
            match (section, *token) {
                ("miss", "PEAK") => miss_peak = values,
                ("miss", "OFF-PEAK") => miss_off = values,
                ("hit", "PEAK") => hit_peak = values,
                ("hit", "OFF-PEAK") => hit_off = values,
                ("output", "PEAK") => out_peak = values,
                ("output", "OFF-PEAK") => out_off = values,
                _ => {}
            }
        }
    }
    let number = |values: &[String], index: usize| {
        values
            .get(index)
            .and_then(|value| value.parse::<f64>().ok())
            .unwrap_or(-1.0)
    };
    let mut output = std::collections::HashMap::new();
    for (index, model) in models.into_iter().enumerate() {
        let tiers = [
            (number(&miss_peak, index), number(&out_peak, index)),
            (number(&miss_off, index), number(&out_off, index)),
            (number(&hit_peak, index), number(&out_peak, index)),
            (number(&hit_off, index), number(&out_off, index)),
        ]
        .into_iter()
        .filter(|(input, output)| *input >= 0.0 && *output >= 0.0)
        .collect::<Vec<_>>();
        if !tiers.is_empty() {
            output.insert(model, tiers);
        }
    }
    output
}

fn deepseek_hint(model: &str, tiers: &[(f64, f64)], live: bool) -> Option<Value> {
    const LABELS: [&str; 4] = [
        "高峰 · 缓存未命中",
        "非高峰 · 缓存未命中",
        "高峰 · 缓存命中",
        "非高峰 · 缓存命中",
    ];
    let convert = |value: f64| (value * 7.1 * 10_000.0).round() / 10_000.0;
    let tiers = tiers.iter().take(4).enumerate().collect::<Vec<_>>();
    let worst = tiers
        .iter()
        .max_by(|left, right| (left.1.0 + left.1.1).total_cmp(&(right.1.0 + right.1.1)))
        .copied()?;
    let rows = tiers
        .iter()
        .map(|(index, (input, output))| {
            json!({
                "label": LABELS.get(*index).copied().unwrap_or("未命名档位"),
                "input": convert(*input),
                "output": convert(*output),
                "usd": {"input": input, "output": output}
            })
        })
        .collect::<Vec<_>>();
    Some(json!({
        "model": model,
        "input": convert(worst.1.0),
        "output": convert(worst.1.1),
        "currency": "CNY",
        "tiers": rows,
        "source": "https://api-docs.deepseek.com/quick_start/pricing",
        "sourceLabel": "DeepSeek 官方价目页（Models & Pricing）",
        "asOf": chrono::Utc::now().format("%Y-%m-%d").to_string(),
        "live": live,
        "verifiedBy": "official",
        "note": format!(
            "按 1 美元 ≈ 7.1 元换算（快照汇率，可手动改）。默认填的是最贵那一档（{}），要按自己的用法改就选下面其他档位。报价是美元/百万 token：{}",
            LABELS.get(worst.0).copied().unwrap_or("未命名档位"),
            tiers.iter().map(|(index, (input, output))| format!("{} ${input}/${output}", LABELS.get(*index).copied().unwrap_or("未命名档位"))).collect::<Vec<_>>().join("；")
        )
    }))
}

fn is_han(character: char) -> bool {
    ('\u{4e00}'..='\u{9fa5}').contains(&character)
}

fn snapshot_price(model: &str) -> Option<Value> {
    let name = model.trim().to_lowercase();
    let cny = match name.as_str() {
        "thudm/glm-4-9b-0414" | "thudm/glm-z1-9b-0414" => Some((
            vec![json!({"label": "免费档", "input": 0, "output": 0})],
            "https://siliconflow.cn/pricing",
            "硅基流动价格页",
            "2026-10-17",
            "硅基流动价格页标为「免费」的模型，调用费用为 0；免费档有固定限额，超出会返回 429。",
        )),
        "agnes-3.0-flash" | "agnes-2.5-flash" => Some((
            vec![
                json!({"label": "推广现价", "input": 0, "output": 0}),
                json!({"label": "原价", "input": 0.35, "output": 1}),
            ],
            "https://www.agnes-ai.cn/doc/quick-start",
            "Agnes 官方模型文档",
            "2026-10-17",
            "默认采用推广现价 ¥0/¥0；原价为输入 ¥0.35 / 输出 ¥1.00 每百万 token。推广结束后请点「校正单价」或按原价改。",
        )),
        "agnes-2.5-pro" => Some((
            vec![json!({"label": "标准价", "input": 3, "output": 6})],
            "https://www.agnes-ai.cn/doc/quick-start",
            "Agnes 官方模型文档",
            "2026-10-17",
            "付费模型，按输入 ¥3.00 / 输出 ¥6.00 每百万 token 计费；账号余额为 0 时调用会返回 403。",
        )),
        _ => None,
    };
    if let Some((tiers, source, source_label, as_of, note)) = cny {
        let current = tiers.first().cloned().unwrap_or_else(|| json!({}));
        return Some(json!({
            "model": model,
            "input": current.get("input").cloned().unwrap_or(json!(0)),
            "output": current.get("output").cloned().unwrap_or(json!(0)),
            "currency": "CNY",
            "tiers": tiers,
            "source": source,
            "sourceLabel": source_label,
            "asOf": as_of,
            "live": false,
            "verifiedBy": "official",
            "note": format!("{note} 来源：{source_label}（{as_of}）。")
        }));
    }
    let tiers = match name.as_str() {
        "deepseek-flash" => vec![(0.3, 1.2), (0.15, 0.6), (0.006, 1.2), (0.003, 0.6)],
        "deepseek-v4-pro" => vec![(1.32, 3.96), (0.66, 1.98), (0.044, 3.96), (0.022, 1.98)],
        _ => return None,
    };
    const LABELS: [&str; 4] = [
        "高峰 · 缓存未命中",
        "非高峰 · 缓存未命中",
        "高峰 · 缓存命中",
        "非高峰 · 缓存命中",
    ];
    let convert = |value: f64| (value * 7.1 * 10_000.0).round() / 10_000.0;
    let converted = tiers
        .iter()
        .enumerate()
        .map(|(index, (input, output))| {
            json!({
                "label": LABELS[index],
                "input": convert(*input),
                "output": convert(*output),
                "usd": {"input": input, "output": output}
            })
        })
        .collect::<Vec<_>>();
    let worst = tiers
        .iter()
        .max_by(|left, right| (left.0 + left.1).total_cmp(&(right.0 + right.1)))
        .copied()
        .unwrap_or((0.0, 0.0));
    Some(json!({
        "model": model,
        "input": convert(worst.0),
        "output": convert(worst.1),
        "currency": "CNY",
        "tiers": converted,
        "source": "https://api-docs.deepseek.com/quick_start/pricing",
        "sourceLabel": "DeepSeek 官方价目页（Models & Pricing）",
        "asOf": "2026-10-14",
        "live": false,
        "verifiedBy": "official",
        "note": format!(
            "按 1 美元 ≈ 7.1 元换算（快照汇率，可手动改）。默认填的是最贵那一档（{}），要按自己的用法改就选下面其他档位。报价是美元/百万 token：{}",
            LABELS[tiers.iter().position(|item| *item == worst).unwrap_or(0)],
            tiers.iter().enumerate().map(|(index, (input, output))| format!("{} ${input}/${output}", LABELS[index])).collect::<Vec<_>>().join("；")
        )
    }))
}

#[derive(Deserialize)]
struct FsPathQuery {
    path: Option<String>,
}

async fn fs_list(State(state): State<AppState>, request: Request) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let entries = match std::fs::read_dir(&state.workspace) {
        Ok(entries) => entries,
        Err(error) => return provider_local_error(&error.to_string()),
    };
    let mut rows = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                return None;
            }
            let file_type = entry.file_type().ok()?;
            if file_type.is_symlink() {
                return None;
            }
            Some(json!({"name": name, "directory": file_type.is_dir()}))
        })
        .collect::<Vec<_>>();
    rows.sort_by(|left, right| {
        left.get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_lowercase()
            .cmp(
                &right
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_lowercase(),
            )
    });
    json_response(envelope(Value::Array(rows)))
}

async fn fs_browse(
    State(state): State<AppState>,
    Query(query): Query<FsPathQuery>,
    request: Request,
) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let requested = query.path.unwrap_or_default().trim().to_string();
    if requested.is_empty() {
        let drives = if cfg!(windows) {
            "CDEFGHIJKLMNOPQRSTUVWXYZAB"
                .chars()
                .map(|letter| PathBuf::from(format!("{letter}:\\")))
                .filter(|path| path.exists())
                .map(|path| json!({"name": path.to_string_lossy(), "path": path}))
                .collect::<Vec<_>>()
        } else {
            vec![json!({"name": "/", "path": "/"})]
        };
        return json_response(envelope(json!({
            "path": "",
            "parent": Value::Null,
            "entries": drives,
            "drives": true
        })));
    }
    let target = std::path::absolute(&requested).unwrap_or_else(|_| PathBuf::from(&requested));
    if !target.is_dir() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            &format!("不是一个可浏览的目录：{}", target.to_string_lossy()),
        );
    }
    let parent = target.parent().filter(|parent| *parent != target);
    let mut entries = std::fs::read_dir(&target)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let file_type = entry.file_type().ok()?;
            (file_type.is_dir() && !file_type.is_symlink() && !name.starts_with('.'))
                .then(|| json!({"name": name, "path": entry.path()}))
        })
        .collect::<Vec<_>>();
    entries.sort_by(|left, right| {
        left.get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_lowercase()
            .cmp(
                &right
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_lowercase(),
            )
    });
    entries.truncate(500);
    json_response(envelope(json!({
        "path": target,
        "parent": parent,
        "entries": entries,
        "drives": false,
        "check": check_workspace(&state, target.to_string_lossy().as_ref()),
        "roots": if cfg!(windows) { json!([]) } else { json!(["/"]) }
    })))
}

async fn fs_check(
    State(state): State<AppState>,
    Query(query): Query<FsPathQuery>,
    request: Request,
) -> Response {
    if !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    json_response(envelope(check_workspace(
        &state,
        query.path.as_deref().unwrap_or(""),
    )))
}

async fn fs_pick(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let picked = tokio::task::spawn_blocking(pick_folder)
        .await
        .unwrap_or_else(|error| json!({"path": "", "canceled": true, "reason": error.to_string()}));
    let path = picked.get("path").and_then(Value::as_str).unwrap_or("");
    let check = (!path.is_empty()).then(|| check_workspace(&state, path));
    let ok = check
        .as_ref()
        .and_then(|check| check.get("ok"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    json_response(envelope(json!({
        "path": path,
        "canceled": picked.get("canceled").and_then(Value::as_bool).unwrap_or(true),
        "reason": picked.get("reason").cloned().unwrap_or(json!("")),
        "check": check,
        "ok": ok
    })))
}

fn check_workspace(state: &AppState, requested: &str) -> Value {
    let raw = requested.trim();
    if raw.is_empty() {
        return json!({"ok": false, "reason": "请填写工作目录的完整路径"});
    }
    let absolute = std::path::absolute(raw).unwrap_or_else(|_| PathBuf::from(raw));
    if !absolute.exists() {
        return json!({"ok": false, "reason": format!("这个路径不存在：{}", absolute.to_string_lossy())});
    }
    let metadata = match std::fs::metadata(&absolute) {
        Ok(metadata) => metadata,
        Err(_) => {
            return json!({"ok": false, "reason": format!("读不到这个路径：{}", absolute.to_string_lossy())});
        }
    };
    if !metadata.is_dir() {
        return json!({"ok": false, "reason": format!("这不是一个文件夹：{}", absolute.to_string_lossy())});
    }
    if absolute.parent().is_none() {
        return json!({"ok": false, "reason": "不能把整个盘（根目录）当工作区，请选一个具体的项目文件夹"});
    }
    let project_dir = absolute.join(".NexcoreWork");
    let writable = !metadata.permissions().readonly();
    let memory = std::fs::read_to_string(project_dir.join("memory.md")).unwrap_or_default();
    let journal_days = std::fs::read_dir(project_dir.join("journal"))
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            name.len() == 13
                && name.ends_with(".md")
                && name.as_bytes().get(4) == Some(&b'-')
                && name.as_bytes().get(7) == Some(&b'-')
        })
        .count();
    let _ = state;
    json!({
        "ok": true,
        "absolute": absolute,
        "projectDir": project_dir,
        "writable": writable,
        "memoryBytes": memory.encode_utf16().count(),
        "journalDays": journal_days
    })
}

fn pick_folder() -> Value {
    if cfg!(windows) {
        const SCRIPT: &str = r#"
Add-Type -AssemblyName System.Windows.Forms
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择这个对话的工作文件夹'
$dialog.ShowNewFolderButton = $true
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dialog.SelectedPath)
}
"#;
        let directory = std::env::temp_dir().join(format!("nexcore-pick-{}", uuid::Uuid::new_v4()));
        if std::fs::create_dir_all(&directory).is_err() {
            return json!({"path": "", "canceled": true, "reason": "系统对话框打不开：无法创建临时目录"});
        }
        let script = directory.join("pick.ps1");
        if std::fs::write(&script, format!("\u{feff}{SCRIPT}")).is_err() {
            let _ = std::fs::remove_dir_all(&directory);
            return json!({"path": "", "canceled": true, "reason": "系统对话框打不开：无法写入临时脚本"});
        }
        let mut command = std::process::Command::new("powershell.exe");
        command.args(["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File"]);
        command.arg(&script);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let output = command.output();
        let _ = std::fs::remove_dir_all(&directory);
        return match output {
            Ok(output) if output.status.success() => {
                let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                json!({
                    "path": path,
                    "canceled": path.is_empty(),
                    "reason": ""
                })
            }
            Ok(output) => json!({
                "path": "",
                "canceled": true,
                "reason": format!(
                    "系统对话框打不开：{}",
                    String::from_utf8_lossy(&output.stderr)
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(200)
                        .collect::<String>()
                )
            }),
            Err(error) => json!({
                "path": "",
                "canceled": true,
                "reason": format!("系统对话框打不开：{error}")
            }),
        };
    }
    json!({
        "path": "",
        "canceled": true,
        "reason": "当前平台的系统文件夹选择器尚未接入，请使用目录浏览"
    })
}

async fn projects(State(state): State<AppState>, request: Request) -> Response {
    if !matches!(*request.method(), Method::GET | Method::POST) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::POST {
        return project_create(state, request).await;
    }
    let (Ok(projects), Ok(sessions)) = (state.store.list("projects"), state.store.list("sessions"))
    else {
        return original::proxy(State(state), request).await;
    };
    let visible = sessions
        .into_iter()
        .filter(|session| session.get("hidden").and_then(Value::as_bool) != Some(true))
        .collect::<Vec<_>>();
    let projects = projects
        .into_iter()
        .map(|project| {
            let id = project.get("id").cloned().unwrap_or(Value::Null);
            let matching = visible
                .iter()
                .filter(|session| session.get("projectId") == Some(&id))
                .collect::<Vec<_>>();
            let latest = matching
                .iter()
                .filter_map(|session| {
                    session
                        .get("updatedAt")
                        .or_else(|| session.get("createdAt"))
                        .and_then(Value::as_f64)
                })
                .fold(0.0, f64::max);
            let mut project = project.as_object().cloned().unwrap_or_default();
            project.insert("sessionCount".into(), json!(matching.len()));
            project.insert("latestSessionAt".into(), json_number(latest));
            Value::Object(project)
        })
        .collect::<Vec<_>>();
    json_response(envelope(Value::Array(projects)))
}

async fn project_create(state: AppState, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    if bytes.len() > 2_000_000 {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, "BODY_LIMIT", "请求超过 2 MB");
    }
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    let Some(title) = input.get("title").and_then(Value::as_str) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "项目名称须为 1–80 个字符",
        );
    };
    let title = title.trim();
    if title.is_empty() || title.encode_utf16().count() > 80 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "项目名称须为 1–80 个字符",
        );
    }
    if input
        .get("workspace")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty())
    {
        return proxy_body(state, parts, bytes).await;
    }
    let workspace = match core_runtime_rs::create_session_workspace(&state.workspace, title) {
        Ok(path) => path,
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "LOCAL_DATA_ERROR",
                "创建项目工作区失败",
            );
        }
    };
    let description = slice_utf16(
        input
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim(),
        500,
    );
    let now = now_ms();
    let mut project = serde_json::Map::new();
    project.insert("title".into(), json!(title));
    project.insert("workspace".into(), json!(workspace));
    project.insert("description".into(), json!(description));
    project.insert("createdAt".into(), json!(now));
    project.insert("updatedAt".into(), json!(now));
    match state.store.put("projects", project) {
        Ok(saved) => json_response(envelope(saved)),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存项目失败",
        ),
    }
}

async fn project_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if !matches!(*request.method(), Method::PUT | Method::DELETE) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::DELETE {
        return project_delete(state, id, request).await;
    }
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    if input.contains_key("workspace") {
        return proxy_body(state, parts, bytes).await;
    }
    let Some(project) = state.store.get("projects", &id).ok().flatten() else {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    };
    let mut next = project.as_object().cloned().unwrap_or_default();
    if input.contains_key("title") {
        let Some(title) = input.get("title").and_then(Value::as_str) else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "项目名称须为 1–80 个字符",
            );
        };
        let title = title.trim();
        if title.is_empty() || title.encode_utf16().count() > 80 {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "项目名称须为 1–80 个字符",
            );
        }
        next.insert("title".into(), json!(title));
    }
    if input.contains_key("description") {
        let description = input
            .get("description")
            .filter(|value| truthy(value))
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| value.to_string())
            })
            .unwrap_or_default();
        next.insert(
            "description".into(),
            json!(slice_utf16(description.trim(), 500)),
        );
    }
    next.insert("updatedAt".into(), json!(now_ms()));
    match state.store.put("projects", next) {
        Ok(saved) => json_response(envelope(saved)),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存项目失败",
        ),
    }
}

async fn project_delete(state: AppState, id: String, request: Request) -> Response {
    let input = optional_input(request).await;
    let Some(project) = state.store.get("projects", &id).ok().flatten() else {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    };
    let sessions = state
        .store
        .list("sessions")
        .unwrap_or_default()
        .into_iter()
        .filter(|session| session.get("projectId").and_then(Value::as_str) == Some(&id))
        .collect::<Vec<_>>();
    let session_ids = sessions
        .iter()
        .filter_map(|session| session.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect::<HashSet<_>>();
    let unfinished = state
        .store
        .list("runs")
        .unwrap_or_default()
        .into_iter()
        .filter(|run| {
            run.get("sessionId")
                .and_then(Value::as_str)
                .is_some_and(|session| session_ids.contains(session))
                && run
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(unfinished_status)
        })
        .collect::<Vec<_>>();
    if !unfinished.is_empty() && input.get("force").and_then(Value::as_bool) != Some(true) {
        return error_response(
            StatusCode::CONFLICT,
            "INVALID_STATE",
            &format!(
                "这个项目还有 {} 个没结束的运行，确认后可以一起强制结束并删除",
                unfinished.len()
            ),
        );
    }
    if let Err(error) = cancel_runs(&state, &unfinished).await {
        return provider_local_error(&error);
    }
    let ignored = session_ids.clone();
    let mut removed = Vec::with_capacity(sessions.len());
    for session in sessions {
        let session_id = session
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        match delete_session_records(&state, &session_id) {
            Ok(summary) => {
                let row = summary.as_object().cloned().unwrap_or_default();
                let mut output = serde_json::Map::new();
                output.insert("id".into(), json!(session_id));
                for (key, value) in row {
                    output.insert(key, value);
                }
                removed.push(Value::Object(output));
            }
            Err(error) => return provider_local_error(&error),
        }
    }
    if let Err(error) = state.store.remove("projects", &id) {
        return provider_local_error(&error);
    }
    let workspace = if input.get("deleteWorkspace").and_then(Value::as_bool) == Some(true) {
        remove_workspace(
            &state,
            project
                .get("workspace")
                .and_then(Value::as_str)
                .unwrap_or(""),
            &ignored,
        )
    } else {
        json!({
            "deleted": false,
            "path": project.get("workspace").and_then(Value::as_str).unwrap_or(""),
            "reason": "保留了项目工作区（未勾选删除）"
        })
    };
    json_response(envelope(json!({
        "deleted": id,
        "title": project.get("title").cloned().unwrap_or(Value::Null),
        "forced": unfinished.len(),
        "sessions": removed.len(),
        "removedSessions": removed,
        "workspaceDeleted": workspace.get("deleted").cloned().unwrap_or(json!(false)),
        "workspacePath": workspace.get("path").cloned().unwrap_or(json!("")),
        "workspaceReason": workspace.get("reason").cloned().unwrap_or(json!(""))
    })))
}

async fn sessions(State(state): State<AppState>, request: Request) -> Response {
    if !matches!(*request.method(), Method::GET | Method::POST) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::POST {
        return session_create(state, request).await;
    }
    let Ok(sessions) = state.store.list("sessions") else {
        return original::proxy(State(state), request).await;
    };
    json_response(envelope(Value::Array(
        sessions
            .into_iter()
            .filter(|session| session.get("hidden").and_then(Value::as_bool) != Some(true))
            .collect(),
    )))
}

async fn session_create(state: AppState, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    if bytes.len() > 2_000_000 {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, "BODY_LIMIT", "请求超过 2 MB");
    }
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    let project_id = if let Some(project_id) = input.get("projectId").and_then(Value::as_str) {
        let project_id = project_id.trim();
        if project_id.is_empty() || project_id.encode_utf16().count() > 100 {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "项目须为 1–100 个字符",
            );
        }
        project_id.to_string()
    } else {
        String::new()
    };
    let workspace = if !project_id.is_empty() {
        let Some(project) = state.store.get("projects", &project_id).ok().flatten() else {
            return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
        };
        project
            .get("workspace")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else if input
        .get("workspace")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty())
    {
        return proxy_body(state, parts, bytes).await;
    } else {
        String::new()
    };
    let title_value = input.get("title").filter(|value| truthy(value));
    let title = if let Some(value) = title_value {
        let Some(title) = value.as_str() else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "标题须为 1–100 个字符",
            );
        };
        let title = title.trim();
        if title.is_empty() || title.encode_utf16().count() > 100 {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "标题须为 1–100 个字符",
            );
        }
        title.to_string()
    } else {
        "新会话".into()
    };
    let mut session = serde_json::Map::new();
    session.insert("title".into(), json!(title));
    session.insert("agentId".into(), json!("assistant"));
    session.insert("workspace".into(), json!(workspace));
    if !project_id.is_empty() {
        session.insert("projectId".into(), json!(project_id));
    }
    match state.store.put("sessions", session) {
        Ok(saved) => json_response(envelope(saved)),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存会话失败",
        ),
    }
}

async fn session_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if !matches!(*request.method(), Method::PUT | Method::DELETE) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::DELETE {
        return session_delete(state, id, request).await;
    }
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    if input.contains_key("workspace") {
        return proxy_body(state, parts, bytes).await;
    }
    if !input.contains_key("title") {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "请提供 workspace 或 title",
        );
    }
    let Some(session) = state.store.get("sessions", &id).ok().flatten() else {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    };
    let Some(title) = input.get("title").and_then(Value::as_str) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "对话名称须为 1–80 个字符",
        );
    };
    let title = title.trim();
    if title.is_empty() || title.encode_utf16().count() > 80 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "对话名称须为 1–80 个字符",
        );
    }
    let mut next = session.as_object().cloned().unwrap_or_default();
    next.insert("title".into(), json!(title));
    next.insert("updatedAt".into(), json!(now_ms()));
    match state.store.put("sessions", next) {
        Ok(saved) => json_response(envelope(saved)),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存会话失败",
        ),
    }
}

async fn session_messages(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if state.store.get("sessions", &id).ok().flatten().is_none() {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    }
    let Ok(messages) = state.store.list("messages") else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取消息失败",
        );
    };
    let mut rows = messages
        .into_iter()
        .filter(|message| message.get("sessionId").and_then(Value::as_str) == Some(&id))
        .collect::<Vec<_>>();
    rows.sort_by(|left, right| {
        left.get("createdAt")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .partial_cmp(
                &right
                    .get("createdAt")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0),
            )
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    json_response(envelope(Value::Array(rows)))
}

async fn session_fork(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let Some(input) = provider_input(request).await else {
        return provider_invalid_json();
    };
    let Some(source) = state.store.get("sessions", &id).ok().flatten() else {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    };
    let Some(message_id) = input
        .get("messageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 200)
    else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "消息须为 1–200 个字符",
        );
    };
    let mut messages = state
        .store
        .list("messages")
        .unwrap_or_default()
        .into_iter()
        .filter(|message| message.get("sessionId").and_then(Value::as_str) == Some(&id))
        .collect::<Vec<_>>();
    messages.sort_by(|left, right| {
        left.get("createdAt")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .partial_cmp(
                &right
                    .get("createdAt")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0),
            )
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let Some(index) = messages
        .iter()
        .position(|message| message.get("id").and_then(Value::as_str) == Some(message_id))
    else {
        return error_response(
            StatusCode::NOT_FOUND,
            "NOT_FOUND",
            "要分支的消息不属于当前对话",
        );
    };
    let selected = &messages[index];
    let cutoff = if selected.get("role").and_then(Value::as_str) == Some("user") {
        index
    } else {
        index + 1
    };
    let default_title = format!(
        "{} · 分支",
        source
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("对话")
    );
    let title = input
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&default_title);
    if title.encode_utf16().count() > 100 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "标题须为 1–100 个字符",
        );
    }
    let forked_at = now_ms();
    let mut branch = serde_json::Map::new();
    branch.insert("title".into(), json!(title));
    branch.insert(
        "agentId".into(),
        source.get("agentId").cloned().unwrap_or(json!("assistant")),
    );
    branch.insert(
        "workspace".into(),
        source.get("workspace").cloned().unwrap_or(json!("")),
    );
    if let Some(project_id) = source.get("projectId") {
        branch.insert("projectId".into(), project_id.clone());
    }
    branch.insert(
        "skills".into(),
        source
            .get("skills")
            .filter(|value| value.is_array())
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    branch.insert("parentSessionId".into(), json!(id));
    branch.insert("forkedFromMessageId".into(), json!(message_id));
    branch.insert("forkedAt".into(), json!(forked_at));
    let branch = match state.store.put("sessions", branch) {
        Ok(branch) => branch,
        Err(error) => return provider_local_error(&error),
    };
    let branch_id = branch
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let copy = messages[..cutoff].to_vec();
    let source_id = id.clone();
    let source_message_id = message_id.to_string();
    if let Err(error) = state.store.transact(|transaction| {
        for item in &copy {
            let mut next = item.as_object().cloned().unwrap_or_default();
            let original_id = next
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            next.remove("id");
            next.remove("runId");
            next.remove("process");
            next.insert("sessionId".into(), json!(branch_id));
            next.insert(
                "citations".into(),
                item.get("citations")
                    .filter(|value| value.is_array())
                    .cloned()
                    .unwrap_or_else(|| json!([])),
            );
            next.insert(
                "branchOrigin".into(),
                json!({
                    "sessionId": source_id,
                    "messageId": original_id,
                    "createdAt": forked_at
                }),
            );
            transaction.put("messages", next)?;
        }
        Ok(())
    }) {
        return provider_local_error(&error);
    }
    let draft = if selected.get("role").and_then(Value::as_str) == Some("user") {
        selected
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
    } else {
        ""
    };
    let _ = source_message_id;
    json_response(envelope(json!({"session": branch, "draft": draft})))
}

async fn session_delete(state: AppState, id: String, request: Request) -> Response {
    let input = optional_input(request).await;
    let Some(session) = state.store.get("sessions", &id).ok().flatten() else {
        return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    };
    let unfinished = state
        .store
        .list("runs")
        .unwrap_or_default()
        .into_iter()
        .filter(|run| {
            run.get("sessionId").and_then(Value::as_str) == Some(&id)
                && run
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(unfinished_status)
        })
        .collect::<Vec<_>>();
    if !unfinished.is_empty() && input.get("force").and_then(Value::as_bool) != Some(true) {
        return error_response(
            StatusCode::CONFLICT,
            "INVALID_STATE",
            &format!(
                "这个对话还有 {} 个没结束的运行，确认后可以一起强制结束并删除",
                unfinished.len()
            ),
        );
    }
    if let Err(error) = cancel_runs(&state, &unfinished).await {
        return provider_local_error(&error);
    }
    let summary = match delete_session_records(&state, &id) {
        Ok(summary) => summary,
        Err(error) => return provider_local_error(&error),
    };
    let workspace = if input.get("deleteWorkspace").and_then(Value::as_bool) == Some(true) {
        remove_workspace(
            &state,
            session
                .get("workspace")
                .and_then(Value::as_str)
                .unwrap_or(""),
            &HashSet::from([id.clone()]),
        )
    } else {
        json!({
            "deleted": false,
            "path": session
                .get("workspace")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| state.workspace.to_string_lossy().into_owned()),
            "reason": "保留了工作区（未勾选删除）"
        })
    };
    let mut output = serde_json::Map::new();
    output.insert("deleted".into(), json!(id));
    output.insert(
        "title".into(),
        session.get("title").cloned().unwrap_or(Value::Null),
    );
    output.insert("forced".into(), json!(unfinished.len()));
    if let Some(summary) = summary.as_object() {
        for (key, value) in summary {
            output.insert(key.clone(), value.clone());
        }
    }
    output.insert(
        "workspaceDeleted".into(),
        workspace.get("deleted").cloned().unwrap_or(json!(false)),
    );
    output.insert(
        "workspacePath".into(),
        workspace.get("path").cloned().unwrap_or(json!("")),
    );
    output.insert(
        "workspaceReason".into(),
        workspace.get("reason").cloned().unwrap_or(json!("")),
    );
    json_response(envelope(Value::Object(output)))
}

fn unfinished_status(status: &str) -> bool {
    matches!(
        status,
        "queued" | "running" | "waiting_approval" | "interrupted"
    )
}

async fn cancel_runs(state: &AppState, runs: &[Value]) -> Result<(), String> {
    let ids = runs
        .iter()
        .filter_map(|run| run.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect::<HashSet<_>>();
    for run in runs {
        let run_id = run.get("id").and_then(Value::as_str).unwrap_or("");
        if let Ok(mut cancelled) = state.cancelled_runs.lock() {
            cancelled.insert(run_id.into(), "cancelled".into());
        }
        let mut next = run.as_object().cloned().unwrap_or_default();
        next.insert("status".into(), json!("cancelled"));
        next.insert("endedAt".into(), json!(now_ms()));
        state.store.put("runs", next)?;
        let _ = state
            .store
            .event(run_id, "run.cancelled", json!({"by": "delete"}));
    }
    for _ in 0..100 {
        let active = state
            .active_runs
            .lock()
            .map(|active| active.iter().any(|id| ids.contains(id)))
            .unwrap_or(false);
        if !active {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    Err("强制结束运行超时，请稍后重试".into())
}

fn delete_session_records(state: &AppState, id: &str) -> Result<Value, String> {
    state.store.transact(|transaction| {
        let runs = transaction
            .list("runs")?
            .into_iter()
            .filter(|run| run.get("sessionId").and_then(Value::as_str) == Some(id))
            .collect::<Vec<_>>();
        let run_ids = runs
            .iter()
            .filter_map(|run| run.get("id").and_then(Value::as_str))
            .map(str::to_string)
            .collect::<HashSet<_>>();
        let messages = transaction
            .list("messages")?
            .into_iter()
            .filter(|message| message.get("sessionId").and_then(Value::as_str) == Some(id))
            .collect::<Vec<_>>();
        let related = |collection: &str| -> Result<Vec<Value>, String> {
            Ok(transaction
                .list(collection)?
                .into_iter()
                .filter(|item| {
                    item.get("runId")
                        .and_then(Value::as_str)
                        .is_some_and(|run| run_ids.contains(run))
                })
                .collect())
        };
        let receipts = related("receipts")?;
        let approvals = related("approvals")?;
        let steering = related("steering")?;
        for item in &receipts {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                transaction.remove("receipts", id)?;
            }
        }
        for item in &approvals {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                transaction.remove("approvals", id)?;
            }
        }
        for item in &steering {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                transaction.remove("steering", id)?;
            }
        }
        for item in &messages {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                transaction.remove("messages", id)?;
            }
        }
        for run in &runs {
            for file_id in run
                .get("files")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                transaction.remove("files", file_id)?;
            }
            if let Some(run_id) = run.get("id").and_then(Value::as_str) {
                transaction.delete_events(run_id)?;
                transaction.remove("runs", run_id)?;
            }
        }
        transaction.remove("sessions", id)?;
        Ok(json!({
            "runs": runs.len(),
            "messages": messages.len(),
            "receipts": receipts.len(),
            "approvals": approvals.len(),
            "steering": steering.len()
        }))
    })
}

fn remove_workspace(state: &AppState, raw: &str, ignored_sessions: &HashSet<String>) -> Value {
    if raw.trim().is_empty() {
        return json!({"deleted": false, "path": "", "reason": "这个对话没有记录工作区"});
    }
    let target = match workspace_guard(&state.data_dir, &state.workspace, FsPath::new(raw)) {
        Ok(target) => target,
        Err(reason) => {
            return json!({
                "deleted": false,
                "path": absolute_path(FsPath::new(raw)),
                "reason": reason
            });
        }
    };
    if target == absolute_path(&state.workspace) {
        return json!({"deleted": false, "path": target, "reason": "这是全局工作区根目录，已保留"});
    }
    let default_workspace = absolute_path(&state.workspace);
    let shared = state
        .store
        .list("sessions")
        .unwrap_or_default()
        .into_iter()
        .filter(|session| {
            !session
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| ignored_sessions.contains(id))
        })
        .filter(|session| {
            let workspace = session
                .get("workspace")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| default_workspace.clone());
            absolute_path(&workspace) == target
        })
        .count();
    if shared > 0 {
        return json!({
            "deleted": false,
            "path": target,
            "reason": format!("还有 {shared} 个对话在用这个工作区，已保留")
        });
    }
    match std::fs::remove_dir_all(&target) {
        Ok(()) => json!({"deleted": true, "path": target, "reason": ""}),
        Err(error) => json!({
            "deleted": false,
            "path": target,
            "reason": format!("删除失败：{error}")
        }),
    }
}

async fn files_root(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 5_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    let Some(name) = input.get("name").and_then(Value::as_str) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "文件名须为 1–120 个字符",
        );
    };
    let name = name.trim();
    if name.is_empty() || name.encode_utf16().count() > 120 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "文件名须为 1–120 个字符",
        );
    }
    let Some(content) = input.get("content").and_then(Value::as_str) else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "文件内容须为 1–200000 个字符",
        );
    };
    if content.trim().is_empty() || content.encode_utf16().count() > 200_000 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            if content.trim().is_empty() {
                "文件没有可读文本内容"
            } else {
                "文件内容须为 1–200000 个字符"
            },
        );
    }
    let mime = input
        .get("mime")
        .filter(|value| truthy(value))
        .map(|value| {
            value
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| value.to_string())
        })
        .unwrap_or_else(|| "text/markdown".into());
    if mime.trim().is_empty() || mime.encode_utf16().count() > 80 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "文件类型须为 1–80 个字符",
        );
    }
    let reader = input
        .get("reader")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| slice_utf16(value, 100))
        .unwrap_or_default();
    let warnings = input
        .get("warnings")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(20)
                .map(|value| {
                    value
                        .as_str()
                        .map(str::to_string)
                        .unwrap_or_else(|| value.to_string())
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut file = serde_json::Map::new();
    file.insert("name".into(), json!(name));
    file.insert("mime".into(), json!(mime));
    file.insert("characters".into(), json!(content.encode_utf16().count()));
    file.insert("content".into(), json!(content));
    if !reader.is_empty() {
        file.insert("reader".into(), json!(reader));
    }
    file.insert(
        "ocr".into(),
        Value::Bool(input.get("ocr").and_then(Value::as_bool) == Some(true)),
    );
    file.insert("warnings".into(), json!(warnings));
    match state.store.put("files", file) {
        Ok(saved) => {
            let mut result = serde_json::Map::new();
            for key in ["id", "name", "characters", "ocr", "warnings"] {
                if let Some(value) = saved.get(key) {
                    result.insert(key.into(), value.clone());
                }
            }
            if let Some(reader) = saved.get("reader") {
                result.insert("reader".into(), reader.clone());
            }
            json_response(envelope(Value::Object(result)))
        }
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存文件失败",
        ),
    }
}

async fn file_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if !matches!(*request.method(), Method::GET | Method::DELETE) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::DELETE {
        if state.store.remove("files", &id).is_err() {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "LOCAL_DATA_ERROR",
                "删除文件失败",
            );
        }
        return json_response(envelope(json!({"deleted": id})));
    }
    match state.store.get("files", &id) {
        Ok(Some(file)) => json_response(envelope(file)),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在"),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取文件失败",
        ),
    }
}

async fn attachment_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if !matches!(*request.method(), Method::GET | Method::DELETE) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::DELETE {
        if state.store.remove("attachments", &id).is_err() {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "LOCAL_DATA_ERROR",
                "删除附件失败",
            );
        }
        return json_response(envelope(json!({"deleted": id})));
    }
    match state.store.get("attachments", &id) {
        Ok(Some(attachment)) => json_response(envelope(attachment)),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在"),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取附件失败",
        ),
    }
}

async fn attachment_raw(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let attachment = match state.store.get("attachments", &id) {
        Ok(Some(attachment)) => attachment,
        Ok(None) => {
            return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
        }
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "LOCAL_DATA_ERROR",
                "读取附件失败",
            );
        }
    };
    let data_url = attachment
        .get("dataUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    if data_url.starts_with("http://") || data_url.starts_with("https://") {
        return Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, data_url)
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }
    let Some(data) = data_url.strip_prefix("data:") else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_ATTACHMENT",
            "这条附件的地址格式不认识，取不出图片字节",
        );
    };
    let Some((metadata, payload)) = data.split_once(',') else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_ATTACHMENT",
            "这条附件的地址格式不认识，取不出图片字节",
        );
    };
    let encoded = metadata.ends_with(";base64");
    let mime = metadata.split(';').next().filter(|value| !value.is_empty());
    let bytes = if encoded {
        match STANDARD.decode(payload) {
            Ok(bytes) => bytes,
            Err(_) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "INVALID_ATTACHMENT",
                    "附件 base64 内容无效",
                );
            }
        }
    } else {
        percent_decode_str(payload)
            .decode_utf8_lossy()
            .as_bytes()
            .to_vec()
    };
    let content_type = attachment
        .get("mime")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or(mime)
        .unwrap_or("application/octet-stream");
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, bytes.len())
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn runs_root(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match state.store.list("runs") {
        Ok(runs) => json_response(envelope(Value::Array(
            runs.into_iter().map(public_run).collect(),
        ))),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取运行记录失败",
        ),
    }
}

async fn runs_summary(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let Ok(runs) = state.store.list("runs") else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取运行记录失败",
        );
    };
    let summaries = runs
        .into_iter()
        .map(|run| {
            let input = run.get("input").and_then(Value::as_str).unwrap_or("");
            let mut summary = serde_json::Map::new();
            for key in [
                "id",
                "sessionId",
                "status",
                "kind",
                "model",
                "steps",
                "tokens",
                "cost",
                "providerId",
                "startedAt",
                "endedAt",
            ] {
                if let Some(value) = run.get(key) {
                    summary.insert(key.into(), value.clone());
                }
            }
            summary.insert(
                "parentRunId".into(),
                json!(run.get("parentRunId").and_then(Value::as_str).unwrap_or("")),
            );
            summary.insert(
                "title".into(),
                json!(slice_utf16(
                    &input.split_whitespace().collect::<Vec<_>>().join(" "),
                    60
                )),
            );
            summary.insert(
                "error".into(),
                json!(slice_utf16(
                    run.get("error").and_then(Value::as_str).unwrap_or(""),
                    200
                )),
            );
            Value::Object(summary)
        })
        .collect::<Vec<_>>();
    json_response(envelope(Value::Array(summaries)))
}

async fn dashboard_overview(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let Ok(settings) = state.store.settings() else {
        return direct_error();
    };
    let Ok(runs) = state.store.list("runs") else {
        return direct_error();
    };
    let Ok(usage) = state.store.list("usage") else {
        return direct_error();
    };
    let completed = runs
        .iter()
        .filter(|run| run.get("status").and_then(Value::as_str) == Some("completed"))
        .collect::<Vec<_>>();
    let completed_cost = completed
        .iter()
        .map(|run| number(run.get("cost")).unwrap_or(0.0))
        .sum::<f64>();
    let completed_tokens = completed
        .iter()
        .map(|run| number(run.get("tokens")).unwrap_or(0.0))
        .sum::<f64>();
    let completed_steps = completed
        .iter()
        .map(|run| number(run.get("steps")).unwrap_or(0.0))
        .sum::<f64>();
    let cost = usage
        .iter()
        .map(|row| number(row.get("cost")).unwrap_or(0.0))
        .sum::<f64>();
    let tokens = usage
        .iter()
        .map(|row| {
            number(row.get("inputTokens")).unwrap_or(0.0)
                + number(row.get("outputTokens")).unwrap_or(0.0)
        })
        .sum::<f64>();
    let average_duration = if completed.is_empty() {
        0.0
    } else {
        completed
            .iter()
            .map(|run| {
                number(run.get("endedAt")).unwrap_or(0.0)
                    - number(run.get("startedAt")).unwrap_or(0.0)
            })
            .sum::<f64>()
            / completed.len() as f64
    };
    let mut days = std::collections::BTreeMap::<String, (f64, usize)>::new();
    for run in &runs {
        let stamp = run.get("createdAt").and_then(Value::as_i64).unwrap_or(0);
        let date = chrono::DateTime::from_timestamp_millis(stamp)
            .map(|date| date.format("%Y-%m-%d").to_string())
            .unwrap_or_default();
        if date.is_empty() {
            continue;
        }
        let entry = days.entry(date).or_default();
        entry.0 += number(run.get("cost")).unwrap_or(0.0);
        entry.1 += 1;
    }
    let completed_count = completed.len() as f64;
    let overview = json!({
        "runs": runs.len(),
        "completed": completed.len(),
        "successRate": (!runs.is_empty()).then_some(completed_count / runs.len() as f64),
        "cost": cost,
        "todayCost": state.store.today_cost().unwrap_or(0.0),
        "dailyBudget": settings.get("dailyBudget").cloned().unwrap_or(json!(20)),
        "tokens": tokens,
        "averageDuration": average_duration,
        "costPerSuccess": (!completed.is_empty()).then_some(completed_cost / completed_count),
        "tokensPerSuccess": (!completed.is_empty()).then_some(completed_tokens / completed_count),
        "stepsPerSuccess": (!completed.is_empty()).then_some(completed_steps / completed_count),
        "documents": state.store.list("documents").map(|items| items.len()).unwrap_or(0),
        "memories": state.store.list("memory").map(|items| items.len()).unwrap_or(0),
        "days": days.into_iter().map(|(date, (cost, runs))| json!({
            "date": date,
            "cost": cost,
            "runs": runs
        })).collect::<Vec<_>>(),
        "usage": usage,
        "unpriced": usage.iter().any(|row| row.get("unpriced").and_then(Value::as_bool) == Some(true))
    });
    json_response(envelope(js_numbers(overview)))
}

fn direct_error() -> Response {
    error_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        "LOCAL_DATA_ERROR",
        "读取运行记录失败",
    )
}

fn number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

async fn run_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match state.store.get("runs", &id) {
        Ok(Some(run)) => json_response(envelope(public_run(run))),
        Ok(None) => error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在"),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取运行记录失败",
        ),
    }
}

async fn xerj_config(State(state): State<AppState>, request: Request) -> Response {
    if !matches!(
        *request.method(),
        Method::GET | Method::PUT | Method::DELETE
    ) || !can_serve(&state, &request)
    {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::GET {
        return match core_runtime_rs::xerj_view(&state.store) {
            Ok(view) => json_response(envelope(view)),
            Err(error) => error_response(StatusCode::BAD_REQUEST, "INVALID_XERJ", &error),
        };
    }
    if request.method() == Method::DELETE {
        let _ = state.store.remove("xerj", "config");
        remove_env_key(&state.data_dir.join(".env"), "XERJ_API_KEY");
        return match core_runtime_rs::xerj_view(&state.store) {
            Ok(view) => json_response(envelope(view)),
            Err(error) => error_response(StatusCode::BAD_REQUEST, "INVALID_XERJ", &error),
        };
    }
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    let old = match core_runtime_rs::xerj_view(&state.store) {
        Ok(view) => view,
        Err(error) => {
            return error_response(StatusCode::BAD_REQUEST, "INVALID_XERJ", &error);
        }
    };
    let enabled = match input.get("enabled") {
        None => old.get("enabled").and_then(Value::as_bool).unwrap_or(false),
        Some(Value::Bool(value)) => *value,
        Some(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "enabled 须为布尔值",
            );
        }
    };
    let base_url = match input.get("baseUrl") {
        None => old
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or("http://127.0.0.1:9200")
            .to_string(),
        Some(value) => {
            let raw = value
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| value.to_string());
            match core_runtime_rs::normalize_xerj_base_url(&raw) {
                Ok(value) => value,
                Err(error) => {
                    return error_response(StatusCode::BAD_REQUEST, "INVALID_XERJ_URL", &error);
                }
            }
        }
    };
    let index = match input.get("index") {
        None => old
            .get("index")
            .and_then(Value::as_str)
            .unwrap_or("ax-*")
            .to_string(),
        Some(value) => {
            let raw = value
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| value.to_string());
            match core_runtime_rs::normalize_xerj_index(&raw) {
                Ok(value) => value,
                Err(error) => {
                    return error_response(StatusCode::BAD_REQUEST, "INVALID_XERJ_INDEX", &error);
                }
            }
        }
    };
    let env_file = state.data_dir.join(".env");
    if input.get("clearKey").and_then(Value::as_bool) == Some(true) {
        remove_env_key(&env_file, "XERJ_API_KEY");
    }
    if let Some(key) = input.get("apiKey").and_then(Value::as_str) {
        let key = key.trim();
        if !key.is_empty() {
            upsert_env_value(&env_file, "XERJ_API_KEY", key);
        }
    }
    let config = json!({
        "id": "config",
        "enabled": enabled,
        "baseUrl": base_url,
        "index": index
    });
    if state
        .store
        .put("xerj", config.as_object().cloned().unwrap_or_default())
        .is_err()
    {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存 XERJ 配置失败",
        );
    }
    let _ = state.store.event(
        "audit",
        "xerj.configured",
        json!({
            "enabled": enabled,
            "baseUrl": base_url,
            "index": index,
            "hasKey": parse_env_file(env_file)
                .get("XERJ_API_KEY")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty())
        }),
    );
    match core_runtime_rs::xerj_view(&state.store) {
        Ok(view) => json_response(envelope(view)),
        Err(error) => error_response(StatusCode::BAD_REQUEST, "INVALID_XERJ", &error),
    }
}

async fn xerj_test(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match core_runtime_rs::test_xerj(&state.store).await {
        Ok(result) => json_response(envelope(result)),
        Err(error) => error_response(StatusCode::BAD_GATEWAY, "XERJ_HTTP", &error),
    }
}

async fn xerj_search(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    match core_runtime_rs::search_xerj(&state.store, &input).await {
        Ok(result) => json_response(envelope(result)),
        Err(error) => error_response(StatusCode::BAD_REQUEST, "INVALID_INPUT", &error),
    }
}

async fn approval_rules(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match state.store.list("approval_rules") {
        Ok(rules) => json_response(envelope(Value::Array(rules))),
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取审批规则失败",
        ),
    }
}

async fn approval_rule_detail(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::DELETE || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let rule = match state.store.get("approval_rules", &id) {
        Ok(Some(rule)) => rule,
        Ok(None) => {
            return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
        }
        Err(_) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "LOCAL_DATA_ERROR",
                "读取审批规则失败",
            );
        }
    };
    if state.store.remove("approval_rules", &id).is_err() {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "撤销审批规则失败",
        );
    }
    let tool = rule.get("tool").cloned().unwrap_or(Value::Null);
    let workspace = rule.get("workspace").cloned().unwrap_or(Value::Null);
    let _ = state.store.event(
        "audit",
        "approval.rule.revoked",
        json!({"ruleId": id.clone(), "tool": tool.clone(), "workspace": workspace}),
    );
    json_response(envelope(json!({"revoked": id, "tool": tool})))
}

async fn push_public_key(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let public_key = state
        .store
        .get("push_vapid", "app")
        .ok()
        .flatten()
        .and_then(|record| record.get("publicKey").cloned())
        .unwrap_or(Value::Null);
    json_response(envelope(json!({"publicKey": public_key})))
}

pub(super) fn public_run(run: Value) -> Value {
    let mut run = run.as_object().cloned().unwrap_or_default();
    for key in [
        "checkpoint",
        "pending",
        "agent",
        "provider",
        "settings",
        "injection",
        "recallTrace",
    ] {
        run.remove(key);
    }
    const ORDER: &[&str] = &[
        "createdAt",
        "id",
        "sessionId",
        "projectId",
        "parentRunId",
        "agentId",
        "providerId",
        "model",
        "workspace",
        "executionMode",
        "accessMode",
        "computerMode",
        "status",
        "input",
        "output",
        "error",
        "steps",
        "tokens",
        "cost",
        "startedAt",
        "endedAt",
        "kind",
        "nodeIndex",
        "nodeResults",
        "citations",
        "breakpoints",
        "attachments",
        "files",
        "route",
        "routeNote",
        "toolGroups",
        "toolVersion",
        "toolFailures",
        "toolingDisabled",
        "invalidToolCalls",
        "process",
        "artifacts",
        "acceptance",
        "toolAuthorizationError",
        "historyRetention",
        "visionNote",
        "updatedAt",
    ];
    let mut ordered = serde_json::Map::new();
    for key in ORDER {
        if let Some(value) = run.remove(*key) {
            ordered.insert((*key).into(), js_numbers(value));
        }
    }
    for (key, value) in run {
        ordered.insert(key, js_numbers(value));
    }
    Value::Object(ordered)
}

pub(super) fn js_numbers(value: Value) -> Value {
    match value {
        Value::Number(number) => number
            .as_f64()
            .filter(|number| number.is_finite() && number.fract() == 0.0)
            .and_then(|number| {
                (number >= i64::MIN as f64 && number <= i64::MAX as f64).then_some(number as i64)
            })
            .map_or(Value::Number(number), |number| json!(number)),
        Value::Array(values) => Value::Array(values.into_iter().map(js_numbers).collect()),
        Value::Object(values) => Value::Object(
            values
                .into_iter()
                .map(|(key, value)| (key, js_numbers(value)))
                .collect(),
        ),
        value => value,
    }
}

struct WorkspaceItem {
    path: PathBuf,
    name: String,
    kind: &'static str,
    exists: bool,
    sessions: Vec<Value>,
    can_initialize: bool,
    can_delete: bool,
    locked: bool,
}

async fn workspaces(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match workspace_inventory(&state) {
        Ok(items) => json_response(envelope(json!({
            "root": state.workspace,
            "items": items.into_iter().map(workspace_item_json).collect::<Vec<_>>()
        }))),
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            &error,
        ),
    }
}

async fn workspace_cleanup(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    if input.get("confirm").and_then(Value::as_bool) != Some(true) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "CONFIRM_REQUIRED",
            "清理工作区前需要明确确认",
        );
    }
    let mode = match input.get("mode").and_then(Value::as_str) {
        Some("delete") => "delete",
        Some("initialize") => "initialize",
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                "清理方式只能是 initialize 或 delete",
            );
        }
    };
    let Some(raw_path) = input
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 1000)
    else {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "工作区路径须为 1–1000 个字符",
        );
    };
    let target = absolute_path(FsPath::new(raw_path));
    let items = match workspace_inventory(&state) {
        Ok(items) => items,
        Err(error) => {
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "LOCAL_DATA_ERROR",
                &error,
            );
        }
    };
    let Some(item) = items.iter().find(|item| item.path == target) else {
        return error_response(
            StatusCode::NOT_FOUND,
            "UNKNOWN_WORKSPACE",
            "这不是当前应用管理的项目工作区",
        );
    };
    if item.locked {
        return error_response(
            StatusCode::CONFLICT,
            "WORKSPACE_BUSY",
            "这个工作区还有未结束的任务，请先停止或结束任务",
        );
    }
    if (mode == "initialize" && !item.can_initialize) || (mode == "delete" && !item.can_delete) {
        return error_response(
            StatusCode::CONFLICT,
            "WORKSPACE_PROTECTED",
            if mode == "delete" {
                "有对话仍在使用的项目只能清空，不能删除目录"
            } else {
                "这个目录不能清空"
            },
        );
    }
    let guarded = match workspace_guard(&state.data_dir, &state.workspace, &item.path) {
        Ok(path) => path,
        Err(error) => {
            return error_response(StatusCode::CONFLICT, "WORKSPACE_PROTECTED", &error);
        }
    };
    if std::fs::remove_dir_all(&guarded).is_err() {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "WORKSPACE_CLEAN_FAILED",
            &format!(
                "工作区{}失败",
                if mode == "delete" {
                    "删除"
                } else {
                    "初始化"
                }
            ),
        );
    }
    if mode == "initialize" && std::fs::create_dir_all(&guarded).is_err() {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "WORKSPACE_CLEAN_FAILED",
            "工作区初始化失败",
        );
    }
    let _ = state.store.event(
        "audit",
        "workspace.cleaned",
        json!({"path": guarded, "mode": mode}),
    );
    json_response(envelope(json!({
        "path": guarded,
        "mode": mode,
        "deleted": mode == "delete"
    })))
}

fn workspace_inventory(state: &AppState) -> Result<Vec<WorkspaceItem>, String> {
    let root = absolute_path(&state.workspace);
    let mut grouped: Vec<(PathBuf, Vec<Value>)> = Vec::new();
    for session in state.store.list("sessions")? {
        let raw = session
            .get("workspace")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| root.clone());
        let target = absolute_path(&raw);
        let id = session.get("id").cloned().unwrap_or(Value::Null);
        let title = session
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("未命名对话");
        let row = json!({"id": id, "title": title});
        if let Some((_, sessions)) = grouped.iter_mut().find(|(path, _)| *path == target) {
            sessions.push(row);
        } else {
            grouped.push((target, vec![row]));
        }
    }
    if root.is_dir()
        && let Ok(entries) = std::fs::read_dir(&root)
    {
        for entry in entries.flatten() {
            let metadata = match std::fs::symlink_metadata(entry.path()) {
                Ok(metadata) => metadata,
                Err(_) => continue,
            };
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                continue;
            }
            let target = absolute_path(&entry.path());
            if !target.join(".NexcoreWork").exists()
                && !grouped.iter().any(|(path, _)| *path == target)
            {
                continue;
            }
            if !grouped.iter().any(|(path, _)| *path == target) {
                grouped.push((target, Vec::new()));
            }
        }
    }
    let unfinished = state
        .store
        .list("runs")?
        .into_iter()
        .filter(|run| {
            matches!(
                run.get("status").and_then(Value::as_str),
                Some("queued" | "running" | "waiting_approval" | "interrupted")
            )
        })
        .filter_map(|run| {
            run.get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect::<HashSet<_>>();
    let mut items = grouped
        .into_iter()
        .map(|(path, sessions)| {
            let guarded = workspace_guard(&state.data_dir, &state.workspace, &path).is_ok();
            let locked = sessions.iter().any(|session| {
                session
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| unfinished.contains(id))
            });
            WorkspaceItem {
                name: path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or_else(|| path.to_str().unwrap_or(""))
                    .to_string(),
                exists: guarded,
                kind: if sessions.is_empty() {
                    "orphan"
                } else {
                    "active"
                },
                can_initialize: guarded && path != root && !locked,
                can_delete: guarded && path != root && sessions.is_empty() && !locked,
                locked,
                path,
                sessions,
            }
        })
        .collect::<Vec<_>>();
    items.sort_by(|left, right| {
        left.kind
            .cmp(right.kind)
            .then_with(|| left.path.cmp(&right.path))
    });
    Ok(items)
}

fn workspace_item_json(item: WorkspaceItem) -> Value {
    json!({
        "path": item.path,
        "name": item.name,
        "kind": item.kind,
        "exists": item.exists,
        "sessions": item.sessions,
        "canInitialize": item.can_initialize,
        "canDelete": item.can_delete,
        "locked": item.locked
    })
}

pub(super) fn workspace_guard(
    data_dir: &FsPath,
    workspace: &FsPath,
    raw: &FsPath,
) -> Result<PathBuf, String> {
    let target = absolute_path(raw);
    let mut roots = vec![absolute_path(data_dir), absolute_path(workspace)];
    roots.push(absolute_path(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.."),
    ));
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        roots.push(absolute_path(&PathBuf::from(home)));
    }
    if target.parent().is_none() {
        return Err("拒绝操作盘符根目录".into());
    }
    if roots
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

fn absolute_path(path: &FsPath) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf())
}

async fn context_policy(State(state): State<AppState>, request: Request) -> Response {
    if !matches!(*request.method(), Method::GET | Method::PUT) || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if request.method() == Method::PUT {
        return policy_update(state, request).await;
    }
    let Ok(settings) = state.store.settings() else {
        return original::proxy(State(state), request).await;
    };
    json_response(envelope(
        settings
            .get("contextPolicy")
            .cloned()
            .unwrap_or(Value::Null),
    ))
}

async fn capabilities(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    if state
        .store
        .list("mcp_servers")
        .ok()
        .is_some_and(|servers| !servers.is_empty())
    {
        return original::proxy(State(state), request).await;
    }
    let mut data = CAPABILITIES.clone();
    let Ok(settings) = state.store.settings() else {
        return original::proxy(State(state), request).await;
    };
    let source_enabled = state
        .store
        .get("tool_sources", "builtin")
        .ok()
        .flatten()
        .and_then(|source| source.get("enabled").and_then(Value::as_bool))
        != Some(false);
    let override_timeout = settings
        .get("toolTimeoutMs")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let health = tool_health(&state);
    if let Some(tools) = data.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in tools {
            let Some(tool) = tool.as_object_mut() else {
                continue;
            };
            tool.insert("enabled".into(), Value::Bool(source_enabled));
            let declared = tool
                .get("timeout")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let default_ms = declared.get("ms").and_then(Value::as_f64).unwrap_or(1.0);
            let maximum = declared
                .get("max")
                .and_then(Value::as_f64)
                .unwrap_or(default_ms);
            let wanted = if override_timeout > 0.0 {
                override_timeout
            } else {
                default_ms
            };
            tool.insert(
                "effectiveTimeout".into(),
                json_number(1.0_f64.max(wanted.min(maximum))),
            );
            let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
            tool.insert(
                "health".into(),
                health.get(name).cloned().unwrap_or_else(|| {
                    json!({
                        "calls": 0,
                        "failures": 0,
                        "failureRate": 0,
                        "avgMs": 0,
                        "lastUsedAt": null
                    })
                }),
            );
        }
    }
    json_response(envelope(data))
}

fn tool_health(state: &AppState) -> serde_json::Map<String, Value> {
    let mut totals = serde_json::Map::new();
    let Ok(receipts) = state.store.list("receipts") else {
        return totals;
    };
    for receipt in receipts {
        let name = receipt.get("tool").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let entry = totals
            .entry(name.to_string())
            .or_insert_with(|| json!({"calls": 0, "failures": 0, "totalMs": 0.0, "lastUsedAt": 0}));
        let calls = entry.get("calls").and_then(Value::as_u64).unwrap_or(0) + 1;
        let failed = receipt
            .get("result")
            .and_then(|result| result.get("error"))
            .and_then(Value::as_str)
            .is_some();
        let failures =
            entry.get("failures").and_then(Value::as_u64).unwrap_or(0) + u64::from(failed);
        let total = entry.get("totalMs").and_then(Value::as_f64).unwrap_or(0.0)
            + receipt
                .get("duration")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
        let at = receipt
            .get("createdAt")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let last = entry
            .get("lastUsedAt")
            .and_then(Value::as_f64)
            .unwrap_or(0.0)
            .max(at);
        *entry = json!({
            "calls": calls,
            "failures": failures,
            "totalMs": total,
            "lastUsedAt": last
        });
    }
    let mut output = serde_json::Map::new();
    for (name, value) in totals {
        let calls = value.get("calls").and_then(Value::as_u64).unwrap_or(0);
        let failures = value.get("failures").and_then(Value::as_u64).unwrap_or(0);
        let total = value.get("totalMs").and_then(Value::as_f64).unwrap_or(0.0);
        let last = value
            .get("lastUsedAt")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        let failure_rate = if calls == 0 {
            0.0
        } else {
            ((failures as f64 / calls as f64) * 1000.0).round() / 1000.0
        };
        output.insert(
            name,
            json!({
                "calls": calls,
                "failures": failures,
                "failureRate": json_number(failure_rate),
                "avgMs": if calls == 0 { 0 } else { (total / calls as f64).round() as i64 },
                "lastUsedAt": if last > 0.0 { json_number(last) } else { Value::Null }
            }),
        );
    }
    output
}

async fn toolbox_tool(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::POST || !can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    const COMPUTE: &[&str] = &[
        "builtin_text_stats",
        "builtin_text_convert",
        "builtin_timestamp",
        "builtin_hash",
        "builtin_json",
        "builtin_random",
        "builtin_password",
        "builtin_jwt",
    ];
    if !COMPUTE.contains(&id.as_str()) {
        return error_response(
            StatusCode::FORBIDDEN,
            "TOOL_DENIED",
            "该工具不支持直接调用，请通过智能体或工作流执行",
        );
    }
    if state
        .store
        .get("tool_sources", "builtin")
        .ok()
        .flatten()
        .and_then(|source| source.get("enabled").and_then(Value::as_bool))
        == Some(false)
    {
        return error_response(
            StatusCode::FORBIDDEN,
            "TOOL_SOURCE_DISABLED",
            "内置工具来源已在能力目录里停用，请先启用",
        );
    }
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    let (allowed, required) = match id.as_str() {
        "builtin_text_stats" => (&["text"][..], &["text"][..]),
        "builtin_text_convert" => (&["text", "operation"][..], &["text", "operation"][..]),
        "builtin_timestamp" => (&["value", "timezone"][..], &["value"][..]),
        "builtin_hash" => (&["text", "operation"][..], &["text", "operation"][..]),
        "builtin_json" => (&["text", "mode"][..], &["text", "mode"][..]),
        "builtin_random" => (&["kind", "length", "count"][..], &["kind"][..]),
        "builtin_password" => (&["length", "count", "charset"][..], &[][..]),
        "builtin_jwt" => (&["token"][..], &["token"][..]),
        _ => (&[][..], &[][..]),
    };
    if input.keys().any(|key| !allowed.contains(&key.as_str())) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_ARGUMENTS",
            "工具参数包含未声明字段",
        );
    }
    if required.iter().any(|key| !input.contains_key(*key)) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_ARGUMENTS",
            "工具参数缺少必填字段",
        );
    }
    if id == "builtin_json" {
        let text = input.get("text").and_then(Value::as_str).unwrap_or("");
        if let Err(error) = serde_json::from_str::<Value>(text) {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_INPUT",
                &format!(
                    "JSON 解析失败：第 {} 行第 {} 列附近",
                    error.line(),
                    error.column()
                ),
            );
        }
    }
    let started = std::time::Instant::now();
    let result = PureToolExecutor
        .execute(&json!({}), &json!({"name": id.clone()}), &input)
        .await
        .output;
    let duration = started.elapsed().as_millis() as i64;
    let persisted = if matches!(
        id.as_str(),
        "builtin_hash" | "builtin_jwt" | "builtin_random" | "builtin_password"
    ) {
        json!({"redacted": true, "note": "结果含凭据或一次性秘密，未写入回执与运行轨迹"})
    } else {
        result.clone()
    };
    let _ = state.store.put(
        "receipts",
        json!({
            "id": format!("toolbox:{}", uuid::Uuid::new_v4()),
            "runId": "toolbox",
            "tool": id.clone(),
            "result": persisted,
            "duration": duration
        })
        .as_object()
        .cloned()
        .unwrap_or_default(),
    );
    json_response(envelope(json!({
        "tool": id.clone(),
        "duration": duration,
        "result": result
    })))
}

async fn settings_update(state: AppState, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    if bytes.len() > 2_000_000 {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, "BODY_LIMIT", "请求超过 2 MB");
    }
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else {
        let json_type = parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
        if !json_type {
            return proxy_body(state, parts, bytes).await;
        }
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    let Ok(old) = state.store.settings() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取本地设置失败",
        );
    };
    if old.get("network").and_then(Value::as_bool) == Some(true)
        && input.get("network").and_then(Value::as_bool) == Some(false)
    {
        return proxy_body(state, parts, bytes).await;
    }
    let mut next = old.as_object().cloned().unwrap_or_default();
    macro_rules! invalid {
        ($message:expr) => {
            return error_response(StatusCode::BAD_REQUEST, "INVALID_INPUT", $message)
        };
    }
    for key in [
        "network",
        "shell",
        "approvalSound",
        "fullAccess",
        "visionDeep",
    ] {
        if !input.contains_key(key) {
            continue;
        }
        let Some(value) = input.get(key).and_then(Value::as_bool) else {
            invalid!(&format!("{key} 须为布尔值"));
        };
        if key == "shell" && old.get("shell").and_then(Value::as_bool) != Some(value) {
            let _ = state
                .store
                .event("audit", "settings.shell.changed", json!({"enabled": value}));
        }
        if key == "fullAccess" && old.get("fullAccess").and_then(Value::as_bool) != Some(value) {
            let _ = state.store.event(
                "audit",
                "settings.full-access.changed",
                json!({
                    "enabled": value,
                    "note": if value {
                        "所有工具审批自动通过，包括命令执行"
                    } else {
                        "恢复逐条审批"
                    }
                }),
            );
        }
        next.insert(key.into(), Value::Bool(value));
    }
    if let Some(value) = input.get("memory") {
        let Some(value) = value.as_bool() else {
            invalid!("memory 须为布尔值");
        };
        next.insert(
            "memoryMode".into(),
            json!(if value { "write" } else { "off" }),
        );
        next.insert("memory".into(), Value::Bool(value));
    }
    if let Some(value) = input.get("memoryMode") {
        let Some(mode) = value
            .as_str()
            .filter(|mode| matches!(*mode, "off" | "read" | "write"))
        else {
            invalid!("memoryMode 只能是 off、read 或 write");
        };
        next.insert("memoryMode".into(), json!(mode));
        next.insert("memory".into(), Value::Bool(mode != "off"));
        if old.get("memoryMode").and_then(Value::as_str) != Some(mode) {
            let _ = state.store.event(
                "audit",
                "settings.memory-mode.changed",
                json!({"mode": mode}),
            );
        }
    }
    if let Some(value) = input.get("theme") {
        let Some(theme) = value
            .as_str()
            .filter(|theme| matches!(*theme, "light" | "dark"))
        else {
            invalid!("主题无效");
        };
        next.insert("theme".into(), json!(theme));
    }
    if let Some(value) = input.get("toolLoading") {
        let Some(mode) = value
            .as_str()
            .filter(|mode| matches!(*mode, "all" | "lazy"))
        else {
            invalid!("工具下发方式只能是 all 或 lazy");
        };
        next.insert("toolLoading".into(), json!(mode));
    }
    for (key, label, min, max) in [
        ("maxSteps", "单次最大步骤", 1.0, 100.0),
        ("maxToolCalls", "单轮工具调用上限", 1.0, 32.0),
        ("maxConcurrency", "并发运行上限", 1.0, 8.0),
        ("toolTimeoutMs", "工具超时", 0.0, 600_000.0),
        ("contextWindow", "上下文窗口", 4_000.0, 200_000.0),
        ("outputTokens", "单轮最大输出", 128.0, 16_000.0),
        ("chatFontSize", "对话正文字号", 12.0, 20.0),
        ("codeFontSize", "代码字号", 10.0, 18.0),
        ("budget", "单次预算上限", 0.001, 1_000.0),
        ("dailyBudget", "单日预算上限", 0.001, 100_000.0),
        ("memoryInterval", "记忆提炼间隔（轮）", 1.0, 100.0),
        ("memoryIdleMinutes", "记忆空闲触发（分钟）", 0.0, 1_440.0),
        ("memoryMax", "记忆条数上限", 10.0, 5_000.0),
        ("memoryTtlDays", "记忆保留天数", 1.0, 3_650.0),
    ] {
        if !input.contains_key(key) {
            continue;
        }
        let Some(value) = json_f64(input.get(key)).filter(|value| (min..=max).contains(value))
        else {
            invalid!(&format!("{label} 须在 {min}–{max} 之间"));
        };
        next.insert(key.into(), json_number(value));
    }
    if let Some(value) = input.get("fallback") {
        let Some(items) = value.as_array().filter(|items| items.len() <= 8) else {
            invalid!("降级链须为不超过 8 个供应商标识的列表");
        };
        let mut fallback = Vec::new();
        for item in items {
            let Some(id) = item.as_str() else {
                invalid!("降级链须为不超过 8 个供应商标识的列表");
            };
            let Some(provider) = state.store.get("providers", id).ok().flatten() else {
                return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
            };
            if auto_route_endpoint(&provider) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "AUTO_ONLY_MODEL",
                    "免费模型只能由免费模型Auto自动路由，不能手动加入降级链",
                );
            }
            fallback.push(json!(id));
        }
        next.insert("fallback".into(), Value::Array(fallback));
    }
    for (key, capability, label) in [
        ("visionProvider", "vision", "图像理解"),
        ("imageProvider", "image", "图像生成"),
        ("helperProviderId", "chat", "对话"),
    ] {
        if !input.contains_key(key) {
            continue;
        }
        let Some(value) = input.get(key).and_then(Value::as_str) else {
            invalid!("默认模型须为供应商标识，或留空表示自动挑选");
        };
        if !value.is_empty() {
            let Some(provider) = state.store.get("providers", value).ok().flatten() else {
                return error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
            };
            if auto_route_endpoint(&provider) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "AUTO_ONLY_MODEL",
                    "免费模型只能由免费模型Auto自动路由，不能手动设为默认模型",
                );
            }
            let capabilities = provider
                .get("capabilities")
                .and_then(Value::as_array)
                .filter(|items| !items.is_empty())
                .cloned()
                .unwrap_or_else(|| vec![json!("chat")]);
            if !capabilities
                .iter()
                .any(|item| item.as_str() == Some(capability))
            {
                let name = provider.get("name").and_then(Value::as_str).unwrap_or("");
                invalid!(&format!(
                    "「{name}」没有声明「{label}」能力，不能当{label}的默认模型"
                ));
            }
        }
        next.insert(key.into(), json!(value));
    }
    let context_window = next
        .get("contextWindow")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let output_tokens = next
        .get("outputTokens")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    if output_tokens > context_window * 0.3 {
        invalid!("输出预算不可超过窗口的 30%");
    }
    next.insert("id".into(), json!("app"));
    let settings = Value::Object(next);
    if state
        .store
        .put(
            "settings",
            settings.as_object().cloned().unwrap_or_default(),
        )
        .is_err()
    {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存本地设置失败",
        );
    }
    let _ = state.store.event(
        "audit",
        "settings.changed",
        json!({
            "network": settings.get("network"),
            "theme": settings.get("theme")
        }),
    );
    json_response(envelope(order_settings(settings)))
}

pub(super) async fn proxy_body(
    state: AppState,
    parts: axum::http::request::Parts,
    bytes: axum::body::Bytes,
) -> Response {
    let request = Request::from_parts(parts, Body::from(bytes));
    original::proxy(State(state), request).await
}

fn auto_route_endpoint(provider: &Value) -> bool {
    let input = provider.get("inputPrice").and_then(Value::as_f64);
    let output = provider.get("outputPrice").and_then(Value::as_f64);
    input == Some(0.0)
        && output == Some(0.0)
        && (provider.get("builtin").and_then(Value::as_bool) == Some(true)
            || provider
                .get("model")
                .and_then(Value::as_str)
                .is_some_and(|model| model.trim().eq_ignore_ascii_case("auto")))
}

async fn policy_update(state: AppState, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = match to_bytes(body, 2_000_001).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "请求必须是 JSON 对象",
            );
        }
    };
    if bytes.len() > 2_000_000 {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, "BODY_LIMIT", "请求超过 2 MB");
    }
    let json_type = bytes.is_empty()
        || parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
    let parsed = if bytes.is_empty() {
        Some(serde_json::Map::new())
    } else if json_type {
        serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|value| value.as_object().cloned())
    } else {
        None
    };
    let Some(input) = parsed else {
        return proxy_body(state, parts, bytes).await;
    };
    let policy_input = input
        .get("policy")
        .filter(|value| !value.is_null())
        .cloned()
        .unwrap_or_else(|| Value::Object(input));
    let policy = normalize_policy(&policy_input);
    let Ok(settings) = state.store.settings() else {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "读取本地设置失败",
        );
    };
    let mut next = settings.as_object().cloned().unwrap_or_default();
    next.insert("contextPolicy".into(), policy.clone());
    if state.store.put("settings", next).is_err()
        || state
            .store
            .event(
                "audit",
                "context.policy.changed",
                json!({"policy": policy.clone()}),
            )
            .is_err()
    {
        return error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "LOCAL_DATA_ERROR",
            "保存上下文策略失败",
        );
    }
    json_response(envelope(policy))
}

fn default_policy() -> Value {
    json!({
        "quotas": {
            "prefix": 0.15,
            "injection": 0.25,
            "session": 0.3,
            "input": 0.3
        },
        "compactionThreshold": 0.4,
        "aggressiveThreshold": 0.95,
        "preserveTailTurns": 1,
        "probeFloor": 0.5,
        "maxCompactionRounds": 3,
        "cacheMode": "exclude-tool-results",
        "goals": {
            "pruneToolResults": true,
            "compaction": true,
            "structuredNotes": true,
            "subagentIsolation": false,
            "onDemandRetrieval": true
        }
    })
}

fn normalize_policy(value: &Value) -> Value {
    let defaults = default_policy();
    let input = value.as_object().cloned().unwrap_or_default();
    let raw_quotas = input
        .get("quotas")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let defaults_quotas = defaults
        .get("quotas")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut quotas = serde_json::Map::new();
    for name in ["prefix", "injection", "session", "input"] {
        let fallback = json_f64(defaults_quotas.get(name)).unwrap_or(0.0);
        let candidate = json_f64(raw_quotas.get(name))
            .filter(|value| (0.05..=0.6).contains(value))
            .unwrap_or(fallback);
        quotas.insert(name.into(), json_number(candidate));
    }
    let total = quotas.values().filter_map(Value::as_f64).sum::<f64>();
    for value in quotas.values_mut() {
        *value = json_number(round4(value.as_f64().unwrap_or(0.0) / total));
    }
    let default_goals = defaults
        .get("goals")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let raw_goals = input
        .get("goals")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut goals = serde_json::Map::new();
    for key in [
        "pruneToolResults",
        "compaction",
        "structuredNotes",
        "subagentIsolation",
        "onDemandRetrieval",
    ] {
        let fallback = default_goals
            .get(key)
            .and_then(Value::as_bool)
            .unwrap_or(false);
        goals.insert(
            key.into(),
            Value::Bool(
                raw_goals
                    .get(key)
                    .and_then(Value::as_bool)
                    .unwrap_or(fallback),
            ),
        );
    }
    let ratio = |key: &str, fallback: f64, min: f64, max: f64| {
        json_f64(input.get(key))
            .filter(|value| (min..=max).contains(value))
            .unwrap_or(fallback)
    };
    let count = |key: &str, fallback: f64, min: f64, max: f64| {
        json_f64(input.get(key))
            .filter(|value| value.fract() == 0.0 && (min..=max).contains(value))
            .unwrap_or(fallback)
    };
    let cache = match input.get("cacheMode").and_then(Value::as_str) {
        Some("system-only" | "exclude-tool-results" | "none") => input
            .get("cacheMode")
            .and_then(Value::as_str)
            .unwrap_or("exclude-tool-results"),
        _ => "exclude-tool-results",
    };
    json!({
        "quotas": quotas,
        "compactionThreshold": json_number(ratio("compactionThreshold", 0.72, 0.4, 0.99)),
        "aggressiveThreshold": json_number(ratio("aggressiveThreshold", 0.95, 0.5, 1.0)),
        "preserveTailTurns": json_number(count("preserveTailTurns", 2.0, 0.0, 6.0)),
        "probeFloor": json_number(ratio("probeFloor", 0.8, 0.5, 1.0)),
        "maxCompactionRounds": json_number(count("maxCompactionRounds", 3.0, 0.0, 10.0)),
        "cacheMode": cache,
        "goals": goals
    })
}

fn json_f64(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn slice_utf16(value: &str, limit: usize) -> String {
    String::from_utf16_lossy(&value.encode_utf16().take(limit).collect::<Vec<_>>())
}

fn json_number(value: f64) -> Value {
    if value.fract() == 0.0 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

pub(super) fn envelope(data: Value) -> Value {
    json!({"ok": true, "data": data, "error": null})
}

fn boolean(settings: &Value, key: &str) -> bool {
    settings.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub(super) fn can_serve(state: &AppState, request: &Request) -> bool {
    if std::env::var_os(original::FALLBACK_LOG).is_some() && !SEED_SETTINGS.is_empty() {
        let _ = state.store.put("settings", SEED_SETTINGS.clone());
    }
    can_serve_with(state.port, state.no_auth, &state.session_token, request)
}

pub(super) fn can_serve_public(state: &AppState, request: &Request) -> bool {
    if std::env::var_os(original::FALLBACK_LOG).is_some() && !SEED_SETTINGS.is_empty() {
        let _ = state.store.put("settings", SEED_SETTINGS.clone());
    }
    same_origin(state.port, request)
}

fn can_serve_with(port: u16, no_auth: bool, session_token: &str, request: &Request) -> bool {
    if !same_origin(port, request) {
        return false;
    }
    if no_auth {
        return true;
    }
    let expected = format!("Bearer {session_token}");
    request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| constant_time_equal(value, &expected))
}

fn same_origin(port: u16, request: &Request) -> bool {
    let expected_host = format!("127.0.0.1:{port}");
    let expected_origin = format!("http://{expected_host}");
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    let cross_site = request
        .headers()
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
        == Some("cross-site");
    if host != Some(expected_host.as_str())
        || origin.is_some_and(|value| value != expected_origin)
        || cross_site
    {
        return false;
    }
    true
}

fn constant_time_equal(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .fold(0_u8, |difference, (left, right)| {
                difference | (left ^ right)
            })
            == 0
}

fn order_settings(settings: Value) -> Value {
    const ORDER: &[&str] = &[
        "shell",
        "network",
        "maxConcurrency",
        "helperProviderId",
        "theme",
        "chatFontSize",
        "codeFontSize",
        "maxSteps",
        "maxToolCalls",
        "contextWindow",
        "outputTokens",
        "budget",
        "dailyBudget",
        "fallback",
        "memory",
        "memoryMode",
        "memoryInterval",
        "memoryIdleMinutes",
        "memoryMax",
        "memoryTtlDays",
        "approvalSound",
        "fullAccess",
        "toolLoading",
        "toolTimeoutMs",
        "contextPolicy",
        "visionProvider",
        "imageProvider",
        "visionDeep",
    ];
    let Some(source) = settings.as_object() else {
        return settings;
    };
    let mut ordered = serde_json::Map::new();
    for key in ORDER {
        if let Some(value) = source.get(*key) {
            ordered.insert((*key).into(), value.clone());
        }
    }
    for (key, value) in source {
        if !ordered.contains_key(key) {
            ordered.insert(key.clone(), value.clone());
        }
    }
    Value::Object(ordered)
}

pub(super) fn json_response(value: Value) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header("x-content-type-options", "nosniff")
        .body(Body::from(value.to_string()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub(super) fn error_response(status: StatusCode, code: &str, message: &str) -> Response {
    json_response_with_status(
        status,
        json!({
            "ok": false,
            "data": null,
            "error": {"status": status.as_u16(), "code": code, "message": message}
        }),
    )
}

fn json_response_with_status(status: StatusCode, value: Value) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header("x-content-type-options", "nosniff")
        .body(Body::from(value.to_string()))
        .unwrap_or_else(|_| status.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(headers: &[(&str, &str)]) -> Request {
        let mut builder = Request::builder().uri("/api/status");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        builder.body(Body::empty()).unwrap()
    }

    #[test]
    fn direct_routes_require_same_origin_and_the_shared_token() {
        let token = "a".repeat(64);
        assert!(can_serve_with(
            4317,
            true,
            &token,
            &request(&[("host", "127.0.0.1:4317")])
        ));
        assert!(!can_serve_with(
            4317,
            false,
            &token,
            &request(&[("host", "127.0.0.1:4317")])
        ));
        assert!(can_serve_with(
            4317,
            false,
            &token,
            &request(&[
                ("host", "127.0.0.1:4317"),
                ("authorization", &format!("Bearer {token}")),
                ("origin", "http://127.0.0.1:4317"),
            ])
        ));
        assert!(!can_serve_with(
            4317,
            true,
            &token,
            &request(&[
                ("host", "127.0.0.1:4317"),
                ("origin", "https://evil.example"),
            ])
        ));
        assert!(!can_serve_with(
            4317,
            true,
            &token,
            &request(&[("host", "127.0.0.1:4317"), ("sec-fetch-site", "cross-site"),])
        ));
    }

    #[test]
    fn workspace_guard_rejects_roots_and_ancestors() {
        let root =
            std::env::temp_dir().join(format!("nexcore-workspace-guard-{}", uuid::Uuid::new_v4()));
        let data = root.join("data");
        let workspace = root.join("workspaces");
        let project = workspace.join("project");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        assert!(workspace_guard(&data, &workspace, &project).is_ok());
        assert!(workspace_guard(&data, &workspace, &workspace).is_err());
        assert!(workspace_guard(&data, &workspace, &data).is_err());
        assert!(workspace_guard(&data, &workspace, &root).is_err());
        assert!(workspace_guard(&data, &workspace, &workspace.join("missing")).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn extracts_the_uploaded_file_from_multipart_bytes() {
        let body = b"--smoke\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\nignored\r\n--smoke\r\nContent-Disposition: form-data; name=\"file\"; filename=\"sample.wav\"\r\nContent-Type: audio/wav\r\n\r\nfake-audio\r\n--smoke--\r\n";
        let (name, content) = multipart_file(body, "smoke").unwrap();
        assert_eq!(name, "sample.wav");
        assert_eq!(content, b"fake-audio");
    }
}
