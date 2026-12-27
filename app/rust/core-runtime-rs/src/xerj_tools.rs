use std::sync::LazyLock;
use std::time::Duration;

use core_store_rs::Store;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use regex::Regex;
use serde_json::{Map, Number, Value, json};
use url::Url;

static INDEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_.*,-]+$").expect("xerj index"));

pub async fn search(
    store: &Store,
    args: &Map<String, Value>,
) -> std::result::Result<Value, String> {
    let config = config(store)?;
    if config.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Err("XERJ 未启用：先在「参考检索」页配置并启用本地节点".into());
    }
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if query.is_empty() {
        return Err("query 不能为空".into());
    }
    let count = args
        .get("count")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .filter(|value| *value != 0.0)
        .unwrap_or(6.0)
        .clamp(1.0, 10.0);
    if args.get("mode").and_then(Value::as_str) == Some("hub") {
        return hub(store, &config, query, count).await;
    }
    let requested_index = args
        .get("index")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            config
                .get("index")
                .and_then(Value::as_str)
                .unwrap_or("ax-*")
        });
    let index = normalize_index(requested_index)?;
    let encoded = utf8_percent_encode(query, NON_ALPHANUMERIC).to_string();
    let payload = request_json(
        store,
        &config,
        &format!("/{index}/_search?q={encoded}&size={}", js_number(count)),
    )
    .await?;
    let hits = payload
        .get("hits")
        .and_then(|hits| hits.get("hits"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let citations = hits
        .iter()
        .enumerate()
        .filter_map(|(position, hit)| citation_from_hit(hit, position + 1))
        .take(count as usize)
        .collect::<Vec<_>>();
    Ok(Value::Array(citations))
}

pub fn view(store: &Store) -> std::result::Result<Value, String> {
    let config = config(store)?;
    let mut output = config.as_object().cloned().unwrap_or_default();
    output.insert(
        "configured".into(),
        Value::Bool(store.get("xerj", "config")?.is_some()),
    );
    output.insert("hasKey".into(), Value::Bool(xerj_key(store).is_some()));
    Ok(Value::Object(output))
}

pub async fn test(store: &Store) -> std::result::Result<Value, String> {
    let config = config(store)?;
    match request_json(store, &config, "/_cat/indices?format=json").await {
        Ok(payload) => {
            let rows = payload.as_array().cloned().unwrap_or_default();
            let indices = rows
                .iter()
                .filter_map(|row| {
                    row.get("index")
                        .or_else(|| row.get("i"))
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                })
                .take(30)
                .map(|value| json!(value))
                .collect::<Vec<_>>();
            let mut next = config.as_object().cloned().unwrap_or_default();
            next.insert("id".into(), json!("config"));
            next.insert("lastTestAt".into(), json!(now_ms()));
            next.insert("lastTestError".into(), json!(""));
            store.put("xerj", next)?;
            Ok(json!({"ok": true, "indexCount": rows.len(), "indices": indices}))
        }
        Err(error) => {
            let mut next = config.as_object().cloned().unwrap_or_default();
            next.insert("id".into(), json!("config"));
            next.insert("lastTestAt".into(), json!(now_ms()));
            next.insert("lastTestError".into(), json!(error));
            let _ = store.put("xerj", next);
            Err(error)
        }
    }
}

fn config(store: &Store) -> std::result::Result<Value, String> {
    let saved = store.get("xerj", "config")?.unwrap_or(Value::Null);
    let mut output = Map::new();
    output.insert(
        "enabled".into(),
        Value::Bool(saved.get("enabled").and_then(Value::as_bool) == Some(true)),
    );
    output.insert(
        "baseUrl".into(),
        Value::String(
            saved
                .get("baseUrl")
                .and_then(Value::as_str)
                .unwrap_or("http://127.0.0.1:9200")
                .into(),
        ),
    );
    output.insert(
        "index".into(),
        Value::String(
            saved
                .get("index")
                .and_then(Value::as_str)
                .unwrap_or("ax-*")
                .into(),
        ),
    );
    if let Some(value) = saved.get("lastTestAt").and_then(Value::as_f64) {
        output.insert("lastTestAt".into(), number(value));
    }
    if let Some(value) = saved
        .get("lastTestError")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        output.insert("lastTestError".into(), Value::String(value.into()));
    }
    Ok(Value::Object(output))
}

