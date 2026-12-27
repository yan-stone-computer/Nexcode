use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use encoding_rs::{GB18030, UTF_8};
use regex::Regex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use url::Url;
use uuid::Uuid;

use crate::network_tools;
use crate::tool::{ToolExecution, ToolExecutor};

static HTML_SLIDE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)data-slide(?:=|\s|>)|class\s*=\s*["'][^"']*\bslide\b"#).expect("html slide")
});
static LINE_SPLIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n").expect("line split"));
static FILE_SPLIT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[,\n，、\s]+").expect("file split"));
static HTML_TAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)<(/?)([a-zA-Z][\w-]*)([^>]*)>"#).expect("html tag"));
static SCRIPT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<script([^>]*)>([\s\S]*?)</script>").expect("script"));
static ID_ATTR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\bid\s*=\s*["']([^"']+)["']"#).expect("id"));
static CLASS_ATTR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\bclass\s*=\s*["']([^"']+)["']"#).expect("class"));
static GET_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"getElementById\(\s*["']([^"']+)["']\s*\)"#).expect("get id"));
static QUERY_SELECTOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"querySelector(?:All)?\(\s*["']([^"']+)["']\s*\)"#).expect("query selector")
});
static HTML_REF: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)(?:src|href)\s*=\s*["']([^"']+)["']"#).expect("ref"));

pub struct WorkspaceToolExecutor {
    root: PathBuf,
    allow_external: bool,
    allow_inside_absolute: bool,
    shell_enabled: bool,
    network_enabled: bool,
    allow_private_network: bool,
    search_base: String,
    search_key: String,
}

impl WorkspaceToolExecutor {
    pub fn new(
        root: impl Into<PathBuf>,
        allow_external: bool,
        allow_inside_absolute: bool,
        shell_enabled: bool,
    ) -> Self {
        Self {
            root: root.into(),
            allow_external,
            allow_inside_absolute,
            shell_enabled,
            network_enabled: false,
            allow_private_network: false,
            search_base: "https://api.exa.ai".into(),
            search_key: String::new(),
        }
    }

    pub fn with_network(mut self, enabled: bool, allow_private: bool) -> Self {
        self.network_enabled = enabled;
        self.allow_private_network = allow_private;
        self
    }

    pub fn with_search(mut self, base_url: impl Into<String>, api_key: impl Into<String>) -> Self {
        self.search_base = base_url.into();
        self.search_key = api_key.into();
        self
    }

    fn safe_path(&self, asked: &str) -> std::result::Result<PathBuf, String> {
        let root = fs::canonicalize(&self.root).map_err(|error| error.to_string())?;
        let raw = Path::new(asked);
        if asked.is_empty() || asked == "." {
            return Ok(root);
        }
        if raw.is_absolute() {
            if !self.allow_external && !self.allow_inside_absolute {
                return Err("仅允许工作区相对路径".into());
            }
            let path =
                fs::canonicalize(raw).map_err(|_| format!("工作区里没有这个路径：{asked}"))?;
            if (self.allow_inside_absolute || !self.allow_external) && !path.starts_with(&root) {
                return Err("路径越出工作区".into());
            }
            validate_parts(&path)?;
            return Ok(path);
        }
        if asked.contains(':') || asked.starts_with('\\') {
            return Err("仅允许工作区相对路径".into());
        }
        let joined = root.join(raw);
        validate_relative(&root, &joined)?;
        let path = fs::canonicalize(&joined).map_err(|_| {
            format!("工作区里没有这个路径：{asked}。要看目录里到底有什么，请用 builtin_list_files")
        })?;
        if !path.starts_with(&root) {
            return Err("路径越出工作区".into());
        }
        Ok(path)
    }

