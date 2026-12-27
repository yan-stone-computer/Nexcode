use std::fs;
use std::path::{Component, Path, PathBuf};

use core_store_rs::{Result, Store};
use encoding_rs::{GB18030, UTF_8};
use serde_json::{Map, Value, json};

pub fn execute(
    store: &Store,
    run: &Value,
    name: &str,
    args: &Map<String, Value>,
) -> Result<Option<std::result::Result<Value, String>>> {
    let output = match name {
        "builtin_kb_search" => Some(Ok(Value::Array(store.search(
            args.get("query").and_then(Value::as_str).unwrap_or(""),
            6,
            false,
        )?))),
        "builtin_memory_search" => Some(Ok(memory_search(store, args)?)),
        "builtin_context_ref" => Some(Ok(context_ref(store, run, args)?)),
        "builtin_read_upload" => Some(Ok(read_upload(store, run, args)?)),
        "builtin_skill_read" => Some(skill_read(store, args)?),
        _ => None,
    };
    Ok(output)
}

fn memory_search(store: &Store, args: &Map<String, Value>) -> Result<Value> {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    let mut matches = store
        .list("memory")?
        .into_iter()
        .filter(|item| {
            item.get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase()
                .contains(&query)
        })
        .take(5)
        .collect::<Vec<_>>();
    matches.shrink_to_fit();
    Ok(Value::Array(matches))
}

fn context_ref(store: &Store, run: &Value, args: &Map<String, Value>) -> Result<Value> {
    let id = args
        .get("receipt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if id.is_empty() {
        return Ok(json!({"error": "缺少引用 id。画布上每一行「→」后面那一串就是它。"}));
    }
    let Some(receipt) = store.get("receipts", id)? else {
        return Ok(
            json!({"error": format!("找不到引用 {id}：它可能属于别的运行，也可能是当时超时了、没有落回执（超时不算结论，所以不缓存）。")}),
        );
    };
    if receipt.get("runId").and_then(Value::as_str) != run.get("id").and_then(Value::as_str) {
        return Ok(json!({"error": "这个引用不属于本轮运行，不能读取。"}));
    }
    let text = serde_json::to_string(receipt.get("result").unwrap_or(&Value::Null))
        .unwrap_or_else(|_| "null".into());
    let characters = text.encode_utf16().count();
    Ok(json!({
        "receipt": id,
        "tool": receipt.get("tool").cloned().unwrap_or(Value::Null),
        "duration": receipt.get("duration").cloned().unwrap_or(Value::Null),
        "characters": characters,
        "text": if characters > 8000 {
            format!("{}…（已截断，原文更长）", slice_utf16(&text, 8000))
        } else {
            text
        }
    }))
}

fn read_upload(store: &Store, run: &Value, args: &Map<String, Value>) -> Result<Value> {
    let id = args.get("id").and_then(Value::as_str).unwrap_or("").trim();
    if id.is_empty() {
        return Ok(json!({"error": "缺少文件 id。系统提示里的文件清单会给出 id。"}));
    }
    let belongs = run
        .get("files")
        .and_then(Value::as_array)
        .is_some_and(|files| files.iter().any(|file| file.as_str() == Some(id)));
    if !belongs {
        return Ok(json!({"error": "这个文件不属于本轮对话，不能读取。"}));
    }
    let Some(file) = store.get("files", id)? else {
        return Ok(json!({"error": "文件记录已经不在了，可能已被删除。"}));
    };
    let content = file.get("content").and_then(Value::as_str).unwrap_or("");
    let offset = args
        .get("offset")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .unwrap_or(0.0)
        .max(0.0)
        .floor() as usize;
    let limit = args
        .get("limit")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .filter(|value| *value != 0.0)
        .unwrap_or(20_000.0)
        .clamp(200.0, 20_000.0)
        .floor() as usize;
    let total = content.encode_utf16().count();
    let chunk = slice_utf16(&content[byte_index_at_utf16(content, offset)..], limit);
    let consumed = chunk.encode_utf16().count();
    let next = offset + consumed;
    let characters = file
        .get("characters")
        .and_then(Value::as_u64)
        .unwrap_or(total as u64);
    Ok(json!({
        "id": id,
        "name": file.get("name").cloned().unwrap_or(Value::Null),
        "characters": characters,
        "offset": offset,
        "limit": limit,
        "content": chunk,
        "nextOffset": if next < total { Some(next) } else { None },
        "note": if next < total {
            format!("还有 {} 字符，继续读时把 offset 设为 {next}。", characters as usize - next)
        } else {
            "已读到文件末尾。".into()
        }
    }))
}

