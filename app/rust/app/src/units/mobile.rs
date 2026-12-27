use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, Query, Request, State};
use axum::http::{Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use qrcode::QrCode;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::task::JoinHandle;

use crate::AppState;
use crate::original;
use crate::units::direct;

#[derive(Clone)]
pub struct MobileBridge {
    runtime: Arc<core_runtime_rs::Runtime>,
    state: Arc<Mutex<BridgeState>>,
    session_token: Arc<String>,
    main_port: u16,
}

struct BridgeState {
    port: u16,
    task: Option<JoinHandle<()>>,
    pairing: Option<Pairing>,
    server_public: Vec<u8>,
    server_private: Vec<u8>,
    fingerprint: String,
    attempts: HashMap<String, (u32, i64)>,
}

#[derive(Clone)]
struct Pairing {
    code: String,
    psk: Vec<u8>,
    expires_at: i64,
}

#[derive(Clone)]
struct LanState {
    bridge: MobileBridge,
}

#[derive(Deserialize, Default)]
struct WsQuery {
    mode: Option<String>,
    pair: Option<String>,
}

impl MobileBridge {
    pub fn new(
        runtime: Arc<core_runtime_rs::Runtime>,
        main_port: u16,
        session_token: &str,
    ) -> Result<Self, String> {
        let stored = runtime.store().get("mobile_noise", "server")?;
        let (server_public, server_private) = if let Some(stored) = stored {
            let public = stored
                .get("publicKey")
                .and_then(Value::as_str)
                .and_then(|value| base64::engine::general_purpose::STANDARD.decode(value).ok());
            let private = stored
                .get("secretKey")
                .and_then(Value::as_str)
                .and_then(|value| base64::engine::general_purpose::STANDARD.decode(value).ok());
            match (public, private) {
                (Some(public), Some(private)) if public.len() == 32 && private.len() == 32 => {
                    (public, private)
                }
                _ => generate_noise_keys()?,
            }
        } else {
            let keys = generate_noise_keys()?;
            runtime.store().put(
                "mobile_noise",
                Map::from_iter([
                    ("id".into(), json!("server")),
                    (
                        "publicKey".into(),
                        json!(base64::engine::general_purpose::STANDARD.encode(&keys.0)),
                    ),
                    (
                        "secretKey".into(),
                        json!(base64::engine::general_purpose::STANDARD.encode(&keys.1)),
                    ),
                ]),
            )?;
            keys
        };
        let digest = Sha256::digest(&server_public);
        let fingerprint = URL_SAFE_NO_PAD.encode(&digest[..16]);
        Ok(Self {
            runtime,
            state: Arc::new(Mutex::new(BridgeState {
                port: 0,
                task: None,
                pairing: None,
                server_public,
                server_private,
                fingerprint,
                attempts: HashMap::new(),
            })),
            session_token: Arc::new(session_token.into()),
            main_port,
        })
    }

    pub async fn start(&self) -> Result<u16, String> {
        if let Ok(state) = self.state.lock()
            && state.port > 0
        {
            return Ok(state.port);
        }
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))
            .await
            .map_err(|error| format!("无法开启局域网控制端口：{error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        let app = Router::new()
            .route("/secure", get(secure_socket))
            .fallback(any(lan_fallback))
            .with_state(LanState {
                bridge: self.clone(),
            });
        let task = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        let mut state = self.state.lock().map_err(|error| error.to_string())?;
        state.port = port;
        state.task = Some(task);
        Ok(port)
    }

    pub fn stop(&self) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if let Some(task) = state.task.take() {
            task.abort();
        }
        state.port = 0;
        state.pairing = None;
        state.attempts.clear();
    }

    pub fn status(&self) -> Value {
        let now = now_ms();
        let (enabled, port, addresses) = self
            .state
            .lock()
            .map(|state| (state.port > 0, state.port, lan_addresses()))
            .unwrap_or((false, 0, Vec::new()));
        let devices = self
            .runtime
            .store()
            .list("mobile_devices")
            .unwrap_or_default()
            .into_iter()
            .filter(|device| {
                device.get("revokedAt").is_none()
                    && device
                        .get("expiresAt")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0)
                        > now as f64
            })
            .map(|mut device| {
                if let Some(object) = device.as_object_mut() {
                    object.remove("tokenHash");
                }
                device
            })
            .collect::<Vec<_>>();
        let urls = if port == 0 {
            Vec::new()
        } else {
            addresses
                .iter()
                .map(|address| format!("http://{address}:{port}/"))
                .collect::<Vec<_>>()
        };
        json!({
            "enabled": enabled,
            "port": port,
            "addresses": addresses,
            "urls": urls,
            "devices": devices,
            "note": "仅允许同一可信局域网访问。配对与 API 使用 Noise_XXpsk0 端到端加密；Web Push 需要 HTTPS。"
        })
    }

    async fn create_pairing(&self) -> Result<Value, String> {
        let addresses = lan_addresses();
        if addresses.is_empty() {
            return Err("没有检测到可用的局域网 IPv4 地址；请先连接 Wi‑Fi 或网线".into());
        }
        let port = self.start().await?;
        let mut random = [0_u8; 4];
        rand::rng().fill_bytes(&mut random);
        let code = (100_000 + u32::from_be_bytes(random) % 900_000).to_string();
        let mut psk = vec![0_u8; 32];
        rand::rng().fill_bytes(&mut psk);
        let pair_host = std::env::var("NEXCORE_PAIR_HOST")
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| addresses[0].clone());
        let expires_at = now_ms() + 5 * 60_000;
        let (server_public, fingerprint) = {
            let state = self.state.lock().map_err(|error| error.to_string())?;
            let _ = &state.server_public;
            (state.server_public.clone(), state.fingerprint.clone())
        };
        let _ = server_public;
        let payload = URL_SAFE_NO_PAD.encode(
            json!({
                "base": format!("http://{pair_host}:{port}"),
                "code": code,
                "spk": fingerprint,
                "psk": URL_SAFE_NO_PAD.encode(&psk)
            })
            .to_string(),
        );
        let pair_payload = format!("NEXCORE-PAIR:1:{payload}");
        let qr = qr_data_url(&pair_payload)?;
        let pairing = Pairing {
            code: code.clone(),
            psk,
            expires_at,
        };
        let mut state = self.state.lock().map_err(|error| error.to_string())?;
        state.pairing = Some(pairing);
        state.attempts.clear();
        drop(state);
        let _ = self.runtime.store().event(
            "audit",
            "mobile.pairing.created",
            json!({"expiresAt": expires_at}),
        );
        let mut value = self.status();
        if let Some(object) = value.as_object_mut() {
            object.insert("code".into(), json!(code));
            object.insert("pairPayload".into(), json!(pair_payload.clone()));
            object.insert("pairUrl".into(), json!(pair_payload));
            object.insert("qr".into(), json!(qr));
            object.insert("expiresAt".into(), json!(expires_at));
        }
        Ok(value)
    }

    fn revoke(&self, id: &str) -> Result<Value, String> {
        let Some(mut device) = self.runtime.store().get("mobile_devices", id)? else {
            return Err("请求的记录不存在".into());
        };
        if let Some(object) = device.as_object_mut() {
            object.insert("revokedAt".into(), json!(now_ms()));
        }
        self.runtime.store().put(
            "mobile_devices",
            device.as_object().cloned().unwrap_or_default(),
        )?;
        for subscription in self.runtime.store().list("push_subscriptions")? {
            if subscription.get("deviceId").and_then(Value::as_str) == Some(id)
                && let Some(subscription_id) = subscription.get("id").and_then(Value::as_str)
            {
                let _ = self
                    .runtime
                    .store()
                    .remove("push_subscriptions", subscription_id);
            }
        }
        let _ =
            self.runtime
                .store()
                .event("audit", "mobile.device.revoked", json!({"deviceId": id}));
        Ok(json!({"id": id, "revoked": true}))
    }
}