    fn write_path(&self, asked: &str) -> std::result::Result<PathBuf, String> {
        let root = fs::canonicalize(&self.root).map_err(|error| error.to_string())?;
        let raw = Path::new(asked);
        if asked.trim().is_empty() {
            return Err("缺少文件路径".into());
        }
        let target = if raw.is_absolute() {
            if !self.allow_external && !self.allow_inside_absolute {
                return Err("仅允许工作区相对路径".into());
            }
            let absolute = std::path::absolute(raw).map_err(|error| error.to_string())?;
            if (self.allow_inside_absolute || !self.allow_external) && !absolute.starts_with(&root)
            {
                return Err("路径越出工作区".into());
            }
            validate_parts(&absolute)?;
            absolute
        } else {
            if asked.contains(':') || asked.starts_with('\\') {
                return Err("仅允许工作区相对路径".into());
            }
            let target = root.join(raw);
            validate_relative(&root, &target)?;
            target
        };
        if target.is_dir() {
            return Err(format!(
                "{asked} 是一个目录。请给出文件路径，例如 {}/index.html",
                asked.trim_end_matches(['/', '\\'])
            ));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        Ok(target)
    }
}

#[async_trait]
impl ToolExecutor for WorkspaceToolExecutor {
    async fn execute(
        &self,
        _run: &Value,
        tool: &Value,
        args: &Map<String, Value>,
    ) -> ToolExecution {
        let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
        let output = match name {
            "builtin_list_files" => {
                list_files(self, args.get("path").and_then(Value::as_str).unwrap_or(""))
            }
            "builtin_read_file" => read_file(
                self,
                args.get("path").and_then(Value::as_str).unwrap_or(""),
                args.get("offset").and_then(Value::as_f64),
                args.get("limit").and_then(Value::as_f64),
            ),
            "builtin_write_file" => write_file(
                self,
                args.get("path").and_then(Value::as_str).unwrap_or(""),
                args.get("content").and_then(Value::as_str).unwrap_or(""),
                args.get("append").and_then(Value::as_bool) == Some(true),
            ),
            "builtin_edit_file" => edit_file(
                self,
                args.get("path").and_then(Value::as_str).unwrap_or(""),
                args.get("oldText").and_then(Value::as_str).unwrap_or(""),
                args.get("newText").and_then(Value::as_str).unwrap_or(""),
            ),
            "builtin_code_check" => code_check(
                self,
                args.get("path").and_then(Value::as_str).unwrap_or(""),
                args.get("text").and_then(Value::as_str).unwrap_or(""),
                args.get("language")
                    .and_then(Value::as_str)
                    .unwrap_or("auto"),
            ),
            "builtin_render_preview" => {
                render_preview(
                    self,
                    args.get("path").and_then(Value::as_str).unwrap_or(""),
                    args.get("out").and_then(Value::as_str),
                    args.get("width").and_then(Value::as_f64),
                    args.get("height").and_then(Value::as_f64),
                    args.get("timeMs").and_then(Value::as_f64),
                )
                .await
            }
            "builtin_review_rules" => Ok(review_rules(
                args.get("files").and_then(Value::as_str).unwrap_or(""),
            )),
            "builtin_git_diff" => {
                git_diff(
                    self,
                    args.get("scope").and_then(Value::as_str).unwrap_or(""),
                )
                .await
            }
            "builtin_run_command" => {
                if !self.shell_enabled {
                    Err("命令执行没有开启。它按设计默认关闭：本机没有系统级沙箱，开了就等于把整台机器交给模型。要开就在设置 → 隐私与网络里打开「允许在工作区运行命令」".into())
                } else {
                    run_command(
                        self,
                        args.get("command").and_then(Value::as_str).unwrap_or(""),
                        args.get("cwd").and_then(Value::as_str),
                        args.get("timeoutMs").and_then(Value::as_f64),
                    )
                    .await
                }
            }
            "builtin_web_fetch" => {
                if !self.network_enabled {
                    Err("抓取网页需要先打开「允许外部网络」（设置 → 隐私与网络）".into())
                } else {
                    network_tools::fetch(
                        args.get("url").and_then(Value::as_str).unwrap_or(""),
                        args.get("maxCharacters").and_then(Value::as_f64),
                        self.allow_private_network,
                    )
                    .await
                }
            }
            "builtin_web_search" => {
                if !self.network_enabled {
                    Err("联网搜索需要先打开「允许外部网络」（设置 → 隐私与网络）".into())
                } else {
                    let key = if self.search_key.is_empty() {
                        std::env::var("NEXCORE_SEARCH_KEY")
                            .ok()
                            .filter(|key| !key.is_empty())
                            .or_else(|| std::env::var("EXA_API_KEY").ok())
                            .unwrap_or_default()
                    } else {
                        self.search_key.clone()
                    };
                    network_tools::search(
                        &self.search_base,
                        &key,
                        args.get("query").and_then(Value::as_str).unwrap_or(""),
                        args.get("count").and_then(Value::as_f64),
                        args.get("freshness")
                            .and_then(Value::as_str)
                            .unwrap_or("any"),
                        args.get("domains").and_then(Value::as_str).unwrap_or(""),
                    )
                    .await
                }
            }
            _ => Err(format!("工具「{name}」尚未接入 Rust 工作区执行器")),
        };
        ToolExecution {
            output: match output {
                Ok(value) => value,
                Err(error) => json!({"error": error}),
            },
            duration_ms: 0,
        }
    }
}

async fn render_preview(
    executor: &WorkspaceToolExecutor,
    requested_path: &str,
    requested_out: Option<&str>,
    requested_width: Option<f64>,
    requested_height: Option<f64>,
    requested_time: Option<f64>,
) -> std::result::Result<Value, String> {
    let input = executor.safe_path(requested_path)?;
    if !matches!(
        input
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("")
            .to_lowercase()
            .as_str(),
        "html" | "htm" | "svg"
    ) {
        return Err("只能渲染工作区里的 .html / .htm / .svg 文件".into());
    }
    let width = requested_width
        .filter(|value| value.is_finite())
        .filter(|value| *value != 0.0)
        .unwrap_or(1200.0)
        .clamp(320.0, 2400.0)
        .floor() as u64;
    let height = requested_height
        .filter(|value| value.is_finite())
        .filter(|value| *value != 0.0)
        .unwrap_or(800.0)
        .clamp(240.0, 1600.0)
        .floor() as u64;
    let time_ms = requested_time
        .filter(|value| value.is_finite())
        .unwrap_or(0.0)
        .clamp(0.0, 600_000.0)
        .floor() as u64;
    let requested_out = requested_out
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("preview-{}.png", now_ms()));
    if !requested_out.to_lowercase().ends_with(".png") {
        return Err("输出文件必须是 .png".into());
    }
    let output = executor.write_path(&requested_out)?;
    let browser = headless_browser().ok_or_else(|| {
        "本机没有找到 Edge / Chrome / Chromium，无法无头渲染。请安装浏览器，或手动提供截图后用 builtin_inspect_image 检查。"
            .to_string()
    })?;
    let input_url =
        Url::from_file_path(&input).map_err(|_| "无法把输入文件转成 URL".to_string())?;
    let mut command = Command::new(&browser);
    command.args([
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--no-first-run",
        "--disable-extensions",
        &format!("--window-size={width},{height}"),
    ]);
    if time_ms > 0 {
        command.arg(format!("--virtual-time-budget={time_ms}"));
    }
    command
        .arg(format!("--screenshot={}", output.to_string_lossy()))
        .arg(input_url.as_str())
        .current_dir(&executor.root)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = command.spawn().map_err(|error| error.to_string())?;
    let result = match tokio::time::timeout(Duration::from_secs(60), child.wait_with_output()).await
    {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => return Err(format!("无头浏览器渲染失败：{error}")),
        Err(_) => return Err("无头浏览器渲染超时".into()),
    };
    if !result.status.success() {
        let detail = String::from_utf8_lossy(&result.stderr)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(300)
            .collect::<String>();
        return Err(format!(
            "无头浏览器渲染失败{}",
            if detail.is_empty() {
                "，请检查页面是否有语法错误或路径问题".into()
            } else {
                format!("：{detail}")
            }
        ));
    }
    let bytes = fs::metadata(&output)
        .map_err(|_| "浏览器没有写出截图文件".to_string())?
        .len();
    if bytes == 0 {
        return Err("浏览器没有写出截图文件（0 字节）".into());
    }
    let workspace = fs::canonicalize(&executor.root).map_err(|error| error.to_string())?;
    Ok(json!({
        "input": if Path::new(requested_path).is_absolute() {
            input.to_string_lossy().into_owned()
        } else {
            input.strip_prefix(&workspace).unwrap_or(&input).to_string_lossy().into_owned()
        },
        "output": if Path::new(&requested_out).is_absolute() {
            output.to_string_lossy().into_owned()
        } else {
            output.strip_prefix(&workspace).unwrap_or(&output).to_string_lossy().into_owned()
        },
        "width": width,
        "height": height,
        "timeMs": time_ms,
        "bytes": bytes,
        "browser": browser.to_string_lossy(),
        "note": "截图已落在工作区。请用 builtin_inspect_image 检查它，并按反馈修正；不要跳过视觉质检。"
    }))
}

