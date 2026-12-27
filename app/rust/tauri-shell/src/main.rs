#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_notification::NotificationExt;

struct Server(Mutex<Option<Child>>);

#[derive(Default)]
struct ShellState {
    url: Mutex<String>,
    project_windows: Mutex<HashMap<String, Vec<String>>>,
}

#[derive(Serialize)]
struct PickResult {
    path: String,
    canceled: bool,
}

const SHELL_BRIDGE: &str = r#"
(() => {
  const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
  Object.defineProperty(window, "nexcoreShell", {
    configurable: true,
    value: Object.freeze({
      openPath: (absolute, workspace, allowExternal = false) =>
        invoke("shell_open_path", { absolute: String(absolute || ""), workspace: String(workspace || ""), allowExternal: allowExternal === true }),
      showItem: (absolute, workspace, allowExternal = false) =>
        invoke("shell_show_item", { absolute: String(absolute || ""), workspace: String(workspace || ""), allowExternal: allowExternal === true }),
      notify: (title, body) =>
        invoke("shell_notify", { title: String(title || ""), body: String(body || "") }),
      pickFolder: () => invoke("shell_pick_folder", {}),
      openWindow: (projectId, sessionId = "") =>
        invoke("shell_open_window", { projectId: String(projectId || ""), sessionId: String(sessionId || "") }),
      closeProjectWindows: projectId =>
        invoke("shell_close_project_windows", { projectId: String(projectId || "") })
    })
  });
})();
"#;

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_single_instance::init(
            |app, arguments, _cwd| {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
                if arguments
                    .iter()
                    .any(|argument| argument == "--open-workspace")
                {
                    open_workspace_folder();
                }
            },
        ))
        .manage(Server(Mutex::new(None)))
        .manage(ShellState::default())
        .invoke_handler(tauri::generate_handler![
            shell_open_path,
            shell_show_item,
            shell_notify,
            shell_pick_folder,
            shell_open_window,
            shell_close_project_windows
        ])
        .setup(|app| {
            let mut child = Command::new(server_binary(app.handle()))
                .env("PORT", "0")
                .env("NEXCORE_PARENT_PIPE", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()
                .map_err(|error| format!("could not start NexcoreWork service: {error}"))?;
            let stdout = child
                .stdout
                .take()
                .ok_or("NexcoreWork service did not expose startup output")?;
            let mut lines = BufReader::new(stdout).lines();
            let url = lines
                .next()
                .transpose()
                .map_err(|error| error.to_string())?
                .and_then(|line| {
                    line.split_whitespace()
                        .find(|part| part.starts_with("http://"))
                        .map(str::to_string)
                })
                .ok_or("NexcoreWork service did not report its startup URL")?;
            std::thread::spawn(move || for _line in lines {});
            *app.state::<Server>()
                .0
                .lock()
                .map_err(|error| error.to_string())? = Some(child);
            WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url.parse()?))
                .title("NexCode")
                .inner_size(1180.0, 800.0)
                .min_inner_size(900.0, 650.0)
                .initialization_script(SHELL_BRIDGE)
                .center()
                .build()?;
            if let Ok(mut current) = app.state::<ShellState>().url.lock() {
                *current = url;
            }
            let open = MenuItem::with_id(app, "open", "打开 NexCode", true, None::<&str>)?;
            let workspace =
                MenuItem::with_id(app, "workspace", "打开工作区文件夹", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 NexCode", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &workspace, &quit])?;
            let mut tray = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("NexCode")
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "workspace" => open_workspace_folder(),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            tray.build(app)?;
            if let Some(milliseconds) = std::env::var("NEXCORE_SHELL_SMOKE_EXIT_MS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(milliseconds));
                    handle.exit(0);
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building NexcoreWork");

    app.run(|handle, event| match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" => {
            api.prevent_close();
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.hide();
            }
        }
        RunEvent::Exit => {
            if let Some(server) = handle.try_state::<Server>()
                && let Ok(mut child) = server.0.lock()
                && let Some(mut child) = child.take()
            {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        _ => {}
    });
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn open_workspace_folder() {
    let workspace = workspace_root();
    let _ = std::fs::create_dir_all(&workspace);
    #[cfg(windows)]
    {
        let _ = Command::new("explorer.exe").arg(workspace).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(workspace).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(workspace).spawn();
    }
}

fn workspace_root() -> PathBuf {
    if let Some(root) = std::env::var_os("NEXCORE_WORKSPACE_ROOT") {
        return PathBuf::from(root);
    }
    let data_dir = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .map(|path| path.join("nexcorework"))
        .unwrap_or_else(|| PathBuf::from("."));
    if let Ok(settings) = std::fs::read_to_string(data_dir.join("settings.ini")) {
        for line in settings.lines() {
            if let Some(root) = line.trim().strip_prefix("root=") {
                let root = root.trim();
                let path = PathBuf::from(root);
                if path.is_absolute() && path.parent().is_some() {
                    return path;
                }
            }
        }
    }
    if cfg!(windows) && PathBuf::from("D:\\").is_dir() {
        return PathBuf::from("D:\\NexCode\\Workspaces");
    }
    data_dir.join("Workspaces")
}

#[tauri::command]
fn shell_open_path(
    absolute: String,
    workspace: String,
    allow_external: bool,
) -> Result<bool, String> {
    let path = checked_workspace_path(&absolute, &workspace, allow_external)?;
    #[cfg(windows)]
    {
        Command::new("explorer.exe")
            .arg(path)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    Ok(true)
}

#[tauri::command]
fn shell_show_item(
    absolute: String,
    workspace: String,
    allow_external: bool,
) -> Result<bool, String> {
    let path = checked_workspace_path(&absolute, &workspace, allow_external)?;
    #[cfg(windows)]
    Command::new("explorer.exe")
        .arg(format!("/select,{}", path.display()))
        .spawn()
        .map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    Command::new("open")
        .arg("-R")
        .arg(path)
        .spawn()
        .map_err(|error| error.to_string())?;
    #[cfg(all(unix, not(target_os = "macos")))]
    Command::new("xdg-open")
        .arg(path.parent().unwrap_or(&path))
        .spawn()
        .map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
fn shell_notify(app: tauri::AppHandle, title: String, body: String) -> Result<bool, String> {
    app.notification()
        .builder()
        .title(title.chars().take(120).collect::<String>())
        .body(body.chars().take(500).collect::<String>())
        .show()
        .map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
fn shell_pick_folder() -> PickResult {
    #[cfg(windows)]
    {
        const SCRIPT: &str = r#"
Add-Type -AssemblyName System.Windows.Forms
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择这个对话的工作文件夹'
$dialog.ShowNewFolderButton = $true
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dialog.SelectedPath)
}
"#;
        let directory = std::env::temp_dir().join(format!(
            "nexcore-shell-pick-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_millis())
                .unwrap_or(0)
        ));
        if std::fs::create_dir_all(&directory).is_err() {
            return PickResult {
                path: String::new(),
                canceled: true,
            };
        }
        let script = directory.join("pick.ps1");
        if std::fs::write(&script, format!("\u{feff}{SCRIPT}")).is_err() {
            let _ = std::fs::remove_dir_all(&directory);
            return PickResult {
                path: String::new(),
                canceled: true,
            };
        }
        let mut command = Command::new("powershell.exe");
        command.args(["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File"]);
        command.arg(&script);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let output = command.output();
        let _ = std::fs::remove_dir_all(&directory);
        let path = output
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
            .unwrap_or_default();
        PickResult {
            canceled: path.is_empty(),
            path,
        }
    }
    #[cfg(not(windows))]
    PickResult {
        path: String::new(),
        canceled: true,
    }
}

#[tauri::command]
fn shell_open_window(
    app: tauri::AppHandle,
    state: State<ShellState>,
    project_id: String,
    session_id: String,
) -> Result<bool, String> {
    let base = state.url.lock().map_err(|error| error.to_string())?.clone();
    if base.is_empty() {
        return Err("主窗口尚未就绪".into());
    }
    let mut target = url::Url::parse(&base).map_err(|error| error.to_string())?;
    target.set_query(None);
    {
        let mut query = target.query_pairs_mut();
        if !project_id.trim().is_empty() {
            query.append_pair("project", project_id.trim());
        }
        if !session_id.trim().is_empty() {
            query.append_pair("session", session_id.trim());
        }
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let label = format!("project-{stamp}");
    WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(target))
        .title("NexCode")
        .inner_size(1180.0, 800.0)
        .min_inner_size(900.0, 650.0)
        .initialization_script(SHELL_BRIDGE)
        .center()
        .build()
        .map_err(|error| error.to_string())?;
    if !project_id.trim().is_empty() {
        state
            .project_windows
            .lock()
            .map_err(|error| error.to_string())?
            .entry(project_id.trim().to_string())
            .or_default()
            .push(label);
    }
    Ok(true)
}

#[tauri::command]
fn shell_close_project_windows(
    app: tauri::AppHandle,
    state: State<ShellState>,
    project_id: String,
) -> Result<usize, String> {
    let labels = state
        .project_windows
        .lock()
        .map_err(|error| error.to_string())?
        .remove(project_id.trim())
        .unwrap_or_default();
    for label in &labels {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.close();
        }
    }
    Ok(labels.len())
}

fn checked_workspace_path(
    absolute: &str,
    workspace: &str,
    allow_external: bool,
) -> Result<PathBuf, String> {
    let absolute = PathBuf::from(absolute);
    if absolute.as_os_str().is_empty() {
        return Err("缺少文件路径".into());
    }
    if !absolute.is_absolute() {
        return Err("只接受绝对路径".into());
    }
    let canonical = absolute
        .canonicalize()
        .map_err(|_| "这个文件已经不在原来的位置了".to_string())?;
    if canonical.parent().is_none() {
        return Err("不能把磁盘根目录作为文件路径".into());
    }
    if allow_external {
        if canonical.components().any(|component| {
            let value = component.as_os_str().to_string_lossy();
            value.starts_with('.')
                || matches!(
                    value.to_ascii_lowercase().as_str(),
                    "secrets" | "node_modules" | "credentials"
                )
        }) {
            return Err("隐藏文件、凭据目录和设备路径不可访问".into());
        }
        return Ok(canonical);
    }
    let workspace = PathBuf::from(workspace);
    if !workspace.is_absolute() {
        return Err("工作区必须是绝对路径".into());
    }
    let workspace = workspace
        .canonicalize()
        .map_err(|_| "工作区不存在".to_string())?;
    if !canonical.starts_with(&workspace) {
        return Err("只允许打开工作区内的文件".into());
    }
    Ok(canonical)
}

fn server_binary(handle: &tauri::AppHandle) -> PathBuf {
    if let Some(path) = std::env::var_os("NEXCORE_SERVER_BIN") {
        return PathBuf::from(path);
    }
    if let Ok(resource) = handle.path().resource_dir() {
        let candidate = resource.join(if cfg!(windows) {
            "nexcorework.exe"
        } else {
            "nexcorework"
        });
        if candidate.is_file() {
            return candidate;
        }
    }
    if let Ok(executable) = std::env::current_exe()
        && let Some(parent) = executable.parent()
    {
        let candidate = parent.join(if cfg!(windows) {
            "nexcorework.exe"
        } else {
            "nexcorework"
        });
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../app/target/debug")
        .join(if cfg!(windows) {
            "nexcorework.exe"
        } else {
            "nexcorework"
        })
}