async fn mobile_status(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    direct::json_response(direct::envelope(state.mobile.status()))
}

async fn mobile_install(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::GET || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let package = include_str!("../../../../package.json")
        .parse::<Value>()
        .ok()
        .unwrap_or_else(|| json!({}));
    let version = package
        .get("nexcoreMobileVersion")
        .or_else(|| package.get("version"))
        .and_then(Value::as_str)
        .unwrap_or("0.0.0");
    let url = std::env::var("NEXCORE_MOBILE_DOWNLOAD_URL").unwrap_or_else(|_| {
        format!(
            "https://yan-stone-computer.github.io/nexcorework-site/downloads/NexcoreWork-Mobile-{version}-debug.apk"
        )
    });
    match qr_data_url(&url) {
        Ok(qr) => direct::json_response(direct::envelope(json!({
            "url": url,
            "qr": qr,
            "requiresHttps": false,
            "platform": "android"
        }))),
        Err(error) => {
            direct::error_response(StatusCode::INTERNAL_SERVER_ERROR, "QR_FAILED", &error)
        }
    }
}

async fn mobile_enable(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let (_, body) = request.into_parts();
    let input = to_json_object(body).await;
    let Some(enabled) = input.get("enabled").and_then(Value::as_bool) else {
        return direct::error_response(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "enabled 须为布尔值",
        );
    };
    if enabled {
        if let Err(error) = state.mobile.start().await {
            return direct::error_response(StatusCode::CONFLICT, "LAN_NOT_READY", &error);
        }
    } else {
        state.mobile.stop();
    }
    let _ = state.runtime.store().event(
        "audit",
        "mobile.lan.enabled",
        json!({"enabled": enabled, "port": state.mobile.status().get("port").cloned().unwrap_or(json!(0))}),
    );
    direct::json_response(direct::envelope(state.mobile.status()))
}

