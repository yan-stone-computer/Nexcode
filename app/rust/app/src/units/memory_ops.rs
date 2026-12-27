use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use chrono::Local;
use core_store_rs::Store;
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub(crate) const EXTRACTION_PROMPT: &str = r#"你是记忆提炼器。从给定的若干轮对话中提炼值得跨会话长期保留的记忆。

只写：稳定的偏好与习惯、已确认的结论、决策及其理由、项目背景与约束、反复出现的做法、踩过的坑。
不写：一次性状态、临时变量、闲聊与寒暄、任务过程的中间步骤、助手自己的解释性内容、通用常识。

安全要求：不写任何凭据、密钥、口令、身份证、银行卡、手机号、邮箱。遇到这类内容整条丢弃，不要脱敏后保留。

layer 取值：
- L1 原子记忆：单条事实、偏好、约束、决策。
- L2 场景记忆：一类做法的归纳，仅当对话中确实多次出现同类信息时使用。
- L3 核心记忆：跨场景的稳定画像或团队规范，仅当用户明确表达长期要求时使用。

每条 content 不超过 60 字，必须自包含：脱离本轮对话也能读懂，不出现「上面提到的」「这个文件」这类指代。
confidence 为 0 到 1 的小数，表示你对这条长期有效的把握。
importance 为 0 到 10：项目硬约束、验收标准和架构决策应高于普通偏好。
pinned 为布尔值：只有用户明确要求长期记住、或属于不可违反的项目约束时才为 true。

只输出 JSON 数组，不要任何解释文字：
[{"topic":"简短主题","layer":"L1","content":"...","confidence":0.8,"importance":6,"pinned":false}]

没有值得保留的内容就输出 []。"#;

static CODE_BLOCK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)```.*?```").expect("memory code fence"));
static INLINE_CODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"`[^`]*`").expect("memory inline code"));
static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"https?://\S+").expect("memory url"));
static WHITESPACE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("memory whitespace"));
static LETTER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{Script=Han}a-zA-Z]").expect("memory letter"));
static NORMALIZE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\s\p{P}\p{S}]+").expect("memory normalize"));
#[expect(dead_code, reason = "memory graph indexing is owned by state_routes")]
static FILE_IN_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:[\w\u4e00-\u9fff.-]+/)+[\w\u4e00-\u9fff.-]+\.[a-z0-9]{1,6}\b|\b[\w-]+\.(?:md|txt|json|log|ts|tsx|js|mjs|py|html|csv|xlsx|pdf|png)\b",
    )
    .expect("memory file")
});
static SENSITIVE: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
            "私钥内容",
        ),
        (
            r"\b(?:sk|rk|pk|ghp|glpat)[-_][A-Za-z0-9_-]{16,}\b",
            "疑似 API 密钥",
        ),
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
        (
            r"\b[\w.+-]+@[\w-]+\.[\w.]{2,}\b",
            "疑似邮箱地址",
        ),
    ]
    .into_iter()
    .map(|(pattern, reason)| (Regex::new(pattern).expect("memory sensitive regex"), reason))
    .collect()
});

#[derive(Clone)]
pub(crate) struct Candidate {
    pub(crate) topic: String,
    pub(crate) layer: String,
    pub(crate) content: String,
    pub(crate) confidence: f64,
    pub(crate) importance: Option<f64>,
    pub(crate) pinned: bool,
}

pub(crate) fn clean(value: &str) -> String {
    let stripped = CODE_BLOCK.replace_all(value, " ");
    let stripped = INLINE_CODE.replace_all(&stripped, " ");
    let stripped = URL.replace_all(&stripped, " ");
    let stripped = WHITESPACE.replace_all(&stripped, " ").trim().to_string();
    let len = stripped.encode_utf16().count();
    if !(8..=200).contains(&len) || !LETTER.is_match(&stripped) {
        String::new()
    } else {
        stripped
    }
}

pub(crate) fn sensitive(value: &str) -> Option<&'static str> {
    SENSITIVE
        .iter()
        .find(|(pattern, _)| pattern.is_match(value))
        .map(|(_, reason)| *reason)
}

pub(crate) fn normalize(value: &str) -> String {
    NORMALIZE
        .replace_all(&value.to_lowercase(), "")
        .into_owned()
}

