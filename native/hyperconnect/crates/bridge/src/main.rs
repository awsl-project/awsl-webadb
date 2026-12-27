//! Headless loopback HTTP/WebSocket bridge for Xiaomi HyperConnect (Lyra + WFD).
mod media;
mod state;

use std::{
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
};

use axum::{
    Json, Router,
    extract::{
        DefaultBodyLimit, Path, Query, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{delete, get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use mi_core::{DeviceProfile, ServiceRegion};
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;

use crate::state::BridgeState;

#[derive(Clone)]
struct AppState {
    bridge: Arc<BridgeState>,
    token: String,
}

#[derive(Deserialize)]
struct TokenQuery {
    token: Option<String>,
    owner: Option<String>,
}

fn authorized(headers: &HeaderMap, query: Option<&TokenQuery>, expected: &str) -> bool {
    if expected.is_empty() {
        return true;
    }
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok())
        && let Some(bearer) = auth.strip_prefix("Bearer ")
        && bearer == expected
    {
        return true;
    }
    if let Some(q) = query
        && q.token.as_deref() == Some(expected)
    {
        return true;
    }
    false
}

fn owner_from_headers(headers: &HeaderMap) -> String {
    headers
        .get("x-webadb-owner")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 64
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .unwrap_or("default")
        .to_string()
}

fn err_response(status: StatusCode, err: impl std::fmt::Display) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(serde_json::json!({ "message": err.to_string() })))
}

async fn health(
    State(app): State<AppState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let owner = owner_from_headers(&headers);
    let accounts = app.bridge.list_accounts(&owner).await.map(|a| a.len()).unwrap_or(0);
    let devices = app.bridge.list_devices(&owner).await.len();
    let discovered = app.bridge.list_discovered().await.len();
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "accounts": accounts,
            "devices": devices,
            "discovered": discovered
        })),
    )
}

