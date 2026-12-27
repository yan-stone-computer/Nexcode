//! Mutable runtime foundation backed by `core-store-rs`.

#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use core_store_rs::{Result, Store};
use serde_json::{Map, Value, json};

mod api_docs;
mod approval;
mod create;
mod model;
mod native_tools;
mod network_tools;
mod router;
mod scheduler;
mod store_tools;
mod stream;
mod tool;
mod workspace_tools;
mod xerj_tools;

pub use approval::ApprovalOutcome;
pub use create::{
    PreparedRun, PreparedRunResult, RoutedRunRequest, create_session_workspace, fingerprint,
};
pub use model::{CompletionResponse, complete};
pub use native_tools::{LocalToolExecutor, PureToolExecutor};
pub use router::{
    AutoRoute, PreflightResult, RankedProvider, RouteStat, RoutingRequest, TaskProfile,
    classify_task, describe_task, rank_providers, score_provider, window_of, with_model_context,
};
pub use stream::{Completion, SseCompletionParser, StreamDelta};
pub use store_tools::execute as execute_store_tool;
pub use tool::{ToolExecution, ToolExecutor, ToolLoopResult};
pub use workspace_tools::WorkspaceToolExecutor;
pub use xerj_tools::{
    normalize_base_url as normalize_xerj_base_url, normalize_index as normalize_xerj_index,
    search as search_xerj, test as test_xerj, view as xerj_view,
};

pub struct Runtime {
    store: Store,
    workspace: PathBuf,
    auto_session_workspace: bool,
    pending_runs: bool,
    auto_approved: Mutex<HashMap<String, HashSet<String>>>,
}

impl Runtime {
    pub fn open(
        directory: impl AsRef<Path>,
        workspace: impl Into<PathBuf>,
        auto_session_workspace: bool,
    ) -> Result<Self> {
        Self::open_at(directory, workspace, auto_session_workspace, now_ms())
    }

    pub fn open_at(
        directory: impl AsRef<Path>,
        workspace: impl Into<PathBuf>,
        auto_session_workspace: bool,
        now_ms: i64,
    ) -> Result<Self> {
        let store = Store::open(directory)?;
        Self::from_store_at(store, workspace, auto_session_workspace, now_ms)
    }