pub(crate) fn parse_candidates(raw: &str) -> Vec<Candidate> {
    let trimmed = raw.trim();
    let body = if let Some(rest) = trimmed.strip_prefix("```") {
        rest.strip_prefix("json")
            .unwrap_or(rest)
            .trim_start()
            .strip_suffix("```")
            .unwrap_or(rest)
    } else {
        trimmed
    };
    let Some(start) = body.find('[') else {
        return Vec::new();
    };
    let Some(end) = body.rfind(']') else {
        return Vec::new();
    };
    if end <= start {
        return Vec::new();
    }
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&body[start..=end]) else {
        return Vec::new();
    };
    items
        .into_iter()
        .filter_map(|value| {
            let object = value.as_object()?;
            let topic = object
                .get("topic")
                .map(|value| value.as_str().unwrap_or("").to_string())
                .unwrap_or_default();
            let topic = if topic.is_empty() {
                "未分类".into()
            } else {
                topic.chars().take(60).collect()
            };
            let layer = object
                .get("layer")
                .and_then(Value::as_str)
                .filter(|layer| matches!(*layer, "L1" | "L2" | "L3"))
                .unwrap_or("L1")
                .to_string();
            let confidence = object
                .get("confidence")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
                .unwrap_or(0.6)
                .clamp(0.0, 1.0);
            let importance = object
                .get("importance")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
                .map(|value| value.clamp(0.0, 10.0));
            Some(Candidate {
                topic,
                layer,
                content: object
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                confidence,
                importance,
                pinned: object.get("pinned").and_then(Value::as_bool) == Some(true),
            })
        })
        .collect()
}

pub(crate) fn importance(candidate: &Candidate) -> f64 {
    candidate.importance.unwrap_or_else(|| {
        if candidate.layer == "L3"
            || Regex::new(r"一定记住|必须|禁止|不得|验收|架构决策|核心规范")
                .is_ok_and(|pattern| pattern.is_match(&candidate.content))
        {
            9.0
        } else if candidate.layer == "L2"
            || Regex::new(r"决定|方案|约定|要求|依赖")
                .is_ok_and(|pattern| pattern.is_match(&candidate.content))
        {
            7.0
        } else {
            4.0
        }
    })
}

pub(crate) fn should_pin(candidate: &Candidate) -> bool {
    candidate.pinned
        || Regex::new(r"一定记住|务必记住|长期记住|硬约束|必须遵守|不得违反")
            .is_ok_and(|pattern| pattern.is_match(&candidate.content))
}

#[expect(dead_code, reason = "memory graph indexing is owned by state_routes")]
fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[expect(dead_code, reason = "memory graph indexing is owned by state_routes")]
fn node_id(workspace: &str, kind: &str, name: &str) -> String {
    format!(
        "node:{}",
        &digest(&format!("{workspace}\0{kind}\0{}", normalize(name)))[..24]
    )
}

#[expect(dead_code, reason = "memory graph indexing is owned by state_routes")]
fn edge_id(memory_id: &str, source: &str, relation: &str, target: &str) -> String {
    format!(
        "edge:{}",
        &digest(&format!("{memory_id}\0{source}\0{relation}\0{target}"))[..24]
    )
}

#[expect(dead_code, reason = "memory graph indexing is owned by state_routes")]
fn node(workspace: &str, kind: &str, name: &str, importance: f64, now: i64) -> Value {
    json!({
        "id": node_id(workspace, kind, name),
        "workspace": workspace,
        "type": kind,
        "name": name,
        "canonicalName": normalize(name),
        "importance": importance,
        "lastSeenAt": now
    })
}

#[expect(dead_code, reason = "memory graph indexing is owned by state_routes")]
fn edge(
    memory_id: &str,
    workspace: &str,
    source: &str,
    relation: &str,
    target: &str,
    confidence: f64,
    now: i64,
) -> Value {
    json!({
        "id": edge_id(memory_id, source, relation, target),
        "workspace": workspace,
        "sourceNode": source,
        "relation": relation,
        "targetNode": target,
        "confidence": confidence,
        "validFrom": now,
        "sourceMemoryId": memory_id
    })
}

