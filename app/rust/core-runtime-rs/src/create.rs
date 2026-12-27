use std::fs;
use std::path::PathBuf;

use chrono::{Datelike, Local, Weekday};
use core_store_rs::{Result, Store};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::Runtime;
use crate::router::{AutoRoute, RoutingRequest, TaskProfile, describe_task};

pub struct PreparedRun {
    pub message: String,
    pub session_id: Option<String>,
    pub project_id: Option<String>,
    pub agent_id: Option<String>,
    pub provider_id: String,
    pub provider: Value,
    pub kind: Option<String>,
    pub task: Value,
    pub route_note: String,
    pub access_mode: Option<String>,
    pub computer_mode: Option<bool>,
    pub attachments: Vec<String>,
    pub files: Vec<String>,
    pub breakpoints: Vec<String>,
    pub definition: Option<Value>,
    pub workspace: Option<String>,
    pub request_key: Option<String>,
    pub fingerprint_source: Value,
}

pub struct RoutedRunRequest {
    pub message: String,
    pub session_id: Option<String>,
    pub project_id: Option<String>,
    pub agent_id: Option<String>,
    pub requested_provider: Option<String>,
    pub kind: Option<String>,
    pub attachments: Vec<String>,
    pub files: Vec<String>,
    pub breakpoints: Vec<String>,
    pub definition: Option<Value>,
    pub workspace: Option<String>,
    pub access_mode: Option<String>,
    pub computer_mode: Option<bool>,
    pub request_key: Option<String>,
    pub fingerprint_source: Value,
}

pub struct PreparedRunResult {
    pub run: Value,
    pub session: Value,
    pub created_session: bool,
    pub workspace: PathBuf,
}