async fn list_accounts(
    State(app): State<AppState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let owner = owner_from_headers(&headers);
    match app.bridge.list_accounts(&owner).await {
        Ok(list) => (StatusCode::OK, Json(serde_json::json!(list))),
        Err(err) => err_response(StatusCode::INTERNAL_SERVER_ERROR, err),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartQrBody {
    region: Option<String>,
    profile: Option<String>,
}

async fn start_qr(
    State(app): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<StartQrBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let region = body
        .region
        .as_deref()
        .and_then(ServiceRegion::parse_slug)
        .unwrap_or(ServiceRegion::Cn);
    let profile = body
        .profile
        .as_deref()
        .and_then(DeviceProfile::parse_slug)
        .unwrap_or(DeviceProfile::Pc);
    let owner = owner_from_headers(&headers);
    match app.bridge.start_qr_login(owner, region, profile).await {
        Ok(dto) => (StatusCode::OK, Json(serde_json::json!(dto))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn get_qr(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(login_id): Path<String>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.get_qr_login(&login_id).await {
        Some(dto) => (StatusCode::OK, Json(serde_json::json!(dto))),
        None => err_response(StatusCode::NOT_FOUND, "login session not found"),
    }
}

async fn remove_account(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(account_id): Path<String>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let owner = owner_from_headers(&headers);
    match app.bridge.remove_account(&owner, &account_id).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn list_discovered(
    State(app): State<AppState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let list = app.bridge.list_discovered().await;
    (StatusCode::OK, Json(serde_json::json!(list)))
}

async fn scan_discovered(
    State(app): State<AppState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    app.bridge.trigger_scan().await;
    let list = app.bridge.list_discovered().await;
    (StatusCode::OK, Json(serde_json::json!(list)))
}

async fn list_devices(
    State(app): State<AppState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let owner = owner_from_headers(&headers);
    let list = app.bridge.list_devices(&owner).await;
    (StatusCode::OK, Json(serde_json::json!(list)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectDeviceBody {
    account_id: Option<String>,
    ip: String,
    port: Option<u16>,
    local_ip: Option<String>,
    name: Option<String>,
    device_type: Option<u32>,
}

async fn connect_device(
    State(app): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ConnectDeviceBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Ok(ip) = body.ip.trim().parse::<Ipv4Addr>() else {
        return err_response(StatusCode::BAD_REQUEST, "invalid IPv4 address");
    };
    let local_ip = body
        .local_ip
        .as_deref()
        .and_then(|s| s.trim().parse::<Ipv4Addr>().ok());
    let owner = owner_from_headers(&headers);
    match app
        .bridge
        .connect_device(
            &owner,
            body.account_id,
            ip,
            body.port,
            local_ip,
            body.name,
            body.device_type,
        )
        .await
    {
        Ok(dto) => (StatusCode::OK, Json(serde_json::json!(dto))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn disconnect_device(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let owner = owner_from_headers(&headers);
    match app.bridge.disconnect_device(&owner, &device_id).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn recent_apps(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.recent_apps(&device_id).await {
        Ok(apps) => (StatusCode::OK, Json(serde_json::json!(apps))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenScreenBody {
    kind: String,
    package_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    density: Option<u32>,
}

async fn open_screen(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
    Json(body): Json<OpenScreenBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app
        .bridge
        .open_screen(
            &device_id,
            &body.kind,
            body.package_name,
            body.width,
            body.height,
            body.density,
        )
        .await
    {
        Ok(dto) => (StatusCode::OK, Json(serde_json::json!(dto))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
struct ResizeBody {
    width: u32,
    height: u32,
    density: Option<u32>,
    sequence: Option<u64>,
}

async fn resize_screen(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path((_device_id, stream_id)): Path<(String, String)>,
    Json(body): Json<ResizeBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app
        .bridge
        .resize_screen(
            &stream_id,
            body.width,
            body.height,
            body.density,
            body.sequence,
        )
        .await
    {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
struct MouseBody {
    action: u32,
    x: i32,
    y: i32,
    #[serde(default)]
    state: u32,
    #[serde(default)]
    scroll: i32,
}

async fn mouse_input(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path((_device_id, stream_id)): Path<(String, String)>,
    Json(body): Json<MouseBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app
        .bridge
        .send_mouse(
            &stream_id,
            body.action,
            body.x,
            body.y,
            body.state,
            body.scroll,
        )
        .await
    {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
struct KeyBody {
    code: u32,
    down: bool,
    #[serde(default)]
    meta: u32,
}

async fn key_input(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path((_device_id, stream_id)): Path<(String, String)>,
    Json(body): Json<KeyBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app
        .bridge
        .send_key(&stream_id, body.code, body.down, body.meta)
        .await
    {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
struct TextBody {
    text: String,
}

async fn text_input(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path((_device_id, stream_id)): Path<(String, String)>,
    Json(body): Json<TextBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.send_text(&stream_id, &body.text).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn request_keyframe(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path((_device_id, stream_id)): Path<(String, String)>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.request_keyframe(&stream_id).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn close_screen(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path((device_id, stream_id)): Path<(String, String)>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.close_screen(&device_id, &stream_id).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn get_clipboard(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.get_clipboard(&device_id).await {
        Ok(dto) => (StatusCode::OK, Json(serde_json::json!(dto))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
struct SetClipboardBody {
    text: String,
}

async fn set_clipboard(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
    Json(body): Json<SetClipboardBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.set_clipboard_text(&device_id, &body.text).await {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "ok": true }))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendMiShareBody {
    file_name: String,
    content_base64: String,
}

async fn send_mishare(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
    Json(body): Json<SendMiShareBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Ok(bytes) = B64.decode(body.content_base64.as_bytes()) else {
        return err_response(StatusCode::BAD_REQUEST, "invalid base64 file content");
    };
    match app
        .bridge
        .send_mishare_file(&device_id, &body.file_name, bytes)
        .await
    {
        Ok(res) => (StatusCode::OK, Json(serde_json::json!(res))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn list_received_mishare(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.list_received_files(&device_id).await {
        Ok(files) => (StatusCode::OK, Json(serde_json::json!(files))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DropFileBody {
    file_name: String,
    content_base64: String,
    x: i32,
    y: i32,
}

async fn drop_file_screen(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path((_device_id, stream_id)): Path<(String, String)>,
    Json(body): Json<DropFileBody>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Ok(bytes) = B64.decode(body.content_base64.as_bytes()) else {
        return err_response(StatusCode::BAD_REQUEST, "invalid base64 file content");
    };
    match app
        .bridge
        .drop_file_to_screen(&stream_id, &body.file_name, bytes, body.x, body.y)
        .await
    {
        Ok(res) => (StatusCode::OK, Json(serde_json::json!(res))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

#[derive(Deserialize)]
struct FileNameQuery {
    name: String,
}

async fn download_mishare(
    State(app): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileNameQuery>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    match app.bridge.read_received_file("mishare-received", &q.name).await {
        Ok((name, bytes)) => (
            StatusCode::OK,
            [
                ("content-type", "application/octet-stream".to_string()),
                (
                    "content-disposition",
                    format!("attachment; filename=\"{name}\""),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn download_clipboard_file(
    State(app): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileNameQuery>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    match app
        .bridge
        .read_received_file("clipboard-cache/files", &q.name)
        .await
    {
        Ok((name, bytes)) => (
            StatusCode::OK,
            [
                ("content-type", "application/octet-stream".to_string()),
                (
                    "content-disposition",
                    format!("attachment; filename=\"{name}\""),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn get_relay(
    State(app): State<AppState>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> impl IntoResponse {
    if !authorized(&headers, None, &app.token) {
        return err_response(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    match app.bridge.get_relay(&device_id).await {
        Ok(dto) => (StatusCode::OK, Json(serde_json::json!(dto))),
        Err(err) => err_response(StatusCode::BAD_REQUEST, format!("{err:#}")),
    }
}

async fn ws_events(
    State(app): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if !authorized(&headers, Some(&query), &app.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let owner = query
        .owner
        .as_deref()
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 64
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .map(str::to_string)
        .unwrap_or_else(|| owner_from_headers(&headers));
    ws.on_upgrade(move |socket| handle_events_ws(socket, app.bridge, owner))
}

async fn handle_events_ws(mut socket: WebSocket, bridge: Arc<BridgeState>, owner: String) {
    let mut rx = bridge.events.subscribe();
    while let Ok(ev) = rx.recv().await {
        if !bridge.event_visible_to_owner(&ev, &owner).await {
            continue;
        }
        let Ok(text) = serde_json::to_string(&ev) else {
            continue;
        };
        if socket.send(Message::Text(text.into())).await.is_err() {
            break;
        }
    }
}

async fn ws_media(
    State(app): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<TokenQuery>,
    Path(stream_id): Path<String>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if !authorized(&headers, Some(&query), &app.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(open) = app.bridge.get_screen(&stream_id).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    ws.on_upgrade(move |socket| handle_media_ws(socket, open))
}

async fn handle_media_ws(mut socket: WebSocket, open: Arc<state::OpenScreen>) {
    let Some((mut rx, control)) = open.wfd.lock().await.subscribe() else {
        return;
    };
    control.request_keyframe();
    loop {
        let frame = tokio::select! {
            _ = control.wait_stopped() => break,
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                _ => continue,
            },
            frame = rx.recv() => frame,
        };
        match frame {
            Ok(frame) => {
                let sent = tokio::select! {
                    _ = control.wait_stopped() => break,
                    result = socket.send(Message::Binary(frame.into())) => result,
                    _ = tokio::time::sleep(std::time::Duration::from_secs(8)) => break,
                };
                if sent.is_err() {
                    break;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                control.request_keyframe();
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
        }
    }
}

#[derive(Serialize)]
struct StartupBanner {
    port: u16,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,mdns_sd=warn".into()),
        )
        .with_writer(std::io::stderr)
        .init();

    let host: Ipv4Addr = std::env::var("HYPERCONNECT_HOST")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(Ipv4Addr::LOCALHOST);
    let port: u16 = std::env::var("HYPERCONNECT_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let token = std::env::var("HYPERCONNECT_TOKEN").unwrap_or_default();

    let bridge = BridgeState::new()?;
    let app = AppState { bridge, token };

    let router = Router::new()
        .route("/health", get(health))
        .route("/accounts", get(list_accounts))
        .route("/accounts/qr/start", post(start_qr))
        .route("/accounts/qr/{login_id}", get(get_qr))
        .route("/accounts/{account_id}", delete(remove_account))
        .route("/discover", get(list_discovered))
        .route("/discover/scan", post(scan_discovered))
        .route("/devices", get(list_devices))
        .route("/devices/connect", post(connect_device))
        .route("/devices/{device_id}/disconnect", post(disconnect_device))
        .route("/devices/{device_id}/apps/recent", get(recent_apps))
        .route("/devices/{device_id}/screens", post(open_screen))
        .route(
            "/devices/{device_id}/screens/{stream_id}/resize",
            post(resize_screen),
        )
        .route(
            "/devices/{device_id}/screens/{stream_id}/input/mouse",
            post(mouse_input),
        )
        .route(
            "/devices/{device_id}/screens/{stream_id}/input/key",
            post(key_input),
        )
        .route(
            "/devices/{device_id}/screens/{stream_id}/input/text",
            post(text_input),
        )
        .route(
            "/devices/{device_id}/screens/{stream_id}/keyframe",
            post(request_keyframe),
        )
        .route(
            "/devices/{device_id}/screens/{stream_id}/drop",
            post(drop_file_screen).layer(DefaultBodyLimit::max(90 * 1024 * 1024)),
        )
        .route(
            "/devices/{device_id}/screens/{stream_id}",
            delete(close_screen),
        )
        .route(
            "/devices/{device_id}/clipboard",
            get(get_clipboard).post(set_clipboard),
        )
        .route("/clipboard/file", get(download_clipboard_file))
        .route(
            "/devices/{device_id}/mishare/send",
            post(send_mishare).layer(DefaultBodyLimit::max(90 * 1024 * 1024)),
        )
        .route(
            "/devices/{device_id}/mishare/received",
            get(list_received_mishare),
        )
        .route("/mishare/download", get(download_mishare))
        .route("/devices/{device_id}/relay", get(get_relay))
        .route("/ws/events", get(ws_events))
        .route("/ws/media/{stream_id}", get(ws_media))
        .with_state(app);

    let listener = TcpListener::bind(SocketAddr::from((host, port))).await?;
    let bound = listener.local_addr()?;
    println!("{}", serde_json::to_string(&StartupBanner { port: bound.port() })?);
    tracing::info!("hyperconnect-bridge listening on {bound}");

    axum::serve(listener, router).await?;
    Ok(())
}
