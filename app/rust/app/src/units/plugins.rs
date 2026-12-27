use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use axum::Router;
use axum::body::to_bytes;
use axum::extract::{Path as AxumPath, Query, Request, State};
use axum::http::{Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::AppState;
use crate::original;
use crate::units::direct;

static CATALOG: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../data/skills.json")).expect("embedded skill catalog")
});

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/marketplace/plugins", any(marketplace))
        .route("/api/plugins", any(plugins_root))
        .route("/api/plugins/{*rest}", any(plugins_rest))
}

#[derive(Deserialize, Default)]
struct ResourceQuery {
    path: Option<String>,
    download: Option<String>,
}

async fn marketplace(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let store = state.runtime.store();
    let known = CATALOG
        .iter()
        .filter_map(|item| item.get("id").and_then(Value::as_str))
        .collect::<std::collections::HashSet<_>>();
    let mut items = Vec::new();
    for skill in CATALOG.iter() {
        let id = skill.get("id").and_then(Value::as_str).unwrap_or("");
        let installed = store.get("plugins", id).ok().flatten();
        let mut item = skill.as_object().cloned().unwrap_or_default();
        item.remove("resourceRoot");
        item.insert("source".into(), json!("内置模板"));
        item.insert("installed".into(), json!(installed.is_some()));
        item.insert(
            "enabled".into(),
            json!(
                installed
                    .as_ref()
                    .and_then(|plugin| plugin.get("enabled"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
        );
        items.push(Value::Object(item));
    }
    if let Ok(plugins) = store.list("plugins") {
        for plugin in plugins {
            if plugin
                .get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| known.contains(id))
            {
                continue;
            }
            let mut item = Map::new();
            for key in [
                "id",
                "name",
                "description",
                "category",
                "version",
                "permissions",
                "tools",
                "whenToUse",
                "author",
                "fileName",
                "resources",
            ] {
                if let Some(value) = plugin.get(key) {
                    item.insert(key.into(), value.clone());
                }
            }
            item.entry("category").or_insert_with(|| json!("本地上传"));
            item.entry("version").or_insert_with(|| json!("0.0.0"));
            item.entry("permissions").or_insert_with(|| json!([]));
            item.entry("tools").or_insert_with(|| json!([]));
            item.insert("source".into(), json!("本地上传"));
            item.insert("installed".into(), json!(true));
            item.insert(
                "enabled".into(),
                json!(plugin.get("enabled").and_then(Value::as_bool) != Some(false)),
            );
            items.push(Value::Object(item));
        }
    }
    direct::json_response(direct::envelope(Value::Array(items)))
}

async fn plugins_root(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    plugin_list(&state)
}

async fn plugins_rest(
    State(state): State<AppState>,
    AxumPath(rest): AxumPath<String>,
    Query(query): Query<ResourceQuery>,
    request: Request,
) -> Response {
    if !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let parts = rest
        .split('/')
        .filter(|part| !part.is_empty())
        .map(|part| {
            percent_encoding::percent_decode_str(part)
                .decode_utf8_lossy()
                .into_owned()
        })
        .collect::<Vec<_>>();
    if parts.first().is_some_and(|part| part == "upload") {
        if request.method() != Method::POST {
            return original::proxy(State(state), request).await;
        }
        return upload(&state, request).await;
    }
    if parts.first().is_some_and(|part| part == "install") {
        if request.method() != Method::POST {
            return original::proxy(State(state), request).await;
        }
        return install(&state, request).await;
    }
    let Some(id) = parts.first() else {
        return original::proxy(State(state), request).await;
    };
    if parts.get(1).is_some_and(|part| part == "resource") && request.method() == Method::GET {
        return resource(&state, id, &query).await;
    }
    let store = state.runtime.store();
    let Some(plugin) = store.get("plugins", id).ok().flatten() else {
        return direct::error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    };
    if parts.get(1).is_some_and(|part| part == "toggle") && request.method() == Method::POST {
        let mut next = plugin.as_object().cloned().unwrap_or_default();
        next.insert(
            "enabled".into(),
            json!(plugin.get("enabled").and_then(Value::as_bool) != Some(true)),
        );
        return match store.put("plugins", next) {
            Ok(saved) => direct::json_response(direct::envelope(saved)),
            Err(error) => local_error(&error),
        };
    }
    if request.method() == Method::DELETE && parts.len() == 1 {
        let _ = store.remove("plugins", id);
        if id.starts_with("local-") {
            let root = state.data_dir.join("skills").join(id);
            if root.starts_with(state.data_dir.join("skills")) && root.exists() {
                let _ = std::fs::remove_dir_all(root);
            }
        }
        return direct::json_response(direct::envelope(json!({"deleted": id})));
    }
    original::proxy(State(state), request).await
}

fn plugin_list(state: &AppState) -> Response {
    match state.runtime.store().list("plugins") {
        Ok(plugins) => direct::json_response(direct::envelope(Value::Array(
            plugins
                .into_iter()
                .map(|plugin| {
                    let id = plugin.get("id").and_then(Value::as_str).unwrap_or("");
                    let mut object = plugin.as_object().cloned().unwrap_or_default();
                    object.insert(
                        "filesMissing".into(),
                        json!(
                            id.starts_with("local-")
                                && !state.data_dir.join("skills").join(id).exists()
                        ),
                    );
                    Value::Object(object)
                })
                .collect(),
        ))),
        Err(error) => local_error(&error),
    }
}

async fn upload(state: &AppState, request: Request) -> Response {
    let (_, body) = request.into_parts();
    let Ok(bytes) = to_bytes(body, 200_000_001).await else {
        return direct::error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "BODY_LIMIT",
            "请求超过 200 MB",
        );
    };
    let Ok(input) = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value.as_object().cloned())
        .ok_or("请求必须是 JSON 对象")
    else {
        return invalid_json();
    };
    let files = match incoming_files(&input) {
        Ok(files) => files,
        Err(error) => {
            return direct::error_response(StatusCode::BAD_REQUEST, "INVALID_SKILL", &error);
        }
    };
    let parsed = match parse_package(files) {
        Ok(parsed) => parsed,
        Err(error) => {
            return direct::error_response(StatusCode::BAD_REQUEST, "INVALID_SKILL", &error);
        }
    };
    let file_name = input
        .get("fileName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(200)
        .collect::<String>();
    let mut preview = Map::new();
    preview.insert("fileName".into(), json!(file_name));
    preview.insert("name".into(), json!(parsed.meta.name));
    preview.insert("description".into(), json!(parsed.meta.description));
    preview.insert("whenToUse".into(), json!(parsed.meta.when_to_use));
    preview.insert("version".into(), json!(parsed.meta.version));
    preview.insert("author".into(), json!(parsed.meta.author));
    preview.insert("tools".into(), json!(parsed.meta.tools));
    preview.insert("permissions".into(), json!(parsed.meta.permissions));
    preview.insert("bodyBytes".into(), json!(parsed.body.len()));
    preview.insert("bodyPreview".into(), json!(slice_utf16(&parsed.body, 600)));
    preview.insert(
        "resources".into(),
        Value::Array(
            parsed
                .resources
                .iter()
                .map(|resource| {
                    json!({
                        "path": resource.path,
                        "bytes": resource.bytes,
                        "binary": resource.base64.is_some()
                    })
                })
                .collect(),
        ),
    );
    preview.insert("warnings".into(), json!(parsed.warnings));
    if input.get("dryRun").and_then(Value::as_bool) == Some(true) {
        preview.insert("installed".into(), json!(false));
        preview.insert("dryRun".into(), json!(true));
        return direct::json_response(direct::envelope(Value::Object(preview)));
    }
    let id = format!("local-{}", &hash(&parsed.meta.name)[..16]);
    let root = state.data_dir.join("skills").join(&id);
    if let Err(error) = install_resources(&root, &parsed.resources) {
        return local_error(&error);
    }
    let mut plugin = Map::new();
    plugin.insert("id".into(), json!(id));
    plugin.insert("name".into(), json!(parsed.meta.name));
    plugin.insert("description".into(), json!(parsed.meta.description));
    plugin.insert("whenToUse".into(), json!(parsed.meta.when_to_use));
    plugin.insert(
        "version".into(),
        json!(if parsed.meta.version.is_empty() {
            "0.0.0"
        } else {
            parsed.meta.version.as_str()
        }),
    );
    plugin.insert("author".into(), json!(parsed.meta.author));
    plugin.insert("category".into(), json!("本地上传"));
    plugin.insert("permissions".into(), json!(parsed.meta.permissions));
    plugin.insert("tools".into(), json!(parsed.meta.tools));
    plugin.insert("body".into(), json!(parsed.body));
    plugin.insert(
        "resources".into(),
        Value::Array(
            parsed
                .resources
                .iter()
                .map(|resource| {
                    json!({
                        "path": resource.path,
                        "bytes": resource.bytes,
                        "binary": resource.base64.is_some()
                    })
                })
                .collect(),
        ),
    );
    plugin.insert(
        "enabled".into(),
        json!(input.get("enabled").and_then(Value::as_bool) != Some(false)),
    );
    plugin.insert("executable".into(), json!(false));
    plugin.insert("source".into(), json!("本地上传"));
    plugin.insert(
        "fileName".into(),
        preview.get("fileName").cloned().unwrap_or(json!("")),
    );
    let saved = match state.runtime.store().put("plugins", plugin) {
        Ok(saved) => saved,
        Err(error) => return local_error(&error),
    };
    preview.insert("installed".into(), json!(true));
    preview.insert("dryRun".into(), json!(false));
    preview.insert("id".into(), saved.get("id").cloned().unwrap_or(Value::Null));
    preview.insert(
        "enabled".into(),
        json!(
            saved
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        ),
    );
    direct::json_response(direct::envelope(Value::Object(preview)))
}

async fn install(state: &AppState, request: Request) -> Response {
    let (_, body) = request.into_parts();
    let Ok(bytes) = to_bytes(body, 2_000_001).await else {
        return invalid_json();
    };
    let input = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    let Some(id) = input.get("id").and_then(Value::as_str) else {
        return direct::error_response(StatusCode::BAD_REQUEST, "INVALID_INPUT", "缺少模板 id");
    };
    let Some(template) = CATALOG
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
    else {
        return direct::error_response(
            StatusCode::FORBIDDEN,
            "PLUGIN_DENIED",
            "仅可安装内置只读技能模板，须明确确认其权限",
        );
    };
    if input.get("confirm").and_then(Value::as_bool) != Some(true) {
        return direct::error_response(
            StatusCode::FORBIDDEN,
            "PLUGIN_DENIED",
            "仅可安装内置只读技能模板，须明确确认其权限",
        );
    }
    let mut plugin = template.as_object().cloned().unwrap_or_default();
    plugin.remove("resourceRoot");
    plugin.remove("resourceCount");
    plugin.insert("enabled".into(), json!(true));
    plugin.insert("source".into(), json!("内置审核快照"));
    plugin.insert("executable".into(), json!(false));
    match state.runtime.store().put("plugins", plugin) {
        Ok(saved) => direct::json_response(direct::envelope(saved)),
        Err(error) => local_error(&error),
    }
}

async fn resource(state: &AppState, id: &str, query: &ResourceQuery) -> Response {
    let Some(plugin) = state.runtime.store().get("plugins", id).ok().flatten() else {
        return direct::error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "请求的记录不存在");
    };
    let Some(relative) = query.path.as_deref() else {
        return direct::error_response(StatusCode::BAD_REQUEST, "INVALID_SKILL", "资源路径为空");
    };
    let relative = match safe_resource_path(relative) {
        Ok(path) => path,
        Err(error) => {
            return direct::error_response(StatusCode::BAD_REQUEST, "INVALID_SKILL", &error);
        }
    };
    let root = if id.starts_with("local-") {
        Some(state.data_dir.join("skills").join(id))
    } else {
        bundled_resource_root(id)
    };
    let Some(root) = root else {
        return direct::error_response(
            StatusCode::FORBIDDEN,
            "TOOL_DENIED",
            "这个内置技能没有可读取的资源文件",
        );
    };
    let file = root.join(&relative);
    if !file.starts_with(&root) || !file.is_file() {
        return direct::error_response(StatusCode::NOT_FOUND, "NOT_FOUND", "这个资源文件不存在");
    }
    let bytes = match std::fs::read(&file) {
        Ok(bytes) => bytes,
        Err(error) => return local_error(&error.to_string()),
    };
    if query.download.as_deref() == Some("1") {
        let name = relative.rsplit('/').next().unwrap_or("resource");
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(
                header::CONTENT_DISPOSITION,
                format!(
                    "attachment; filename*=UTF-8''{}",
                    percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC)
                ),
            )
            .body(axum::body::Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }
    let metadata = plugin
        .get("resources")
        .and_then(Value::as_array)
        .and_then(|resources| {
            resources.iter().find(|resource| {
                resource.get("path").and_then(Value::as_str) == Some(relative.as_str())
            })
        });
    if metadata
        .and_then(|resource| resource.get("binary"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return direct::json_response(direct::envelope(json!({
            "path": relative,
            "binary": true,
            "bytes": bytes.len()
        })));
    }
    let preview = &bytes[..bytes.len().min(256_000)];
    direct::json_response(direct::envelope(json!({
        "path": relative,
        "text": String::from_utf8_lossy(preview),
        "bytes": bytes.len(),
        "truncated": bytes.len() > preview.len()
    })))
}

#[derive(Clone)]
struct Incoming {
    path: String,
    text: Option<String>,
    base64: Option<String>,
    bytes: usize,
}

struct ParsedSkill {
    meta: SkillMeta,
    body: String,
    resources: Vec<Incoming>,
    warnings: Vec<String>,
}

struct SkillMeta {
    name: String,
    description: String,
    when_to_use: String,
    version: String,
    author: String,
    tools: Vec<String>,
    permissions: Vec<String>,
}

fn incoming_files(input: &Map<String, Value>) -> Result<Vec<Incoming>, String> {
    let Some(files) = input.get("files").and_then(Value::as_array) else {
        return Err("请提供从压缩包里抽出的文件列表".into());
    };
    if files.is_empty() {
        return Err("包里没有文件".into());
    }
    files
        .iter()
        .map(|file| {
            let item = file.as_object().ok_or("包里有条目格式不正确")?;
            let path = item
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .replace('\\', "/")
                .strip_prefix("./")
                .unwrap_or_else(|| item.get("path").and_then(Value::as_str).unwrap_or(""))
                .replace('\\', "/")
                .to_string();
            if path.is_empty() {
                return Err("包里有条目没有路径".into());
            }
            if path.starts_with('/') || path.split('/').any(|part| part == "..") {
                return Err(format!("包内路径不合法：{}", slice_utf16(&path, 80)));
            }
            let base64 = item
                .get("base64")
                .and_then(Value::as_str)
                .map(str::to_string);
            let text = if base64.is_some() {
                None
            } else {
                Some(
                    item.get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                )
            };
            let bytes = if let Some(base64) = &base64 {
                STANDARD
                    .decode(base64)
                    .map_err(|_| format!("资源编码不合法：{}", slice_utf16(&path, 80)))?
                    .len()
            } else {
                text.as_deref().unwrap_or("").len()
            };
            Ok(Incoming {
                path,
                text,
                base64,
                bytes,
            })
        })
        .collect()
}

fn parse_package(files: Vec<Incoming>) -> Result<ParsedSkill, String> {
    if files.iter().map(|file| file.bytes).sum::<usize>() > 128_000_000 {
        return Err("技能包解压后占用过大，已停止以保护本机内存".into());
    }
    let mut entries = files
        .iter()
        .filter(|file| {
            file.path.eq_ignore_ascii_case("SKILL.md")
                || file.path.to_ascii_lowercase().ends_with("/skill.md")
        })
        .collect::<Vec<_>>();
    if entries.is_empty() {
        return Err("包里找不到 SKILL.md（技能的定义就写在它里面）".into());
    }
    entries.sort_by_key(|file| file.path.split('/').count());
    let chosen_path = entries[0].path.clone();
    let chosen = files
        .iter()
        .find(|file| file.path == chosen_path)
        .ok_or("包里找不到 SKILL.md")?;
    if chosen.base64.is_some() {
        return Err("SKILL.md 必须是 UTF-8 文本".into());
    }
    let (meta, body) = parse_skill_md(chosen.text.as_deref().unwrap_or(""))?;
    let mut resources = files
        .into_iter()
        .filter(|file| file.path != chosen_path)
        .collect::<Vec<_>>();
    resources.sort_by(|left, right| left.path.cmp(&right.path));
    let mut warnings = Vec::new();
    let known_tools = crate::units::chat::TOOLS
        .iter()
        .filter(|tool| tool.get("source").and_then(Value::as_str).is_none())
        .filter_map(|tool| tool.get("name").and_then(Value::as_str))
        .collect::<std::collections::HashSet<_>>();
    for tool in &meta.tools {
        if !known_tools.contains(tool.as_str()) {
            warnings.push(format!("声明的工具「{tool}」本产品没有，运行时不会提供"));
        }
    }
    if !resources.is_empty() {
        warnings.push(format!(
            "包里带 {} 个资源文件：文本可查看，其他文件可下载；不会自动执行代码",
            resources.len()
        ));
    }
    Ok(ParsedSkill {
        meta,
        body,
        resources,
        warnings,
    })
}

fn parse_skill_md(text: &str) -> Result<(SkillMeta, String), String> {
    let source = text.trim_start_matches('\u{feff}');
    let mut lines = source.lines();
    if lines.next() != Some("---") {
        return Err(
            "SKILL.md 开头缺少 YAML 头部（应以单独一行的 --- 开始、再以单独一行的 --- 结束）"
                .into(),
        );
    }
    let mut meta = SkillMeta {
        name: String::new(),
        description: String::new(),
        when_to_use: String::new(),
        version: String::new(),
        author: String::new(),
        tools: Vec::new(),
        permissions: Vec::new(),
    };
    let mut body_lines = Vec::new();
    let mut in_body = false;
    for line in lines {
        if !in_body {
            if line.trim() == "---" {
                in_body = true;
                continue;
            }
            if line.trim().is_empty() || line.trim_start().starts_with('#') {
                continue;
            }
            let Some((key, raw)) = line.split_once(':') else {
                return Err(format!(
                    "YAML 头部这一行看不懂，缺少冒号：{}",
                    slice_utf16(line.trim(), 60)
                ));
            };
            let value = scalar(raw);
            match key.trim() {
                "name" => meta.name = value,
                "description" => meta.description = value,
                "when_to_use" => meta.when_to_use = value,
                "version" => meta.version = value,
                "author" => meta.author = value,
                "tools" => meta.tools = list(raw),
                "permissions" => meta.permissions = list(raw),
                _ => {}
            }
        } else {
            body_lines.push(line);
        }
    }
    if !in_body {
        return Err("SKILL.md 的 YAML 头部没有结束行 ---".into());
    }
    if meta.name.is_empty() {
        return Err("SKILL.md 的 YAML 头部缺少 name".into());
    }
    if meta.description.is_empty() {
        return Err("SKILL.md 的 YAML 头部缺少 description".into());
    }
    let body = body_lines.join("\n").trim().to_string();
    if body.is_empty() {
        return Err("SKILL.md 只有头部没有正文".into());
    }
    Ok((meta, body))
}

fn scalar(raw: &str) -> String {
    let value = raw.trim();
    value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .or_else(|| {
            value
                .strip_prefix('\'')
                .and_then(|value| value.strip_suffix('\''))
        })
        .unwrap_or(value)
        .to_string()
}

fn list(raw: &str) -> Vec<String> {
    let value = raw.trim();
    let inner = value
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(value);
    inner
        .split(',')
        .map(|item| scalar(item).trim().to_string())
        .filter(|item| !item.is_empty())
        .collect()
}

fn install_resources(root: &Path, resources: &[Incoming]) -> Result<(), String> {
    let parent = root.parent().ok_or("技能目录无效")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let stage = parent.join(format!(".upload-{}", uuid::Uuid::new_v4()));
    let next = stage.join("next");
    let previous = stage.join("previous");
    std::fs::create_dir_all(&next).map_err(|error| error.to_string())?;
    for resource in resources {
        let relative = safe_resource_path(&resource.path)?;
        let target = next.join(relative);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        if let Some(base64) = &resource.base64 {
            let bytes = STANDARD.decode(base64).map_err(|error| error.to_string())?;
            std::fs::write(&target, bytes).map_err(|error| error.to_string())?;
        } else {
            std::fs::write(&target, resource.text.as_deref().unwrap_or(""))
                .map_err(|error| error.to_string())?;
        }
    }
    if root.exists() {
        std::fs::rename(root, &previous).map_err(|error| error.to_string())?;
    }
    if let Err(error) = std::fs::rename(&next, root) {
        if previous.exists() {
            let _ = std::fs::rename(&previous, root);
        }
        let _ = std::fs::remove_dir_all(&stage);
        return Err(error.to_string());
    }
    let _ = std::fs::remove_dir_all(stage);
    Ok(())
}

fn safe_resource_path(input: &str) -> Result<String, String> {
    let parts = input
        .replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .map(str::to_string)
        .collect::<Vec<_>>();
    if parts.is_empty() {
        return Err("资源路径为空".into());
    }
    for part in &parts {
        if part == ".."
            || part.contains(':')
            || part
                .chars()
                .any(|character| matches!(character, '\0' | '<' | '>' | '"' | '|' | '?' | '*'))
            || part.ends_with('.')
            || part.ends_with(' ')
        {
            return Err(format!("资源路径不合法：{}", slice_utf16(input, 80)));
        }
        let lower = part.to_ascii_lowercase();
        if ["con", "prn", "aux", "nul"]
            .iter()
            .any(|name| lower == *name || lower.starts_with(&format!("{name}.")))
            || ((lower.starts_with("com") || lower.starts_with("lpt"))
                && lower
                    .chars()
                    .nth(3)
                    .is_some_and(|character| ('1'..='9').contains(&character)))
        {
            return Err(format!("资源路径不能用设备名：{part}"));
        }
    }
    let path = parts.join("/");
    if path.len() > 240 {
        return Err(format!("资源路径过长：{}", slice_utf16(input, 80)));
    }
    Ok(path)
}

fn bundled_resource_root(id: &str) -> Option<PathBuf> {
    let stem = id.strip_prefix("builtin.")?;
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("packages/catalog/skill-packages")
        .join(stem);
    root.is_dir().then_some(root)
}

fn hash(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn slice_utf16(value: &str, limit: usize) -> String {
    let units = value.encode_utf16().take(limit).collect::<Vec<_>>();
    String::from_utf16_lossy(&units)
}

fn invalid_json() -> Response {
    direct::error_response(
        StatusCode::BAD_REQUEST,
        "INVALID_JSON",
        "请求必须是 JSON 对象",
    )
}

fn local_error(error: &str) -> Response {
    direct::error_response(StatusCode::INTERNAL_SERVER_ERROR, "LOCAL_DATA_ERROR", error)
}
