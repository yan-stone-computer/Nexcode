//! SQLite storage foundation for the Rust core.

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{Datelike, Local, TimeZone};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub type Result<T> = std::result::Result<T, String>;

#[derive(Default)]
struct EventBus {
    subscribers: RwLock<Vec<Sender<Value>>>,
}

impl EventBus {
    fn subscribe(&self) -> Receiver<Value> {
        let (sender, receiver) = mpsc::channel();
        if let Ok(mut subscribers) = self.subscribers.write() {
            subscribers.push(sender);
        }
        receiver
    }

    fn emit(&self, event: Value) {
        if let Ok(mut subscribers) = self.subscribers.write() {
            subscribers.retain(|sender| sender.send(event.clone()).is_ok());
        }
    }
}

pub struct Store {
    connection: Mutex<Connection>,
    events: EventBus,
    data_dir: PathBuf,
}

pub struct Transaction<'a> {
    connection: &'a Connection,
}

impl Transaction<'_> {
    pub fn get(&self, collection: &str, id: &str) -> Result<Option<Value>> {
        get_on(self.connection, collection, id)
    }

    pub fn require(&self, collection: &str, id: &str) -> Result<Value> {
        self.get(collection, id)?
            .ok_or_else(|| "请求的记录不存在".into())
    }

    pub fn list(&self, collection: &str) -> Result<Vec<Value>> {
        list_on(self.connection, collection)
    }

    pub fn put(&self, collection: &str, mut data: Map<String, Value>) -> Result<Value> {
        let value = put_on(self.connection, collection, &mut data)?;
        if collection == "memory" {
            index_memory_on(self.connection, &value)?;
        }
        Ok(value)
    }

    pub fn remove(&self, collection: &str, id: &str) -> Result<()> {
        self.connection
            .execute(
                "DELETE FROM records WHERE collection=? AND id=?",
                params![collection, id],
            )
            .map_err(|error| error.to_string())?;
        if collection == "memory" {
            self.connection
                .execute("DELETE FROM memory_fts WHERE id=?", params![id])
                .map_err(|error| error.to_string())?;
            self.connection
                .execute(
                    "DELETE FROM memory_edges WHERE source_memory_id=?",
                    params![id],
                )
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub fn delete_events(&self, run_id: &str) -> Result<()> {
        self.connection
            .execute("DELETE FROM events WHERE run_id=?", params![run_id])
            .map_err(|error| error.to_string())?;
        Ok(())
    }
}

impl Store {
    pub fn open(directory: impl AsRef<Path>) -> Result<Self> {
        let directory = directory.as_ref().to_path_buf();
        fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
        let connection =
            Connection::open(directory.join("nexcore.db")).map_err(|error| error.to_string())?;
        connection
            .execute_batch(SCHEMA)
            .map_err(|error| error.to_string())?;
        let store = Self {
            connection: Mutex::new(connection),
            events: EventBus::default(),
            data_dir: directory,
        };
        let seed: Value = serde_json::from_str(include_str!("../assets/seed.json"))
            .map_err(|error| error.to_string())?;
        store.initialize(&seed)?;
        Ok(store)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn subscribe(&self) -> Receiver<Value> {
        self.events.subscribe()
    }

    fn initialize(&self, seed: &Value) -> Result<()> {
        self.transaction(|connection| seed_on(connection, seed))
    }

    pub fn get(&self, collection: &str, id: &str) -> Result<Option<Value>> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        get_on(&connection, collection, id)
    }

    pub fn require(&self, collection: &str, id: &str) -> Result<Value> {
        self.get(collection, id)?
            .ok_or_else(|| "请求的记录不存在".into())
    }

    pub fn list(&self, collection: &str) -> Result<Vec<Value>> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        list_on(&connection, collection)
    }

    pub fn put(&self, collection: &str, mut data: Map<String, Value>) -> Result<Value> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let value = put_on(&connection, collection, &mut data)?;
        if collection == "memory" {
            index_memory_on(&connection, &value)?;
        }
        Ok(value)
    }

    pub fn remove(&self, collection: &str, id: &str) -> Result<()> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute(
                "DELETE FROM records WHERE collection=? AND id=?",
                params![collection, id],
            )
            .map_err(|error| error.to_string())?;
        if collection == "memory" {
            connection
                .execute("DELETE FROM memory_fts WHERE id=?", params![id])
                .map_err(|error| error.to_string())?;
            connection
                .execute(
                    "DELETE FROM memory_edges WHERE source_memory_id=?",
                    params![id],
                )
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub fn transaction<T>(&self, operation: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute_batch("BEGIN IMMEDIATE")
            .map_err(|error| error.to_string())?;
        match operation(&connection) {
            Ok(value) => {
                connection
                    .execute_batch("COMMIT")
                    .map_err(|error| error.to_string())?;
                Ok(value)
            }
            Err(error) => {
                let _ = connection.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }

    pub fn transact<T>(&self, operation: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        self.transaction(|connection| operation(&Transaction { connection }))
    }

    pub fn settings(&self) -> Result<Value> {
        let stored = object(self.require("settings", "app")?);
        let mut output = default_settings();
        for (key, value) in &stored {
            output.insert(key.clone(), value.clone());
        }
        let auto_only = |id: &str| -> bool {
            self.get("providers", id)
                .ok()
                .flatten()
                .is_some_and(|provider| {
                    provider.get("builtin").and_then(Value::as_bool) == Some(true)
                        && numeric(provider.get("inputPrice")) == Some(0.0)
                        && numeric(provider.get("outputPrice")) == Some(0.0)
                })
        };
        let fallback = stored
            .get("fallback")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|id| !auto_only(id))
                    .map(|id| Value::String(id.into()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        output.insert("fallback".into(), Value::Array(fallback));
        let mode = match stored.get("memoryMode").and_then(Value::as_str) {
            Some("off" | "read" | "write") => stored
                .get("memoryMode")
                .cloned()
                .unwrap_or_else(|| Value::String("write".into())),
            _ if stored.get("memory").and_then(Value::as_bool) == Some(false) => {
                Value::String("off".into())
            }
            _ => Value::String("write".into()),
        };
        output.insert("memory".into(), Value::Bool(mode.as_str() != Some("off")));
        output.insert("memoryMode".into(), mode);
        for (key, default, min, max) in [
            ("maxToolCalls", 8.0, 1.0, 32.0),
            ("memoryInterval", 5.0, 1.0, 100.0),
            ("memoryIdleMinutes", 5.0, 0.0, 1440.0),
            ("memoryMax", 200.0, 10.0, 5000.0),
            ("memoryTtlDays", 90.0, 1.0, 3650.0),
            ("chatFontSize", 13.0, 12.0, 20.0),
            ("codeFontSize", 12.0, 10.0, 18.0),
            ("toolTimeoutMs", 0.0, 0.0, 600_000.0),
        ] {
            let value = numeric(stored.get(key))
                .filter(|value| (min..=max).contains(value))
                .unwrap_or(default);
            output.insert(key.into(), number(value));
        }
        output.insert(
            "toolLoading".into(),
            Value::String(
                if stored.get("toolLoading").and_then(Value::as_str) == Some("lazy") {
                    "lazy"
                } else {
                    "all"
                }
                .into(),
            ),
        );
        for key in ["helperProviderId", "visionProvider", "imageProvider"] {
            let value = stored.get(key).and_then(Value::as_str).unwrap_or("");
            output.insert(
                key.into(),
                Value::String(
                    if !value.is_empty() && !auto_only(value) {
                        value
                    } else {
                        ""
                    }
                    .into(),
                ),
            );
        }
        output.insert(
            "approvalSound".into(),
            Value::Bool(stored.get("approvalSound").and_then(Value::as_bool) != Some(false)),
        );
        output.insert(
            "fullAccess".into(),
            Value::Bool(stored.get("fullAccess").and_then(Value::as_bool) == Some(true)),
        );
        output.insert(
            "contextPolicy".into(),
            normalize_policy(stored.get("contextPolicy")),
        );
        Ok(Value::Object(output))
    }

    pub fn event(&self, run_id: &str, kind: &str, data: Value) -> Result<Value> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let ts = now_ms();
        connection
            .execute(
                "INSERT INTO events(run_id,type,data,ts) VALUES(?,?,?,?)",
                params![run_id, kind, data.to_string(), ts],
            )
            .map_err(|error| error.to_string())?;
        let event = json!({
            "id": number(connection.last_insert_rowid() as f64),
            "runId": run_id,
            "type": kind,
            "data": data,
            "ts": number(ts as f64)
        });
        self.events.emit(event.clone());
        Ok(event)
    }

    pub fn trace(&self, run_id: &str, after: i64) -> Result<Vec<Value>> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let mut statement = connection
            .prepare("SELECT * FROM events WHERE run_id=? AND id>? ORDER BY id")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(params![run_id, after], |row| {
                let data: String = row.get("data")?;
                Ok(json!({
                    "id": number(row.get::<_, i64>("id")? as f64),
                    "runId": row.get::<_, String>("run_id")?,
                    "type": row.get::<_, String>("type")?,
                    "data": serde_json::from_str::<Value>(&data).unwrap_or(Value::Null),
                    "ts": number(row.get::<_, i64>("ts")? as f64)
                }))
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }

    pub fn delete_events(&self, run_id: &str) -> Result<()> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        connection
            .execute("DELETE FROM events WHERE run_id=?", params![run_id])
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn import_document(&self, title: &str, content: &str) -> Result<Value> {
        let hash = hex_sha256(content);
        if let Some(previous) = self
            .list("documents")?
            .into_iter()
            .find(|doc| doc.get("hash").and_then(Value::as_str) == Some(hash.as_str()))
        {
            let mut duplicate = object(previous);
            duplicate.insert("duplicate".into(), Value::Bool(true));
            return Ok(Value::Object(duplicate));
        }
        self.transaction(|connection| {
            let mut data = Map::new();
            data.insert("title".into(), Value::String(title.into()));
            data.insert("content".into(), Value::String(content.into()));
            data.insert("hash".into(), Value::String(hash.clone()));
            data.insert("size".into(), number(content.len() as f64));
            data.insert("status".into(), Value::String("indexed".into()));
            data.insert("version".into(), number(1.0));
            data.insert("editedBy".into(), Value::String("本机用户".into()));
            let document = put_on(connection, "documents", &mut data)?;
            let id = document.get("id").and_then(Value::as_str).unwrap_or("");
            let count = index_chunks(connection, id, title, content)?;
            let mut next = object(document);
            next.insert("chunks".into(), number(count as f64));
            put_on(connection, "documents", &mut next)
        })
    }

    pub fn update_document(
        &self,
        id: &str,
        title: &str,
        content: &str,
        base_version: i64,
        author: &str,
    ) -> Result<Value> {
        self.transaction(|connection| {
            let previous = get_on(connection, "documents", id)?
                .ok_or_else(|| "请求的记录不存在".to_string())?;
            let previous = object(previous);
            let current = numeric(previous.get("version")).unwrap_or(1.0).max(1.0) as i64;
            if base_version != current {
                return Err(format!(
                    "文档已在其他位置更新到版本 {current}；请刷新后再保存"
                ));
            }
            let mut version = Map::new();
            version.insert("docId".into(), Value::String(id.into()));
            version.insert("version".into(), number(current as f64));
            version.insert(
                "title".into(),
                previous.get("title").cloned().unwrap_or(Value::Null),
            );
            version.insert(
                "content".into(),
                previous.get("content").cloned().unwrap_or(Value::Null),
            );
            version.insert(
                "author".into(),
                previous
                    .get("editedBy")
                    .cloned()
                    .unwrap_or_else(|| Value::String("本机用户".into())),
            );
            put_on(connection, "document_versions", &mut version)?;
            connection
                .execute("DELETE FROM chunks WHERE doc_id=?", params![id])
                .map_err(|error| error.to_string())?;
            let count = index_chunks(connection, id, title, content)?;
            let mut next = previous;
            next.insert("title".into(), Value::String(title.into()));
            next.insert("content".into(), Value::String(content.into()));
            next.insert("hash".into(), Value::String(hex_sha256(content)));
            next.insert("size".into(), number(content.len() as f64));
            next.insert("status".into(), Value::String("indexed".into()));
            next.insert("chunks".into(), number(count as f64));
            next.insert("version".into(), number((current + 1) as f64));
            next.insert("editedBy".into(), Value::String(author.into()));
            put_on(connection, "documents", &mut next)
        })
    }

    pub fn document_versions(&self, id: &str) -> Result<Vec<Value>> {
        let mut versions = self
            .list("document_versions")?
            .into_iter()
            .filter(|version| version.get("docId").and_then(Value::as_str) == Some(id))
            .collect::<Vec<_>>();
        versions.sort_by(|left, right| {
            numeric(right.get("version"))
                .unwrap_or(0.0)
                .partial_cmp(&numeric(left.get("version")).unwrap_or(0.0))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        Ok(versions)
    }

    pub fn delete_document(&self, id: &str) -> Result<()> {
        self.transaction(|connection| {
            connection
                .execute("DELETE FROM chunks WHERE doc_id=?", params![id])
                .map_err(|error| error.to_string())?;
            connection
                .execute(
                    "DELETE FROM records WHERE collection='documents' AND id=?",
                    params![id],
                )
                .map_err(|error| error.to_string())?;
            Ok(())
        })
    }

    pub fn search(&self, query: &str, limit: usize, strict: bool) -> Result<Vec<Value>> {
        let tokens = terms(query);
        if tokens.is_empty() {
            return Ok(Vec::new());
        }
        let mut seen = std::collections::BTreeSet::new();
        let unique = tokens
            .into_iter()
            .take(30)
            .filter(|token| seen.insert(token.clone()))
            .collect::<Vec<_>>();
        let expression = unique
            .iter()
            .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" OR ");
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let mut statement = connection
            .prepare("SELECT id,doc_id,title,text,position,bm25(chunks) AS score FROM chunks WHERE chunks MATCH ? ORDER BY score LIMIT ?")
            .map_err(|error| error.to_string())?;
        let take = if strict {
            (limit * 4).max(limit)
        } else {
            limit
        };
        let mut citations = statement
            .query_map(params![expression, take as i64], |row| {
                Ok(json!({
                    "id": row.get::<_, String>("id")?,
                    "docId": row.get::<_, String>("doc_id")?,
                    "title": row.get::<_, String>("title")?,
                    "text": row.get::<_, String>("text")?,
                    "position": number(row.get::<_, f64>("position")?),
                    "score": number(row.get::<_, f64>("score")?)
                }))
            })
            .map_err(|error| error.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        let identifiers = unique
            .iter()
            .filter(|token| {
                token.len() >= 8
                    && token.chars().all(|character| {
                        character.is_ascii_lowercase()
                            || character.is_ascii_digit()
                            || character == '_'
                    })
            })
            .collect::<Vec<_>>();
        if !identifiers.is_empty() {
            let exact = citations
                .iter()
                .filter(|citation| {
                    let haystack = format!(
                        "{} {}",
                        citation.get("title").and_then(Value::as_str).unwrap_or(""),
                        citation.get("text").and_then(Value::as_str).unwrap_or("")
                    )
                    .to_lowercase();
                    identifiers
                        .iter()
                        .any(|token| haystack.contains(token.as_str()))
                })
                .cloned()
                .collect::<Vec<_>>();
            if !exact.is_empty() {
                return Ok(exact.into_iter().take(limit).collect());
            }
        }
        if !strict {
            return Ok(citations);
        }
        let meaningful = unique
            .iter()
            .filter(|token| !GENERIC_KNOWLEDGE_TERMS.contains(&token.as_str()))
            .collect::<Vec<_>>();
        if meaningful.is_empty() {
            return Ok(Vec::new());
        }
        citations.retain(|citation| {
            let haystack = format!(
                "{} {}",
                citation.get("title").and_then(Value::as_str).unwrap_or(""),
                citation.get("text").and_then(Value::as_str).unwrap_or("")
            )
            .to_lowercase();
            let matched = meaningful
                .iter()
                .filter(|token| haystack.contains(token.as_str()))
                .count();
            if meaningful.len() <= 2 {
                matched == meaningful.len()
            } else {
                matched >= 2
            }
        });
        citations.truncate(limit);
        Ok(citations)
    }

    pub fn memories(&self) -> Result<Vec<Value>> {
        Ok(self
            .list("memory")?
            .into_iter()
            .filter(|record| {
                !matches!(
                    record.get("status").and_then(Value::as_str),
                    Some("superseded" | "deleted")
                )
            })
            .collect())
    }

    pub fn memory_nodes(&self, workspace: &str) -> Result<Vec<Value>> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let mut statement = connection
            .prepare("SELECT * FROM memory_nodes WHERE workspace=? ORDER BY importance DESC,last_seen_at DESC")
            .map_err(|error| error.to_string())?;
        statement
            .query_map(params![workspace], |row| {
                Ok(json!({
                    "id": row.get::<_, String>("id")?,
                    "workspace": row.get::<_, String>("workspace")?,
                    "type": row.get::<_, String>("type")?,
                    "name": row.get::<_, String>("name")?,
                    "canonicalName": row.get::<_, String>("canonical_name")?,
                    "importance": number(row.get::<_, f64>("importance")?),
                    "lastSeenAt": number(row.get::<_, i64>("last_seen_at")? as f64)
                }))
            })
            .map_err(|error| error.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }

    pub fn memory_edges(&self, workspace: &str) -> Result<Vec<Value>> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let mut statement = connection
            .prepare("SELECT * FROM memory_edges WHERE workspace=? ORDER BY valid_from DESC")
            .map_err(|error| error.to_string())?;
        statement
            .query_map(params![workspace], |row| {
                let valid_to: Option<i64> = row.get("valid_to")?;
                let mut value = Map::new();
                value.insert("id".into(), Value::String(row.get("id")?));
                value.insert("workspace".into(), Value::String(row.get("workspace")?));
                value.insert("sourceNode".into(), Value::String(row.get("source_node")?));
                value.insert("relation".into(), Value::String(row.get("relation")?));
                value.insert("targetNode".into(), Value::String(row.get("target_node")?));
                value.insert(
                    "confidence".into(),
                    number(row.get::<_, f64>("confidence")?),
                );
                value.insert(
                    "validFrom".into(),
                    number(row.get::<_, i64>("valid_from")? as f64),
                );
                if let Some(valid_to) = valid_to {
                    value.insert("validTo".into(), number(valid_to as f64));
                }
                value.insert(
                    "sourceMemoryId".into(),
                    Value::String(row.get("source_memory_id")?),
                );
                Ok(Value::Object(value))
            })
            .map_err(|error| error.to_string())?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }

    pub fn replace_memory_graph(
        &self,
        memory_id: &str,
        nodes: &[Value],
        edges: &[Value],
    ) -> Result<()> {
        self.transaction(|connection| {
            connection
                .execute(
                    "DELETE FROM memory_edges WHERE source_memory_id=?",
                    params![memory_id],
                )
                .map_err(|error| error.to_string())?;
            for node in nodes {
                connection
                    .execute(
                        "INSERT INTO memory_nodes(id,workspace,type,name,canonical_name,importance,last_seen_at)
                         VALUES(?,?,?,?,?,?,?)
                         ON CONFLICT(id) DO UPDATE SET
                           name=excluded.name,
                           canonical_name=excluded.canonical_name,
                           importance=MAX(memory_nodes.importance,excluded.importance),
                           last_seen_at=MAX(memory_nodes.last_seen_at,excluded.last_seen_at)",
                        params![
                            node.get("id").and_then(Value::as_str).unwrap_or(""),
                            node.get("workspace").and_then(Value::as_str).unwrap_or(""),
                            node.get("type").and_then(Value::as_str).unwrap_or(""),
                            node.get("name").and_then(Value::as_str).unwrap_or(""),
                            node.get("canonicalName").and_then(Value::as_str).unwrap_or(""),
                            node.get("importance").and_then(Value::as_f64).unwrap_or(4.0),
                            node.get("lastSeenAt").and_then(Value::as_f64).unwrap_or(0.0),
                        ],
                    )
                    .map_err(|error| error.to_string())?;
            }
            for edge in edges {
                connection
                    .execute(
                        "INSERT INTO memory_edges(id,workspace,source_node,relation,target_node,confidence,valid_from,valid_to,source_memory_id)
                         VALUES(?,?,?,?,?,?,?,?,?)
                         ON CONFLICT(id) DO UPDATE SET
                           confidence=excluded.confidence,
                           valid_from=excluded.valid_from,
                           valid_to=excluded.valid_to",
                        params![
                            edge.get("id").and_then(Value::as_str).unwrap_or(""),
                            edge.get("workspace").and_then(Value::as_str).unwrap_or(""),
                            edge.get("sourceNode").and_then(Value::as_str).unwrap_or(""),
                            edge.get("relation").and_then(Value::as_str).unwrap_or(""),
                            edge.get("targetNode").and_then(Value::as_str).unwrap_or(""),
                            edge.get("confidence").and_then(Value::as_f64).unwrap_or(1.0),
                            edge.get("validFrom").and_then(Value::as_f64).unwrap_or(0.0),
                            edge.get("validTo").and_then(Value::as_f64),
                            edge.get("sourceMemoryId").and_then(Value::as_str).unwrap_or(""),
                        ],
                    )
                    .map_err(|error| error.to_string())?;
            }
            Ok(())
        })
    }

    pub fn recall_logs(&self, limit: usize, workspace: Option<&str>) -> Result<Vec<Value>> {
        let connection = self.connection.lock().map_err(|error| error.to_string())?;
        let sql = if workspace.is_some() {
            "SELECT * FROM recall_log WHERE workspace=? ORDER BY created_at DESC LIMIT ?"
        } else {
            "SELECT * FROM recall_log ORDER BY created_at DESC LIMIT ?"
        };
        let mut statement = connection
            .prepare(sql)
            .map_err(|error| error.to_string())?;
        let map = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
            let selected = row.get::<_, String>("selected")?;
            let omitted = row.get::<_, String>("omitted")?;
            Ok(json!({
                "id": row.get::<_, String>("id")?,
                "runId": row.get::<_, String>("run_id")?,
                "sessionId": row.get::<_, String>("session_id")?,
                "workspace": row.get::<_, String>("workspace")?,
                "query": row.get::<_, String>("query")?,
                "candidateCount": row.get::<_, f64>("candidate_count")?,
                "selected": serde_json::from_str::<Value>(&selected).unwrap_or_else(|_| json!([])),
                "omitted": serde_json::from_str::<Value>(&omitted).unwrap_or_else(|_| json!([])),
                "createdAt": row.get::<_, f64>("created_at")?
            }))
        };
        let rows = if let Some(workspace) = workspace {
            statement
                .query_map(params![workspace, limit as i64], map)
                .map_err(|error| error.to_string())?
                .collect::<std::result::Result<Vec<_>, _>>()
        } else {
            statement
                .query_map(params![limit as i64], map)
                .map_err(|error| error.to_string())?
                .collect::<std::result::Result<Vec<_>, _>>()
        };
        rows.map_err(|error| error.to_string())
    }

    pub fn today_cost(&self) -> Result<f64> {
        let now = Local::now();
        let midnight = Local
            .with_ymd_and_hms(now.year(), now.month(), now.day(), 0, 0, 0)
            .single()
            .map(|value| value.timestamp_millis())
            .unwrap_or(0);
        Ok(self
            .list("usage")?
            .into_iter()
            .filter(|row| numeric(row.get("createdAt")).unwrap_or(0.0) >= midnight as f64)
            .map(|row| numeric(row.get("cost")).unwrap_or(0.0))
            .sum())
    }
}

fn get_on(connection: &Connection, collection: &str, id: &str) -> Result<Option<Value>> {
    let data = connection
        .query_row(
            "SELECT data FROM records WHERE collection=? AND id=?",
            params![collection, id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    data.map(|data| serde_json::from_str(&data).map_err(|error| error.to_string()))
        .transpose()
}

fn list_on(connection: &Connection, collection: &str) -> Result<Vec<Value>> {
    let mut statement = connection
        .prepare("SELECT data FROM records WHERE collection=? ORDER BY json_extract(data,'$.updatedAt') DESC")
        .map_err(|error| error.to_string())?;
    statement
        .query_map(params![collection], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
        .map(|row| {
            let data = row.map_err(|error| error.to_string())?;
            serde_json::from_str(&data).map_err(|error| error.to_string())
        })
        .collect()
}

fn put_on(
    connection: &Connection,
    collection: &str,
    data: &mut Map<String, Value>,
) -> Result<Value> {
    let id = data
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let old = get_on(connection, collection, &id)?;
    let mut value = Map::new();
    value.insert("createdAt".into(), number(now_ms() as f64));
    if let Some(Value::Object(old)) = old {
        for (key, item) in old {
            value.insert(key, item);
        }
    }
    for (key, item) in data.iter() {
        value.insert(key.clone(), item.clone());
    }
    value.insert("id".into(), Value::String(id.clone()));
    value.insert("updatedAt".into(), number(now_ms() as f64));
    let serialized = Value::Object(value.clone()).to_string();
    connection
        .execute(
            "INSERT INTO records VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET data=excluded.data",
            params![collection, id, serialized],
        )
        .map_err(|error| error.to_string())?;
    Ok(Value::Object(value))
}

fn index_memory_on(connection: &Connection, record: &Value) -> Result<()> {
    let id = record.get("id").and_then(Value::as_str).unwrap_or("");
    connection
        .execute("DELETE FROM memory_fts WHERE id=?", params![id])
        .map_err(|error| error.to_string())?;
    if record.get("status").and_then(Value::as_str) == Some("deleted") {
        return Ok(());
    }
    let topic = record.get("topic").and_then(Value::as_str).unwrap_or("");
    let content = record.get("content").and_then(Value::as_str).unwrap_or("");
    connection
        .execute(
            "INSERT INTO memory_fts(id,workspace,layer,status,topic,content,terms) VALUES(?,?,?,?,?,?,?)",
            params![
                id,
                record.get("workspace").and_then(Value::as_str).unwrap_or(""),
                record.get("layer").and_then(Value::as_str).unwrap_or("L1"),
                record.get("status").and_then(Value::as_str).unwrap_or("active"),
                topic,
                content,
                terms(&format!("{topic} {content}")).join(" ")
            ],
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn index_chunks(connection: &Connection, id: &str, title: &str, content: &str) -> Result<usize> {
    let units = content.encode_utf16().collect::<Vec<_>>();
    let mut offset = 0;
    let mut count = 0;
    while offset < units.len() {
        let end = (offset + 900).min(units.len());
        let chunk = String::from_utf16_lossy(&units[offset..end]);
        connection
            .execute(
                "INSERT INTO chunks(id,doc_id,title,text,terms,position) VALUES(?,?,?,?,?,?)",
                params![
                    format!("{id}:{count}"),
                    id,
                    title,
                    chunk,
                    terms(&format!("{title} {chunk}")).join(" "),
                    offset as i64
                ],
            )
            .map_err(|error| error.to_string())?;
        count += 1;
        offset += 720;
    }
    Ok(count)
}

pub fn terms(value: &str) -> Vec<String> {
    static TERM: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"[a-z0-9_]+|[\p{Script=Han}]+").expect("terms"));
    static HAN: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"\p{Script=Han}").expect("han"));
    let lowered = value.to_lowercase();
    let mut output = Vec::new();
    for part in TERM.find_iter(&lowered).map(|found| found.as_str()) {
        let units = part.encode_utf16().collect::<Vec<_>>();
        if HAN.is_match(part) && units.len() > 1 {
            for index in 0..units.len() - 1 {
                output.push(String::from_utf16_lossy(&units[index..index + 2]));
            }
        } else {
            output.push(part.into());
        }
    }
    output
}

const ORIGINAL_ASSISTANT_TOOLS: [&str; 7] = [
    "builtin_kb_search",
    "builtin_read_file",
    "builtin_write_file",
    "builtin_memory_search",
    "builtin_context_compact",
    "builtin_image_generate",
    "builtin_context_ref",
];
const OLD_ASSISTANT_INSTRUCTIONS: &str =
    "先理解目标，给出可验证的结论。仅在确有需要时使用工具，不虚构执行结果。";
const LEGACY_REVIEW_METHOD: &str = "逐条读改动的代码，用行号说话：每一处给出【严重度 高/中/低】【问题】【为什么是问题】【怎么改】。只看真实代码与真实报错，不臆测没读过的文件；没有问题的部分明确说「检查了，未见问题」。不要顺手改代码——你负责说清，改由别人做。";

fn has_meta(connection: &Connection, id: &str) -> Result<bool> {
    Ok(get_on(connection, "meta", id)?.is_some())
}

fn put_meta(connection: &Connection, id: &str) -> Result<()> {
    let mut data = Map::new();
    data.insert("id".into(), Value::String(id.into()));
    put_on(connection, "meta", &mut data)?;
    Ok(())
}

fn seed_agent(connection: &Connection, seed: &Value, id: &str) -> Result<()> {
    if get_on(connection, "agents", id)?.is_some() {
        return Ok(());
    }
    let Some(agent) = seed
        .get("agents")
        .and_then(Value::as_array)
        .and_then(|agents| {
            agents
                .iter()
                .find(|agent| agent.get("id").and_then(Value::as_str) == Some(id))
        })
        .and_then(Value::as_object)
        .cloned()
    else {
        return Ok(());
    };
    put_on(connection, "agents", &mut agent.clone())?;
    Ok(())
}

fn add_agent_tools(connection: &Connection, id: &str, add: &[&str]) -> Result<()> {
    let Some(agent) = get_on(connection, "agents", id)? else {
        return Ok(());
    };
    let mut agent = object(agent);
    let mut tools = agent
        .get("tools")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|value| value.as_str().map(str::to_string))
        .collect::<Vec<_>>();
    for tool in add {
        if !tools.iter().any(|value| value == tool) {
            tools.push((*tool).into());
        }
    }
    agent.insert(
        "tools".into(),
        Value::Array(tools.into_iter().map(Value::String).collect()),
    );
    put_on(connection, "agents", &mut agent)?;
    Ok(())
}

fn set_settings(connection: &Connection, changes: &[(&str, Value)]) -> Result<()> {
    let Some(settings) = get_on(connection, "settings", "app")? else {
        return Ok(());
    };
    let mut settings = object(settings);
    for (key, value) in changes {
        settings.insert((*key).into(), value.clone());
    }
    put_on(connection, "settings", &mut settings)?;
    Ok(())
}

fn seed_on(connection: &Connection, seed: &Value) -> Result<()> {
    let has_settings = get_on(connection, "settings", "app")?.is_some();
    if !has_meta(connection, "initialized")? && !has_settings {
        if let Some(mut settings) = seed.get("settings").and_then(Value::as_object).cloned() {
            settings.insert("id".into(), Value::String("app".into()));
            put_on(connection, "settings", &mut settings)?;
        }
        if let Some(agents) = seed.get("agents").and_then(Value::as_array) {
            for agent in agents {
                if let Some(id) = agent.get("id").and_then(Value::as_str) {
                    seed_agent(connection, seed, id)?;
                }
            }
        }
        if let Some(ids) = seed.get("metaIds").and_then(Value::as_array) {
            for id in ids.iter().filter_map(Value::as_str) {
                put_meta(connection, id)?;
            }
        }
        return Ok(());
    }

    if !has_meta(connection, "memory-fts-v1")? {
        for memory in list_on(connection, "memory")? {
            index_memory_on(connection, &memory)?;
        }
        put_meta(connection, "memory-fts-v1")?;
    }
    if !has_settings
        && let Some(mut settings) = seed.get("settings").and_then(Value::as_object).cloned()
    {
        settings.insert("id".into(), Value::String("app".into()));
        put_on(connection, "settings", &mut settings)?;
    }
    if !has_meta(connection, "output-budget-v1")? {
        if get_on(connection, "settings", "app")?.is_some_and(|settings| {
            numeric(settings.get("contextWindow")) == Some(16_000.0)
                && numeric(settings.get("outputTokens")) == Some(2_048.0)
        }) {
            set_settings(
                connection,
                &[
                    ("contextWindow", number(65_536.0)),
                    ("outputTokens", number(8_192.0)),
                ],
            )?;
        }
        put_meta(connection, "output-budget-v1")?;
    }
    if !has_meta(connection, "tool-loading-v1")? {
        if get_on(connection, "settings", "app")?.and_then(|settings| {
            settings
                .get("toolLoading")
                .and_then(Value::as_str)
                .map(str::to_string)
        }) == Some("all".into())
        {
            set_settings(connection, &[("toolLoading", Value::String("lazy".into()))])?;
        }
        put_meta(connection, "tool-loading-v1")?;
    }
    if !has_meta(connection, "shell-default-v1")? {
        if get_on(connection, "settings", "app")?
            .and_then(|settings| settings.get("shell").and_then(Value::as_bool))
            == Some(false)
        {
            set_settings(connection, &[("shell", Value::Bool(true))])?;
        }
        put_meta(connection, "shell-default-v1")?;
    }
    for marker in ["context-window-v2", "context-window-v3"] {
        if !has_meta(connection, marker)? {
            if get_on(connection, "settings", "app")?
                .and_then(|settings| numeric(settings.get("contextWindow")))
                == Some(32_768.0)
            {
                set_settings(connection, &[("contextWindow", number(65_536.0))])?;
            }
            put_meta(connection, marker)?;
        }
    }
    if !has_meta(connection, "step-budget-v1")? {
        if get_on(connection, "settings", "app")?
            .and_then(|settings| numeric(settings.get("maxSteps")))
            == Some(40.0)
        {
            set_settings(connection, &[("maxSteps", number(80.0))])?;
        }
        put_meta(connection, "step-budget-v1")?;
    }
    if !has_meta(connection, "agent-presets-v1")? {
        for id in [
            "builtin-agent-reviewer",
            "builtin-agent-researcher",
            "builtin-agent-frontend",
            "builtin-agent-writer",
            "builtin-agent-tester",
            "builtin-agent-runner",
        ] {
            seed_agent(connection, seed, id)?;
        }
        put_meta(connection, "agent-presets-v1")?;
    }
    if !has_meta(connection, "presentation-agent-v1")? {
        seed_agent(connection, seed, "builtin-agent-presentation")?;
        put_meta(connection, "presentation-agent-v1")?;
    }
    if !has_meta(connection, "open-code-review-agent-v1")? {
        seed_agent(connection, seed, "builtin-agent-open-code-review")?;
        put_meta(connection, "open-code-review-agent-v1")?;
    }
    if !has_meta(connection, "initialized")? {
        for id in ["assistant", "researcher", "reviewer"] {
            seed_agent(connection, seed, id)?;
        }
        put_meta(connection, "initialized")?;
    }
    let assistant_tools = seed
        .get("agents")
        .and_then(Value::as_array)
        .and_then(|agents| {
            agents
                .iter()
                .find(|agent| agent.get("id").and_then(Value::as_str) == Some("assistant"))
        })
        .and_then(|agent| agent.get("tools"))
        .and_then(Value::as_array)
        .map(|tools| tools.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_default();
    if !has_meta(connection, "assistant-tools-v1")? {
        if let Some(agent) = get_on(connection, "agents", "assistant")? {
            let tools = agent
                .get("tools")
                .and_then(Value::as_array)
                .map(|values| values.iter().filter_map(Value::as_str).collect::<Vec<_>>())
                .unwrap_or_default();
            if tools == ORIGINAL_ASSISTANT_TOOLS {
                let mut agent = object(agent);
                agent.insert(
                    "tools".into(),
                    Value::Array(
                        assistant_tools
                            .iter()
                            .map(|value| Value::String((*value).into()))
                            .collect(),
                    ),
                );
                put_on(connection, "agents", &mut agent)?;
            }
        }
        put_meta(connection, "assistant-tools-v1")?;
    }
    if !has_meta(connection, "assistant-tools-v2")? {
        add_agent_tools(connection, "assistant", &assistant_tools)?;
        put_meta(connection, "assistant-tools-v2")?;
    }
    if !has_meta(connection, "xerj-tools-v1")? {
        for id in [
            "assistant",
            "builtin-agent-reviewer",
            "builtin-agent-frontend",
            "builtin-agent-tester",
            "builtin-agent-runner",
        ] {
            add_agent_tools(connection, id, &["builtin_xerj_search"])?;
        }
        put_meta(connection, "xerj-tools-v1")?;
    }
    for (marker, tools) in [
        ("assistant-tools-v3", &["builtin_skill_read"][..]),
        ("assistant-tools-v4", &["builtin_code_check"][..]),
        ("assistant-tools-v5", &["builtin_run_command"][..]),
        ("assistant-tools-v6", &["builtin_delegate"][..]),
        (
            "assistant-tools-v7",
            &["builtin_web_search", "builtin_web_fetch"][..],
        ),
        ("assistant-tools-v8", &["builtin_view_image"][..]),
        ("assistant-tools-v9", &["builtin_review_rules"][..]),
        ("assistant-tools-v10", &["builtin_api_docs"][..]),
        ("assistant-tools-v11", &["builtin_read_upload"][..]),
        (
            "assistant-tools-v12",
            &["builtin_render_preview", "builtin_inspect_image"][..],
        ),
        ("assistant-tools-v13", &["builtin_git_diff"][..]),
    ] {
        if !has_meta(connection, marker)? {
            add_agent_tools(connection, "assistant", tools)?;
            put_meta(connection, marker)?;
        }
    }
    if !has_meta(connection, "lead-agent-v1")? {
        if let Some(agent) = get_on(connection, "agents", "assistant")?
            && agent.get("instructions").and_then(Value::as_str) == Some(OLD_ASSISTANT_INSTRUCTIONS)
        {
            let mut agent = object(agent);
            if let Some(instructions) = seed
                .get("agents")
                .and_then(Value::as_array)
                .and_then(|agents| {
                    agents
                        .iter()
                        .find(|item| item.get("id").and_then(Value::as_str) == Some("assistant"))
                })
                .and_then(|seed_assistant| seed_assistant.get("instructions"))
            {
                agent.insert("instructions".into(), instructions.clone());
            }
            put_on(connection, "agents", &mut agent)?;
        }
        put_meta(connection, "lead-agent-v1")?;
    }
    if !has_meta(connection, "reviewer-method-v1")? {
        if let Some(agent) = get_on(connection, "agents", "builtin-agent-reviewer")? {
            let mut agent = object(agent);
            let mut tools = agent
                .get("tools")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|value| value.as_str().map(str::to_string))
                .collect::<Vec<_>>();
            if !tools.iter().any(|tool| tool == "builtin_review_rules") {
                tools.push("builtin_review_rules".into());
            }
            agent.insert(
                "tools".into(),
                Value::Array(tools.into_iter().map(Value::String).collect()),
            );
            if agent.get("instructions").and_then(Value::as_str) == Some(LEGACY_REVIEW_METHOD)
                && let Some(instructions) = seed
                    .get("agents")
                    .and_then(Value::as_array)
                    .and_then(|agents| {
                        agents.iter().find(|item| {
                            item.get("id").and_then(Value::as_str) == Some("builtin-agent-reviewer")
                        })
                    })
                    .and_then(|seed_reviewer| seed_reviewer.get("instructions"))
            {
                agent.insert("instructions".into(), instructions.clone());
            }
            put_on(connection, "agents", &mut agent)?;
        }
        put_meta(connection, "reviewer-method-v1")?;
    }
    Ok(())
}

fn object(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn numeric(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value >= i64::MIN as f64 && value <= i64::MAX as f64 {
        Value::Number((value as i64).into())
    } else {
        Value::Number(serde_json::Number::from_f64(value).unwrap_or_else(|| 0.into()))
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn hex_sha256(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn default_settings() -> Map<String, Value> {
    json!({
        "shell": true,
        "network": false,
        "maxConcurrency": 3,
        "helperProviderId": "",
        "theme": "light",
        "chatFontSize": 13,
        "codeFontSize": 12,
        "maxSteps": 80,
        "maxToolCalls": 8,
        "contextWindow": 65536,
        "outputTokens": 8192,
        "budget": 1,
        "dailyBudget": 20,
        "fallback": [],
        "memory": true,
        "memoryMode": "write",
        "memoryInterval": 5,
        "memoryIdleMinutes": 5,
        "memoryMax": 200,
        "memoryTtlDays": 90,
        "toolLoading": "lazy",
        "toolTimeoutMs": 0,
        "approvalSound": true,
        "fullAccess": false,
        "visionProvider": "",
        "imageProvider": "",
        "visionDeep": false,
        "contextPolicy": {
            "quotas": {"prefix": 0.15, "injection": 0.25, "session": 0.3, "input": 0.3},
            "compactionThreshold": 0.72,
            "aggressiveThreshold": 0.95,
            "preserveTailTurns": 2,
            "probeFloor": 0.8,
            "maxCompactionRounds": 3,
            "cacheMode": "exclude-tool-results",
            "goals": {
                "pruneToolResults": true,
                "compaction": true,
                "structuredNotes": true,
                "subagentIsolation": false,
                "onDemandRetrieval": true
            }
        }
    })
    .as_object()
    .cloned()
    .unwrap_or_default()
}

fn normalize_policy(value: Option<&Value>) -> Value {
    let defaults = default_settings()
        .get("contextPolicy")
        .cloned()
        .unwrap_or(Value::Null);
    let input = value.and_then(Value::as_object);
    let default_quota = defaults
        .get("quotas")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let raw_quota = input
        .and_then(|value| value.get("quotas"))
        .and_then(Value::as_object);
    let mut quotas = Map::new();
    for name in ["prefix", "injection", "session", "input"] {
        let fallback = numeric(default_quota.get(name)).unwrap_or(0.0);
        let value = raw_quota
            .and_then(|value| numeric(value.get(name)))
            .filter(|value| (0.05..=0.6).contains(value))
            .unwrap_or(fallback);
        quotas.insert(name.into(), number(value));
    }
    let total = quotas.values().filter_map(Value::as_f64).sum::<f64>();
    for value in quotas.values_mut() {
        let normalized = ((value.as_f64().unwrap_or(0.0) / total) * 10_000.0).round() / 10_000.0;
        *value =
            Value::Number(serde_json::Number::from_f64(normalized).unwrap_or_else(|| 0.into()));
    }
    let default_goals = defaults
        .get("goals")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let raw_goals = input
        .and_then(|value| value.get("goals"))
        .and_then(Value::as_object);
    let mut goals = Map::new();
    for key in [
        "pruneToolResults",
        "compaction",
        "structuredNotes",
        "subagentIsolation",
        "onDemandRetrieval",
    ] {
        goals.insert(
            key.into(),
            Value::Bool(
                raw_goals
                    .and_then(|value| value.get(key))
                    .and_then(Value::as_bool)
                    .unwrap_or(
                        default_goals
                            .get(key)
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    ),
            ),
        );
    }
    let ratio = |key: &str, fallback: f64, min: f64, max: f64| {
        input
            .and_then(|value| numeric(value.get(key)))
            .filter(|value| (*value >= min) && (*value <= max))
            .unwrap_or(fallback)
    };
    let count = |key: &str, fallback: f64, min: f64, max: f64| {
        input
            .and_then(|value| numeric(value.get(key)))
            .filter(|value| value.fract() == 0.0 && (*value >= min) && (*value <= max))
            .unwrap_or(fallback)
    };
    let mode = input
        .and_then(|value| value.get("cacheMode"))
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "system-only" | "exclude-tool-results" | "none"))
        .unwrap_or("exclude-tool-results");
    json!({
        "quotas": quotas,
        "compactionThreshold": number(ratio("compactionThreshold", 0.72, 0.4, 0.99)),
        "aggressiveThreshold": number(ratio("aggressiveThreshold", 0.95, 0.5, 1.0)),
        "preserveTailTurns": number(count("preserveTailTurns", 2.0, 0.0, 6.0)),
        "probeFloor": number(ratio("probeFloor", 0.8, 0.5, 1.0)),
        "maxCompactionRounds": number(count("maxCompactionRounds", 3.0, 0.0, 10.0)),
        "cacheMode": mode,
        "goals": goals
    })
}

const GENERIC_KNOWLEDGE_TERMS: [&str; 28] = [
    "你是", "是什", "什么", "么模", "怎么", "么办", "如何", "为何", "是否", "这个", "那个", "一下",
    "可以", "能否", "请问", "帮我", "帮忙", "告诉", "知道", "了解", "介绍", "说说", "看看", "有没",
    "没有", "哪些", "哪一", "一样",
];

const SCHEMA: &str = r#"
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS records (
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)),
  PRIMARY KEY(collection,id)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS event_run ON events(run_id,id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(
  id UNINDEXED, doc_id UNINDEXED, title, text, terms, position UNINDEXED
);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  id UNINDEXED, workspace UNINDEXED, layer UNINDEXED, status UNINDEXED,
  topic, content, terms
);
CREATE TABLE IF NOT EXISTS memory_nodes (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, type TEXT NOT NULL, name TEXT NOT NULL,
  canonical_name TEXT NOT NULL, importance REAL NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_node_workspace ON memory_nodes(workspace,type);
CREATE TABLE IF NOT EXISTS memory_edges (
  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, source_node TEXT NOT NULL,
  relation TEXT NOT NULL, target_node TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 1,
  valid_from INTEGER NOT NULL, valid_to INTEGER, source_memory_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_edge_source ON memory_edges(workspace,source_node);
CREATE INDEX IF NOT EXISTS memory_edge_target ON memory_edges(workspace,target_node);
CREATE INDEX IF NOT EXISTS memory_edge_memory ON memory_edges(source_memory_id);
CREATE TABLE IF NOT EXISTS recall_log (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, session_id TEXT NOT NULL,
  workspace TEXT NOT NULL, query TEXT NOT NULL, candidate_count INTEGER NOT NULL,
  selected TEXT NOT NULL, omitted TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS recall_log_run ON recall_log(run_id,created_at);
CREATE INDEX IF NOT EXISTS recall_log_workspace ON recall_log(workspace,created_at);
PRAGMA user_version=1;
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_schema_and_crud_per_record() {
        let directory = std::env::temp_dir().join(format!("nexcore-store-test-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let mut first = Map::new();
        first.insert("id".into(), Value::String("a".into()));
        first.insert("name".into(), Value::String("first".into()));
        let first = store.put("items", first).unwrap();
        assert_eq!(first.get("name"), Some(&Value::String("first".into())));
        assert_eq!(store.get("items", "a").unwrap().unwrap(), first);
        store.remove("items", "a").unwrap();
        assert!(store.get("items", "a").unwrap().is_none());
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn imports_and_searches_chinese_document() {
        let directory = std::env::temp_dir().join(format!("nexcore-store-test-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let document = store
            .import_document("预算", "上下文预算与工具结果清理")
            .unwrap();
        assert!(numeric(document.get("chunks")).unwrap_or(0.0) >= 1.0);
        let hits = store.search("上下文预算", 6, false).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].get("title").and_then(Value::as_str), Some("预算"));
        let duplicate = store
            .import_document("重复", "上下文预算与工具结果清理")
            .unwrap();
        assert_eq!(duplicate.get("duplicate"), Some(&Value::Bool(true)));
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn event_is_persisted_and_broadcast() {
        let directory = std::env::temp_dir().join(format!("nexcore-store-test-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let receiver = store.subscribe();
        let event = store
            .event("run-1", "message.delta", json!({"text": "hello"}))
            .unwrap();
        assert_eq!(receiver.recv().unwrap(), event);
        assert_eq!(store.trace("run-1", 0).unwrap(), vec![event]);
        drop(receiver);
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn settings_are_normalized() {
        let directory = std::env::temp_dir().join(format!("nexcore-store-test-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let mut settings = object(store.require("settings", "app").unwrap());
        settings.insert("maxToolCalls".into(), json!(999));
        settings.insert("chatFontSize".into(), json!(99));
        settings.insert(
            "contextPolicy".into(),
            json!({"quotas": {"prefix": 9, "session": 0.3}}),
        );
        store.put("settings", settings).unwrap();
        let normalized = store.settings().unwrap();
        assert_eq!(normalized["maxToolCalls"], json!(8));
        assert_eq!(normalized["chatFontSize"], json!(13));
        assert_eq!(normalized["contextPolicy"]["quotas"]["prefix"], json!(0.15));
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn transaction_rolls_back_on_error() {
        let directory = std::env::temp_dir().join(format!("nexcore-store-test-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let result = store.transaction(|connection| {
            let mut data = Map::new();
            data.insert("id".into(), Value::String("rolled-back".into()));
            put_on(connection, "items", &mut data)?;
            Err::<(), _>("stop".into())
        });
        assert_eq!(result, Err("stop".into()));
        assert!(store.get("items", "rolled-back").unwrap().is_none());
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn high_level_transaction_reuses_public_crud() {
        let directory = std::env::temp_dir().join(format!("nexcore-store-test-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        store
            .transact(|transaction| {
                let mut first = Map::new();
                first.insert("id".into(), Value::String("first".into()));
                transaction.put("items", first)?;
                let mut second = Map::new();
                second.insert("id".into(), Value::String("second".into()));
                transaction.put("items", second)?;
                transaction.require("items", "second")
            })
            .unwrap();
        assert!(store.get("items", "first").unwrap().is_some());
        assert!(store.get("items", "second").unwrap().is_some());
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn document_update_versions_and_conflict() {
        let directory = std::env::temp_dir().join(format!("nexcore-store-test-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let document = store.import_document("标题", "第一版内容").unwrap();
        let id = document.get("id").and_then(Value::as_str).unwrap();
        let updated = store
            .update_document(id, "标题", "第二版内容", 1, "测试")
            .unwrap();
        assert_eq!(updated["version"], json!(2));
        assert_eq!(updated["editedBy"], json!("测试"));
        assert_eq!(store.document_versions(id).unwrap().len(), 1);
        assert!(
            store
                .update_document(id, "标题", "第三版内容", 1, "测试")
                .unwrap_err()
                .contains("版本 2")
        );
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn fresh_database_has_complete_seed_and_is_idempotent() {
        let directory = std::env::temp_dir().join(format!("nexcore-store-test-{}", Uuid::new_v4()));
        let seed: Value =
            serde_json::from_str(include_str!("../assets/seed.json")).expect("seed json");
        let meta_ids = seed
            .get("metaIds")
            .and_then(Value::as_array)
            .expect("seed meta ids");
        let store = Store::open(&directory).unwrap();
        assert_eq!(store.list("agents").unwrap().len(), 11);
        assert_eq!(store.list("meta").unwrap().len(), meta_ids.len());
        for id in meta_ids.iter().filter_map(Value::as_str) {
            assert!(store.get("meta", id).unwrap().is_some(), "missing {id}");
        }

        let mut probe = Map::new();
        probe.insert("id".into(), Value::String("user-record".into()));
        probe.insert("value".into(), Value::String("keep".into()));
        store.put("interop_probe", probe).unwrap();
        drop(store);

        let store = Store::open(&directory).unwrap();
        assert_eq!(store.list("agents").unwrap().len(), 11);
        assert_eq!(store.list("meta").unwrap().len(), meta_ids.len());
        assert_eq!(
            store.get("interop_probe", "user-record").unwrap().unwrap()["value"],
            json!("keep")
        );
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[ignore = "run by tests/node-interop.mjs against a Node-created database"]
    fn interop_with_node_database() {
        let directory = std::env::var_os("NEXCORE_INTEROP_DB")
            .map(PathBuf::from)
            .expect("NEXCORE_INTEROP_DB");
        let store = Store::open(&directory).unwrap();

        assert_eq!(
            store.get("interop_probe", "node-item").unwrap().unwrap()["value"],
            json!("node→rust")
        );
        assert_eq!(store.settings().unwrap()["maxToolCalls"], json!(17));
        assert_eq!(
            store.settings().unwrap()["helperProviderId"],
            json!("provider-custom")
        );
        assert_eq!(
            store.get("agents", "agent-interop").unwrap().unwrap()["instructions"],
            json!("保持自定义")
        );
        assert_eq!(store.list("agents").unwrap().len(), 12);
        assert_eq!(store.list("meta").unwrap().len(), 27);
        assert_eq!(store.search("跨语言知识", 6, false).unwrap().len(), 1);
        let document_id = std::env::var("NEXCORE_INTEROP_DOC_ID").expect("document id");
        assert_eq!(
            store.get("documents", &document_id).unwrap().unwrap()["version"],
            json!(2)
        );
        assert_eq!(store.memories().unwrap().len(), 1);
        assert_eq!(store.memory_nodes("interop").unwrap().len(), 1);
        assert_eq!(store.memory_edges("interop").unwrap().len(), 1);
        assert_eq!(store.trace("node-run", 0).unwrap().len(), 1);
        {
            let connection = store.connection.lock().unwrap();
            let recall_count: i64 = connection
                .query_row("SELECT COUNT(*) FROM recall_log", [], |row| row.get(0))
                .unwrap();
            assert_eq!(recall_count, 1);
        }

        let mut probe = Map::new();
        probe.insert("id".into(), Value::String("rust-item".into()));
        probe.insert("value".into(), Value::String("rust→node".into()));
        store.put("interop_probe", probe).unwrap();
        store
            .event("rust-run", "message.delta", json!({"source": "rust"}))
            .unwrap();
        store
            .import_document("Rust 写入", "Rust 端新增文档，标识符 rust_token_456")
            .unwrap();
        let mut memory = Map::new();
        memory.insert("id".into(), Value::String("memory-rust".into()));
        memory.insert("workspace".into(), Value::String("interop".into()));
        memory.insert("topic".into(), Value::String("Rust 写入记忆".into()));
        memory.insert("content".into(), Value::String("跨语言持久化".into()));
        memory.insert("status".into(), Value::String("active".into()));
        memory.insert("layer".into(), Value::String("L2".into()));
        store.put("memory", memory).unwrap();
        let mut settings = object(store.require("settings", "app").unwrap());
        settings.insert("maxToolCalls".into(), json!(19));
        store.put("settings", settings).unwrap();

        drop(store);
    }
}
