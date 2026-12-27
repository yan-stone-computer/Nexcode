use std::collections::HashSet;

use core_store_rs::Result;
use serde_json::{Map, Value, json};

use crate::Runtime;

impl Runtime {
    pub fn eligible_runs(&self, active: &HashSet<String>) -> Result<Vec<String>> {
        self.sweep_approvals(now_ms())?;
        let settings = self.store().settings()?;
        let max_concurrency = number(settings.get("maxConcurrency"))
            .unwrap_or(3.0)
            .max(1.0) as usize;
        let mut runs = self.store().list("runs")?;
        runs.sort_by(|left, right| {
            number(left.get("createdAt"))
                .unwrap_or(0.0)
                .partial_cmp(&number(right.get("createdAt")).unwrap_or(0.0))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let mut selected = Vec::new();
        for run in &runs {
            if active.len() + selected.len() >= max_concurrency {
                break;
            }
            let id = text(run, "id");
            if text(run, "status") != "queued" || active.contains(id) {
                continue;
            }
            let session = text(run, "sessionId");
            let created_at = number(run.get("createdAt")).unwrap_or(0.0);
            let blocked = runs.iter().any(|other| {
                let other_id = text(other, "id");
                if other_id == id || text(other, "sessionId") != session {
                    return false;
                }
                let other_status = text(other, "status");
                active.contains(other_id)
                    || (other_status != "interrupted"
                        && !matches!(other_status, "completed" | "failed" | "cancelled")
                        && number(other.get("createdAt")).unwrap_or(0.0) < created_at)
            });
            if !blocked {
                selected.push(id.to_string());
            }
        }
        Ok(selected)
    }

    pub fn start_run(&self, id: &str, now_ms: i64) -> Result<Value> {
        let run = self.store().require("runs", id)?;
        let resumed = number(run.get("steps")).unwrap_or(0.0) > 0.0;
        let model = text(&run, "model").to_string();
        let mut next = object(run);
        next.insert("status".into(), Value::String("running".into()));
        next.insert("error".into(), Value::String(String::new()));
        let started = number(next.get("startedAt")).unwrap_or(0.0);
        if started == 0.0 {
            next.insert("startedAt".into(), json!(now_ms));
        }
        let run = self.store().put("runs", next)?;
        self.store()
            .event(id, "run.start", json!({"model": model, "resumed": resumed}))?;
        Ok(run)
    }
}

fn object(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use core_store_rs::Store;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn selects_fair_sessions_up_to_concurrency_and_starts_a_run() {
        let directory =
            std::env::temp_dir().join(format!("nexcore-runtime-scheduler-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let runtime =
            Runtime::from_store_at(store, directory.join("workspace"), true, 1_000).unwrap();
        for (id, session, created, status) in [
            ("a", "s1", 1, "queued"),
            ("b", "s1", 2, "queued"),
            ("c", "s2", 3, "queued"),
            ("d", "s3", 4, "queued"),
            ("e", "s4", 5, "queued"),
        ] {
            let mut run = Map::new();
            run.insert("id".into(), json!(id));
            run.insert("sessionId".into(), json!(session));
            run.insert("createdAt".into(), json!(created));
            run.insert("status".into(), json!(status));
            run.insert("model".into(), json!("test-model"));
            run.insert("steps".into(), json!(0));
            run.insert("startedAt".into(), json!(0));
            runtime.store().put("runs", run).unwrap();
        }
        let active = HashSet::from(["d".to_string()]);
        assert_eq!(runtime.eligible_runs(&active).unwrap(), vec!["a", "c"]);
        let started = runtime.start_run("a", 99).unwrap();
        assert_eq!(started["status"], json!("running"));
        assert_eq!(started["startedAt"], json!(99));
        assert_eq!(
            runtime.store().trace("a", 0).unwrap()[0]["type"],
            json!("run.start")
        );
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[ignore = "run by tests/node-scheduler-interop.mjs against the Node scheduler"]
    fn scheduler_interop_with_node() {
        let directory = std::path::PathBuf::from(
            std::env::var_os("NEXCORE_SCHEDULER_INTEROP_DB").expect("scheduler interop database"),
        );
        let baseline: Value = serde_json::from_slice(
            &fs::read(directory.join("scheduler-baseline.json")).expect("scheduler baseline"),
        )
        .expect("scheduler baseline json");
        let runtime = Runtime::from_store_at(
            Store::open(&directory).unwrap(),
            directory.join("workspace"),
            true,
            1_000,
        )
        .unwrap();
        let selected = runtime
            .eligible_runs(&HashSet::from(["d".to_string()]))
            .unwrap();
        assert_eq!(
            selected,
            baseline["selected"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<_>>()
        );
    }
}