fn headless_browser() -> Option<PathBuf> {
    let mut candidates = vec![std::env::var_os("NEXCORE_BROWSER_PATH").map(PathBuf::from)];
    for key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(root) = std::env::var_os(key).map(PathBuf::from) {
            candidates.push(Some(
                root.join("Microsoft")
                    .join("Edge")
                    .join("Application")
                    .join("msedge.exe"),
            ));
            candidates.push(Some(
                root.join("Google")
                    .join("Chrome")
                    .join("Application")
                    .join("chrome.exe"),
            ));
        }
    }
    candidates.extend(
        [
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/microsoft-edge",
        ]
        .into_iter()
        .map(|path| Some(PathBuf::from(path))),
    );
    candidates
        .into_iter()
        .flatten()
        .find(|candidate| candidate.is_file())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn review_rules(requested_files: &str) -> Value {
    let files = FILE_SPLIT
        .split(requested_files)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    let languages = files
        .iter()
        .filter_map(|file| file.rsplit('.').next())
        .map(str::to_lowercase)
        .filter(|language| !language.is_empty() && seen.insert(language.clone()))
        .collect::<Vec<_>>();
    json!({
        "files": files,
        "languages": languages,
        "checks": [
            {
                "id": "syntax",
                "title": "语法与接线",
                "how": "对每个改动的文件跑 builtin_code_check：语法、内联脚本与样式、脚本点名的 id/class、引用的本地文件是否存在"
            },
            {
                "id": "diff-scope",
                "title": "覆盖全部改动文件",
                "how": "先列出这一轮改过的每一个文件，逐个审完再下结论；「挑几个看」是漏报的头号原因"
            },
            {
                "id": "reproduce",
                "title": "能复现的才叫问题",
                "how": "给出触发路径或最小输入；说不清触发条件的标「待确认」，不要报成缺陷"
            }
        ],
        "rules": [
            {"id": "npe", "title": "空指针 / 未定义", "why": "上线后最直接的崩溃来源", "how": "取值前判空，或让类型系统替你保证；可选链与断言不是同一件事"},
            {"id": "thread-safety", "title": "线程安全与并发共享状态", "why": "偶发、难复现、最难查", "how": "共享可变状态要么加锁要么不可变；异步回调里改共享变量要说明谁保证顺序"},
            {"id": "injection", "title": "注入（SQL / 命令 / 模板 / XSS）", "why": "安全底线，一条就能出事", "how": "参数化查询、白名单校验、输出转义；拼接字符串的地方逐处看"},
            {"id": "bounds", "title": "越界与长度假设", "why": "边界数据一来就崩", "how": "数组下标、切片范围、循环上界都要有明确来源"},
            {"id": "resource", "title": "资源与句柄泄漏", "why": "长跑进程里迟早拖死", "how": "文件、连接、定时器都要有释放路径；异常分支也要释放"},
            {"id": "error-swallow", "title": "错误被吞掉", "why": "出问题时没有线索", "how": "catch 里空着、只打日志不处理、把异常转成默认值，都要问一句「这样失败看得见吗」"},
            {"id": "validation", "title": "信任边界的输入校验", "why": "外部输入永远不可信", "how": "网络、文件、环境变量、用户输入到达内部之前必须校验，并给出可理解的错误"},
            {"id": "secrets", "title": "敏感信息与日志", "why": "一次泄露不可回滚", "how": "密钥不落日志、不返回前端；报错不回显凭据；调试输出上线前清掉"},
            {"id": "regression", "title": "改动是否破坏既有约束", "why": "修一个坏三个", "how": "看被改函数的所有调用方，而不是只看 diff 那一块"}
        ],
        "note": format!(
            "逐项过完后按【严重度 / 位置（文件:行）/ 问题 / 证据或触发方式 / 修法】输出。只报真问题：说不清触发条件的标「待确认」。{}",
            if requested_files.trim().is_empty() {
                " 这次没给文件：先列出改动清单，再来取规则。"
            } else {
                ""
            }
        )
    })
}

async fn git_diff(
    executor: &WorkspaceToolExecutor,
    requested_scope: &str,
) -> std::result::Result<Value, String> {
    let scope = if requested_scope == "staged" {
        "staged"
    } else {
        "workspace"
    };
    let workspace = fs::canonicalize(&executor.root).map_err(|error| error.to_string())?;
    if git_text(&workspace, &["rev-parse", "--show-toplevel"])
        .await
        .is_err()
    {
        return Err(
            "当前工作区不是 Git 仓库，无法读取变更；可以直接把要审的文件路径交给内置审核员".into(),
        );
    }
    let has_head = git_text(&workspace, &["rev-parse", "--verify", "HEAD"])
        .await
        .is_ok();
    let diff_args = if scope == "staged" {
        vec![
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--unified=3",
        ]
    } else if has_head {
        vec![
            "diff",
            "HEAD",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--unified=3",
        ]
    } else {
        vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--unified=3",
        ]
    };
    let name_args = diff_args
        .iter()
        .copied()
        .filter(|item| {
            !matches!(
                *item,
                "--no-ext-diff" | "--no-textconv" | "--no-color" | "--unified=3"
            )
        })
        .chain(["--name-only"])
        .collect::<Vec<_>>();
    let raw_diff = git_text(&workspace, &diff_args).await?;
    let tracked_text = git_text(&workspace, &name_args).await?;
    let untracked_text = if scope == "workspace" {
        git_text(&workspace, &["ls-files", "--others", "--exclude-standard"]).await?
    } else {
        String::new()
    };
    let tracked = lines(&tracked_text);
    let untracked = lines(&untracked_text);
    let mut seen = HashSet::new();
    let files = tracked
        .iter()
        .chain(&untracked)
        .filter(|file| seen.insert((*file).clone()))
        .cloned()
        .collect::<Vec<_>>();
    let truncated = raw_diff.encode_utf16().count() > 100_000;
    Ok(json!({
        "scope": scope,
        "files": files,
        "untracked": untracked,
        "diff": if truncated {
            slice_utf16_limit(&raw_diff, 100_000)
        } else {
            raw_diff
        },
        "truncated": truncated,
        "note": if truncated {
            "diff 过长，只返回前 100000 字符；按返回的文件清单分批读取未覆盖文件。"
        } else {
            "这是当前工作区的真实 Git 变更。审核时先覆盖全部 files，再给行级结论。"
        }
    }))
}