impl Runtime {
    pub fn create_routed<F>(
        &self,
        request: RoutedRunRequest,
        has_key: F,
    ) -> Result<PreparedRunResult>
    where
        F: Fn(&Value) -> bool,
    {
        let agent_id = request
            .agent_id
            .as_deref()
            .filter(|value| !value.is_empty())
            .unwrap_or("assistant")
            .to_string();
        let agent = self.store().require("agents", &agent_id)?;
        let agent_provider = agent
            .get("providerId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let session = request
            .session_id
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(|id| self.store().get("sessions", id))
            .transpose()?
            .flatten();
        let history_tokens = if let Some(session_id) = request.session_id.as_deref() {
            self.store()
                .list("messages")?
                .into_iter()
                .filter(|message| {
                    message.get("sessionId").and_then(Value::as_str) == Some(session_id)
                })
                .take(12)
                .map(|message| {
                    estimate_route_tokens(
                        message.get("content").and_then(Value::as_str).unwrap_or(""),
                    )
                })
                .sum()
        } else {
            0.0
        };
        let routed = self.preflight(
            RoutingRequest {
                message: request.message.clone(),
                images: request.attachments.len(),
                history_tokens,
                requested_provider: request.requested_provider.clone(),
                agent_provider,
            },
            has_key,
        )?;
        let settings = self.store().settings()?;
        let fallback_access = if settings.get("fullAccess").and_then(Value::as_bool) == Some(true) {
            "full"
        } else {
            "ask"
        };
        let access_mode = access_mode(
            request.access_mode.as_deref(),
            session
                .as_ref()
                .and_then(|record| record.get("accessMode"))
                .and_then(Value::as_str)
                .unwrap_or(fallback_access),
        )?;
        let computer_mode = request.computer_mode.unwrap_or_else(|| {
            session
                .as_ref()
                .and_then(|record| record.get("computerMode"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
        });
        let kind = request.kind.clone().unwrap_or_else(|| "chat".into());
        let route_note = compose_route_note(
            &routed.task,
            &access_mode,
            &kind,
            computer_mode,
            Local::now(),
        );
        let mut result = self.enqueue_prepared(PreparedRun {
            message: request.message,
            session_id: request.session_id,
            project_id: request.project_id,
            agent_id: Some(agent_id),
            provider_id: routed
                .provider
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            provider: routed.provider.clone(),
            kind: Some(kind.clone()),
            task: routed.task.to_value(),
            route_note,
            access_mode: Some(access_mode),
            computer_mode: Some(computer_mode),
            attachments: request.attachments,
            files: request.files,
            breakpoints: request.breakpoints,
            definition: request.definition,
            workspace: request.workspace,
            request_key: request.request_key,
            fingerprint_source: request.fingerprint_source,
        })?;
        if let Some(auto) = routed.auto.as_ref() {
            apply_auto_route(self.store(), &mut result, auto, &routed.task)?;
        }
        Ok(result)
    }

    pub fn enqueue_prepared(&self, prepared: PreparedRun) -> Result<PreparedRunResult> {
        let message = validate_text(&prepared.message, "消息", 40_000)?;
        let fingerprint = fingerprint("chat", &prepared.fingerprint_source)?;
        let request_key = prepared.request_key.filter(|value| !value.is_empty());
        if let Some(key) = request_key.as_deref()
            && let Some(known) = self.store().get("requests", key)?
        {
            if known.get("fingerprint").and_then(Value::as_str) != Some(fingerprint.as_str()) {
                return Err("同一幂等键不能提交不同内容".into());
            }
            let run_id = known
                .get("runId")
                .and_then(Value::as_str)
                .ok_or_else(|| "请求的记录不存在".to_string())?;
            let run = self.store().require("runs", run_id)?;
            let session_id = run
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| "请求的记录不存在".to_string())?;
            let session = self.store().require("sessions", session_id)?;
            let workspace = run
                .get("workspace")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| self.workspace().to_path_buf());
            return Ok(PreparedRunResult {
                run,
                session,
                created_session: false,
                workspace,
            });
        }

        let session_id = prepared.session_id.filter(|value| !value.is_empty());
        let session = session_id
            .as_deref()
            .map(|id| self.store().require("sessions", id))
            .transpose()?;
        let project_id = prepared
            .project_id
            .filter(|value| !value.is_empty())
            .or_else(|| {
                session
                    .as_ref()
                    .and_then(|record| record.get("projectId"))
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            });
        let project = match project_id.as_deref() {
            Some(id) => Some(
                self.store()
                    .get("projects", id)?
                    .ok_or_else(|| "这个项目已经不存在了".to_string())?,
            ),
            None => None,
        };

        let requested = prepared
            .workspace
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .or_else(|| {
                session
                    .as_ref()
                    .and_then(|record| record.get("workspace"))
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            })
            .or_else(|| {
                project
                    .as_ref()
                    .and_then(|record| record.get("workspace"))
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            });
        let workspace = if let Some(requested) = requested {
            PathBuf::from(check_workspace(&requested)?)
        } else if self.auto_session_workspace()
            && session
                .as_ref()
                .and_then(|record| record.get("workspace"))
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
        {
            create_session_workspace(self.workspace(), &message)?
        } else {
            self.workspace().to_path_buf()
        };

        let settings = self.store().settings()?;
        let fallback_access = if settings.get("fullAccess").and_then(Value::as_bool) == Some(true) {
            "full"
        } else {
            "ask"
        };
        let access_mode = access_mode(
            prepared.access_mode.as_deref(),
            session
                .as_ref()
                .and_then(|record| record.get("accessMode"))
                .and_then(Value::as_str)
                .unwrap_or(fallback_access),
        )?;
        let agent_id = prepared
            .agent_id
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "assistant".into());
        let agent = self.store().require("agents", &agent_id)?;
        self.store().require("providers", &prepared.provider_id)?;
        if prepared.provider.get("id").and_then(Value::as_str) != Some(&prepared.provider_id) {
            return Err("模型供应商快照与 providerId 不一致".into());
        }
        let provider = prepared.provider.clone();
        let model = provider
            .get("model")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "模型供应商没有配置模型".to_string())?
            .to_string();
        let attachments = prepared
            .attachments
            .iter()
            .map(|id| self.store().require("attachments", id))
            .collect::<Result<Vec<_>>>()?;
        let kind = prepared.kind.unwrap_or_else(|| "chat".into());
        let computer_mode = prepared.computer_mode.unwrap_or_else(|| {
            session
                .as_ref()
                .and_then(|record| record.get("computerMode"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
        });
        let execution_mode = prepared
            .task
            .get("executionMode")
            .and_then(Value::as_str)
            .unwrap_or("direct")
            .to_string();
        let now = now_ms();

        let result = self.store().transact(|tx| {
            let (session_record, created_session) = if let Some(id) = session_id.as_deref() {
                (tx.require("sessions", id)?, false)
            } else {
                let mut created = Map::new();
                created.insert("title".into(), Value::String(slice_utf16(&message, 40)));
                created.insert("agentId".into(), Value::String(agent_id.clone()));
                if let Some(project_id) = project_id.as_deref() {
                    created.insert("projectId".into(), Value::String(project_id.into()));
                }
                (tx.put("sessions", created)?, true)
            };
            let session_id = session_record
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| "请求的记录不存在".to_string())?
                .to_string();
            let mut next_session = object(session_record);
            if let Some(project_id) = project_id.as_deref() {
                next_session.insert("projectId".into(), Value::String(project_id.into()));
            }
            next_session.insert(
                "workspace".into(),
                Value::String(workspace.to_string_lossy().into_owned()),
            );
            next_session.insert("accessMode".into(), Value::String(access_mode.clone()));
            next_session.insert("computerMode".into(), Value::Bool(computer_mode));
            next_session.insert("updatedAt".into(), json!(now));
            let session_record = tx.put("sessions", next_session)?;

            let run_id = Uuid::new_v4().to_string();
            let attachment_ids = attachments
                .iter()
                .filter_map(|record| record.get("id").and_then(Value::as_str))
                .map(|id| Value::String(id.into()))
                .collect::<Vec<_>>();
            let mut run = Map::new();
            run.insert("id".into(), Value::String(run_id.clone()));
            run.insert("sessionId".into(), Value::String(session_id.clone()));
            if let Some(project_id) = project_id.as_deref() {
                run.insert("projectId".into(), Value::String(project_id.into()));
            }
            run.insert("agentId".into(), Value::String(agent_id.clone()));
            run.insert(
                "providerId".into(),
                Value::String(prepared.provider_id.clone()),
            );
            run.insert("model".into(), Value::String(model.clone()));
            run.insert(
                "workspace".into(),
                Value::String(workspace.to_string_lossy().into_owned()),
            );
            run.insert("executionMode".into(), Value::String(execution_mode.clone()));
            run.insert("accessMode".into(), Value::String(access_mode.clone()));
            run.insert(
                "computerMode".into(),
                Value::Bool(if kind == "subtask" {
                    false
                } else {
                    computer_mode
                }),
            );
            run.insert("status".into(), Value::String("queued".into()));
            run.insert("input".into(), Value::String(message.clone()));
            run.insert("output".into(), Value::String(String::new()));
            run.insert("error".into(), Value::String(String::new()));
            run.insert("steps".into(), json!(0));
            run.insert("tokens".into(), json!(0));
            run.insert("cost".into(), json!(0));
            run.insert("startedAt".into(), json!(0));
            run.insert("endedAt".into(), json!(0));
            run.insert("checkpoint".into(), json!([]));
            run.insert("pending".into(), json!([]));
            run.insert("agent".into(), agent.clone());
            run.insert("provider".into(), provider.clone());
            run.insert("settings".into(), settings.clone());
            run.insert("kind".into(), Value::String(kind.clone()));
            if let Some(definition) = prepared.definition.clone() {
                run.insert("definition".into(), definition);
            }
            run.insert("nodeIndex".into(), json!(0));
            run.insert("nodeResults".into(), json!({}));
            run.insert("citations".into(), json!([]));
            run.insert(
                "breakpoints".into(),
                Value::Array(
                    prepared
                        .breakpoints
                        .iter()
                        .cloned()
                        .map(Value::String)
                        .collect(),
                ),
            );
            run.insert(
                "attachments".into(),
                Value::Array(attachment_ids.clone()),
            );
            run.insert(
                "files".into(),
                Value::Array(
                    prepared
                        .files
                        .iter()
                        .cloned()
                        .map(Value::String)
                        .collect(),
                ),
            );
            run.insert("route".into(), prepared.task.clone());
            run.insert("routeNote".into(), Value::String(prepared.route_note.clone()));
            let run = tx.put("runs", run)?;

            let mut user_message = Map::new();
            user_message.insert("sessionId".into(), Value::String(session_id));
            user_message.insert("runId".into(), Value::String(run_id.clone()));
            user_message.insert("role".into(), Value::String("user".into()));
            user_message.insert("content".into(), Value::String(message.clone()));
            user_message.insert("citations".into(), json!([]));
            user_message.insert("attachments".into(), Value::Array(attachment_ids));
            if !prepared.files.is_empty() {
                let files = prepared
                    .files
                    .iter()
                    .map(|id| {
                        let file = tx.get("files", id).ok().flatten();
                        json!({
                            "id": file.as_ref().and_then(|record| record.get("id")).and_then(Value::as_str).unwrap_or(id),
                            "name": file.as_ref().and_then(|record| record.get("name")).and_then(Value::as_str).unwrap_or("文件"),
                            "characters": file.as_ref().and_then(|record| record.get("characters")).and_then(Value::as_i64).unwrap_or(0)
                        })
                    })
                    .collect::<Vec<_>>();
                user_message.insert("files".into(), Value::Array(files));
            }
            tx.put("messages", user_message)?;

            if let Some(key) = request_key.as_deref() {
                let mut request = Map::new();
                request.insert("id".into(), Value::String(key.into()));
                request.insert("runId".into(), Value::String(run_id.clone()));
                request.insert("fingerprint".into(), Value::String(fingerprint.clone()));
                tx.put("requests", request)?;
            }
            Ok((run, session_record, created_session))
        })?;

        let (run, session, created_session) = result;
        let run_id = run
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "运行记录缺少 id".to_string())?;
        self.store().event(
            run_id,
            "run.queued",
            json!({
                "agent": agent.get("name").and_then(Value::as_str).unwrap_or(""),
                "model": model,
                "kind": kind
            }),
        )?;
        Ok(PreparedRunResult {
            run,
            session,
            created_session,
            workspace,
        })
    }
}