#[expect(dead_code, reason = "memory graph indexing is owned by state_routes")]
pub(crate) fn graph_for_memory(record: &Value, now: i64) -> (Vec<Value>, Vec<Value>) {
    let Some(object) = record.as_object() else {
        return (Vec::new(), Vec::new());
    };
    let memory_id = object.get("id").and_then(Value::as_str).unwrap_or("");
    let workspace = object
        .get("workspace")
        .and_then(Value::as_str)
        .unwrap_or("");
    if memory_id.is_empty() || workspace.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let topic = object
        .get("topic")
        .and_then(Value::as_str)
        .unwrap_or("未分类");
    let content = object.get("content").and_then(Value::as_str).unwrap_or("");
    let kind = if Regex::new(r"约束|必须|禁止|不得|不能|仅可")
        .is_ok_and(|pattern| pattern.is_match(&format!("{topic} {content}")))
    {
        "constraint"
    } else if Regex::new(r"需求|验收|目标|要求")
        .is_ok_and(|pattern| pattern.is_match(&format!("{topic} {content}")))
    {
        "requirement"
    } else if Regex::new(r"错误|失败|异常|报错")
        .is_ok_and(|pattern| pattern.is_match(&format!("{topic} {content}")))
    {
        "error"
    } else if Regex::new(r"任务|待办|续跑")
        .is_ok_and(|pattern| pattern.is_match(&format!("{topic} {content}")))
    {
        "task"
    } else if FILE_IN_TEXT.is_match(content) {
        "artifact"
    } else {
        "decision"
    };
    let primary = node(
        workspace,
        kind,
        topic,
        object
            .get("importance")
            .and_then(Value::as_f64)
            .unwrap_or(4.0),
        now,
    );
    let primary_id = primary
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let workspace_node = node(workspace, "workspace", workspace, 10.0, now);
    let workspace_node_id = workspace_node
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut nodes = vec![primary, workspace_node];
    let mut edges = vec![edge(
        memory_id,
        workspace,
        &primary_id,
        "applies_to",
        &workspace_node_id,
        1.0,
        now,
    )];
    let run_id = object
        .get("sourceRunId")
        .or_else(|| object.get("runId"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    if let Some(run_id) = run_id {
        let run_node = node(workspace, "session", run_id, 5.0, now);
        let run_node_id = run_node
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        nodes.push(run_node);
        edges.push(edge(
            memory_id,
            workspace,
            &primary_id,
            "derived_from",
            &run_node_id,
            1.0,
            now,
        ));
    }
    let confidence = object
        .get("confidence")
        .and_then(Value::as_f64)
        .unwrap_or(0.6);
    let mut seen = std::collections::BTreeSet::new();
    for matched in FILE_IN_TEXT
        .find_iter(content)
        .map(|matched| matched.as_str())
    {
        if !seen.insert(matched.to_string()) {
            continue;
        }
        let file_node = node(workspace, "file", matched, 6.0, now);
        let file_node_id = file_node
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        nodes.push(file_node);
        edges.push(edge(
            memory_id,
            workspace,
            &primary_id,
            "references",
            &file_node_id,
            confidence,
            now,
        ));
    }
    (nodes, edges)
}

pub(crate) struct Eviction {
    pub(crate) id: String,
    pub(crate) reason: String,
    pub(crate) suppress: bool,
}

pub(crate) fn evictions(records: &[Value], max: usize, ttl_days: f64, now: i64) -> Vec<Eviction> {
    let day = 86_400_000_i64;
    let mut doomed = Vec::new();
    let alive = records
        .iter()
        .filter(|record| {
            let pinned = record.get("pinned").and_then(Value::as_bool) == Some(true);
            let status = record.get("status").and_then(Value::as_str);
            let created = record
                .get("createdAt")
                .and_then(Value::as_i64)
                .unwrap_or(now);
            if !pinned
                && !matches!(status, Some("deleted" | "superseded"))
                && (now - created) as f64 > ttl_days * day as f64
            {
                doomed.push(Eviction {
                    id: record
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    reason: format!("超过 {ttl_days} 天保留期"),
                    suppress: false,
                });
                false
            } else {
                true
            }
        })
        .collect::<Vec<_>>();
    if alive.len() > max {
        let mut ranked = alive
            .iter()
            .filter(|record| {
                let pinned = record.get("pinned").and_then(Value::as_bool) == Some(true);
                let status = record.get("status").and_then(Value::as_str);
                !pinned && !matches!(status, Some("suppressed" | "deleted" | "superseded"))
            })
            .collect::<Vec<_>>();
        ranked.sort_by_key(|record| {
            (
                record.get("useCount").and_then(Value::as_i64).unwrap_or(0),
                record.get("updatedAt").and_then(Value::as_i64).unwrap_or(0),
            )
        });
        for record in ranked.into_iter().take(alive.len() - max) {
            doomed.push(Eviction {
                id: record
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                reason: format!("超出总量上限 {max} 条，按使用频率与新旧程度软遗忘"),
                suppress: true,
            });
        }
    }
    doomed
}

pub(crate) struct Persisted {
    pub(crate) memory_path: String,
    pub(crate) facts_path: String,
    pub(crate) memory_written: bool,
    pub(crate) facts_written: bool,
}

pub(crate) fn persist_project_memory(store: &Store, workspace: &str) -> Persisted {
    let project = Path::new(workspace).join(".NexcoreWork");
    let memory_path = project.join("memory.md");
    let facts_path = project.join("facts.json");
    let active = store
        .memories()
        .unwrap_or_default()
        .into_iter()
        .filter(|record| {
            record
                .get("status")
                .and_then(Value::as_str)
                .is_none_or(|status| status == "active")
        })
        .filter(|record| {
            record
                .get("workspace")
                .and_then(Value::as_str)
                .is_some_and(|value| value == workspace)
        })
        .collect::<Vec<_>>();
    let mut lines = vec![
        "# 项目记忆 · NexcoreWork".to_string(),
        String::new(),
        format!(
            "> 由 NexcoreWork 自动维护（压缩时间 {}）。",
            Local::now().format("%Y-%m-%d %H:%M:%S")
        ),
        format!("> 工作区：{workspace}"),
        "> 这个文件只保留提炼后的结论；手改内容会在下次压缩时被覆盖。".to_string(),
        String::new(),
    ];
    for (layer, title) in [("L3", "核心规范"), ("L2", "项目经验"), ("L1", "事实与偏好")]
    {
        let rows = active
            .iter()
            .filter(|record| record.get("layer").and_then(Value::as_str) == Some(layer))
            .collect::<Vec<_>>();
        if rows.is_empty() {
            continue;
        }
        lines.push(format!("## {title}"));
        lines.push(String::new());
        for record in rows {
            lines.push(format!(
                "- **{}**：{}",
                record.get("topic").and_then(Value::as_str).unwrap_or(""),
                record.get("content").and_then(Value::as_str).unwrap_or("")
            ));
        }
        lines.push(String::new());
    }
    if active.is_empty() {
        lines.push("_（还没有提炼出值得长期保留的内容）_".into());
        lines.push(String::new());
    }
    let memory_written = fs::create_dir_all(&project)
        .and_then(|_| fs::write(&memory_path, lines.join("\n")))
        .is_ok();

    let memories = store
        .list("memory")
        .unwrap_or_default()
        .into_iter()
        .filter(|record| {
            record
                .get("workspace")
                .and_then(Value::as_str)
                .is_some_and(|value| value == workspace)
        })
        .collect::<Vec<_>>();
    let nodes = store.memory_nodes(workspace).unwrap_or_default();
    let edges = store.memory_edges(workspace).unwrap_or_default();
    let mut facts = Map::new();
    facts.insert("version".into(), json!(1));
    facts.insert(
        "updatedAt".into(),
        json!(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis() as i64)
                .unwrap_or(0)
        ),
    );
    facts.insert("workspace".into(), json!(workspace));
    facts.insert("memories".into(), Value::Array(memories));
    facts.insert("nodes".into(), Value::Array(nodes));
    facts.insert("edges".into(), Value::Array(edges));
    let temporary = project.join("facts.json.tmp");
    let facts_written = fs::create_dir_all(&project)
        .and_then(|_| fs::write(&temporary, Value::Object(facts).to_string()))
        .and_then(|_| fs::rename(&temporary, &facts_path))
        .is_ok();
    Persisted {
        memory_path: memory_path.to_string_lossy().into_owned(),
        facts_path: facts_path.to_string_lossy().into_owned(),
        memory_written,
        facts_written,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eviction_expires_old_rows_and_softens_excess() {
        let now = 10 * 86_400_000_i64;
        let rows = vec![
            json!({
                "id": "old",
                "createdAt": 0,
                "updatedAt": 0,
                "useCount": 0,
                "status": "active"
            }),
            json!({
                "id": "pinned",
                "createdAt": 0,
                "updatedAt": 0,
                "useCount": 99,
                "pinned": true,
                "status": "active"
            }),
            json!({
                "id": "recent",
                "createdAt": now,
                "updatedAt": now,
                "useCount": 1,
                "status": "active"
            }),
        ];
        let doomed = evictions(&rows, 1, 5.0, now);
        assert!(doomed.iter().any(|item| item.id == "old" && !item.suppress));
        assert!(
            doomed
                .iter()
                .any(|item| item.id == "recent" && item.suppress)
        );
        assert!(!doomed.iter().any(|item| item.id == "pinned"));
    }

    #[test]
    fn sensitive_memory_is_rejected_before_writing() {
        assert_eq!(sensitive("邮箱 test@example.com"), Some("疑似邮箱地址"));
        assert!(sensitive("API key: sk-secret-value-123456").is_some());
    }
}