async fn mobile_pairing(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match state.mobile.create_pairing().await {
        Ok(value) => direct::json_response(direct::envelope(value)),
        Err(error) => direct::error_response(StatusCode::CONFLICT, "LAN_NOT_READY", &error),
    }
}

async fn mobile_emulator_pairing(State(state): State<AppState>, request: Request) -> Response {
    if request.method() != Method::POST || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    let header = request
        .headers()
        .get("x-nexcore-emulator")
        .and_then(|value| value.to_str().ok());
    if header != Some("1") {
        return direct::error_response(
            StatusCode::FORBIDDEN,
            "EMULATOR_ONLY",
            "只允许 Android 模拟器读取电脑端配对码",
        );
    }
    match state.mobile.create_pairing().await {
        Ok(value) => direct::json_response(direct::envelope(json!({
            "pairPayload": value.get("pairPayload").cloned().unwrap_or(Value::Null),
            "expiresAt": value.get("expiresAt").cloned().unwrap_or(Value::Null)
        }))),
        Err(error) => direct::error_response(StatusCode::CONFLICT, "LAN_NOT_READY", &error),
    }
}

async fn mobile_device(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Response {
    if request.method() != Method::DELETE || !direct::can_serve(&state, &request) {
        return original::proxy(State(state), request).await;
    }
    match state.mobile.revoke(&id) {
        Ok(value) => direct::json_response(direct::envelope(value)),
        Err(error) => direct::error_response(StatusCode::NOT_FOUND, "NOT_FOUND", &error),
    }
}

async fn lan_fallback(State(state): State<LanState>, request: Request) -> Response {
    if request.uri().path().starts_with("/api/") {
        return Response::builder()
            .status(StatusCode::UPGRADE_REQUIRED)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .header(header::UPGRADE, "websocket")
            .body(axum::body::Body::from(
                json!({
                    "ok": false,
                    "data": null,
                    "error": {
                        "code": "ENCRYPTED_CHANNEL_REQUIRED",
                        "message": "局域网 API 只接受 Noise 加密 WebSocket 通道"
                    }
                })
                .to_string(),
            ))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }
    let _ = state;
    direct::static_file(request).await
}

async fn secure_socket(
    State(state): State<LanState>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    Query(query): Query<WsQuery>,
    upgrade: WebSocketUpgrade,
) -> Response {
    upgrade
        .max_message_size(70_000)
        .on_upgrade(move |socket| run_secure(state, socket, query, address))
}

async fn run_secure(state: LanState, mut socket: WebSocket, query: WsQuery, address: SocketAddr) {
    let mode = query.mode.as_deref().unwrap_or("");
    if mode == "pair" {
        if let Err(error) = pair_socket(&state, &mut socket, &query, address).await {
            eprintln!("mobile pair channel: {error}");
            let _ = socket
                .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                    code: 4400,
                    reason: error.chars().take(100).collect::<String>().into(),
                })))
                .await;
        }
    } else if let Err(error) = device_socket(&state, &mut socket).await {
        eprintln!("mobile device channel: {error}");
        let _ = socket
            .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                code: 4401,
                reason: error.chars().take(100).collect::<String>().into(),
            })))
            .await;
    }
}