async fn git_text(directory: &Path, args: &[&str]) -> std::result::Result<String, String> {
    let mut command = Command::new("git");
    command
        .current_dir(directory)
        .kill_on_drop(true)
        .args(["-c", "core.quotepath=false"])
        .args(args)
        .env("GIT_EXTERNAL_DIFF", "")
        .env("GIT_PAGER", "cat")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = command.spawn().map_err(|error| error.to_string())?;
    let output = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
        .await
        .map_err(|_| "Git 命令超时".to_string())?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    if output.stdout.len() > 2_000_000 {
        return Err("Git 输出超过 2 MB 上限".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn lines(value: &str) -> Vec<String> {
    LINE_SPLIT
        .split(value)
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

fn slice_utf16_limit(value: &str, limit: usize) -> String {
    String::from_utf16_lossy(&value.encode_utf16().take(limit).collect::<Vec<_>>())
}

async fn run_command(
    executor: &WorkspaceToolExecutor,
    requested_command: &str,
    requested_cwd: Option<&str>,
    requested_timeout: Option<f64>,
) -> std::result::Result<Value, String> {
    let command = requested_command.trim();
    if command.is_empty() {
        return Err("command 不能为空：要跑什么就写什么，例如 node --check game.js".into());
    }
    let asked_cwd = requested_cwd.unwrap_or("");
    let directory = executor.safe_path(asked_cwd)?;
    if !directory.is_dir() {
        return Err(format!("cwd 必须是工作区内**已存在**的目录：{asked_cwd}"));
    }
    let timeout_ms = requested_timeout
        .filter(|value| value.is_finite())
        .filter(|value| *value != 0.0)
        .unwrap_or(60_000.0)
        .clamp(1_000.0, 300_000.0)
        .round() as u64;
    let workspace = fs::canonicalize(&executor.root).map_err(|error| error.to_string())?;
    let before = snapshot_tree(&directory);
    let started = Instant::now();

    let mut child = command_process(command);
    child
        .kill_on_drop(true)
        .current_dir(&directory)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in std::env::vars_os() {
        if !internal_environment(&key) {
            child.env(key, value);
        }
    }
    let mut child = match child.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Ok(command_result(
                command,
                &directory,
                &workspace,
                None,
                false,
                started,
                "".into(),
                format!("命令无法启动：{error}"),
                Vec::new(),
                timeout_ms,
            ));
        }
    };
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法读取命令 stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法读取命令 stderr".to_string())?;
    let stdout_task = tokio::spawn(read_process_output(stdout));
    let stderr_task = tokio::spawn(read_process_output(stderr));
    let (exit_code, timed_out) =
        match tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait()).await {
            Ok(Ok(status)) => (status.code().or(Some(1)), false),
            Ok(Err(_)) => {
                let _ = child.kill().await;
                (Some(1), false)
            }
            Err(_) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                (Some(1), true)
            }
        };
    let stdout = stdout_task
        .await
        .map_err(|error| format!("读取命令 stdout 失败：{error}"))?;
    let stderr = stderr_task
        .await
        .map_err(|error| format!("读取命令 stderr 失败：{error}"))?;
    let changed = changed_between(&before, &snapshot_tree(&directory), &workspace);
    Ok(command_result(
        command,
        &directory,
        &workspace,
        exit_code,
        timed_out,
        started,
        decode_text(&stdout),
        decode_text(&stderr),
        changed,
        timeout_ms,
    ))
}

fn command_process(command: &str) -> Command {
    #[cfg(windows)]
    {
        let mut process = Command::new(
            std::env::var_os("COMSPEC").unwrap_or_else(|| OsStr::new("cmd.exe").to_os_string()),
        );
        process.args(["/D", "/S", "/C", command]);
        process
    }
    #[cfg(not(windows))]
    {
        let mut process = Command::new("/bin/sh");
        process.args(["-c", command]);
        process
    }
}

fn internal_environment(key: &OsStr) -> bool {
    key.to_string_lossy()
        .to_ascii_uppercase()
        .starts_with("NEXCORE_")
}

async fn read_process_output<R>(mut reader: R) -> Vec<u8>
where
    R: AsyncRead + Unpin + Send + 'static,
{
    const LIMIT: usize = 1_000_000;
    let mut output = Vec::new();
    let mut buffer = [0_u8; 8192];
    loop {
        let count = match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(count) => count,
        };
        let remaining = LIMIT.saturating_sub(output.len());
        if remaining > 0 {
            output.extend_from_slice(&buffer[..count.min(remaining)]);
        }
    }
    output
}

#[expect(
    clippy::too_many_arguments,
    reason = "the result builder mirrors the public command receipt in one place"
)]
fn command_result(
    command: &str,
    directory: &Path,
    workspace: &Path,
    exit_code: Option<i32>,
    timed_out: bool,
    started: Instant,
    stdout: String,
    stderr: String,
    changed_files: Vec<Value>,
    timeout_ms: u64,
) -> Value {
    json!({
        "command": command,
        "cwd": if directory == workspace {
            ".".into()
        } else {
            directory
                .strip_prefix(workspace)
                .unwrap_or(directory)
                .to_string_lossy()
                .into_owned()
        },
        "exitCode": exit_code,
        "timedOut": timed_out,
        "durationMs": started.elapsed().as_millis() as i64,
        "stdout": clip_process_output(&stdout),
        "stderr": clip_process_output(&stderr),
        "changedFiles": changed_files,
        "note": if timed_out {
            format!("超过 {timeout_ms} 毫秒仍未结束，已终止。要长时间运行的东西请在回答里交给用户执行。")
        } else if exit_code == Some(0) {
            "命令成功结束（退出码 0）".into()
        } else {
            "命令以非零退出码结束：按 stderr 修，不要假设它其实成功了。".into()
        }
    })
}

fn clip_process_output(value: &str) -> String {
    let units = value.encode_utf16().collect::<Vec<_>>();
    if units.len() <= 8_000 {
        return value.into();
    }
    format!(
        "{}\n…（输出过长，已截断）",
        String::from_utf16_lossy(&units[..8_000])
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    modified: SystemTime,
    bytes: u64,
}

fn snapshot_tree(root: &Path) -> HashMap<PathBuf, FileStamp> {
    let mut files = HashMap::new();
    let mut directories = VecDeque::from([root.to_path_buf()]);
    while let Some(directory) = directories.pop_front() {
        let Ok(entries) = fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            if files.len() >= 5_000 {
                break;
            }
            let name = entry.file_name();
            if matches!(
                name.to_string_lossy().as_ref(),
                ".git" | "node_modules" | ".NexcoreWork"
            ) {
                continue;
            }
            let path = entry.path();
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            if metadata.file_type().is_symlink() {
                continue;
            }
            if metadata.is_dir() {
                directories.push_back(path);
            } else if metadata.is_file() {
                files.insert(
                    path,
                    FileStamp {
                        modified: metadata.modified().unwrap_or(UNIX_EPOCH),
                        bytes: metadata.len(),
                    },
                );
            }
        }
    }
    files
}

