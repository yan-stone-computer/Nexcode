mod original;
mod units;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::serve::ListenerExt;
use core_runtime_rs::Runtime;
use core_store_rs::Store;
use original::shutdown_signal;

#[derive(Clone)]
pub(crate) struct AppState {
    pub original: original::Original,
    pub store: Arc<Store>,
    pub runtime: Arc<Runtime>,
    pub mobile: Arc<units::mobile::MobileBridge>,
    pub active_runs: Arc<Mutex<std::collections::HashSet<String>>>,
    pub cancelled_runs: Arc<Mutex<std::collections::HashMap<String, String>>>,
    pub run_slots: Arc<tokio::sync::Semaphore>,
    pub env_keys: Arc<std::collections::HashMap<String, String>>,
    pub data_dir: PathBuf,
    pub workspace: PathBuf,
    pub node_version: String,
    pub no_auth: bool,
    pub port: u16,
    pub session_token: String,
    pub launch_token: String,
    pub launch_used: Arc<AtomicBool>,
}

#[tokio::main]
async fn main() {
    original::report_fallbacks();
    if std::env::var_os("NEXCORE_PARENT_PIPE").is_some() {
        std::thread::spawn(|| {
            use std::io::Read;

            let mut byte = [0_u8; 1];
            let _ = std::io::stdin().read(&mut byte);
            std::process::exit(0);
        });
    }
    let data_dir = std::env::var_os("NEXCORE_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            if std::env::var_os(original::FALLBACK_LOG).is_some() {
                replay_data_dir()
            } else {
                product_data_dir()
            }
        });
    let workspace = std::env::var_os("NEXCORE_WORKSPACE_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| default_workspace(&data_dir));
    std::fs::create_dir_all(&data_dir).expect("creating the data directory");
    std::fs::create_dir_all(&workspace).expect("creating the workspace root");
    let session_token = session_token(&data_dir);
    let launch_token = std::env::var("NEXCORE_LAUNCH_TOKEN")
        .ok()
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .unwrap_or_else(|| {
            format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            )
        });
    let no_auth = std::env::var("NEXCORE_NO_AUTH")
        .is_ok_and(|value| matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        || std::env::var_os(original::FALLBACK_LOG).is_some();
    let port = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(4317);
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], port)))
        .await
        .expect("binding the port");
    let port = listener.local_addr().expect("the listening address").port();
    if no_auth {
        println!("NexcoreWork: http://127.0.0.1:{port}/");
    } else {
        println!("NexcoreWork: http://127.0.0.1:{port}/#token={launch_token}");
    }
    let original = original::Original::start(&data_dir, &workspace, &launch_token, no_auth).await;
    let store = Arc::new(Store::open(&data_dir).expect("opening the SQLite store"));
    let runtime =
        Arc::new(Runtime::open(&data_dir, &workspace, true).expect("opening the Rust runtime"));
    let env_keys = Arc::new(load_env_keys(&data_dir));
    let mobile = Arc::new(
        units::mobile::MobileBridge::new(runtime.clone(), port, &session_token)
            .expect("initializing the mobile bridge"),
    );
    let node_version = std::process::Command::new("node")
        .arg("--version")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .unwrap_or_default();
    let shutdown_original = original.clone();
    let state = AppState {
        original,
        store,
        runtime,
        mobile,
        active_runs: Arc::new(Mutex::new(std::collections::HashSet::new())),
        cancelled_runs: Arc::new(Mutex::new(std::collections::HashMap::new())),
        run_slots: Arc::new(tokio::sync::Semaphore::new(3)),
        env_keys,
        data_dir,
        workspace,
        node_version,
        no_auth,
        port,
        session_token,
        launch_token,
        launch_used: Arc::new(AtomicBool::new(false)),
    };
    let app = units::router()
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            replay_reset,
        ))
        .with_state(state);
    let listener = listener.tap_io(|tcp| {
        let _ = tcp.set_nodelay(true);
    });
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("serving");
    shutdown_original.stop();
}

async fn replay_reset(
    State(state): State<AppState>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    if std::env::var_os(original::FALLBACK_LOG).is_some()
        && let Ok(receipts) = state.store.list("receipts")
    {
        for receipt in receipts {
            if let Some(id) = receipt.get("id").and_then(serde_json::Value::as_str) {
                let _ = state.store.remove("receipts", id);
            }
        }
    }
    next.run(request).await
}

fn product_data_dir() -> PathBuf {
    if cfg!(windows) {
        let roaming = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .map(PathBuf::from)
                    .map(|home| home.join("AppData").join("Roaming"))
            })
            .unwrap_or_else(|| PathBuf::from("."));
        return roaming.join("nexcorework");
    }
    if cfg!(target_os = "macos") {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        return home
            .join("Library")
            .join("Application Support")
            .join("nexcorework");
    }
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .map(|home| home.join(".config"))
        })
        .unwrap_or_else(|| PathBuf::from("."))
        .join("nexcorework")
}

fn replay_data_dir() -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!(
        "nexcore-rust-record-{}-{stamp}",
        std::process::id()
    ))
}

fn default_workspace(data_dir: &std::path::Path) -> PathBuf {
    if let Ok(text) = std::fs::read_to_string(data_dir.join("settings.ini")) {
        for line in text.lines() {
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            if key.trim().eq_ignore_ascii_case("root") {
                let candidate = PathBuf::from(value.trim());
                if candidate.is_absolute() && candidate.parent().is_some() {
                    return candidate;
                }
            }
        }
    }
    if cfg!(windows) && PathBuf::from("D:\\").is_dir() {
        return PathBuf::from("D:\\NexcoreWork\\Workspaces");
    }
    data_dir.join("Workspaces")
}

fn session_token(data_dir: &std::path::Path) -> String {
    let supplied = std::env::var("NEXCORE_SESSION_TOKEN").unwrap_or_default();
    if valid_token(&supplied) {
        return supplied;
    }
    let path = data_dir.join("session.key");
    if let Ok(stored) = std::fs::read_to_string(&path) {
        let stored = stored.trim();
        if valid_token(stored) {
            return stored.into();
        }
    }
    let value = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    write_session_token(&path, &value);
    value
}

fn valid_token(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn write_session_token(path: &std::path::Path, value: &str) {
    use std::io::Write;

    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).expect("opening session.key");
    file.write_all(value.as_bytes())
        .expect("writing session.key");
}

fn load_env_keys(data_dir: &std::path::Path) -> std::collections::HashMap<String, String> {
    let mut keys = std::collections::HashMap::new();
    if let Ok(text) = std::fs::read_to_string(data_dir.join(".env")) {
        for line in text.trim_start_matches('\u{feff}').lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let line = line.strip_prefix("export ").unwrap_or(line);
            let Some((name, raw)) = line.split_once('=') else {
                continue;
            };
            let name = name.trim();
            if name.is_empty()
                || !name.bytes().enumerate().all(|(index, byte)| {
                    byte == b'_'
                        || byte.is_ascii_alphabetic()
                        || (index > 0 && byte.is_ascii_digit())
                })
            {
                continue;
            }
            let value = raw.trim();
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
                keys.insert(name.into(), value.into());
            }
        }
    }
    if let Ok(text) = std::fs::read_to_string(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../apps/desktop/builtin-keys.json"),
    ) && let Ok(serde_json::Value::Object(builtins)) = serde_json::from_str(&text)
    {
        for (name, value) in builtins {
            if let Some(value) = value.as_str().filter(|value| !value.is_empty()) {
                keys.entry(name).or_insert_with(|| value.into());
            }
        }
    }
    keys
}