async fn pair_socket(
    state: &LanState,
    socket: &mut WebSocket,
    query: &WsQuery,
    address: SocketAddr,
) -> Result<(), String> {
    let code = query.pair.as_deref().unwrap_or("");
    let pairing = {
        let mut bridge = state
            .bridge
            .state
            .lock()
            .map_err(|error| error.to_string())?;
        let ip = address.ip().to_string();
        let now = now_ms();
        if let Some((count, reset_at)) = bridge.attempts.get(&ip)
            && *reset_at > now
            && *count >= 6
        {
            return Err("pair rate limit".into());
        }
        let valid = bridge
            .pairing
            .as_ref()
            .is_some_and(|pairing| pairing.expires_at > now && pairing.code == code);
        if !valid {
            let entry = bridge.attempts.entry(ip).or_insert((0, now + 60_000));
            if entry.1 <= now {
                *entry = (0, now + 60_000);
            }
            entry.0 += 1;
            return Err("pair expired".into());
        }
        bridge.pairing.clone().ok_or("pair expired")?
    };
    let (mut transport, remote_static) =
        handshake(socket, Some(&pairing.psk), &state.bridge).await?;
    let request = read_encrypted(socket, &mut transport).await?;
    if request.get("type").and_then(Value::as_str) != Some("pair") {
        return Err("配对消息无效".into());
    }
    let name = request
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 80)
        .unwrap_or("手机");
    let mut token_bytes = [0_u8; 32];
    rand::rng().fill_bytes(&mut token_bytes);
    let token = URL_SAFE_NO_PAD.encode(token_bytes);
    let now = now_ms();
    let device = state
        .bridge
        .runtime
        .store()
        .put(
            "mobile_devices",
            Map::from_iter([
                ("id".into(), json!(uuid::Uuid::new_v4().to_string())),
                ("name".into(), json!(name)),
                ("tokenHash".into(), json!(hash(&token))),
                (
                    "publicKey".into(),
                    json!(base64::engine::general_purpose::STANDARD.encode(remote_static)),
                ),
                ("createdAt".into(), json!(now)),
                ("lastSeenAt".into(), json!(now)),
                ("expiresAt".into(), json!(now + 30 * 86_400_000_i64)),
            ]),
        )
        .map_err(|error| error.to_string())?;
    {
        let mut bridge = state
            .bridge
            .state
            .lock()
            .map_err(|error| error.to_string())?;
        bridge.pairing = None;
        bridge.attempts.remove(&address.ip().to_string());
    }
    let mut safe = device.as_object().cloned().unwrap_or_default();
    safe.remove("tokenHash");
    let fingerprint = state
        .bridge
        .state
        .lock()
        .map(|state| state.fingerprint.clone())
        .map_err(|error| error.to_string())?;
    send_encrypted(
        socket,
        &mut transport,
        &json!({
            "type": "paired",
            "token": token,
            "device": Value::Object(safe),
            "serverPublicKey": stringify_public(&state.bridge),
            "fingerprint": fingerprint
        }),
    )
    .await?;
    let _ = state.bridge.runtime.store().event(
        "audit",
        "mobile.device.paired",
        json!({"deviceId": device.get("id").cloned().unwrap_or(Value::Null), "name": name, "encrypted": true}),
    );
    secure_loop(
        state,
        socket,
        &mut transport,
        device.get("id").and_then(Value::as_str).unwrap_or(""),
    )
    .await
}

async fn device_socket(state: &LanState, socket: &mut WebSocket) -> Result<(), String> {
    let (mut transport, _) = handshake(socket, None, &state.bridge).await?;
    let auth = read_encrypted(socket, &mut transport).await?;
    let token = auth
        .get("token")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or("缺少设备令牌")?;
    let token_hash = hash(token);
    let now = now_ms();
    let Some(mut device) = state
        .bridge
        .runtime
        .store()
        .list("mobile_devices")
        .map_err(|error| error.to_string())?
        .into_iter()
        .find(|device| {
            !device.get("revokedAt").is_some()
                && device
                    .get("expiresAt")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
                    > now as f64
                && device.get("tokenHash").and_then(Value::as_str) == Some(token_hash.as_str())
        })
    else {
        return Err("设备未配对或授权已失效".into());
    };
    if let Some(object) = device.as_object_mut() {
        object.insert("lastSeenAt".into(), json!(now));
    }
    state
        .bridge
        .runtime
        .store()
        .put(
            "mobile_devices",
            device.as_object().cloned().unwrap_or_default(),
        )
        .map_err(|error| error.to_string())?;
    let mut safe = device.as_object().cloned().unwrap_or_default();
    safe.remove("tokenHash");
    let fingerprint = state
        .bridge
        .state
        .lock()
        .map(|state| state.fingerprint.clone())
        .map_err(|error| error.to_string())?;
    send_encrypted(
        socket,
        &mut transport,
        &json!({
            "type": "ready",
            "device": Value::Object(safe),
            "fingerprint": fingerprint
        }),
    )
    .await?;
    secure_loop(
        state,
        socket,
        &mut transport,
        device.get("id").and_then(Value::as_str).unwrap_or(""),
    )
    .await
}