fn changed_between(
    before: &HashMap<PathBuf, FileStamp>,
    after: &HashMap<PathBuf, FileStamp>,
    workspace: &Path,
) -> Vec<Value> {
    after
        .iter()
        .filter(|(path, info)| before.get(*path) != Some(*info))
        .take(100)
        .map(|(path, info)| {
            json!({
                "path": path
                    .strip_prefix(workspace)
                    .map(|relative| relative.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| path.to_string_lossy().into_owned()),
                "absolute": path.to_string_lossy(),
                "added": 0,
                "removed": 0,
                "bytes": info.bytes
            })
        })
        .collect()
}

fn list_files(executor: &WorkspaceToolExecutor, asked: &str) -> std::result::Result<Value, String> {
    let directory = executor.safe_path(asked)?;
    if !directory.is_dir() {
        return Err("请选择文件夹，而不是文件".into());
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
        if entries.len() >= 200 {
            break;
        }
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let metadata = fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
        if name.starts_with('.')
            || metadata.file_type().is_symlink()
            || matches!(
                name.to_lowercase().as_str(),
                "secrets" | "credentials" | "node_modules"
            )
        {
            continue;
        }
        entries.push(json!({"name": name, "directory": metadata.is_dir()}));
    }
    Ok(json!({
        "path": if asked.is_empty() { "." } else { asked },
        "entries": entries
    }))
}

fn read_file(
    executor: &WorkspaceToolExecutor,
    asked: &str,
    offset: Option<f64>,
    limit: Option<f64>,
) -> std::result::Result<Value, String> {
    let path = executor.safe_path(asked)?;
    let metadata = fs::metadata(&path).map_err(|_| {
        format!("工作区里没有这个文件：{asked}。要看目录里到底有什么，请用 builtin_list_files")
    })?;
    if metadata.is_dir() {
        return Err(format!(
            "{asked} 是一个目录，不是文件。列目录请用 builtin_list_files"
        ));
    }
    if !metadata.is_file() {
        return Err("只能读取普通文件".into());
    }
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_lowercase();
    if matches!(
        extension.as_str(),
        "pdf" | "docx" | "doc" | "pptx" | "ppt" | "xlsx" | "xls" | "odt" | "odp" | "ods"
    ) {
        return Err("PDF/Office 文档转换器尚未接入 Rust 工作区执行器".into());
    }
    if metadata.len() > 1_000_000 {
        return Err("普通文本文件不得超过 1 MB；PDF 与 Office 文档可到 100 MB".into());
    }
    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
    if bytes.iter().take(4096).any(|byte| *byte == 0) {
        return Err("这是二进制文件，不能用文本读取工具打开".into());
    }
    let source = decode_text(&bytes);
    let offset = offset.unwrap_or(0.0);
    let limit = limit.unwrap_or(12_000.0);
    if !offset.is_finite() || offset < 0.0 || offset.fract() != 0.0 {
        return Err("offset 须为不小于 0 的整数".into());
    }
    if !limit.is_finite() || !(200.0..=20_000.0).contains(&limit) || limit.fract() != 0.0 {
        return Err("limit 须为 200–20000 之间的整数".into());
    }
    let offset = offset as usize;
    let limit = limit as usize;
    let units = source.encode_utf16().collect::<Vec<_>>();
    let content = String::from_utf16_lossy(
        &units[offset.min(units.len())..(offset + limit).min(units.len())],
    );
    let next = offset + content.encode_utf16().count();
    let next_offset = if next < units.len() { Some(next) } else { None };
    Ok(json!({
        "path": asked,
        "characters": units.len(),
        "offset": offset,
        "limit": limit,
        "content": content,
        "nextOffset": next_offset,
        "note": if next_offset.is_none() {
            "已读到文件末尾。".into()
        } else {
            format!("本次只返回 {} 个字符；继续读时传 offset={}。", content.encode_utf16().count(), next)
        }
    }))
}

fn write_file(
    executor: &WorkspaceToolExecutor,
    asked: &str,
    content: &str,
    append: bool,
) -> std::result::Result<Value, String> {
    let path = executor.write_path(asked)?;
    if append {
        let metadata = fs::metadata(&path).map_err(|_| {
            "续写要求文件已经存在：先用不带 append 的调用建好文件，再逐段追加".to_string()
        })?;
        if !metadata.is_file() {
            return Err("续写要求文件已经存在：先用不带 append 的调用建好文件，再逐段追加".into());
        }
        if metadata.len() > 1_000_000 {
            return Err("只可续写 1 MB 以下的普通文本文件".into());
        }
        let original_bytes = fs::read(&path).map_err(|error| error.to_string())?;
        if original_bytes.contains(&0) {
            return Err("不能按文本续写二进制文件".into());
        }
        let original = decode_text(&original_bytes);
        let updated = format!("{original}{content}");
        if updated.len() > 1_000_000 {
            return Err("续写后的文件超过 1 MB 上限".into());
        }
        atomic_write(&path, updated.as_bytes())?;
        if decode_text(&fs::read(&path).map_err(|error| error.to_string())?) != updated {
            return Err("文件在续写期间发生变化，请重新读取后重试".into());
        }
        let mut result = json!({
            "path": asked,
            "bytes": updated.len(),
            "sha256": sha256(&updated),
            "added": if content.is_empty() { 0 } else { LINE_SPLIT.split(content).count() },
            "removed": 0,
            "appended": true
        });
        add_pages(asked, &updated, &mut result);
        let note = if result.get("pages").is_some() {
            format!(
                "已追加到文件末尾；原文件内容未改动；当前可检测 {} 页",
                result["pages"]
            )
        } else {
            "已追加到文件末尾；原文件内容未改动".into()
        };
        result
            .as_object_mut()
            .unwrap()
            .insert("note".into(), Value::String(note));
        return Ok(result);
    }
    if path.exists() {
        let metadata = fs::metadata(&path).map_err(|error| error.to_string())?;
        if metadata.is_dir() {
            return Err(format!("{asked} 是一个目录，不能作为文件写入"));
        }
        if metadata.len() > 200_000
            || decode_text(&fs::read(&path).map_err(|error| error.to_string())?) != content
        {
            return Err("文件已存在且内容不同，禁止覆盖。请选择新路径".into());
        }
    } else {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|error| error.to_string())?;
        file.write_all(content.as_bytes())
            .map_err(|error| error.to_string())?;
    }
    let mut result = json!({
        "path": asked,
        "bytes": content.len(),
        "sha256": sha256(content)
    });
    add_pages(asked, content, &mut result);
    Ok(result)
}

