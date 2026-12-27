use core_store_rs::Result;
use serde_json::{Map, Value, json};

use crate::Runtime;
use crate::create::fingerprint;

pub struct ApprovalOutcome {
    pub allowed: bool,
    pub approval: Option<Value>,
}

impl Runtime {
    pub fn approval(
        &self,
        run: &Value,
        key: &str,
        tool: &str,
        args: Value,
    ) -> Result<ApprovalOutcome> {
        let run_id = run
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "运行记录缺少 id".to_string())?;
        let approval_id = format!("{run_id}:{key}");
        if let Some(previous) = self.store().get("approvals", &approval_id)? {
            match previous.get("decision").and_then(Value::as_str) {
                Some("approved") => {
                    return Ok(ApprovalOutcome {
                        allowed: true,
                        approval: Some(previous),
                    });
                }
                Some("denied") => {
                    return Err("用户拒绝了此操作，运行已停止".into());
                }
                _ => {}
            }
        }
        let access_mode = self.access_mode_of(run)?;
        if access_mode != "ask" {
            self.store().event(
                run_id,
                "approval.auto",
                json!({
                    "tool": tool,
                    "accessMode": access_mode,
                    "reason": if access_mode == "full" {
                        "完全权限：所有审批自动通过，允许工作区外路径"
                    } else if access_mode == "root" {
                        "手机完全权限：审批自动通过，文件和命令限制在电脑总工作区"
                    } else {
                        "部分权限：审批自动通过，文件操作限制在当前子工作区"
                    },
                    "risk": if tool == "builtin_run_command" { 3 } else { 2 }
                }),
            )?;
            return Ok(ApprovalOutcome {
                allowed: true,
                approval: None,
            });
        }

        let never_auto = tool == "builtin_run_command";
        let scoped = if never_auto {
            false
        } else {
            self.auto_approved
                .lock()
                .map_err(|error| error.to_string())?
                .get(run_id)
                .is_some_and(|tools| tools.contains(tool))
        };
        if scoped {
            self.store().event(
                run_id,
                "approval.auto",
                json!({"tool": tool, "reason": "本对话内已选择自动批准这个工具"}),
            )?;
            return Ok(ApprovalOutcome {
                allowed: true,
                approval: None,
            });
        }
        let workspace = self.workspace_of(run);
        let rule = if never_auto {
            None
        } else {
            self.rule_for(tool, &workspace)?
        };
        if let Some(rule) = rule {
            self.store().event(
                run_id,
                "approval.auto",
                json!({
                    "tool": tool,
                    "ruleId": rule.get("id").cloned().unwrap_or(Value::Null),
                    "reason": format!("命中白名单（{tool}）"),
                    "scope": rule.get("workspace").and_then(Value::as_str).filter(|value| !value.is_empty()).unwrap_or("所有工作区")
                }),
            )?;
            return Ok(ApprovalOutcome {
                allowed: true,
                approval: None,
            });
        }