struct PendingRequest {
    method: String,
    path: String,
    headers: Map<String, Value>,
    chunks: Vec<u8>,
    expected_length: usize,
}

async fn secure_loop(
    state: &LanState,
    socket: &mut WebSocket,
    transport: &mut snow::TransportState,
    device_id: &str,
) -> Result<(), String> {
    let mut requests = HashMap::<String, PendingRequest>::new();
    loop {
        let frame = read_encrypted(socket, transport).await?;
        let id = frame
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        match frame.get("type").and_then(Value::as_str).unwrap_or("") {
            "ping" => {
                send_encrypted(socket, transport, &json!({"type": "pong", "at": now_ms()})).await?;
            }
            "request" if !id.is_empty() => {
                requests.insert(
                    id,
                    PendingRequest {
                        method: frame
                            .get("method")
                            .and_then(Value::as_str)
                            .unwrap_or("GET")
                            .into(),
                        path: frame
                            .get("path")
                            .and_then(Value::as_str)
                            .unwrap_or("/")
                            .into(),
                        headers: frame
                            .get("headers")
                            .and_then(Value::as_object)
                            .cloned()
                            .unwrap_or_default(),
                        chunks: Vec::new(),
                        expected_length: frame
                            .get("length")
                            .and_then(Value::as_f64)
                            .unwrap_or(0.0)
                            .max(0.0) as usize,
                    },
                );
            }
            "request.chunk" if !id.is_empty() => {
                let Some(request) = requests.get_mut(&id) else {
                    continue;
                };
                let bytes = frame
                    .get("data")
                    .and_then(Value::as_str)
                    .and_then(|value| base64::engine::general_purpose::STANDARD.decode(value).ok())
                    .unwrap_or_default();
                if request.chunks.len() + bytes.len() > 25_000_000 {
                    return Err("请求超过 25MB".into());
                }
                request.chunks.extend(bytes);
            }
            "request.end" if !id.is_empty() => {
                let Some(request) = requests.remove(&id) else {
                    continue;
                };
                execute_request(state, socket, transport, device_id, &id, request).await?;
            }
            _ => {}
        }
    }
}

async fn execute_request(
    state: &LanState,
    socket: &mut WebSocket,
    transport: &mut snow::TransportState,
    device_id: &str,
    id: &str,
    request: PendingRequest,
) -> Result<(), String> {
    let _ = request.expected_length;
    let allowed = mobile_route_allowed(
        &request.method,
        request.path.split('?').next().unwrap_or(""),
    );
    if !allowed {
        send_encrypted(
            socket,
            transport,
            &json!({
                "type": "response",
                "id": id,
                "status": 403,
                "headers": {"content-type": "application/json; charset=utf-8"}
            }),
        )
        .await?;
        send_encrypted(
            socket,
            transport,
            &json!({
                "type": "response.chunk",
                "id": id,
                "data": base64::engine::general_purpose::STANDARD.encode(json!({
                    "ok": false,
                    "data": null,
                    "error": {"code": "MOBILE_SCOPE_DENIED", "message": "手机端只能控制会话、任务与审批；系统设置仍需在电脑上操作"}
                }).to_string())
            }),
        )
        .await?;
        send_encrypted(
            socket,
            transport,
            &json!({"type": "response.end", "id": id}),
        )
        .await?;
        return Ok(());
    }
    let method = reqwest::Method::from_bytes(request.method.as_bytes())
        .map_err(|error| error.to_string())?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;
    let mut builder = client.request(
        method,
        format!(
            "http://127.0.0.1:{}{}",
            state.bridge.main_port, request.path
        ),
    );
    for (key, value) in &request.headers {
        let lower = key.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "content-type" | "accept" | "range" | "idempotency-key" | "last-event-id"
        ) && let Some(value) = value.as_str()
        {
            builder = builder.header(key, value);
        }
    }
    builder = builder
        .header(
            header::AUTHORIZATION,
            format!("Bearer {}", state.bridge.session_token),
        )
        .header(
            header::ORIGIN,
            format!("http://127.0.0.1:{}", state.bridge.main_port),
        )
        .header("x-nexcore-mobile-device", device_id)
        .body(request.chunks);
    let response = builder.send().await.map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter(|(name, _)| {
            !matches!(
                name.as_str().to_ascii_lowercase().as_str(),
                "connection" | "content-length" | "transfer-encoding"
            )
        })
        .filter_map(|(name, value)| {
            value
                .to_str()
                .ok()
                .map(|value| (name.as_str().to_string(), json!(value)))
        })
        .collect::<Map<String, Value>>();
    send_encrypted(
        socket,
        transport,
        &json!({"type": "response", "id": id, "status": status, "headers": headers}),
    )
    .await?;
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    for chunk in bytes.chunks(30_000) {
        send_encrypted(
            socket,
            transport,
            &json!({
                "type": "response.chunk",
                "id": id,
                "data": base64::engine::general_purpose::STANDARD.encode(chunk)
            }),
        )
        .await?;
    }
    send_encrypted(
        socket,
        transport,
        &json!({"type": "response.end", "id": id}),
    )
    .await
}