fn edit_file(
    executor: &WorkspaceToolExecutor,
    asked: &str,
    old_text: &str,
    new_text: &str,
) -> std::result::Result<Value, String> {
    let path = executor.safe_path(asked)?;
    let metadata = fs::metadata(&path).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > 1_000_000 {
        return Err("只可修改 1 MB 以下的普通文本文件".into());
    }
    let original_bytes = fs::read(&path).map_err(|error| error.to_string())?;
    if original_bytes.contains(&0) {
        return Err("不能按文本修改二进制文件".into());
    }
    let original = decode_text(&original_bytes);
    let first = original.find(old_text);
    let unique =
        first.is_some_and(|index| original[index + old_text.len()..].find(old_text).is_none());
    if !unique {
        return Err("原文不存在或不唯一；请重新读取文件，提供唯一的原文片段".into());
    }
    let index = first.unwrap();
    let mut updated = String::with_capacity(original.len() - old_text.len() + new_text.len());
    updated.push_str(&original[..index]);
    updated.push_str(new_text);
    updated.push_str(&original[index + old_text.len()..]);
    if updated.len() > 1_000_000 {
        return Err("修改后的文件超过 1 MB 上限".into());
    }
    if decode_text(&fs::read(&path).map_err(|error| error.to_string())?) != original {
        return Err("文件在修改期间发生变化，请重新读取后重试".into());
    }
    atomic_write(&path, updated.as_bytes())?;
    let mut result = json!({
        "path": asked,
        "bytes": updated.len(),
        "sha256": sha256(&updated),
        "added": if new_text.is_empty() { 0 } else { LINE_SPLIT.split(new_text).count() },
        "removed": LINE_SPLIT.split(old_text).count()
    });
    add_pages(asked, &updated, &mut result);
    Ok(result)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> std::result::Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "文件路径缺少父目录".to_string())?;
    let temporary = parent.join(format!(".nexcore-{}", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| error.to_string())?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())?;
    fs::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        error.to_string()
    })
}