fn compose_route_note(
    task: &TaskProfile,
    access_mode: &str,
    kind: &str,
    computer_mode: bool,
    now: chrono::DateTime<Local>,
) -> String {
    let strategy = if task.execution_mode == "direct" {
        "本轮走快速路径：不要写长篇计划，不要派子智能体，不要为了探索而反复读取同一内容。直接完成当前目标，只有确实需要时才调用工具。"
    } else {
        "本轮走计划路径：只在第一次行动前给出简短计划，随后按进度增量更新，不要每一步重述整份计划。优先并行独立只读动作，写入与命令保持串行。"
    };
    let access = match access_mode {
        "full" => {
            "本轮是完全权限：审批自动通过，文件工具和命令工作目录可以使用工作区外的绝对路径。只修改用户明确要求的位置，不要主动碰系统目录或凭据文件。"
        }
        "root" => {
            "本轮是手机完全权限：审批自动通过，文件与命令可以访问电脑总工作区及其所有对话子目录，但不能离开总工作区。"
        }
        "workspace" => {
            "本轮是部分权限：审批自动通过，但所有文件读写都必须留在当前工作区内；工作区外的绝对路径会被拒绝，命令执行工具不提供。"
        }
        _ => "",
    };
    let today = format!(
        "{}年{}月{}日星期{}",
        now.year(),
        now.month(),
        now.day(),
        weekday_cn(now.weekday())
    );
    let primary = if task.needs_fresh_info {
        format!(
            "今天是 {today}。用户问的是最新/实时信息。先调用 builtin_web_search（新鲜度选 day 或 week）拿来源，再基于结果回答；结论要带完整链接。搜不到就直说搜不到，禁止凭记忆编造「今天发生了什么」。"
        )
    } else if task.needs_image {
        "用户要一张图：直接调用 builtin_image_generate 出图，不要用 Markdown、SVG 或文字描述代替图片。"
            .into()
    } else {
        strategy.into()
    };
    let computer = if kind == "subtask" {
        ""
    } else if computer_mode {
        "Computer Ctrl 已由用户开启：确实需要桌面或浏览器操作时，按需模式下先加载「电脑控制」分组，再调用 builtin_computer；每个操作批次仍走风险审批。网页任务必须使用 surface=browser（action=open、url 或 open_url/navigate），不要把桌面 Edge 当成网页操控通道；用户要打开某个软件但名称或安装状态不确定时，先 observe view=software（可用 query 搜索），再按返回的准确名称 open_app；view=apps 只列正在运行的软件；需要查看已接入的控制引擎和本机 CLI 适配器时用 view=adapters。无障碍树缺目标时才用 view=visual：优先选返回的 candidateId，其次 cell，必要时用 frameId + region/candidateId 放大；返回的 workspaceImagePath 可交给 builtin_inspect_image 做视觉定位，act 的 target 用 {frameId,candidateId}、{frameId,cell} 或 {zoomId,cell}，没有语义后置条件时用 expect.property=visual_changed。优先 observe 后 act，并验证结果。"
    } else {
        "Computer Ctrl 当前关闭：用户明确要求控制电脑，或任务必须通过桌面应用、网页交互才能完成时，先加载「电脑控制」分组并调用 builtin_computer_request 说明原因与目标；批准后再调用 builtin_computer。不要假装已经操作。"
    };
    [primary, access.into(), computer.into()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn estimate_route_tokens(value: &str) -> f64 {
    (value.len() as f64 / 2.0).ceil()
}

fn weekday_cn(weekday: Weekday) -> &'static str {
    match weekday {
        Weekday::Mon => "一",
        Weekday::Tue => "二",
        Weekday::Wed => "三",
        Weekday::Thu => "四",
        Weekday::Fri => "五",
        Weekday::Sat => "六",
        Weekday::Sun => "日",
    }
}

fn apply_auto_route(
    store: &Store,
    result: &mut PreparedRunResult,
    auto: &AutoRoute,
    task: &TaskProfile,
) -> Result<()> {
    let picked = auto
        .provider
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let considered = auto
        .ranked
        .iter()
        .filter_map(|item| item.provider.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .collect::<Vec<_>>();
    let others = considered
        .iter()
        .filter(|id| id.as_str() != picked)
        .cloned()
        .collect::<Vec<_>>();
    let mut run = object(result.run.clone());
    if !others.is_empty() {
        let mut settings = run
            .get("settings")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let existing = settings
            .get("fallback")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut fallback = others
            .iter()
            .cloned()
            .map(Value::String)
            .collect::<Vec<_>>();
        fallback.extend(existing);
        settings.insert("fallback".into(), Value::Array(fallback));
        run.insert("settings".into(), Value::Object(settings));
        result.run = store.put("runs", run)?;
    }
    let run_id = result.run.get("id").and_then(Value::as_str).unwrap_or("");
    let picked_notes = auto
        .ranked
        .iter()
        .find(|item| item.provider.get("id").and_then(Value::as_str) == Some(picked.as_str()))
        .map(|item| item.notes.clone())
        .unwrap_or_default();
    let ranking = auto
        .ranked
        .iter()
        .take(6)
        .map(|item| {
            json!({
                "id": item.provider.get("id").cloned().unwrap_or(Value::Null),
                "model": item.provider.get("model").cloned().unwrap_or(Value::Null),
                "score": item.score,
                "notes": item.notes
            })
        })
        .collect::<Vec<_>>();
    store.event(
        run_id,
        "route.auto",
        json!({
            "picked": picked,
            "model": auto.provider.get("model").cloned().unwrap_or(Value::Null),
            "considered": considered,
            "paidFallback": auto.using_paid_fallback,
            "billing": if auto.using_paid_fallback { "user-model" } else { "free" },
            "task": describe_task(task),
            "kind": task.kind,
            "difficulty": task.difficulty,
            "needsTools": task.needs_tools,
            "needsVision": task.needs_vision,
            "tokens": task.tokens,
            "pickedWhy": picked_notes,
            "ranking": ranking,
            "rule": if auto.using_paid_fallback {
                "免费池没有可用端点：改用用户已启用且 Key 已就位的模型，按用户降级顺序与任务评分选择"
            } else {
                "先按任务与能力过滤（看图 / 窗口）；FreeLLMAPI 首次优先，失败后优先 Agnes 3.0、Agnes 2.5，再降级到其他免费端点"
            }
        }),
    )?;
    Ok(())
}

pub fn fingerprint(name: &str, value: &Value) -> Result<String> {
    let canonical = match value {
        Value::Object(input) => {
            let mut keys = input.keys().collect::<Vec<_>>();
            keys.sort();
            let mut sorted = Map::new();
            for key in keys {
                sorted.insert(key.clone(), input[key].clone());
            }
            Value::Object(sorted)
        }
        other => other.clone(),
    };
    let digest = Sha256::digest(
        format!(
            "{name}{}",
            serde_json::to_string(&canonical).map_err(|error| error.to_string())?
        )
        .as_bytes(),
    );
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn create_session_workspace(
    root: impl AsRef<std::path::Path>,
    message: &str,
) -> Result<PathBuf> {
    let root = root.as_ref();
    fs::create_dir_all(root).map_err(|error| error.to_string())?;
    let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
    let suffix = Uuid::new_v4().simple().to_string();
    let target = root.join(format!(
        "{stamp}-{}-{}",
        workspace_slug(message),
        &suffix[..6]
    ));
    fs::create_dir(&target).map_err(|error| error.to_string())?;
    Ok(target)
}

fn workspace_slug(message: &str) -> String {
    let normalized = message.nfkc().collect::<String>();
    let sanitized = normalized
        .chars()
        .map(|character| {
            if matches!(
                character,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
            ) || character <= '\u{1f}'
                || character.is_whitespace()
            {
                ' '
            } else {
                character
            }
        })
        .collect::<String>();
    let collapsed = sanitized.split_whitespace().collect::<Vec<_>>().join("-");
    let trimmed = collapsed.trim_matches(|character| matches!(character, '.' | '-'));
    // ponytail: stop before a UTF-16 boundary instead of splitting a surrogate pair.
    let slug = slice_utf16(trimmed, 28);
    if slug.is_empty() {
        "新对话".into()
    } else {
        slug
    }
}

fn check_workspace(input: &str) -> Result<String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err("请填写工作目录的完整路径".into());
    }
    let absolute = std::path::absolute(raw).map_err(|error| error.to_string())?;
    if !absolute.exists() {
        return Err(format!("这个路径不存在：{}", absolute.display()));
    }
    let metadata =
        fs::metadata(&absolute).map_err(|_| format!("读不到这个路径：{}", absolute.display()))?;
    if !metadata.is_dir() {
        return Err(format!("这不是一个文件夹：{}", absolute.display()));
    }
    if absolute
        .parent()
        .is_none_or(|parent| parent == absolute.as_path())
    {
        return Err("不能把整个盘（根目录）当工作区，请选一个具体的项目文件夹".into());
    }
    Ok(absolute.to_string_lossy().into_owned())
}

fn access_mode(value: Option<&str>, fallback: &str) -> Result<String> {
    let value = value.filter(|value| !value.is_empty()).unwrap_or(fallback);
    if matches!(value, "ask" | "workspace" | "root" | "full") {
        Ok(value.into())
    } else {
        Err("权限模式只能是 ask、workspace、root 或 full".into())
    }
}

fn validate_text(value: &str, name: &str, max: usize) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || value.encode_utf16().count() > max {
        return Err(format!("{name}须为 1–{max} 个字符"));
    }
    Ok(trimmed.into())
}