async fn handshake(
    socket: &mut WebSocket,
    psk: Option<&[u8]>,
    bridge: &MobileBridge,
) -> Result<(snow::TransportState, Vec<u8>), String> {
    let (private, _) = {
        let state = bridge.state.lock().map_err(|error| error.to_string())?;
        (state.server_private.clone(), state.server_public.clone())
    };
    let pattern = if psk.is_some() {
        "Noise_XXpsk0_25519_ChaChaPoly_BLAKE2b"
    } else {
        "Noise_XX_25519_ChaChaPoly_BLAKE2b"
    };
    let params = pattern
        .parse::<snow::params::NoiseParams>()
        .map_err(|error| error.to_string())?;
    let mut builder = snow::Builder::new(params);
    builder = builder.local_private_key(&private);
    if let Some(psk) = psk {
        builder = builder.psk(0, psk);
    }
    let mut noise = builder
        .build_responder()
        .map_err(|error| error.to_string())?;
    let first = next_binary(socket).await?;
    let mut buffer = vec![0_u8; 65535];
    noise
        .read_message(&first, &mut buffer)
        .map_err(|error| error.to_string())?;
    let reply_length = noise
        .write_message(&[], &mut buffer)
        .map_err(|error| error.to_string())?;
    socket
        .send(Message::Binary(buffer[..reply_length].to_vec().into()))
        .await
        .map_err(|error| error.to_string())?;
    let third = next_binary(socket).await?;
    noise
        .read_message(&third, &mut buffer)
        .map_err(|error| error.to_string())?;
    let remote = noise.get_remote_static().unwrap_or_default().to_vec();
    let transport = noise
        .into_transport_mode()
        .map_err(|error| error.to_string())?;
    Ok((transport, remote))
}

async fn next_binary(socket: &mut WebSocket) -> Result<Vec<u8>, String> {
    tokio::time::timeout(std::time::Duration::from_secs(12), async {
        loop {
            match socket.recv().await {
                Some(Ok(Message::Binary(bytes))) => return Ok(bytes.to_vec()),
                Some(Ok(Message::Close(_))) | None => {
                    return Err("加密连接已关闭".into());
                }
                Some(Ok(Message::Ping(bytes))) => {
                    let _ = socket.send(Message::Pong(bytes)).await;
                }
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(error.to_string()),
            }
        }
    })
    .await
    .map_err(|_| "加密握手超时".to_string())?
}

async fn read_encrypted(
    socket: &mut WebSocket,
    transport: &mut snow::TransportState,
) -> Result<Value, String> {
    let bytes = next_binary(socket).await?;
    let mut buffer = vec![0_u8; 70_000];
    let length = transport
        .read_message(&bytes, &mut buffer)
        .map_err(|error| error.to_string())?;
    serde_json::from_slice(&buffer[..length]).map_err(|_| "invalid encrypted frame".into())
}