fn skill_read(
    store: &Store,
    args: &Map<String, Value>,
) -> Result<std::result::Result<Value, String>> {
    let wanted = args
        .get("skill")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let Some(plugin) = store.list("plugins")?.into_iter().find(|plugin| {
        plugin.get("name").and_then(Value::as_str) == Some(wanted)
            || plugin.get("id").and_then(Value::as_str) == Some(wanted)
    }) else {
        return Ok(Err(format!(
            "没有名为「{wanted}」的技能。用 / 唤起技能列表看已装好的技能，或先在技能商城安装它"
        )));
    };
    let body = plugin.get("body").and_then(Value::as_str).unwrap_or("");
    let relative = args
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let bundled_root = plugin
        .get("resourceRoot")
        .and_then(Value::as_str)
        .filter(|root| !root.is_empty())
        .map(|root| std::path::absolute(root).unwrap_or_else(|_| PathBuf::from(root)))
        .unwrap_or_default();
    if relative.is_empty() {
        let mut result = json!({
            "skill": plugin.get("name").cloned().unwrap_or(Value::Null),
            "path": "SKILL.md",
            "content": body,
            "characters": body.encode_utf16().count()
        });
        if !bundled_root.as_os_str().is_empty() {
            result["root"] = json!(bundled_root.to_string_lossy());
            let resources = plugin
                .get("resourceCount")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            result["resources"] = if resources.fract() == 0.0 {
                json!(resources as i64)
            } else {
                json!(resources)
            };
        }
        return Ok(Ok(result));
    }
    let plugin_id = plugin.get("id").and_then(Value::as_str).unwrap_or("");
    if bundled_root.as_os_str().is_empty() && !plugin_id.starts_with("local-") {
        return Ok(Err(
            "这是内置技能模板：只有正文，没有额外的资源文件；正文就在本轮的技能段落里".into(),
        ));
    }
    let safe = match safe_resource_path(relative) {
        Ok(path) => path,
        Err(error) => return Ok(Err(error)),
    };
    let root = if bundled_root.as_os_str().is_empty() {
        store.data_dir().join("skills").join(plugin_id)
    } else {
        bundled_root
    };
    let target = root.join(&safe);
    let info = fs::symlink_metadata(&target).ok();
    let Some(info) = info.filter(|info| info.file_type().is_file()) else {
        return Ok(Err(format!(
            "技能包里没有这个文件：{}{}",
            safe,
            if root.exists() {
                ""
            } else {
                "。这个技能的资源目录整个不存在——它可能是在另一个数据目录里上传的（例如开发入口用的项目 data/），重新上传一次技能包即可恢复"
            }
        )));
    };
    if info.len() > 256_000 {
        return Ok(Err("技能资源按需读取，单个文件上限 256 KB".into()));
    }
    let binary = plugin
        .get("resources")
        .and_then(Value::as_array)
        .and_then(|resources| {
            resources.iter().find(|resource| {
                resource.get("path").and_then(Value::as_str) == Some(safe.as_str())
            })
        })
        .and_then(|resource| resource.get("binary"))
        .and_then(Value::as_bool)
        == Some(true)
        || binary_extension(&safe);
    if binary {
        return Ok(Ok(json!({
            "skill": plugin.get("name").cloned().unwrap_or(Value::Null),
            "path": safe,
            "root": root.to_string_lossy(),
            "binary": true,
            "bytes": info.len(),
            "note": "这是二进制资源，只读工具不返回它的字节；需要处理时把 root 与相对路径交给本机脚本"
        })));
    }
    let content = decode_text(&fs::read(&target).map_err(|error| error.to_string())?);
    Ok(Ok(json!({
        "skill": plugin.get("name").cloned().unwrap_or(Value::Null),
        "path": safe,
        "content": content,
        "characters": content.encode_utf16().count(),
        "root": root.to_string_lossy()
    })))
}