fn slice_utf16(value: &str, max: usize) -> String {
    let mut output = String::new();
    let mut length = 0;
    for character in value.chars() {
        let size = character.len_utf16();
        if length + size > max {
            break;
        }
        output.push(character);
        length += size;
    }
    output
}

fn object(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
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
    use crate::router::FREE_AUTO;
    use core_store_rs::Store;

    fn runtime() -> (PathBuf, Runtime) {
        let directory =
            std::env::temp_dir().join(format!("nexcore-runtime-create-{}", Uuid::new_v4()));
        let workspace = directory.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let store = Store::open(&directory).unwrap();
        let mut provider = Map::new();
        provider.insert("id".into(), json!("provider-local"));
        provider.insert("name".into(), json!("Local"));
        provider.insert("model".into(), json!("test-model"));
        provider.insert("baseUrl".into(), json!("http://127.0.0.1:9/v1"));
        provider.insert("enabled".into(), json!(true));
        provider.insert("capabilities".into(), json!(["chat"]));
        store.put("providers", provider).unwrap();
        (
            directory,
            Runtime::from_store_at(store, workspace, true, 1_000).unwrap(),
        )
    }

    fn prepared() -> PreparedRun {
        PreparedRun {
            message: "  新建一个跨语言运行  ".into(),
            session_id: None,
            project_id: None,
            agent_id: None,
            provider_id: "provider-local".into(),
            provider: json!({"id": "provider-local", "model": "test-model"}),
            kind: None,
            task: json!({"kind": "chat", "executionMode": "direct", "needsTools": false}),
            route_note: "直接完成".into(),
            access_mode: None,
            computer_mode: None,
            attachments: vec![],
            files: vec![],
            breakpoints: vec![],
            definition: None,
            workspace: None,
            request_key: Some("request-create".into()),
            fingerprint_source: json!({"message": "新建一个跨语言运行"}),
        }
    }

    #[test]
    fn creates_session_run_message_and_idempotency_record() {
        let (directory, runtime) = runtime();
        let created = runtime.enqueue_prepared(prepared()).unwrap();
        assert!(created.created_session);
        assert!(created.workspace.starts_with(runtime.workspace()));
        assert_eq!(created.run["status"], json!("queued"));
        assert_eq!(created.run["input"], json!("新建一个跨语言运行"));
        assert_eq!(created.session["agentId"], json!("assistant"));
        assert_eq!(
            runtime
                .store()
                .get("requests", "request-create")
                .unwrap()
                .unwrap()["runId"],
            created.run["id"]
        );
        let messages = runtime.store().list("messages").unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["content"], json!("新建一个跨语言运行"));
        assert_eq!(
            runtime
                .store()
                .trace(created.run["id"].as_str().unwrap(), 0)
                .unwrap()
                .len(),
            1
        );
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn idempotent_replay_returns_the_same_run_and_rejects_changed_input() {
        let (directory, runtime) = runtime();
        let first = runtime.enqueue_prepared(prepared()).unwrap();
        let replay = runtime.enqueue_prepared(prepared()).unwrap();
        assert_eq!(replay.run["id"], first.run["id"]);
        assert_eq!(runtime.store().list("runs").unwrap().len(), 1);
        assert_eq!(runtime.store().list("messages").unwrap().len(), 1);

        let mut changed = prepared();
        changed.fingerprint_source = json!({"message": "不同内容"});
        assert_eq!(
            runtime.enqueue_prepared(changed).err().unwrap(),
            "同一幂等键不能提交不同内容"
        );
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn routed_auto_run_records_fallback_chain_and_route_notes() {
        let (directory, runtime) = runtime();
        for (id, model, window) in [
            ("agnes3", "agnes-3.0-flash", 512_000),
            ("agnes25", "agnes-2.5-flash", 16_000),
        ] {
            let mut provider = Map::new();
            provider.insert("id".into(), json!(id));
            provider.insert("name".into(), json!(id));
            provider.insert("model".into(), json!(model));
            provider.insert("baseUrl".into(), json!("http://127.0.0.1:9/v1"));
            provider.insert("keyEnv".into(), json!(""));
            provider.insert("builtin".into(), json!(false));
            provider.insert("enabled".into(), json!(true));
            provider.insert("capabilities".into(), json!(["chat"]));
            provider.insert("inputPrice".into(), json!(0));
            provider.insert("outputPrice".into(), json!(0));
            provider.insert("contextWindow".into(), json!(window));
            runtime.store().put("providers", provider).unwrap();
        }
        let created = runtime
            .create_routed(
                RoutedRunRequest {
                    message: "你好".into(),
                    session_id: None,
                    project_id: None,
                    agent_id: None,
                    requested_provider: Some(FREE_AUTO.into()),
                    kind: None,
                    attachments: vec![],
                    files: vec![],
                    breakpoints: vec![],
                    definition: None,
                    workspace: None,
                    access_mode: None,
                    computer_mode: None,
                    request_key: Some("routed-auto".into()),
                    fingerprint_source: json!({"message": "你好", "providerId": FREE_AUTO}),
                },
                |_| false,
            )
            .unwrap();
        assert_eq!(created.run["providerId"], json!("agnes3"));
        assert!(
            created.run["settings"]["fallback"]
                .as_array()
                .unwrap()
                .contains(&json!("agnes25"))
        );
        assert!(
            created.run["routeNote"]
                .as_str()
                .unwrap()
                .contains("Computer Ctrl 当前关闭")
        );
        let events = runtime
            .store()
            .trace(created.run["id"].as_str().unwrap(), 0)
            .unwrap();
        assert!(
            events
                .iter()
                .any(|event| event["type"] == json!("run.queued"))
        );
        let auto = events
            .iter()
            .find(|event| event["type"] == json!("route.auto"))
            .expect("route.auto");
        assert_eq!(auto["data"]["picked"], json!("agnes3"));
        assert_eq!(auto["data"]["paidFallback"], json!(false));
        drop(runtime);
        fs::remove_dir_all(directory).unwrap();
    }
}