async fn hub(
    store: &Store,
    config: &Value,
    query: &str,
    count: f64,
) -> std::result::Result<Value, String> {
    let encoded = utf8_percent_encode(query, NON_ALPHANUMERIC).to_string();
    let payload = request_json(
        store,
        config,
        &format!("/_hub/v1/search?q={encoded}&k={}", js_number(count)),
    )
    .await?;
    let rows = payload
        .get("corpora")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut citations = Vec::new();
    for row in rows {
        let Some(row) = row.as_object() else {
            continue;
        };
        let Some(hit) = row
            .get("best_hit")
            .filter(|hit| hit.is_object())
            .and_then(Value::as_object)
        else {
            continue;
        };
        let file = string_field(hit, &["file"]);
        let text = passage(first_truthy(hit, &["text", "value"]));
        if text.is_empty() {
            continue;
        }
        let slug = string_field(row, &["slug"]);
        let line = line(first_truthy(hit, &["line"]));
        let mut citation = json!({
            "id": format!("xerj-hub:{}:{file}:{}", fallback(&slug, "corpus"), js_number(line)),
            "docId": format!("xerj-hub:{}:{file}", fallback(&slug, "corpus")),
            "title": format!(
                "{} / {}",
                fallback(&slug, "corpus"),
                basename(&file)
            ),
            "text": exact_passage(&text),
            "position": number(line),
            "score": number(
                row.get("best_score")
                    .and_then(Value::as_f64)
                    .filter(|value| *value != 0.0)
                    .or_else(|| hit.get("score").and_then(Value::as_f64))
                    .unwrap_or(0.0)
            ),
            "source": "xerj",
            "index": slug,
            "path": file,
            "line": number(line),
            "license": row.get("licence_spdx").and_then(Value::as_str).unwrap_or("")
        });
        if let Some(warning) = hit.get("licence_warning").and_then(Value::as_str) {
            citation["licenseWarning"] = Value::String(warning.into());
        }
        citations.push(citation);
    }
    citations.truncate(count as usize);
    Ok(Value::Array(citations))
}

async fn request_json(
    store: &Store,
    config: &Value,
    path: &str,
) -> std::result::Result<Value, String> {
    let base = normalize_base_url(
        config
            .get("baseUrl")
            .and_then(Value::as_str)
            .unwrap_or("http://127.0.0.1:9200"),
    )?;
    let mut request = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|error| error.to_string())?
        .get(format!("{base}{path}"))
        .header(reqwest::header::ACCEPT, "application/json");
    if let Some(key) = xerj_key(store) {
        request = request.header(reqwest::header::AUTHORIZATION, format!("ApiKey {key}"));
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let detail = response
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(300)
            .collect::<String>();
        if status == 401 || status == 403 {
            return Err("XERJ 拒绝了请求：检查 API Key，或确认本机节点已启动".into());
        }
        return Err(format!(
            "XERJ 返回 HTTP {status}{}",
            if detail.is_empty() {
                "".into()
            } else {
                format!("：{detail}")
            }
        ));
    }
    response
        .json()
        .await
        .map_err(|error| format!("XERJ 响应不是合法 JSON：{error}"))
}

pub fn normalize_base_url(value: &str) -> std::result::Result<String, String> {
    let url = Url::parse(value).map_err(|_| "XERJ 地址必须是完整的 HTTP URL".to_string())?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("XERJ 地址不可包含凭据、查询参数或片段".into());
    }
    if url.scheme() != "http" || !matches!(url.host_str(), Some("127.0.0.1" | "::1")) {
        return Err("当前只允许连接本机 XERJ，地址须使用 http://127.0.0.1 或 http://[::1]".into());
    }
    Ok(url.to_string().trim_end_matches('/').to_string())
}

pub fn normalize_index(value: &str) -> std::result::Result<String, String> {
    let index = value.trim();
    if index.is_empty()
        || index.encode_utf16().count() > 100
        || !INDEX.is_match(index)
        || index.contains("..")
    {
        return Err("XERJ 索引名只能包含字母、数字、点、星号、逗号和连字符".into());
    }
    Ok(index.into())
}

fn xerj_key(store: &Store) -> Option<String> {
    std::env::var("XERJ_API_KEY")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| env_file_value(store, "XERJ_API_KEY"))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn env_file_value(store: &Store, wanted: &str) -> Option<String> {
    let text = std::fs::read_to_string(store.data_dir().join(".env")).ok()?;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != wanted {
            continue;
        }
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
        if !value.is_empty() {
            return Some(value.into());
        }
    }
    None
}