fn safe_resource_path(input: &str) -> std::result::Result<String, String> {
    let normalized = input.replace('\\', "/");
    let parts = normalized
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>();
    if parts.is_empty() {
        return Err("资源路径为空".into());
    }
    for part in &parts {
        let lower = part.to_lowercase();
        if *part == ".."
            || part.contains(':')
            || part
                .chars()
                .any(|character| matches!(character, '\0' | '<' | '>' | '"' | '|' | '?' | '*'))
            || matches!(
                lower.split('.').next().unwrap_or(""),
                "con"
                    | "prn"
                    | "aux"
                    | "nul"
                    | "com1"
                    | "com2"
                    | "com3"
                    | "com4"
                    | "com5"
                    | "com6"
                    | "com7"
                    | "com8"
                    | "com9"
                    | "lpt1"
                    | "lpt2"
                    | "lpt3"
                    | "lpt4"
                    | "lpt5"
                    | "lpt6"
                    | "lpt7"
                    | "lpt8"
                    | "lpt9"
            )
        {
            return Err(format!("资源路径不合法：{}", slice_utf16(input, 80)));
        }
        if part.ends_with('.') || part.ends_with(' ') {
            return Err(format!("资源路径不能以点或空格结尾：{part}"));
        }
    }
    let safe = parts.join("/");
    if safe.encode_utf16().count() > 240 {
        return Err(format!("资源路径过长：{}", slice_utf16(input, 80)));
    }
    if Path::new(&safe)
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(format!("资源路径不合法：{}", slice_utf16(input, 80)));
    }
    Ok(safe)
}

fn binary_extension(path: &str) -> bool {
    let extension = Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_lowercase();
    matches!(
        extension.as_str(),
        "png"
            | "jpg"
            | "jpeg"
            | "webp"
            | "gif"
            | "bmp"
            | "ico"
            | "pdf"
            | "pptx"
            | "docx"
            | "xlsx"
            | "zip"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "mp3"
            | "wav"
            | "mp4"
            | "mov"
    )
}

fn decode_text(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]) {
        return UTF_8.decode(rest).0.into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xff, 0xfe]) {
        return encoding_rs::UTF_16LE.decode(rest).0.into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xfe, 0xff]) {
        return encoding_rs::UTF_16BE.decode(rest).0.into_owned();
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.into();
    }
    GB18030.decode(bytes).0.into_owned()
}

fn byte_index_at_utf16(value: &str, units: usize) -> usize {
    let mut consumed = 0;
    for (index, character) in value.char_indices() {
        if consumed >= units {
            return index;
        }
        let width = character.len_utf16();
        if consumed + width > units {
            return index;
        }
        consumed += width;
    }
    value.len()
}