fn sha256(content: &str) -> String {
    Sha256::digest(content.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn add_pages(path: &str, content: &str, result: &mut Value) {
    if Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| matches!(extension.to_lowercase().as_str(), "html" | "htm"))
    {
        let pages = HTML_SLIDE.find_iter(content).count();
        result
            .as_object_mut()
            .unwrap()
            .insert("pages".into(), json!(pages));
    }
}

fn code_check(
    executor: &WorkspaceToolExecutor,
    asked: &str,
    provided_text: &str,
    requested_language: &str,
) -> std::result::Result<Value, String> {
    let source = if asked.trim().is_empty() {
        provided_text.to_string()
    } else {
        let path = executor.safe_path(asked)?;
        let bytes = fs::read(path).map_err(|error| error.to_string())?;
        decode_text(&bytes)
    };
    if source.trim().is_empty() {
        return Err("请给出要检查的文件路径（path）或一段文本（text）".into());
    }
    let language = check_language(requested_language, asked);
    let mut issues = Vec::new();
    let mut warnings = Vec::new();
    match language.as_str() {
        "json" => {
            if let Err(error) = serde_json::from_str::<Value>(&source) {
                issues.push(json!({
                    "line": error.line(),
                    "message": error.to_string()
                }));
            }
        }
        "css" => {
            let opens = source.matches('{').count();
            let closes = source.matches('}').count();
            if opens != closes {
                issues.push(json!({
                    "line": 1,
                    "message": format!("花括号不配对：{{ 有 {opens} 个，}} 有 {closes} 个")
                }));
            }
        }
        "html" => {
            html_check(&source, &mut issues, &mut warnings);
        }
        _ => {
            if let Some((line, message)) = js_lint(&source, 0) {
                issues.push(json!({"line": line, "message": message}));
            }
        }
    }
    let missing = if language == "html" {
        missing_refs(executor, &source)
    } else {
        Vec::new()
    };
    let ok = issues.is_empty() && missing.is_empty();
    let summary = if ok {
        if language == "html" {
            "没发现语法问题，引用的本地文件也都在。注意：语法通过不等于逻辑正确，也不代表它一定跑得起来。".into()
        } else {
            "没发现语法问题。注意：语法通过不等于逻辑正确，也不代表它一定跑得起来。".into()
        }
    } else {
        format!(
            "发现 {} 处问题{}{}。按行号修掉之后可以再检查一次。",
            issues.len(),
            if warnings.is_empty() {
                "".into()
            } else {
                format!("（另有 {} 处提示）", warnings.len())
            },
            if missing.is_empty() {
                "".into()
            } else {
                format!(
                    "，另有 {} 个引用指向不存在的文件：{}",
                    missing.len(),
                    missing.join("、")
                )
            }
        )
    };
    Ok(json!({
        "path": if asked.is_empty() { Value::Null } else { json!(asked) },
        "language": language,
        "issues": issues,
        "warnings": warnings,
        "missingReferences": missing,
        "ok": ok,
        "summary": summary
    }))
}

fn check_language(requested: &str, path: &str) -> String {
    if matches!(requested, "js" | "json" | "html" | "css") {
        return requested.into();
    }
    let extension = Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_lowercase();
    if matches!(extension.as_str(), "json" | "jsonc") {
        "json".into()
    } else if matches!(extension.as_str(), "html" | "htm" | "svg" | "vue") {
        "html".into()
    } else if matches!(extension.as_str(), "css" | "scss" | "less") {
        "css".into()
    } else {
        "js".into()
    }
}

fn html_check(source: &str, issues: &mut Vec<Value>, warnings: &mut Vec<Value>) {
    let void = [
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr",
    ];
    let mut stack = Vec::<(String, usize)>::new();
    for (line_index, line) in LINE_SPLIT.split(source).enumerate() {
        for captures in HTML_TAG.captures_iter(line) {
            let name = captures[2].to_lowercase();
            if void.contains(&name.as_str()) || captures[3].trim_end().ends_with('/') {
                continue;
            }
            if &captures[1] == "/" {
                match stack.pop() {
                    None => issues.push(json!({
                        "line": line_index + 1,
                        "message": format!("多余的结束标签 </{name}>")
                    })),
                    Some((open, open_line)) if open != name => issues.push(json!({
                        "line": line_index + 1,
                        "message": format!("标签不匹配：第 {open_line} 行开的是 <{open}>，这里关的是 </{name}>")
                    })),
                    _ => {}
                }
            } else {
                stack.push((name, line_index + 1));
            }
        }
    }
    for (name, line) in stack {
        issues.push(json!({"line": line, "message": format!("<{name}> 没有对应的结束标签")}));
    }
    for captures in SCRIPT.captures_iter(source) {
        if captures[1].to_lowercase().contains("src=") {
            continue;
        }
        let whole = captures.get(0).unwrap();
        let offset = source[..whole.start()].matches('\n').count();
        if let Some((line, message)) = js_lint(&captures[2], offset) {
            issues.push(json!({
                "line": line,
                "message": format!("内联脚本有语法错误：{message}")
            }));
        }
    }
    let ids = ID_ATTR
        .captures_iter(source)
        .filter_map(|captures| captures.get(1).map(|value| value.as_str().to_string()))
        .collect::<std::collections::HashSet<_>>();
    let classes = CLASS_ATTR
        .captures_iter(source)
        .flat_map(|captures| {
            captures[1]
                .split_whitespace()
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .collect::<std::collections::HashSet<_>>();
    for captures in GET_ID.captures_iter(source) {
        let id = &captures[1];
        if !ids.contains(id) {
            let line = source[..captures.get(0).unwrap().start()]
                .matches('\n')
                .count()
                + 1;
            issues.push(json!({
                "line": line,
                "message": format!("脚本要的 id「{id}」在页面里不存在：getElementById 会返回 null，后面一用就抛错，页面看起来就是「点了没反应」")
            }));
        }
    }
    for captures in QUERY_SELECTOR.captures_iter(source) {
        let selector = captures[1].trim();
        let first = selector
            .split(|character: char| {
                character.is_whitespace() || matches!(character, '>' | '+' | '~' | ',')
            })
            .next()
            .unwrap_or("");
        let line = source[..captures.get(0).unwrap().start()]
            .matches('\n')
            .count()
            + 1;
        if first.starts_with('#') && !ids.contains(&first[1..]) {
            issues.push(
                json!({"line": line, "message": format!("脚本要的 id「{}」不存在", &first[1..])}),
            );
        } else if first.starts_with('.') && !classes.contains(&first[1..]) {
            warnings.push(json!({
                "line": line,
                "message": format!("脚本按 class「{}」找元素，但 HTML 里没有这个 class——如果它是动态加上的可以忽略", &first[1..])
            }));
        }
    }
}

fn missing_refs(executor: &WorkspaceToolExecutor, source: &str) -> Vec<String> {
    let mut refs = std::collections::BTreeSet::new();
    for captures in HTML_REF.captures_iter(source) {
        let value = captures[1].trim();
        if value.is_empty()
            || ["https:", "data:", "mailto:", "tel:", "#", "//"]
                .iter()
                .any(|prefix| value.to_lowercase().starts_with(prefix))
        {
            continue;
        }
        refs.insert(
            value
                .trim_start_matches("./")
                .split(['?', '#'])
                .next()
                .unwrap_or("")
                .to_string(),
        );
    }
    refs.into_iter()
        .filter(|reference| executor.safe_path(reference).is_err())
        .collect()
}

fn js_lint(source: &str, offset: usize) -> Option<(usize, String)> {
    // ponytail: delimiter/string lint until a full ECMAScript parser is linked.
    let mut stack = Vec::new();
    let mut quote = None;
    let mut escape = false;
    let mut line_comment = false;
    let mut block_comment = false;
    let mut previous = '\0';
    let mut line = offset + 1;
    for character in source.chars() {
        if character == '\n' {
            line += 1;
            line_comment = false;
            previous = character;
            continue;
        }
        if line_comment {
            previous = character;
            continue;
        }
        if block_comment {
            if previous == '*' && character == '/' {
                block_comment = false;
                previous = '/';
                continue;
            }
            previous = character;
            continue;
        }
        if let Some(open_quote) = quote {
            if escape {
                escape = false;
            } else if character == '\\' {
                escape = true;
            } else if character == open_quote {
                quote = None;
            }
            previous = character;
            continue;
        }
        if previous == '/' && character == '/' {
            line_comment = true;
            previous = '\0';
            continue;
        }
        if previous == '/' && character == '*' {
            block_comment = true;
            previous = '\0';
            continue;
        }
        if matches!(character, '\'' | '"' | '`') {
            quote = Some(character);
            previous = character;
            continue;
        }
        match character {
            '(' | '[' | '{' => stack.push((character, line)),
            ')' | ']' | '}' => {
                let expected = match character {
                    ')' => '(',
                    ']' => '[',
                    _ => '{',
                };
                match stack.pop() {
                    Some((open, _)) if open == expected => {}
                    _ => return Some((line, format!("括号不配对：遇到 {character}"))),
                }
            }
            _ => {}
        }
        previous = character;
    }
    if let Some(open_quote) = quote {
        return Some((line, format!("字符串没有闭合：{open_quote}")));
    }
    if let Some((open, open_line)) = stack.pop() {
        return Some((open_line, format!("括号没有闭合：{open}")));
    }
    None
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

fn validate_relative(root: &Path, target: &Path) -> std::result::Result<(), String> {
    let relative = target
        .strip_prefix(root)
        .map_err(|_| "路径越出工作区".to_string())?;
    for component in relative.components() {
        let Component::Normal(part) = component else {
            if matches!(component, Component::ParentDir) {
                return Err("路径越出工作区".into());
            }
            continue;
        };
        validate_part(&part.to_string_lossy())?;
    }
    let mut current = root.to_path_buf();
    for component in relative.components() {
        if let Component::Normal(part) = component {
            current.push(part);
            if current.exists()
                && fs::symlink_metadata(&current)
                    .map_err(|error| error.to_string())?
                    .file_type()
                    .is_symlink()
            {
                return Err("符号链接与目录联接不可访问".into());
            }
        }
    }
    Ok(())
}

fn validate_parts(path: &Path) -> std::result::Result<(), String> {
    for component in path.components() {
        if let Component::Normal(part) = component {
            validate_part(&part.to_string_lossy())?;
        }
    }
    Ok(())
}

fn validate_part(part: &str) -> std::result::Result<(), String> {
    let lower = part.to_lowercase();
    if part.starts_with('.')
        || matches!(lower.as_str(), "secrets" | "credentials" | "node_modules")
        || part.ends_with('.')
        || part.ends_with(' ')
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
        return Err("隐藏文件、凭据目录和设备路径不可访问".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn lists_and_reads_with_workspace_boundaries() {
        let root =
            std::env::temp_dir().join(format!("nexcore-workspace-tools-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.txt"), "你好 world").unwrap();
        fs::write(root.join(".hidden"), "secret").unwrap();
        let executor = WorkspaceToolExecutor::new(&root, false, false, true);
        let listed = list_files(&executor, "").unwrap();
        assert!(
            listed["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["name"] == json!("src"))
        );
        assert!(
            !listed["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["name"] == json!(".hidden"))
        );
        let read = read_file(&executor, "src/a.txt", Some(0.0), Some(200.0)).unwrap();
        assert_eq!(read["content"], json!("你好 world"));
        assert!(executor.safe_path("../outside.txt").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn writes_appends_and_edits_without_overwriting_unknown_content() {
        let root =
            std::env::temp_dir().join(format!("nexcore-workspace-write-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let executor = WorkspaceToolExecutor::new(&root, false, false, true);
        let created = write_file(&executor, "nested/a.txt", "第一行\n第二行", false).unwrap();
        assert_eq!(created["path"], json!("nested/a.txt"));
        assert_eq!(
            read_file(&executor, "nested/a.txt", Some(0.0), Some(200.0)).unwrap()["content"],
            json!("第一行\n第二行")
        );
        let appended = write_file(&executor, "nested/a.txt", "\n第三行", true).unwrap();
        assert_eq!(appended["appended"], json!(true));
        let edited = edit_file(&executor, "nested/a.txt", "第二行", "第二段").unwrap();
        assert_eq!(edited["removed"], json!(1));
        assert!(
            read_file(&executor, "nested/a.txt", Some(0.0), Some(200.0)).unwrap()["content"]
                .as_str()
                .unwrap()
                .contains("第二段")
        );
        assert!(
            write_file(&executor, "nested/a.txt", "不同内容", false)
                .unwrap_err()
                .contains("禁止覆盖")
        );
        assert!(edit_file(&executor, "nested/a.txt", "行", "x").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn code_check_reports_json_html_wiring_and_missing_refs() {
        let root =
            std::env::temp_dir().join(format!("nexcore-workspace-check-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let executor = WorkspaceToolExecutor::new(&root, false, false, true);
        let json = code_check(&executor, "", "{bad", "json").unwrap();
        assert_eq!(json["ok"], json!(false));
        assert_eq!(json["language"], json!("json"));

        let html = code_check(
            &executor,
            "",
            "<link href=\"style.css\"><div id=\"app\"><script>document.getElementById('missing')</script>",
            "html",
        )
        .unwrap();
        assert_eq!(html["missingReferences"], json!(["style.css"]));
        assert!(
            html["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|issue| issue["message"].as_str().unwrap().contains("missing"))
        );
        assert!(
            html["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|issue| issue["message"].as_str().unwrap().contains("没有对应"))
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn command_tool_honors_gate_cwd_exit_code_and_changed_files() {
        let root = std::env::temp_dir().join(format!(
            "nexcore-workspace-command-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(root.join("sub")).unwrap();
        let executor = WorkspaceToolExecutor::new(&root, false, false, true);
        let tool = json!({"name": "builtin_run_command"});
        let args = Map::from_iter([
            (
                "command".into(),
                json!(if cfg!(windows) {
                    "echo hello & echo warn 1>&2 & echo ok>made.txt & exit /b 7"
                } else {
                    "printf 'hello\\n'; printf 'warn\\n' >&2; printf ok > made.txt; exit 7"
                }),
            ),
            ("cwd".into(), json!("sub")),
            ("timeoutMs".into(), json!(10_000)),
        ]);
        let result = executor.execute(&json!({}), &tool, &args).await.output;
        assert_eq!(result["cwd"], json!("sub"));
        assert_eq!(result["exitCode"], json!(7));
        assert_eq!(result["timedOut"], json!(false));
        assert!(result["stdout"].as_str().unwrap().contains("hello"));
        assert!(result["stderr"].as_str().unwrap().contains("warn"));
        assert_eq!(
            result["changedFiles"][0]["path"]
                .as_str()
                .unwrap()
                .replace('\\', "/"),
            "sub/made.txt"
        );
        assert!(root.join("sub/made.txt").is_file());

        let disabled = WorkspaceToolExecutor::new(&root, false, false, false);
        let blocked = disabled.execute(&json!({}), &tool, &args).await.output;
        assert!(
            blocked["error"]
                .as_str()
                .unwrap()
                .contains("命令执行没有开启")
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn command_tool_kills_work_after_the_timeout() {
        let root =
            std::env::temp_dir().join(format!("nexcore-command-timeout-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let executor = WorkspaceToolExecutor::new(&root, false, false, true);
        let tool = json!({"name": "builtin_run_command"});
        let args = Map::from_iter([
            (
                "command".into(),
                json!(if cfg!(windows) {
                    "ping -n 5 127.0.0.1 >nul"
                } else {
                    "sleep 5"
                }),
            ),
            ("timeoutMs".into(), json!(1_000)),
        ]);
        let result = executor.execute(&json!({}), &tool, &args).await.output;
        assert_eq!(result["timedOut"], json!(true));
        assert_eq!(result["exitCode"], json!(1));
        assert!(result["note"].as_str().unwrap().contains("超过 1000 毫秒"));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn web_fetch_requires_the_network_switch() {
        let root =
            std::env::temp_dir().join(format!("nexcore-network-gate-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let executor = WorkspaceToolExecutor::new(&root, false, false, true);
        let result = executor
            .execute(
                &json!({}),
                &json!({"name": "builtin_web_fetch"}),
                &Map::from_iter([("url".into(), json!("https://example.com"))]),
            )
            .await
            .output;
        assert!(result["error"].as_str().unwrap().contains("允许外部网络"));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn renders_workspace_html_and_svg_to_png() {
        let root =
            std::env::temp_dir().join(format!("nexcore-render-preview-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("frame.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#2563eb"/><circle cx="200" cy="150" r="60" fill="white"/></svg>"##,
        )
        .unwrap();
        let executor = WorkspaceToolExecutor::new(&root, false, false, true);
        let result = executor
            .execute(
                &json!({}),
                &json!({"name": "builtin_render_preview"}),
                &Map::from_iter([
                    ("path".into(), json!("frame.svg")),
                    ("out".into(), json!("preview.png")),
                    ("width".into(), json!(400)),
                    ("height".into(), json!(300)),
                    ("timeMs".into(), json!(0)),
                ]),
            )
            .await
            .output;
        assert_eq!(result["input"], json!("frame.svg"));
        assert_eq!(result["output"], json!("preview.png"));
        assert_eq!(result["width"], json!(400));
        assert_eq!(result["height"], json!(300));
        assert!(result["bytes"].as_u64().unwrap() > 0);
        assert!(root.join("preview.png").is_file());
        fs::remove_dir_all(root).unwrap();
    }
}