        let now = now_ms();
        let mut approval = Map::new();
        approval.insert("id".into(), Value::String(approval_id.clone()));
        approval.insert("runId".into(), Value::String(run_id.into()));
        approval.insert("digest".into(), Value::String(key.into()));
        approval.insert("tool".into(), Value::String(tool.into()));
        approval.insert("args".into(), args.clone());
        approval.insert("decision".into(), Value::String("pending".into()));
        approval.insert("createdAt".into(), json!(now));
        approval.insert("expiresAt".into(), json!(0));
        let approval = self.store().put("approvals", approval)?;
        let mut next_run = object(run.clone());
        next_run.insert("status".into(), Value::String("waiting_approval".into()));
        self.store().put("runs", next_run)?;
        self.store().event(
            run_id,
            "approval.request",
            json!({
                "approvalId": approval_id,
                "tool": tool,
                "args": args,
                "expiresAt": 0
            }),
        )?;
        Ok(ApprovalOutcome {
            allowed: false,
            approval: Some(approval),
        })
    }

    pub fn approve(
        &self,
        run_id: &str,
        approval_id: &str,
        decision: &str,
        remember: &str,
    ) -> Result<Value> {
        self.approve_at(run_id, approval_id, decision, remember, now_ms())
    }

    pub fn approve_at(
        &self,
        run_id: &str,
        approval_id: &str,
        decision: &str,
        remember: &str,
        now_ms: i64,
    ) -> Result<Value> {
        let run = self.store().require("runs", run_id)?;
        let approval = self.store().require("approvals", approval_id)?;
        let expires_at = number(approval.get("expiresAt")).unwrap_or(0.0);
        if approval.get("decision").and_then(Value::as_str) == Some("pending")
            && expires_at > 0.0
            && expires_at < now_ms as f64
        {
            self.sweep_approvals(now_ms)?;
            return Err(
                "这条审批超过 30 分钟没有确认，已经自动停止（没有执行任何操作）。要继续就重发一次那条消息，或在检视栏点「恢复」。"
                    .into(),
            );
        }
        if run.get("status").and_then(Value::as_str) != Some("waiting_approval")
            || approval.get("runId").and_then(Value::as_str) != Some(run_id)
            || approval.get("decision").and_then(Value::as_str) != Some("pending")
            || (expires_at > 0.0 && expires_at < now_ms as f64)
        {
            return Err("审批不属于当前运行、已处理或已过期".into());
        }
        if !matches!(decision, "approved" | "denied") {
            return Err("审批决定只能是 approved 或 denied".into());
        }
        let (run, approval) = self.store().transact(|transaction| {
            let approval = transaction.require("approvals", approval_id)?;
            let mut next_approval = object(approval.clone());
            next_approval.insert("decision".into(), Value::String(decision.into()));
            next_approval.insert("decidedAt".into(), json!(now_ms));
            next_approval.insert("decidedBy".into(), Value::String("local-user".into()));
            let approval = transaction.put("approvals", next_approval)?;

            let run = transaction.require("runs", run_id)?;
            let mut next_run = object(run);
            next_run.insert(
                "status".into(),
                Value::String(if decision == "approved" {
                    "queued".into()
                } else {
                    "cancelled".into()
                }),
            );
            let run = transaction.put("runs", next_run)?;
            Ok((run, approval))
        })?;
        self.store().event(
            run_id,
            "approval.decided",
            json!({"approvalId": approval_id, "decision": decision}),
        )?;
        if decision == "approved"
            && remember != "once"
            && approval.get("tool").and_then(Value::as_str) != Some("builtin_run_command")
        {
            self.remember_approval(&run, &approval, remember)?;
        }
        Ok(run)
    }

    pub fn remember_approval(&self, run: &Value, approval: &Value, remember: &str) -> Result<()> {
        let run_id = run
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "运行记录缺少 id".to_string())?;
        let tool = approval
            .get("tool")
            .and_then(Value::as_str)
            .ok_or_else(|| "审批记录缺少 tool".to_string())?;
        if remember == "run" {
            self.auto_approved
                .lock()
                .map_err(|error| error.to_string())?
                .entry(run_id.into())
                .or_default()
                .insert(tool.into());
            self.store().event(
                run_id,
                "approval.rule",
                json!({
                    "tool": tool,
                    "scope": "run",
                    "note": "本对话内不再询问这个工具（重启后失效）"
                }),
            )?;
            return Ok(());
        }
        if remember != "always" {
            return Err("审批记忆范围只能是 once、run 或 always".into());
        }
        let workspace = self.workspace_of(run);
        let hash = fingerprint(
            "approval-rule",
            &json!({"tool": tool, "workspace": workspace}),
        )?;
        let id = format!("rule-{}", &hash[..16]);
        let existing = self.store().get("approval_rules", &id)?;
        let mut rule = Map::new();
        rule.insert("id".into(), Value::String(id.clone()));
        rule.insert("tool".into(), Value::String(tool.into()));
        rule.insert("workspace".into(), Value::String(workspace.clone()));
        rule.insert(
            "note".into(),
            existing
                .as_ref()
                .and_then(|value| value.get("note"))
                .cloned()
                .unwrap_or_else(|| {
                    Value::String(format!(
                        "用户在审批时选择「以后自动批准」，范围：这个工具 + {workspace}"
                    ))
                }),
        );
        rule.insert(
            "createdAt".into(),
            existing
                .as_ref()
                .and_then(|value| value.get("createdAt"))
                .cloned()
                .unwrap_or_else(|| json!(now_ms())),
        );
        self.store().put("approval_rules", rule)?;
        self.store().event(
            run_id,
            "approval.rule",
            json!({
                "tool": tool,
                "scope": "always",
                "workspace": workspace,
                "ruleId": id,
                "note": "已加入白名单：以后这个工具在这个工作区里不再逐次确认"
            }),
        )?;
        Ok(())
    }

    pub fn rule_for(&self, tool: &str, workspace: &str) -> Result<Option<Value>> {
        Ok(self
            .store()
            .list("approval_rules")?
            .into_iter()
            .find(|rule| {
                rule.get("tool").and_then(Value::as_str) == Some(tool)
                    && rule
                        .get("workspace")
                        .and_then(Value::as_str)
                        .is_none_or(|value| value.is_empty() || value == workspace)
            }))
    }

    pub fn approval_rules(&self) -> Result<Vec<Value>> {
        self.store().list("approval_rules")
    }

    pub fn revoke_approval_rule(&self, id: &str) -> Result<Value> {
        let rule = self.store().require("approval_rules", id)?;
        self.store().remove("approval_rules", id)?;
        self.store().event(
            "audit",
            "approval.rule.revoked",
            json!({
                "ruleId": id,
                "tool": rule.get("tool").cloned().unwrap_or(Value::Null),
                "workspace": rule.get("workspace").cloned().unwrap_or(Value::Null)
            }),
        )?;
        Ok(json!({
            "revoked": id,
            "tool": rule.get("tool").cloned().unwrap_or(Value::Null)
        }))
    }

    fn workspace_of(&self, run: &Value) -> String {
        run.get("workspace")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| self.workspace().to_string_lossy().into_owned())
    }

    fn access_mode_of(&self, run: &Value) -> Result<String> {
        let fallback = if self
            .store()
            .settings()?
            .get("fullAccess")
            .and_then(Value::as_bool)
            == Some(true)
        {
            "full"
        } else {
            "ask"
        };
        let mode = run
            .get("accessMode")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or(fallback);
        if matches!(mode, "ask" | "workspace" | "root" | "full") {
            Ok(mode.into())
        } else {
            Err("权限模式只能是 ask、workspace、root 或 full".into())
        }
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

    use core_store_rs::Store;
    use uuid::Uuid;

    use super::*;
    use crate::Runtime;

    fn runtime() -> (std::path::PathBuf, Runtime) {
        let directory =
            std::env::temp_dir().join(format!("nexcore-runtime-approval-{}", Uuid::new_v4()));
        let store = Store::open(&directory).unwrap();
        let runtime =
            Runtime::from_store_at(store, directory.join("workspace"), true, 1_000).unwrap();
        let mut run = Map::new();
        run.insert("id".into(), json!("run-approval"));
        run.insert("status".into(), json!("queued"));
        run.insert("workspace".into(), json!(directory.join("workspace")));
        run.insert("accessMode".into(), json!("ask"));
        runtime.store().put("runs", run).unwrap();
        (directory, runtime)
    }

    #[test]
    fn approval_pending_approve_and_always_rule_round_trip() {
        let (directory, runtime) = runtime();
        let run = runtime.store().require("runs", "run-approval").unwrap();
        let pending = runtime
            .approval(
                &run,
                "digest-1",
                "builtin_write_file",
                json!({"path": "a.txt"}),
            )
            .unwrap();
        assert!(!pending.allowed);
        assert_eq!(
            runtime.store().require("runs", "run-approval").unwrap()["status"],
            json!("waiting_approval")
        );
        let approval_id = pending.approval.unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let approved = runtime
            .approve_at(
                "run-approval",
                &approval_id,
                "approved",
                "always",
                2_000_000,
            )
            .unwrap();
        assert_eq!(approved["status"], json!("queued"));
        assert_eq!(
            runtime.store().require("approvals", &approval_id).unwrap()["decision"],
            json!("approved")
        );
        assert_eq!(runtime.approval_rules().unwrap().len(), 1);
        let again = runtime
            .approval(
                &approved,
                "digest-2",
                "builtin_write_file",
                json!({"path": "b.txt"}),
            )
            .unwrap();
        assert!(again.allowed);
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn command_never_uses_run_or_always_auto_approval() {
        let (directory, runtime) = runtime();
        let run = runtime.store().require("runs", "run-approval").unwrap();
        let pending = runtime
            .approval(
                &run,
                "cmd-1",
                "builtin_run_command",
                json!({"command": "dir"}),
            )
            .unwrap();
        let approval_id = pending.approval.unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let approved = runtime
            .approve_at(
                "run-approval",
                &approval_id,
                "approved",
                "always",
                2_000_000,
            )
            .unwrap();
        assert_eq!(runtime.approval_rules().unwrap().len(), 0);
        let next = runtime
            .approval(
                &approved,
                "cmd-2",
                "builtin_run_command",
                json!({"command": "dir"}),
            )
            .unwrap();
        assert!(!next.allowed);
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn non_ask_access_mode_auto_approves_with_event() {
        let (directory, runtime) = runtime();
        let mut run = runtime.store().require("runs", "run-approval").unwrap();
        run.as_object_mut()
            .unwrap()
            .insert("accessMode".into(), json!("full"));
        let outcome = runtime
            .approval(&run, "full-1", "builtin_write_file", json!({}))
            .unwrap();
        assert!(outcome.allowed);
        assert!(outcome.approval.is_none());
        assert_eq!(
            runtime.store().trace("run-approval", 0).unwrap()[0]["type"],
            json!("approval.auto")
        );
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }
}