async fn send_encrypted(
    socket: &mut WebSocket,
    transport: &mut snow::TransportState,
    value: &Value,
) -> Result<(), String> {
    let mut buffer = vec![0_u8; 70_000];
    let length = transport
        .write_message(value.to_string().as_bytes(), &mut buffer)
        .map_err(|error| error.to_string())?;
    socket
        .send(Message::Binary(buffer[..length].to_vec().into()))
        .await
        .map_err(|error| error.to_string())
}

fn mobile_route_allowed(method: &str, path: &str) -> bool {
    if path.starts_with("/api/mobile") {
        return false;
    }
    if path == "/api/export" || path == "/api/bootstrap" {
        return false;
    }
    if path.starts_with("/api/files/pick")
        || path.starts_with("/api/fs/pick")
        || path.starts_with("/api/fs")
    {
        return false;
    }
    if method != "GET"
        && (path == "/api/settings"
            || path == "/api/workspace-root"
            || path == "/api/asr"
            || path == "/api/search"
            || path.starts_with("/api/providers")
            || path.starts_with("/api/agents")
            || path.starts_with("/api/mcp")
            || path.starts_with("/api/plugins")
            || path.starts_with("/api/approval-rules")
            || path.starts_with("/api/tools"))
    {
        return false;
    }
    true
}

fn generate_noise_keys() -> Result<(Vec<u8>, Vec<u8>), String> {
    let params = "Noise_XX_25519_ChaChaPoly_BLAKE2b"
        .parse::<snow::params::NoiseParams>()
        .map_err(|error| error.to_string())?;
    let keys = snow::Builder::new(params)
        .generate_keypair()
        .map_err(|error| error.to_string())?;
    Ok((keys.public, keys.private))
}

fn stringify_public(bridge: &MobileBridge) -> String {
    bridge
        .state
        .lock()
        .map(|state| base64::engine::general_purpose::STANDARD.encode(&state.server_public))
        .unwrap_or_default()
}

fn qr_data_url(value: &str) -> Result<String, String> {
    let code = QrCode::new(value.as_bytes()).map_err(|error| error.to_string())?;
    let image = code
        .render::<image::Luma<u8>>()
        .min_dimensions(260, 260)
        .quiet_zone(true)
        .build();
    let mut bytes = Vec::new();
    image
        .write_to(
            &mut std::io::Cursor::new(&mut bytes),
            image::ImageFormat::Png,
        )
        .map_err(|error| error.to_string())?;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

fn lan_addresses() -> Vec<String> {
    if let Ok(host) = std::env::var("NEXCORE_PAIR_HOST")
        && !host.is_empty()
    {
        return vec![host];
    }
    let mut addresses = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|interface| !interface.is_loopback())
        .filter_map(|interface| match interface.addr {
            if_addrs::IfAddr::V4(address) => Some((interface.name, address.ip)),
            _ => None,
        })
        .filter(|(name, ip)| {
            let virtual_name = {
                let name = name.to_ascii_lowercase();
                [
                    "vmware",
                    "virtualbox",
                    "vbox",
                    "vethernet",
                    "hyper-v",
                    "docker",
                    "wsl",
                    "bluetooth",
                ]
                .iter()
                .any(|needle| name.contains(needle))
            };
            !virtual_name && (ip.is_private() || matches!(ip.octets(), [100, 64..=127, ..]))
        })
        .collect::<Vec<_>>();
    addresses.sort_by(|(left_name, left_ip), (right_name, right_ip)| {
        let score = |name: &str| {
            let lower = name.to_ascii_lowercase();
            if lower.contains("wlan") || lower.contains("wi") || lower.contains("wireless") {
                30
            } else if lower.contains("ethernet") || name.contains("以太网") {
                20
            } else {
                0
            }
        };
        score(right_name)
            .cmp(&score(left_name))
            .then_with(|| left_ip.to_string().cmp(&right_ip.to_string()))
    });
    addresses
        .into_iter()
        .map(|(_, ip)| ip.to_string())
        .collect()
}

fn hash(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

async fn to_json_object(body: axum::body::Body) -> Map<String, Value> {
    axum::body::to_bytes(body, 2_000_001)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/mobile/status", any(mobile_status))
        .route("/api/mobile/install", any(mobile_install))
        .route("/api/mobile/enable", any(mobile_enable))
        .route("/api/mobile/pairing", any(mobile_pairing))
        .route("/api/mobile/emulator-pairing", any(mobile_emulator_pairing))
        .route("/api/mobile/devices/{id}", any(mobile_device))
}