    pub fn from_store_at(
        store: Store,
        workspace: impl Into<PathBuf>,
        auto_session_workspace: bool,
        now_ms: i64,
    ) -> Result<Self> {
        let mut runtime = Self {
            store,
            workspace: workspace.into(),
            auto_session_workspace,
            pending_runs: false,
            auto_approved: Mutex::new(HashMap::new()),
        };
        runtime.recover_interrupted_runs()?;
        runtime.sweep_approvals(now_ms)?;
        Ok(runtime)
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    pub fn set_workspace(&mut self, workspace: impl Into<PathBuf>) {
        self.workspace = workspace.into();
    }

    pub fn auto_session_workspace(&self) -> bool {
        self.auto_session_workspace
    }

    pub fn has_pending_runs(&self) -> bool {
        self.pending_runs
    }

    fn recover_interrupted_runs(&mut self) -> Result<()> {
        for run in self.store.list("runs")? {
            let status = run.get("status").and_then(Value::as_str).unwrap_or("");
            let started_at = number(run.get("startedAt")).unwrap_or(0.0);
            let steps = number(run.get("steps")).unwrap_or(0.0);
            let pending = run
                .get("pending")
                .and_then(Value::as_array)
                .is_some_and(|pending| !pending.is_empty());
            if status == "queued" && started_at == 0.0 && steps == 0.0 && !pending {
                self.pending_runs = true;
                continue;
            }
            if status != "running" && status != "queued" {
                continue;
            }
            let id = run
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let checkpoint = run.get("steps").cloned().unwrap_or_else(|| json!(0));
            let mut next = object(run);
            next.insert("status".into(), Value::String("interrupted".into()));
            next.insert(
                "error".into(),
                Value::String(
                    "上次进程在运行时退出，这一轮已暂停（已完成的部分都保留着）。点检视栏的「恢复」可以接着原运行继续，直接说一句「继续」也可以。".into(),
                ),
            );
            self.store.put("runs", next)?;
            self.store.event(
                &id,
                "run.interrupted",
                json!({
                    "reason": "process_restart",
                    "checkpoint": checkpoint
                }),
            )?;
        }
        Ok(())
    }

    pub fn sweep_approvals(&self, now_ms: i64) -> Result<usize> {
        let mut expired = 0;
        for approval in self.store.list("approvals")? {
            let decision = approval
                .get("decision")
                .and_then(Value::as_str)
                .unwrap_or("");
            let expires_at = number(approval.get("expiresAt")).unwrap_or(0.0);
            if decision != "pending" || expires_at == 0.0 || expires_at >= now_ms as f64 {
                continue;
            }
            let approval_id = approval.get("id").and_then(Value::as_str).unwrap_or("");
            let run_id = approval.get("runId").and_then(Value::as_str).unwrap_or("");
            let mut next = object(approval.clone());
            next.insert("decision".into(), Value::String("expired".into()));
            next.insert("decidedAt".into(), json!(now_ms));
            next.insert("decidedBy".into(), Value::String("system".into()));
            self.store.put("approvals", next)?;

            if let Some(run) = self.store.get("runs", run_id)?
                && run.get("status").and_then(Value::as_str) == Some("waiting_approval")
            {
                let created_at = number(approval.get("createdAt")).unwrap_or(now_ms as f64);
                let waited = (((now_ms as f64 - created_at) / 60_000.0).round() as i64).max(1);
                let mut next = object(run);
                next.insert("status".into(), Value::String("interrupted".into()));
                next.insert("endedAt".into(), json!(now_ms));
                next.insert(
                    "error".into(),
                    Value::String(format!(
                        "这一步操作等了 {waited} 分钟没有确认，已经自动停止（**没有执行任何操作**）。要继续就重发一次那条消息，或在检视栏点「恢复」——恢复时这一条会重新发起审批。"
                    )),
                );
                self.store.put("runs", next)?;
                let mut data = Map::new();
                data.insert("approvalId".into(), Value::String(approval_id.into()));
                if let Some(tool) = approval.get("tool").and_then(Value::as_str) {
                    data.insert("tool".into(), Value::String(tool.into()));
                }
                data.insert("waitedMinutes".into(), json!(waited));
                data.insert(
                    "note".into(),
                    Value::String("审批超过 30 分钟未确认，这一轮已停止；未执行任何操作".into()),
                );
                self.store
                    .event(run_id, "approval.expired", Value::Object(data))?;
            }
            expired += 1;
        }
        if expired > 0 {
            self.store.event(
                "audit",
                "approvals.swept",
                json!({"expired": expired, "at": now_ms}),
            )?;
        }
        Ok(expired)
    }
}

fn object(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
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

    use super::*;
    use uuid::Uuid;

    fn directory() -> PathBuf {
        std::env::temp_dir().join(format!("nexcore-runtime-test-{}", Uuid::new_v4()))
    }

    #[test]
    fn startup_recovers_active_runs_but_queues_untouched_runs() {
        let directory = directory();
        let store = Store::open(&directory).unwrap();
        for (id, status, started_at, steps, pending) in [
            ("untouched", "queued", 0, 0, json!([])),
            ("active", "running", 10, 3, json!([])),
            ("queued", "queued", 20, 1, json!([{"id": "call"}])),
            ("done", "completed", 30, 2, json!([])),
        ] {
            let mut run = Map::new();
            run.insert("id".into(), Value::String(id.into()));
            run.insert("status".into(), Value::String(status.into()));
            run.insert("startedAt".into(), json!(started_at));
            run.insert("steps".into(), json!(steps));
            run.insert("pending".into(), pending);
            store.put("runs", run).unwrap();
        }

        let runtime =
            Runtime::from_store_at(store, directory.join("workspace"), true, 1_000).unwrap();
        assert!(runtime.has_pending_runs());
        assert_eq!(
            runtime.store().get("runs", "untouched").unwrap().unwrap()["status"],
            json!("queued")
        );
        assert_eq!(
            runtime.store().get("runs", "active").unwrap().unwrap()["status"],
            json!("interrupted")
        );
        assert_eq!(
            runtime.store().get("runs", "queued").unwrap().unwrap()["status"],
            json!("interrupted")
        );
        assert_eq!(
            runtime.store().get("runs", "done").unwrap().unwrap()["status"],
            json!("completed")
        );
        assert_eq!(runtime.store().trace("active", 0).unwrap().len(), 1);
        assert_eq!(runtime.store().trace("queued", 0).unwrap().len(), 1);
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn sweeps_only_legacy_expired_approvals() {
        let directory = directory();
        let store = Store::open(&directory).unwrap();
        let mut run = Map::new();
        run.insert("id".into(), json!("run-approval"));
        run.insert("status".into(), json!("waiting_approval"));
        run.insert("pending".into(), json!([]));
        store.put("runs", run).unwrap();
        for (id, decision, expires_at, created_at) in [
            ("expired", "pending", 500, 60_000),
            ("never", "pending", 0, 60_000),
            ("future", "pending", 1_800_001, 60_000),
            ("approved", "approved", 500, 60_000),
        ] {
            let mut approval = Map::new();
            approval.insert("id".into(), json!(id));
            approval.insert("runId".into(), json!("run-approval"));
            approval.insert("tool".into(), json!("builtin_write_file"));
            approval.insert("decision".into(), json!(decision));
            approval.insert("expiresAt".into(), json!(expires_at));
            approval.insert("createdAt".into(), json!(created_at));
            store.put("approvals", approval).unwrap();
        }
        let runtime =
            Runtime::from_store_at(store, directory.join("workspace"), true, 180_000).unwrap();
        assert_eq!(
            runtime
                .store()
                .get("approvals", "expired")
                .unwrap()
                .unwrap()["decision"],
            json!("expired")
        );
        assert_eq!(
            runtime.store().get("approvals", "never").unwrap().unwrap()["decision"],
            json!("pending")
        );
        assert_eq!(
            runtime.store().get("approvals", "future").unwrap().unwrap()["decision"],
            json!("pending")
        );
        let run = runtime
            .store()
            .get("runs", "run-approval")
            .unwrap()
            .unwrap();
        assert_eq!(run["status"], json!("interrupted"));
        assert!(run["error"].as_str().unwrap().contains("等了 2 分钟"));
        assert_eq!(
            runtime.store().trace("run-approval", 0).unwrap()[0]["type"],
            json!("approval.expired")
        );
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    #[ignore = "run by tests/node-runtime-interop.mjs against a Node-created database"]
    fn interop_with_node_database() {
        let directory = std::path::PathBuf::from(
            std::env::var_os("NEXCORE_RUNTIME_INTEROP_DB").expect("runtime interop database"),
        );
        let runtime = Runtime::from_store_at(
            Store::open(&directory).unwrap(),
            directory.join("workspace"),
            true,
            1_800_000,
        )
        .unwrap();
        assert!(runtime.has_pending_runs());
        assert_eq!(
            runtime
                .store()
                .get("runs", "node-pending")
                .unwrap()
                .unwrap()["status"],
            json!("queued")
        );
        assert_eq!(
            runtime
                .store()
                .get("runs", "node-running")
                .unwrap()
                .unwrap()["status"],
            json!("interrupted")
        );
        assert_eq!(
            runtime
                .store()
                .get("runs", "node-waiting")
                .unwrap()
                .unwrap()["status"],
            json!("interrupted")
        );
        assert_eq!(
            runtime
                .store()
                .get("approvals", "node-expired")
                .unwrap()
                .unwrap()["decision"],
            json!("expired")
        );
        assert_eq!(
            runtime
                .store()
                .get("approvals", "node-open")
                .unwrap()
                .unwrap()["decision"],
            json!("pending")
        );
        let baseline: Value = serde_json::from_slice(
            &fs::read(directory.join("baseline.json")).expect("baseline json"),
        )
        .expect("baseline values");
        assert_eq!(
            fingerprint("chat", &baseline["fingerprintInput"]).unwrap(),
            baseline["expectedFingerprint"]
        );
        let created = runtime
            .create_routed(
                RoutedRunRequest {
                    message: "跨语言基线运行".into(),
                    session_id: None,
                    project_id: None,
                    agent_id: None,
                    requested_provider: Some("provider-local".into()),
                    kind: None,
                    access_mode: Some("ask".into()),
                    computer_mode: Some(false),
                    attachments: vec![],
                    files: vec![],
                    breakpoints: vec![],
                    definition: None,
                    workspace: baseline["workspace"].as_str().map(str::to_string),
                    request_key: Some("rust-create".into()),
                    fingerprint_source: baseline["fingerprintInput"].clone(),
                },
                |_| false,
            )
            .unwrap();
        assert_eq!(created.run["status"], json!("queued"));
        assert_eq!(created.run["input"], json!("跨语言基线运行"));
        assert_eq!(
            created.run["executionMode"],
            baseline["executionMode"].clone()
        );
        assert_eq!(created.run["routeNote"], baseline["routeNote"]);
        assert_eq!(
            runtime
                .store()
                .get("requests", "rust-create")
                .unwrap()
                .unwrap()["fingerprint"],
            baseline["expectedFingerprint"]
        );
        let approval_run = runtime.store().require("runs", "approval-run").unwrap();
        let pending = runtime
            .approval(
                &approval_run,
                "write-digest",
                "builtin_write_file",
                json!({"path": "interop.txt"}),
            )
            .unwrap();
        assert!(!pending.allowed);
        let approval_id = pending.approval.unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let approved = runtime
            .approve_at(
                "approval-run",
                &approval_id,
                "approved",
                "always",
                2_000_000,
            )
            .unwrap();
        assert_eq!(approved["status"], json!("queued"));
        assert_eq!(runtime.approval_rules().unwrap().len(), 1);
    }
}