fn slice_utf16(value: &str, limit: usize) -> String {
    String::from_utf16_lossy(&value.encode_utf16().take(limit).collect::<Vec<_>>())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::Map;
    use uuid::Uuid;

    use super::*;

    fn object(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap_or_default()
    }

    fn directory() -> PathBuf {
        let path = std::env::temp_dir().join(format!("nexcore-store-tools-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn reads_owned_uploads_context_refs_memories_and_skill_resources() {
        let directory = directory();
        let store = Store::open(&directory).unwrap();
        store
            .put(
                "memory",
                object(json!({"id": "m1", "content": "用户喜欢蓝白风格", "status": "active"})),
            )
            .unwrap();
        store
            .put(
                "memory",
                object(json!({"id": "m2", "content": "无关内容", "status": "active"})),
            )
            .unwrap();
        store
            .put(
                "files",
                object(json!({
                    "id": "file-1",
                    "name": "上传.md",
                    "content": "零一二三四五六七八九十",
                    "characters": 11
                })),
            )
            .unwrap();
        store
            .put(
                "receipts",
                object(json!({
                    "id": "run-1:ref",
                    "runId": "run-1",
                    "tool": "builtin_read_file",
                    "result": {"ok": "😀"},
                    "duration": 7
                })),
            )
            .unwrap();
        let resource_root = directory.join("plugin");
        fs::create_dir_all(resource_root.join("refs")).unwrap();
        fs::write(resource_root.join("refs/a.md"), "资源正文").unwrap();
        store
            .put(
                "plugins",
                object(json!({
                    "id": "local-test",
                    "name": "测试技能",
                    "body": "技能正文",
                    "resourceRoot": resource_root,
                    "resourceCount": 1,
                    "resources": [{"path": "refs/a.md", "binary": false}]
                })),
            )
            .unwrap();

        let run = json!({"id": "run-1", "files": ["file-1"]});
        let memory = execute(
            &store,
            &run,
            "builtin_memory_search",
            &Map::from_iter([("query".into(), json!("蓝白"))]),
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(memory.as_array().unwrap().len(), 1);
        assert_eq!(memory[0]["id"], json!("m1"));

        let upload = execute(
            &store,
            &run,
            "builtin_read_upload",
            &Map::from_iter([
                ("id".into(), json!("file-1")),
                ("offset".into(), json!(2)),
                ("limit".into(), json!(200)),
            ]),
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(upload["content"], json!("二三四五六七八九十"));
        assert_eq!(upload["nextOffset"], Value::Null);

        let reference = execute(
            &store,
            &run,
            "builtin_context_ref",
            &Map::from_iter([("receipt".into(), json!("run-1:ref"))]),
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(reference["text"], json!("{\"ok\":\"😀\"}"));
        assert_eq!(reference["characters"], json!(11));

        let body = execute(
            &store,
            &run,
            "builtin_skill_read",
            &Map::from_iter([("skill".into(), json!("测试技能"))]),
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(body["content"], json!("技能正文"));
        assert_eq!(body["resources"], json!(1));

        let resource = execute(
            &store,
            &run,
            "builtin_skill_read",
            &Map::from_iter([
                ("skill".into(), json!("测试技能")),
                ("path".into(), json!("refs/a.md")),
            ]),
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert_eq!(resource["content"], json!("资源正文"));

        let escaped = execute(
            &store,
            &run,
            "builtin_skill_read",
            &Map::from_iter([
                ("skill".into(), json!("测试技能")),
                ("path".into(), json!("../outside.md")),
            ]),
        )
        .unwrap()
        .unwrap()
        .unwrap_err();
        assert!(escaped.contains("资源路径不合法"));
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn refuses_cross_run_context_and_unowned_uploads() {
        let directory = directory();
        let store = Store::open(&directory).unwrap();
        store
            .put(
                "receipts",
                object(json!({"id": "other:ref", "runId": "other", "result": "secret"})),
            )
            .unwrap();
        store
            .put(
                "files",
                object(
                    json!({"id": "file-1", "name": "a.txt", "content": "secret", "characters": 6}),
                ),
            )
            .unwrap();
        let run = json!({"id": "mine", "files": []});
        let cross_run = execute(
            &store,
            &run,
            "builtin_context_ref",
            &Map::from_iter([("receipt".into(), json!("other:ref"))]),
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert!(cross_run["error"].as_str().unwrap().contains("不属于本轮"));
        let upload = execute(
            &store,
            &run,
            "builtin_read_upload",
            &Map::from_iter([("id".into(), json!("file-1"))]),
        )
        .unwrap()
        .unwrap()
        .unwrap();
        assert!(upload["error"].as_str().unwrap().contains("不属于本轮"));
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }
}