fn citation_from_hit(hit: &Value, position: usize) -> Option<Value> {
    let source = hit
        .get("_source")
        .filter(|source| source.is_object())
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let path = string_field(&source, &["ax_path", "path", "file", "file_path", "url"]);
    let text = passage(first_truthy(
        &source,
        &["text", "content", "code", "body", "passage", "value"],
    ));
    if text.is_empty() {
        return None;
    }
    let fallback_title = format!("passage {position}");
    let title = source
        .get("title")
        .filter(|value| truthy(value))
        .map(passage)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            if path.is_empty() {
                fallback_title
            } else {
                basename(&path)
            }
        });
    let line = line(first_truthy(&source, &["start_line", "line", "lineno"]));
    let index = hit.get("_index").and_then(Value::as_str).unwrap_or("");
    let hit_id = hit
        .get("_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(&title);
    Some(json!({
        "id": format!("xerj:{}:{hit_id}", fallback(index, "index")),
        "docId": format!("xerj:{}", if path.is_empty() { &title } else { &path }),
        "title": title,
        "text": exact_passage(&text),
        "position": number(line),
        "score": number(hit.get("_score").and_then(Value::as_f64).unwrap_or(0.0)),
        "source": "xerj",
        "index": index,
        "path": path,
        "line": number(line)
    }))
}

fn first_truthy<'a>(object: &'a Map<String, Value>, keys: &[&str]) -> &'a Value {
    static NULL: Value = Value::Null;
    keys.iter()
        .filter_map(|key| object.get(*key))
        .find(|value| truthy(value))
        .unwrap_or(&NULL)
}

fn string_field(object: &Map<String, Value>, keys: &[&str]) -> String {
    keys.iter()
        .filter_map(|key| object.get(*key))
        .find(|value| truthy(value))
        .map(passage)
        .unwrap_or_default()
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

fn passage(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(value) => value.clone(),
        _ => serde_json::to_string(value).unwrap_or_default(),
    }
}

fn exact_passage(value: &str) -> String {
    let normalized = value.replace("\r\n", "\n").replace('\r', "\n");
    slice_utf16(normalized.trim(), 1600)
}

fn line(value: &Value) -> f64 {
    let number = match value {
        Value::Null => 0.0,
        Value::Bool(value) => {
            if *value {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(value) => value.as_f64().unwrap_or(f64::NAN),
        Value::String(value) => value.trim().parse::<f64>().unwrap_or(f64::NAN),
        Value::Array(_) | Value::Object(_) => f64::NAN,
    };
    if number.is_finite() && number >= 0.0 {
        number
    } else {
        0.0
    }
}

fn number(value: f64) -> Value {
    if value.fract() == 0.0 {
        Value::Number(Number::from(value as i64))
    } else {
        Value::Number(Number::from_f64(value).unwrap_or_else(|| Number::from(0)))
    }
}

fn js_number(value: f64) -> String {
    if value.fract() == 0.0 {
        (value as i64).to_string()
    } else {
        value.to_string()
    }
}

fn basename(path: &str) -> String {
    path.split(['\\', '/'])
        .next_back()
        .unwrap_or(path)
        .to_string()
}

fn fallback<'a>(value: &'a str, fallback: &'a str) -> &'a str {
    if value.is_empty() { fallback } else { value }
}

fn slice_utf16(value: &str, limit: usize) -> String {
    String::from_utf16_lossy(&value.encode_utf16().take(limit).collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use uuid::Uuid;

    use super::*;

    #[tokio::test]
    async fn searches_local_and_hub_payloads_with_a_persisted_key() {
        let directory = std::env::temp_dir().join(format!("nexcore-xerj-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0_u8; 4096];
                let count = socket.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..count]);
                assert!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: apikey secret")
                );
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
        let store = Store::open(&directory).unwrap();
        store
            .put(
                "xerj",
                json!({
                    "id": "config",
                    "enabled": true,
                    "baseUrl": format!("http://{address}"),
                    "index": "ax-*"
                })
                .as_object()
                .cloned()
                .unwrap(),
            )
            .unwrap();
        fs::write(directory.join(".env"), "XERJ_API_KEY=secret\n").unwrap();

        let local = search(&store, &Map::from_iter([("query".into(), json!("main"))]))
            .await
            .unwrap();
        assert_eq!(local[0]["id"], json!("xerj:ax-code:doc-1"));
        assert_eq!(local[0]["text"], json!("local passage"));
        assert_eq!(local[0]["line"], json!(7));

        let hub = search(
            &store,
            &Map::from_iter([
                ("query".into(), json!("hub")),
                ("mode".into(), json!("hub")),
            ]),
        )
        .await
        .unwrap();
        assert_eq!(hub[0]["id"], json!("xerj-hub:repo:src/lib.rs:12"));
        assert_eq!(hub[0]["license"], json!("MIT"));
        assert_eq!(hub[0]["licenseWarning"], json!("check notice"));
        server.await.unwrap();
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejects_remote_and_credential_bearing_xerj_urls() {
        assert!(normalize_base_url("https://example.com").is_err());
        assert!(normalize_base_url("http://user:pass@127.0.0.1:9200").is_err());
        assert_eq!(
            normalize_base_url("http://127.0.0.1:9200///").unwrap(),
            "http://127.0.0.1:9200"
        );
    }
}
