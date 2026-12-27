//! Shared runtime state for hyperconnect-bridge: accounts, QR logins, mDNS discovery,
//! Lyra sessions, open desktop/app screens, and WFD media streams.
use std::{
    collections::{BTreeMap, HashMap},
    net::Ipv4Addr,
    sync::Arc,
};

use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use mi_core::{
    Account, AccountRecord, AccountStore, ConnectOptions, DeviceProfile, QrLogin, ServiceRegion,
    Session,
    discovery::{
        DeviceEndpoint, MdnsEvent, MdnsWatcher, discover_peer, find_local_ip_in_subnet, interfaces,
    },
    features::{
        clipboard::Clipboard,
        desktop::{AppOptions, MouseAction, Screen, ScreenConfiguration, ScreenEvent},
        mishare::{MiShare, ReceivePolicy, TransferSummary},
        relay::{RelayApp, RelayEvent, RelayMonitor},
    },
    identity::qr::fetch_user_profile,
    paths,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock, broadcast};
use uuid::Uuid;

use crate::media::wfd::WfdStream;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDto {
    pub id: String,
    pub masked_uid: String,
    pub display_name: String,
    pub region: String,
    pub profile: String,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub remembered_devices: Vec<RememberedDeviceDto>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RememberedDeviceDto {
    name: String,
    ip: String,
    paused: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QrLoginStateDto {
    pub login_id: String,
    pub status: String, // "pending" | "success" | "error"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub qr_png_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in_sec: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<AccountDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredDeviceDto {
    pub id: String,
    pub instance: String,
    pub name: String,
    pub ip: String,
    pub port: u16,
    pub local_ip: String,
    pub device_type: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCapabilitiesDto {
    pub mirror: bool,
    pub app_windows: bool,
    pub recent_apps: bool,
    pub relay: bool,
    pub mishare: bool,
    pub clipboard: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDto {
    pub id: String,
    pub account_id: String,
    pub name: String,
    pub ip: String,
    pub port: u16,
    pub local_ip: String,
    pub device_type: u32,
    pub state: String, // "device" | "connecting" | "offline"
    pub screen_count: usize,
    pub capabilities: DeviceCapabilitiesDto,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RememberedDevice {
    pub account_id: String,
    #[serde(default)]
    pub peer_id: String,
    pub name: String,
    pub ip: String,
    pub port: u16,
    pub device_type: u32,
    pub paused: bool,
}

impl RememberedDevice {
    fn matches_peer(&self, account: &str, peer: &str) -> bool {
        self.account_id == account && !peer.is_empty() && self.peer_id == peer
    }

    fn previous(&self, list: &[Self]) -> Option<usize> {
        let account = list.iter().enumerate().filter(|(_, r)| r.account_id == self.account_id);
        if let Some(i) = list.iter().position(|r| r.matches_peer(&self.account_id, &self.peer_id)) {
            return Some(i);
        }
        if let Some((i, _)) = account.clone().find(|(_, r)| {
            r.ip == self.ip && (r.peer_id.is_empty() || self.peer_id.is_empty())
        }) {
            return Some(i);
        }
        let mut matches = account.filter(|(_, r)| !self.name.is_empty() && r.name == self.name);
        let (i, old) = matches.next()?;
        (old.peer_id.is_empty() && matches.next().is_none()).then_some(i)
    }

    fn remember(mut self, list: &mut Vec<Self>) {
        if let Some(i) = self.previous(list) {
            let old = list.remove(i);
            if self.name == self.ip && old.name != old.ip {
                self.name = old.name;
            }
            if self.peer_id.is_empty() {
                self.peer_id = old.peer_id;
            }
        }
        for old in list.iter_mut().filter(|old| old.ip == self.ip) {
            old.ip.clear();
            old.port = 0;
        }
        list.push(self);
    }

    fn reconnect_target<'a>(list: &'a [Self], ip: &str, name: &str) -> Option<&'a Self> {
        let by_ip = list.iter().rev().find(|r| r.ip == ip);
        if name.is_empty() || by_ip.is_some_and(|r| r.name == name) {
            return by_ip.filter(|r| !r.paused);
        }
        let mut matches = list.iter().filter(|r| r.name == name);
        let entry = matches.next().or(by_ip)?;
        (!entry.paused && matches.next().is_none()).then_some(entry)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenDto {
    pub stream_id: String,
    pub device_id: String,
    pub kind: String, // "desktop" | "app"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    pub app_name: String,
    pub screen_id: u32,
    pub session_id: u64,
    pub width: u32,
    pub height: u32,
    pub real_width: u32,
    pub real_height: u32,
    pub landscape: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentAppDto {
    pub package_name: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_base64: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    pub files: Vec<String>,
    pub updated_at_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiShareResultDto {
    pub bytes: u64,
    pub files: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<RelayApp>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BridgeEvent {
    DiscoveryUpdated {
        devices: Vec<DiscoveredDeviceDto>,
    },
    AccountsUpdated {
        accounts: Vec<AccountDto>,
    },
    DeviceUpdated {
        device: DeviceDto,
    },
    DeviceRemoved {
        device_id: String,
    },
    ScreenUpdated {
        screen: ScreenDto,
    },
    ScreenClosed {
        device_id: String,
        stream_id: String,
        reason: String,
    },
    ClipboardUpdated {
        device_id: String,
        clipboard: ClipboardDto,
    },
    MiShareReceived {
        device_id: String,
        result: MiShareResultDto,
    },
    RelayUpdated {
        device_id: String,
        relay: RelayDto,
    },
    PhoneCastRequested {
        device_id: String,
        kind: String, // "mirror" | "attach"
        session_id: u64,
    },
}

pub struct OpenScreen {
    pub info: RwLock<ScreenDto>,
    pub screen: Screen,
    resize_sequence: Mutex<u64>,
    pub wfd: Arc<Mutex<WfdStream>>,
}

pub struct ConnectedDevice {
    pub id: String,
    pub owner_id: String,
    pub account_id: String,
    pub name: String,
    pub ip: Ipv4Addr,
    pub port: u16,
    pub local_ip: Ipv4Addr,
    pub device_type: u32,
    pub session: Session,
    pub screens: RwLock<HashMap<String, Arc<OpenScreen>>>,
    pub clipboard: Mutex<Option<Clipboard>>,
    pub last_clipboard: RwLock<ClipboardDto>,
    pub relay: Mutex<Option<RelayMonitor>>,
    pub last_relay: RwLock<RelayDto>,
    pub received_files: RwLock<Vec<String>>,
}

pub struct BridgeState {
    pub store: AccountStore,
    pub account_owners: RwLock<HashMap<String, String>>,
    pub qr_logins: RwLock<HashMap<String, QrLoginStateDto>>,
    pub discovered: RwLock<BTreeMap<String, DiscoveredDeviceDto>>,
    pub devices: RwLock<HashMap<String, Arc<ConnectedDevice>>>,
    pub remembered: RwLock<Vec<RememberedDevice>>,
    pub reconnecting: Mutex<std::collections::HashSet<String>>,
    pub screens_index: RwLock<HashMap<String, (String, Arc<OpenScreen>)>>,
    pub events: broadcast::Sender<BridgeEvent>,
    mdns_watcher: Mutex<Option<MdnsWatcher>>,
}

impl BridgeState {
    pub fn new() -> Result<Arc<Self>> {
        paths::ensure_trusted_app_dirs()?;
        let store = AccountStore::default_store();
        let (events, _) = broadcast::channel(256);
        let (watcher, mut mdns_rx) = MdnsWatcher::start();

        let remembered = load_remembered_devices();
        let account_owners = load_account_owners();
        let state = Arc::new(Self {
            store,
            account_owners: RwLock::new(account_owners),
            qr_logins: RwLock::new(HashMap::new()),
            discovered: RwLock::new(BTreeMap::new()),
            devices: RwLock::new(HashMap::new()),
            remembered: RwLock::new(remembered),
            reconnecting: Mutex::new(std::collections::HashSet::new()),
            screens_index: RwLock::new(HashMap::new()),
            events,
            mdns_watcher: Mutex::new(Some(watcher)),
        });

        let weak = Arc::downgrade(&state);
        tokio::spawn(async move {
            while let Some(ev) = mdns_rx.recv().await {
                let Some(st) = weak.upgrade() else {
                    break;
                };
                match ev {
                    MdnsEvent::Upsert(ep) => {
                        let dto = endpoint_to_dto(&ep);
                        let list = {
                            let mut map = st.discovered.write().await;
                            map.insert(ep.instance.clone(), dto.clone());
                            map.values().cloned().collect::<Vec<_>>()
                        };
                        let _ = st
                            .events
                            .send(BridgeEvent::DiscoveryUpdated { devices: list });
                        st.maybe_auto_reconnect(&dto).await;
                    }
                    MdnsEvent::Removed { instance } => {
                        let list = {
                            let mut map = st.discovered.write().await;
                            map.remove(&instance);
                            map.values().cloned().collect::<Vec<_>>()
                        };
                        let _ = st
                            .events
                            .send(BridgeEvent::DiscoveryUpdated { devices: list });
                    }
                    MdnsEvent::NetworkChanged(_) => {
                        if let Some(w) = st.mdns_watcher.lock().await.as_mut() {
                            w.sync_interfaces(true);
                        }
                    }
                }
            }
        });

        #[cfg(target_os = "macos")]
        {
            let weak_mac = Arc::downgrade(&state);
            tokio::spawn(async move {
                run_macos_bonjour_discovery(weak_mac).await;
            });
        }

        Ok(state)
    }

    pub async fn list_accounts(&self, owner_id: &str) -> Result<Vec<AccountDto>> {
        let active_id = self.store.active_id()?;
        let records = self.store.list()?;
        let remembered = self.remembered.read().await;
        let owners = self.account_owners.read().await;
        Ok(records
            .into_iter()
            .filter(|r| {
                owners
                    .get(&r.id)
                    .map(|o| o == owner_id)
                    .unwrap_or(owner_id == "default")
            })
            .map(|r| {
                let mut account = account_to_dto(&r, active_id.as_deref() == Some(r.id.as_str()));
                account.remembered_devices = remembered
                    .iter()
                    .rev()
                    .filter(|device| device.account_id == r.id && !device.ip.is_empty())
                    .map(|device| RememberedDeviceDto {
                        name: device.name.clone(),
                        ip: device.ip.clone(),
                        paused: device.paused,
                    })
                    .collect();
                account
            })
            .collect())
    }

    pub async fn start_qr_login(
        self: &Arc<Self>,
        owner_id: String,
        region: ServiceRegion,
        profile: DeviceProfile,
    ) -> Result<QrLoginStateDto> {
        let staging_guard = self.store.new_staging_guard()?;
        let staging_dir = staging_guard.path().to_path_buf();
        let login =
            QrLogin::begin_with_options(&staging_dir, "miconnect", region, "zh_CN").await?;
        let login_id = Uuid::new_v4().to_string();
        let initial = QrLoginStateDto {
            login_id: login_id.clone(),
            status: "pending".into(),
            qr_png_base64: Some(B64.encode(&login.qr_bytes)),
            expires_in_sec: Some(login.expires_in.as_secs()),
            account: None,
            error: None,
        };
        self.qr_logins
            .write()
            .await
            .insert(login_id.clone(), initial.clone());

        let state = Arc::clone(self);
        let lid = login_id.clone();
        tokio::spawn(async move {
            let mut guard = staging_guard;
            let outcome = async {
                let creds = login.wait().await?;
                let (mut record, _account) = state
                    .store
                    .complete_login(guard.path(), &creds, profile)
                    .await?;
                guard.disarm();
                if let Ok(user_profile) =
                    fetch_user_profile(&record.user_id, &paths::icons_cache_dir()).await
                    && !user_profile.nickname.trim().is_empty()
                {
                    let _ = state.store.update_profile(
                        &record.id,
                        user_profile.nickname.clone(),
                        user_profile.avatar_path.clone(),
                    );
                    record.label = user_profile.nickname;
                }
                Ok::<AccountRecord, anyhow::Error>(record)
            }
            .await;

            let next = match outcome {
                Ok(record) => {
                    {
                        let mut owners = state.account_owners.write().await;
                        owners.insert(record.id.clone(), owner_id.clone());
                        save_account_owners(&owners);
                    }
                    let dto = account_to_dto(&record, true);
                    if let Ok(accounts) = state.list_accounts(&owner_id).await {
                        let _ = state.events.send(BridgeEvent::AccountsUpdated { accounts });
                    }
                    QrLoginStateDto {
                        login_id: lid.clone(),
                        status: "success".into(),
                        qr_png_base64: None,
                        expires_in_sec: None,
                        account: Some(dto),
                        error: None,
                    }
                }
                Err(err) => QrLoginStateDto {
                    login_id: lid.clone(),
                    status: "error".into(),
                    qr_png_base64: None,
                    expires_in_sec: None,
                    account: None,
                    error: Some(format!("{err:#}")),
                },
            };
            state.qr_logins.write().await.insert(lid, next);
        });

        Ok(initial)
    }

    pub async fn get_qr_login(&self, login_id: &str) -> Option<QrLoginStateDto> {
        self.qr_logins.read().await.get(login_id).cloned()
    }

    pub async fn remove_account(&self, owner_id: &str, account_id: &str) -> Result<()> {
        {
            let owners = self.account_owners.read().await;
            let actual = owners.get(account_id).map(|s| s.as_str()).unwrap_or("default");
            if actual != owner_id {
                bail!("account belongs to another user");
            }
        }
        let to_close: Vec<String> = {
            self.devices
                .read()
                .await
                .values()
                .filter(|d| d.account_id == account_id)
                .map(|d| d.id.clone())
                .collect()
        };
        for device_id in to_close {
            let _ = self.disconnect_device(owner_id, &device_id).await;
        }
        self.store.remove(account_id)?;
        {
            let mut list = self.remembered.write().await;
            list.retain(|entry| entry.account_id != account_id);
            save_remembered_devices(&list);
        }
        {
            let mut owners = self.account_owners.write().await;
            owners.remove(account_id);
            save_account_owners(&owners);
        }
        if let Ok(accounts) = self.list_accounts(owner_id).await {
            let _ = self.events.send(BridgeEvent::AccountsUpdated { accounts });
        }
        Ok(())
    }

    pub async fn trigger_scan(&self) {
        if let Some(w) = self.mdns_watcher.lock().await.as_mut() {
            w.refresh();
        }
    }

    pub async fn list_discovered(&self) -> Vec<DiscoveredDeviceDto> {
        self.discovered.read().await.values().cloned().collect()
    }

    pub async fn list_devices(&self, owner_id: &str) -> Vec<DeviceDto> {
        let devs: Vec<Arc<ConnectedDevice>> = self
            .devices
            .read()
            .await
            .values()
            .filter(|d| d.owner_id == owner_id)
            .cloned()
            .collect();
        let mut out = Vec::with_capacity(devs.len());
        for dev in devs {
            let screen_count = dev.screens.read().await.len();
            out.push(DeviceDto {
                id: dev.id.clone(),
                account_id: dev.account_id.clone(),
                name: dev.name.clone(),
                ip: dev.ip.to_string(),
                port: dev.port,
                local_ip: dev.local_ip.to_string(),
                device_type: dev.device_type,
                state: "device".into(),
                screen_count,
                capabilities: detect_capabilities(&dev.session, dev.device_type),
            });
        }
        out
    }

    pub async fn connect_device(
        self: &Arc<Self>,
        owner_id: &str,
        account_id: Option<String>,
        ip: Ipv4Addr,
        port: Option<u16>,
        local_ip: Option<Ipv4Addr>,
        name: Option<String>,
        device_type: Option<u32>,
    ) -> Result<DeviceDto> {
        let record = match account_id {
            Some(id) if !id.trim().is_empty() => {
                let owners = self.account_owners.read().await;
                let actual = owners.get(id.trim()).map(|s| s.as_str()).unwrap_or("default");
                if actual != owner_id {
                    bail!("account belongs to another user");
                }
                self.store
                    .get(id.trim())?
                    .ok_or_else(|| anyhow!("Xiaomi account not found: {id}"))?
            }
            _ => {
                let owners = self.account_owners.read().await;
                let list = self.store.list()?;
                list.into_iter()
                    .find(|r| {
                        owners
                            .get(&r.id)
                            .map(|o| o.as_str())
                            .unwrap_or("default")
                            == owner_id
                    })
                    .ok_or_else(|| anyhow!("No Xiaomi account signed in"))?
            }
        };
        let account_dir = self.store.account_dir(&record.id)?;
        let account = Account::load_profile(&account_dir, record.profile)
            .await
            .context("failed to load Xiaomi account certificate")?;

        let resolved_local_ip = match local_ip {
            Some(v) if !v.is_unspecified() => v,
            _ => {
                let ifaces = interfaces().unwrap_or_default();
                find_local_ip_in_subnet(ip, None)
                    .ok()
                    .flatten()
                    .or_else(|| ifaces.first().map(|i| i.address))
                    .ok_or_else(|| anyhow!("no usable local IPv4 interface found for {ip}"))?
            }
        };

        let mut cached = false;
        let endpoint = if let Some(port) = port {
            if port == 0 {
                bail!("KCP 端口应在 1 到 65535 之间");
            }
            let mut ep = DeviceEndpoint::new(resolved_local_ip, ip, port);
            if let Some(n) = name.filter(|s| !s.trim().is_empty()) {
                ep.name = n.trim().to_string();
            }
            if let Some(dt) = device_type {
                ep.device_type = dt;
            }
            ep
        } else if let Some(ep) = discover_peer(resolved_local_ip, ip).await? {
            ep
        } else {
            let remembered = self.remembered.read().await;
            let address = ip.to_string();
            let entry = remembered
                .iter()
                .find(|r| r.account_id == record.id && r.ip == address && r.port != 0)
                .context(
                    "未获取到澎湃互联端口，请点亮手机屏幕，确认同一局域网并开启澎湃互联后重试",
                )?;
            cached = true;
            let mut ep = DeviceEndpoint::new(resolved_local_ip, ip, entry.port);
            ep.name = entry.name.clone();
            ep.device_type = entry.device_type;
            ep
        };
        let port = endpoint.port;
        let device_id = format!("hc-{}-{}", ip, port);
        self.close_device(owner_id, &device_id, false).await?;

        let mut opts = ConnectOptions::default();
        opts.device_name = "WebADB".into();
        opts.prefer_p2p_upgrade = false;

        let session = Session::connect(&account, &endpoint, opts)
            .await
            .context(if cached {
                "缓存端口连接失败，请点亮手机屏幕后重试"
            } else {
                "Lyra session connect failed"
            })?;

        let dev = Arc::new(ConnectedDevice {
            id: device_id.clone(),
            owner_id: owner_id.to_string(),
            account_id: record.id.clone(),
            name: endpoint.name.clone(),
            ip,
            port,
            local_ip: resolved_local_ip,
            device_type: endpoint.device_type,
            session: session.clone(),
            screens: RwLock::new(HashMap::new()),
            clipboard: Mutex::new(None),
            last_clipboard: RwLock::new(ClipboardDto::default()),
            relay: Mutex::new(None),
            last_relay: RwLock::new(RelayDto::default()),
            received_files: RwLock::new(Vec::new()),
        });
        self.devices.write().await.insert(device_id.clone(), dev.clone());

        // Start UniversalClipboard listener in background
        {
            let st = Arc::clone(self);
            let dev_clone = Arc::clone(&dev);
            let did = device_id.clone();
            tokio::spawn(async move {
                let cache_dir = paths::data_dir().join("clipboard-cache");
                let _ = tokio::fs::create_dir_all(&cache_dir).await;
                match Clipboard::open_with_cache(&dev_clone.session, &cache_dir).await {
                    Ok(cb) => {
                        let mut rx = cb.subscribe();
                        *dev_clone.clipboard.lock().await = Some(cb);
                        while let Ok(content) = rx.recv().await {
                            let dto = ClipboardDto {
                                text: content.text,
                                html: content.html,
                                files: content
                                    .files
                                    .into_iter()
                                    .map(|f| f.path.to_string_lossy().into_owned())
                                    .collect(),
                                updated_at_ms: std::time::SystemTime::now()
                                    .duration_since(std::time::UNIX_EPOCH)
                                    .map(|d| d.as_millis() as u64)
                                    .unwrap_or(0),
                            };
                            *dev_clone.last_clipboard.write().await = dto.clone();
                            let _ = st.events.send(BridgeEvent::ClipboardUpdated {
                                device_id: did.clone(),
                                clipboard: dto,
                            });
                        }
                    }
                    Err(err) => {
                        tracing::debug!("[clipboard={did}] unavailable: {err:#}");
                    }
                }
            });
        }

        // Start inbound MiShare receiver loop in background
        {
            let st = Arc::clone(self);
            let dev_clone = Arc::clone(&dev);
            let did = device_id.clone();
            tokio::spawn(async move {
                let recv_dir = paths::data_dir().join("mishare-received");
                let _ = tokio::fs::create_dir_all(&recv_dir).await;
                let mishare = MiShare::new(dev_clone.session.clone(), "WebADB");
                while !dev_clone.session.is_closed() {
                    let task = mishare.receive_files_with_policy(
                        recv_dir.clone(),
                        false,
                        ReceivePolicy::AutoAccept,
                    );
                    match task.wait().await {
                        Ok(summary) => {
                            let files: Vec<String> = summary
                                .files
                                .iter()
                                .map(|f| f.path.to_string_lossy().into_owned())
                                .collect();
                            dev_clone.received_files.write().await.extend(files.clone());
                            let _ = st.events.send(BridgeEvent::MiShareReceived {
                                device_id: did.clone(),
                                result: MiShareResultDto {
                                    bytes: summary.bytes,
                                    files,
                                },
                            });
                        }
                        Err(err) => {
                            if dev_clone.session.is_closed() {
                                break;
                            }
                            tracing::debug!("[mishare={did}] receive cycle ended: {err:#}");
                            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                        }
                    }
                }
            });
        }

        // Best-effort App Relay & Phone-initiated Cast monitor (succeeds on devices with com.xiaomi.mirror)
        {
            let st = Arc::clone(self);
            let dev_clone = Arc::clone(&dev);
            let did = device_id.clone();
            tokio::spawn(async move {
                if let Ok(monitor) = dev_clone.session.relay_monitor().await {
                    let mut rx = monitor.subscribe();
                    *dev_clone.relay.lock().await = Some(monitor);
                    while let Ok(ev) = rx.recv().await {
                        match ev {
                            RelayEvent::AppChanged(app) => {
                                let dto = RelayDto { app };
                                *dev_clone.last_relay.write().await = dto.clone();
                                let _ = st.events.send(BridgeEvent::RelayUpdated {
                                    device_id: did.clone(),
                                    relay: dto,
                                });
                            }
                            RelayEvent::MirrorRequested { session_id } => {
                                let _ = st.events.send(BridgeEvent::PhoneCastRequested {
                                    device_id: did.clone(),
                                    kind: "mirror".into(),
                                    session_id,
                                });
                            }
                            RelayEvent::AttachRequested { session_id } => {
                                let _ = st.events.send(BridgeEvent::PhoneCastRequested {
                                    device_id: did.clone(),
                                    kind: "attach".into(),
                                    session_id,
                                });
                            }
                            RelayEvent::Closed(_) => break,
                            _ => {}
                        }
                    }
                }
            });
        }

        let capabilities = detect_capabilities(&dev.session, dev.device_type);
        self.remember_device(RememberedDevice {
            account_id: dev.account_id.clone(),
            peer_id: dev.session.peer_short_id(),
            name: dev.name.clone(),
            ip: dev.ip.to_string(),
            port: dev.port,
            device_type: dev.device_type,
            paused: false,
        })
        .await;

        let dto = DeviceDto {
            id: dev.id.clone(),
            account_id: dev.account_id.clone(),
            name: dev.name.clone(),
            ip: dev.ip.to_string(),
            port: dev.port,
            local_ip: dev.local_ip.to_string(),
            device_type: dev.device_type,
            state: "device".into(),
            screen_count: 0,
            capabilities,
        };
        let _ = self
            .events
            .send(BridgeEvent::DeviceUpdated { device: dto.clone() });
        Ok(dto)
    }

    pub async fn disconnect_device(&self, owner_id: &str, device_id: &str) -> Result<()> {
        self.close_device(owner_id, device_id, true).await
    }

    async fn close_device(&self, owner_id: &str, device_id: &str, pause: bool) -> Result<()> {
        let mut devices = self.devices.write().await;
        if let Some(existing) = devices.get(device_id)
            && existing.owner_id != owner_id
        {
            bail!("device belongs to another user");
        }
        let Some(dev) = devices.remove(device_id) else {
            return Ok(());
        };
        drop(devices);
        if pause {
            self.pause_remembered_device(&dev).await;
        }
        let screens: Vec<(String, Arc<OpenScreen>)> =
            dev.screens.write().await.drain().collect();
        for (stream_id, open) in screens {
            self.screens_index.write().await.remove(&stream_id);
            open.wfd.lock().await.stop();
            let _ = open.screen.close().await;
        }
        if let Some(cb) = dev.clipboard.lock().await.take() {
            let _ = cb.close().await;
        }
        if let Some(relay) = dev.relay.lock().await.take() {
            relay.close().await;
        }
        let _ = dev.session.close().await;
        let _ = self.events.send(BridgeEvent::DeviceRemoved {
            device_id: device_id.to_string(),
        });
        Ok(())
    }

    pub async fn recent_apps(&self, device_id: &str) -> Result<Vec<RecentAppDto>> {
        let dev = self
            .devices
            .read()
            .await
            .get(device_id)
            .cloned()
            .ok_or_else(|| anyhow!("device not connected: {device_id}"))?;
        let apps = dev.session.recent_apps().await?;
        Ok(apps
            .into_iter()
            .map(|a| RecentAppDto {
                package_name: a.package,
                name: a.name,
                icon_base64: if a.icon.is_empty() {
                    None
                } else {
                    Some(B64.encode(&a.icon))
                },
            })
            .collect())
    }

    pub async fn open_screen(
        self: &Arc<Self>,
        device_id: &str,
        kind: &str,
        package: Option<String>,
        width: Option<u32>,
        height: Option<u32>,
        density: Option<u32>,
    ) -> Result<ScreenDto> {
        let dev = self
            .devices
            .read()
            .await
            .get(device_id)
            .cloned()
            .ok_or_else(|| anyhow!("device not connected: {device_id}"))?;

        let (screen, resolved_kind, pkg) = match kind {
            "desktop" => (dev.session.open_desktop().await?, "desktop".to_string(), None),
            "attach" => (dev.session.attach_screen().await?, "app".to_string(), None),
            "app" => {
                let pkg = package
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| anyhow!("package is required for app screen"))?;
                let opts = AppOptions {
                    width,
                    height,
                    density,
                    prefer_phone_ime: false,
                };
                let s = dev.session.open_app(&pkg, opts).await?;
                (s, "app".to_string(), Some(pkg))
            }
            other => bail!("unsupported screen kind: {other}"),
        };

        let cfg = screen.configuration();
        let wfd = match WfdStream::start(screen.local_ip(), cfg.phone_ip, cfg.port).await {
            Ok(wfd) => Arc::new(Mutex::new(wfd)),
            Err(err) => {
                let _ = screen.close().await;
                return Err(err).context("failed to start WFD stream");
            }
        };

        let stream_id = Uuid::new_v4().to_string();
        let dto = config_to_dto(&stream_id, device_id, &resolved_kind, pkg.clone(), &cfg);
        let open = Arc::new(OpenScreen {
            info: RwLock::new(dto.clone()),
            resize_sequence: Mutex::new(0),
            screen,
            wfd: wfd.clone(),
        });

        dev.screens
            .write()
            .await
            .insert(stream_id.clone(), open.clone());
        self.screens_index
            .write()
            .await
            .insert(stream_id.clone(), (device_id.to_string(), open.clone()));

        let mut rx = open.screen.subscribe();
        let state = Arc::clone(self);
        let did = device_id.to_string();
        let sid = stream_id.clone();
        let open_weak = Arc::downgrade(&open);
        let kind_clone = resolved_kind.clone();
        let pkg_clone = pkg.clone();
        tokio::spawn(async move {
            let stream_end = WfdStream::wait_for_end(&wfd, std::time::Duration::from_secs(20));
            tokio::pin!(stream_end);
            loop {
                let ev = tokio::select! {
                    reason = &mut stream_end => {
                        let _ = state.close_screen_internal(&did, &sid, reason).await;
                        break;
                    }
                    event = rx.recv() => match event {
                        Ok(ev) => ev,
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                };
                match ev {
                    ScreenEvent::ConfigurationChanged(new_cfg) => {
                        if let Some(o) = open_weak.upgrade() {
                            o.wfd.lock().await.request_keyframe();
                            let updated = config_to_dto(
                                &sid,
                                &did,
                                &kind_clone,
                                pkg_clone.clone(),
                                &new_cfg,
                            );
                            *o.info.write().await = updated.clone();
                            let _ = state
                                .events
                                .send(BridgeEvent::ScreenUpdated { screen: updated });
                        }
                    }
                    ScreenEvent::Closed(reason) => {
                        let _ = state.close_screen_internal(&did, &sid, &reason).await;
                        break;
                    }
                    ScreenEvent::Error(err) => {
                        tracing::warn!("[screen={sid}] error: {err}");
                    }
                    _ => {}
                }
            }
        });

        let _ = self
            .events
            .send(BridgeEvent::ScreenUpdated { screen: dto.clone() });
        Ok(dto)
    }

    pub async fn close_screen(&self, device_id: &str, stream_id: &str) -> Result<()> {
        self.close_screen_internal(device_id, stream_id, "closed by client")
            .await
    }

    async fn close_screen_internal(
        &self,
        device_id: &str,
        stream_id: &str,
        reason: &str,
    ) -> Result<()> {
        let removed = self.screens_index.write().await.remove(stream_id);
        if let Some(dev) = self.devices.read().await.get(device_id).cloned() {
            dev.screens.write().await.remove(stream_id);
        }
        if let Some((_, open)) = removed {
            open.wfd.lock().await.stop();
            let _ = open.screen.close().await;
            let _ = self.events.send(BridgeEvent::ScreenClosed {
                device_id: device_id.to_string(),
                stream_id: stream_id.to_string(),
                reason: reason.to_string(),
            });
        }
        Ok(())
    }

    pub async fn get_screen(&self, stream_id: &str) -> Option<Arc<OpenScreen>> {
        self.screens_index
            .read()
            .await
            .get(stream_id)
            .map(|(_, s)| Arc::clone(s))
    }

    pub async fn resize_screen(
        &self,
        stream_id: &str,
        width: u32,
        height: u32,
        density: Option<u32>,
        sequence: Option<u64>,
    ) -> Result<()> {
        let open = self
            .get_screen(stream_id)
            .await
            .ok_or_else(|| anyhow!("screen not found: {stream_id}"))?;
        // Keep the lock through the send. A timed-out browser request can still arrive late.
        let mut latest = open.resize_sequence.lock().await;
        if let Some(sequence) = sequence {
            if sequence <= *latest {
                return Ok(());
            }
            *latest = sequence;
        }
        let w = (width.clamp(320, 4096)) & !1;
        let h = (height.clamp(320, 4096)) & !1;
        match density {
            Some(dpi) if dpi > 0 => {
                open.screen
                    .resize_app_with_density(w, h, dpi.clamp(120, 640))
                    .await
            }
            _ => open.screen.resize_app(w, h).await,
        }
    }

    pub async fn send_mouse(
        &self,
        stream_id: &str,
        action: u32,
        x: i32,
        y: i32,
        state: u32,
        scroll: i32,
    ) -> Result<()> {
        let open = self
            .get_screen(stream_id)
            .await
            .ok_or_else(|| anyhow!("screen not found: {stream_id}"))?;
        let act = match action {
            0 => MouseAction::LeftDown,
            1 => MouseAction::LeftUp,
            2 => MouseAction::RightDown,
            3 => MouseAction::RightUp,
            4 => MouseAction::LeftDoubleClick,
            5 => MouseAction::Move,
            6 => MouseAction::WheelForward,
            7 => MouseAction::WheelBackward,
            8 => MouseAction::WheelLeft,
            9 => MouseAction::WheelRight,
            _ => bail!("invalid mouse action: {action}"),
        };
        open.screen.mouse(act, x, y, state, scroll).await
    }

    pub async fn send_key(&self, stream_id: &str, code: u32, down: bool, meta: u32) -> Result<()> {
        let open = self
            .get_screen(stream_id)
            .await
            .ok_or_else(|| anyhow!("screen not found: {stream_id}"))?;
        open.screen.key(code, down, meta).await
    }

    pub async fn send_text(&self, stream_id: &str, text: &str) -> Result<()> {
        let open = self
            .get_screen(stream_id)
            .await
            .ok_or_else(|| anyhow!("screen not found: {stream_id}"))?;
        open.screen.commit_text(text).await
    }

    pub async fn request_keyframe(&self, stream_id: &str) -> Result<()> {
        let open = self
            .get_screen(stream_id)
            .await
            .ok_or_else(|| anyhow!("screen not found: {stream_id}"))?;
        open.wfd.lock().await.request_keyframe();
        Ok(())
    }

    pub async fn drop_file_to_screen(
        &self,
        stream_id: &str,
        file_name: &str,
        bytes: Vec<u8>,
        x: i32,
        y: i32,
    ) -> Result<MiShareResultDto> {
        let open = self
            .get_screen(stream_id)
            .await
            .ok_or_else(|| anyhow!("screen not found: {stream_id}"))?;
        let out_dir = paths::data_dir()
            .join("drop-out")
            .join(Uuid::new_v4().to_string());
        tokio::fs::create_dir_all(&out_dir).await?;
        let safe_name = std::path::Path::new(file_name)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("file.bin");
        let file_path = out_dir.join(safe_name);
        tokio::fs::write(&file_path, &bytes).await?;
        let receipt = open.screen.drop_files(vec![file_path], x, y).await;
        let _ = tokio::fs::remove_dir_all(&out_dir).await;
        let receipt = receipt?;
        Ok(MiShareResultDto {
            bytes: receipt.bytes_sent,
            files: vec![safe_name.to_string()],
        })
    }

    pub async fn read_received_file(&self, sub_dir: &str, file_name: &str) -> Result<(String, Vec<u8>)> {
        let safe = std::path::Path::new(file_name)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty() && !s.contains(".."))
            .ok_or_else(|| anyhow!("invalid file name"))?;
        let root = paths::data_dir().join(sub_dir);
        let target = root.join(safe);
        let bytes = tokio::fs::read(&target)
            .await
            .with_context(|| format!("file not found: {safe}"))?;
        Ok((safe.to_string(), bytes))
    }

    pub async fn get_clipboard(&self, device_id: &str) -> Result<ClipboardDto> {
        let dev = self
            .devices
            .read()
            .await
            .get(device_id)
            .cloned()
            .ok_or_else(|| anyhow!("device not connected: {device_id}"))?;
        Ok(dev.last_clipboard.read().await.clone())
    }

    pub async fn set_clipboard_text(&self, device_id: &str, text: &str) -> Result<()> {
        let dev = self
            .devices
            .read()
            .await
            .get(device_id)
            .cloned()
            .ok_or_else(|| anyhow!("device not connected: {device_id}"))?;
        let guard = dev.clipboard.lock().await;
        let cb = guard
            .as_ref()
            .ok_or_else(|| anyhow!("clipboard channel is not ready yet"))?;
        cb.send_text(text).await
    }

    pub async fn send_mishare_file(
        &self,
        device_id: &str,
        file_name: &str,
        bytes: Vec<u8>,
    ) -> Result<MiShareResultDto> {
        let dev = self
            .devices
            .read()
            .await
            .get(device_id)
            .cloned()
            .ok_or_else(|| anyhow!("device not connected: {device_id}"))?;
        let out_dir = paths::data_dir().join("mishare-out").join(Uuid::new_v4().to_string());
        tokio::fs::create_dir_all(&out_dir).await?;
        let safe_name = std::path::Path::new(file_name)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("file.bin");
        let file_path = out_dir.join(safe_name);
        tokio::fs::write(&file_path, &bytes).await?;

        let mishare = MiShare::new(dev.session.clone(), "WebADB");
        let task = mishare.send_files(vec![file_path.clone()]);
        let summary: TransferSummary = task.wait().await?;
        let _ = tokio::fs::remove_dir_all(&out_dir).await;
        Ok(MiShareResultDto {
            bytes: summary.bytes,
            files: summary
                .files
                .into_iter()
                .map(|f| f.info.name)
                .collect(),
        })
    }

    pub async fn list_received_files(&self, device_id: &str) -> Result<Vec<String>> {
        let dev = self
            .devices
            .read()
            .await
            .get(device_id)
            .cloned()
            .ok_or_else(|| anyhow!("device not connected: {device_id}"))?;
        Ok(dev.received_files.read().await.clone())
    }

    pub async fn get_relay(&self, device_id: &str) -> Result<RelayDto> {
        let dev = self
            .devices
            .read()
            .await
            .get(device_id)
            .cloned()
            .ok_or_else(|| anyhow!("device not connected: {device_id}"))?;
        Ok(dev.last_relay.read().await.clone())
    }

    pub async fn event_visible_to_owner(&self, ev: &BridgeEvent, owner: &str) -> bool {
        match ev {
            BridgeEvent::DiscoveryUpdated { .. } => true,
            BridgeEvent::AccountsUpdated { accounts } => {
                let owners = self.account_owners.read().await;
                accounts.iter().all(|a| {
                    owners
                        .get(&a.id)
                        .map(|o| o.as_str())
                        .unwrap_or("default")
                        == owner
                })
            }
            BridgeEvent::DeviceUpdated { device } => {
                let owners = self.account_owners.read().await;
                owners
                    .get(&device.account_id)
                    .map(|o| o.as_str())
                    .unwrap_or("default")
                    == owner
            }
            BridgeEvent::DeviceRemoved { device_id }
            | BridgeEvent::ScreenClosed { device_id, .. }
            | BridgeEvent::ClipboardUpdated { device_id, .. }
            | BridgeEvent::MiShareReceived { device_id, .. }
            | BridgeEvent::RelayUpdated { device_id, .. }
            | BridgeEvent::PhoneCastRequested { device_id, .. } => self
                .devices
                .read()
                .await
                .get(device_id)
                .map(|d| d.owner_id == owner)
                .unwrap_or(true),
            BridgeEvent::ScreenUpdated { screen } => self
                .devices
                .read()
                .await
                .get(&screen.device_id)
                .map(|d| d.owner_id == owner)
                .unwrap_or(false),
        }
    }

    async fn remember_device(&self, entry: RememberedDevice) {
        let mut list = self.remembered.write().await;
        entry.remember(&mut list);
        save_remembered_devices(&list);
    }

    async fn pause_remembered_device(&self, dev: &ConnectedDevice) {
        let mut list = self.remembered.write().await;
        let peer = dev.session.peer_short_id();
        let ip = dev.ip.to_string();
        if let Some(item) = list.iter_mut().find(|r| {
            r.matches_peer(&dev.account_id, &peer)
                || ((peer.is_empty() || r.peer_id.is_empty())
                    && r.account_id == dev.account_id && r.ip == ip && r.port == dev.port)
        }) {
            item.paused = true;
            save_remembered_devices(&list);
        }
    }

    pub async fn maybe_auto_reconnect(self: &Arc<Self>, ep: &DiscoveredDeviceDto) {
        if self.devices.read().await.contains_key(&ep.id) {
            return;
        }
        let target = {
            let list = self.remembered.read().await;
            RememberedDevice::reconnect_target(&list, &ep.ip, &ep.name).cloned()
        };
        let Some(rec) = target else {
            return;
        };
        {
            let mut in_flight = self.reconnecting.lock().await;
            if !in_flight.insert(ep.id.clone()) {
                return;
            }
        }
        let st = Arc::clone(self);
        let ep_clone = ep.clone();
        tokio::spawn(async move {
            let Ok(ip) = ep_clone.ip.parse::<Ipv4Addr>() else {
                st.reconnecting.lock().await.remove(&ep_clone.id);
                return;
            };
            let local_ip = ep_clone.local_ip.parse::<Ipv4Addr>().ok();
            let owner_id = st
                .account_owners
                .read()
                .await
                .get(&rec.account_id)
                .cloned()
                .unwrap_or_else(|| "default".to_string());
            let _ = st
                .connect_device(
                    &owner_id,
                    Some(rec.account_id),
                    ip,
                    Some(ep_clone.port),
                    local_ip,
                    Some(ep_clone.name),
                    Some(ep_clone.device_type),
                )
                .await;
            st.reconnecting.lock().await.remove(&ep_clone.id);
        });
    }
}

fn mask_uid(uid: &str) -> String {
    let chars: Vec<char> = uid.chars().collect();
    if chars.len() <= 4 {
        return "****".into();
    }
    format!(
        "{}****{}",
        chars[..2].iter().collect::<String>(),
        chars[chars.len() - 2..].iter().collect::<String>()
    )
}

fn account_to_dto(r: &AccountRecord, active: bool) -> AccountDto {
    AccountDto {
        id: r.id.clone(),
        masked_uid: mask_uid(&r.user_id),
        display_name: r.display_name(),
        region: r.region.slug().to_string(),
        profile: r.profile.slug().to_string(),
        active,
        remembered_devices: Vec::new(),
    }
}

fn endpoint_to_dto(ep: &DeviceEndpoint) -> DiscoveredDeviceDto {
    DiscoveredDeviceDto {
        id: format!("hc-{}-{}", ep.ip, ep.port),
        instance: ep.instance.clone(),
        name: ep.name.clone(),
        ip: ep.ip.to_string(),
        port: ep.port,
        local_ip: ep.local_ip.to_string(),
        device_type: ep.device_type,
    }
}

fn config_to_dto(
    stream_id: &str,
    device_id: &str,
    kind: &str,
    package_name: Option<String>,
    cfg: &ScreenConfiguration,
) -> ScreenDto {
    ScreenDto {
        stream_id: stream_id.to_string(),
        device_id: device_id.to_string(),
        kind: kind.to_string(),
        package_name,
        app_name: cfg.app_name.clone(),
        screen_id: cfg.screen_id,
        session_id: cfg.session_id,
        width: cfg.width,
        height: cfg.height,
        real_width: cfg.real_width,
        real_height: cfg.real_height,
        landscape: cfg.landscape,
    }
}

fn detect_capabilities(session: &Session, device_type: u32) -> DeviceCapabilitiesDto {
    let mirror = session.has_peer_service("com.xiaomi.mirror:cast");
    let app_windows = mirror && device_type == 1;
    let recent_apps = mirror && device_type == 1;
    let relay = mirror;
    let mishare = session.has_peer_service("com.miui.mishare.connectivity:miLyraShareTransfer")
        || session.has_peer_service("com.miui.mishare.connectivity:miLyraShare")
        || session.has_peer_service("pcmanager:miLyraShareTransfer");
    let clipboard = session.has_peer_service("com.milink.service:universalClipboard")
        || session.has_peer_service("pcmanager:universalClipboard");
    DeviceCapabilitiesDto {
        mirror,
        app_windows,
        recent_apps,
        relay,
        mishare,
        clipboard,
    }
}

fn remembered_path() -> std::path::PathBuf {
    paths::data_dir().join("remembered.json")
}

fn load_remembered_devices() -> Vec<RememberedDevice> {
    let Ok(raw) = std::fs::read_to_string(remembered_path()) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_remembered_devices(list: &[RememberedDevice]) {
    if let Ok(json) = serde_json::to_string_pretty(list) {
        let _ = std::fs::write(remembered_path(), json);
    }
}

fn owners_path() -> std::path::PathBuf {
    paths::data_dir().join("owners.json")
}

fn load_account_owners() -> HashMap<String, String> {
    let Ok(raw) = std::fs::read_to_string(owners_path()) else {
        return HashMap::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_account_owners(map: &HashMap<String, String>) {
    if let Ok(json) = serde_json::to_string_pretty(map) {
        let _ = std::fs::write(owners_path(), json);
    }
}

#[cfg(target_os = "macos")]
async fn run_macos_bonjour_discovery(weak: std::sync::Weak<BridgeState>) {
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::process::Command;

    let mut child = match Command::new("dns-sd")
        .args(["-B", "_lyra-mdns._udp", "local."])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(err) => {
            tracing::warn!("[bonjour] failed to spawn dns-sd: {err}");
            return;
        }
    };
    let Some(stdout) = child.stdout.take() else {
        return;
    };
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Some(state) = weak.upgrade() else {
            break;
        };
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 7 || parts[5] != "_lyra-mdns._udp." {
            continue;
        }
        let action = parts[1];
        let instance_name = parts[6..].join(" ");
        let key = format!("{}._lyra-mdns._udp.local.", instance_name.to_lowercase());
        if action == "Rmv" {
            let list = {
                let mut map = state.discovered.write().await;
                map.remove(&key);
                map.values().cloned().collect::<Vec<_>>()
            };
            let _ = state
                .events
                .send(BridgeEvent::DiscoveryUpdated { devices: list });
            continue;
        }
        if action == "Add" {
            let st = Arc::clone(&state);
            let inst = instance_name.clone();
            tokio::spawn(async move {
                if let Some(dto) = resolve_macos_bonjour_instance(&inst, &key).await {
                    let list = {
                        let mut map = st.discovered.write().await;
                        map.insert(key, dto.clone());
                        map.values().cloned().collect::<Vec<_>>()
                    };
                    let _ = st
                        .events
                        .send(BridgeEvent::DiscoveryUpdated { devices: list });
                    st.maybe_auto_reconnect(&dto).await;
                }
            });
        }
    }
}

#[cfg(target_os = "macos")]
async fn resolve_macos_bonjour_instance(
    instance_name: &str,
    key: &str,
) -> Option<DiscoveredDeviceDto> {
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::process::Command;

    let mut lookup = Command::new("dns-sd")
        .args(["-L", instance_name, "_lyra-mdns._udp", "local."])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let stdout = lookup.stdout.take()?;
    let mut lines = BufReader::new(stdout).lines();
    let mut host: Option<String> = None;
    let mut app_data_b64: Option<String> = None;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(idx) = line.find("can be reached at ") {
                let rest = &line[idx + "can be reached at ".len()..];
                if let Some(target) = rest.split_whitespace().next()
                    && let Some((h, _p)) = target.rsplit_once(':')
                {
                    host = Some(h.to_string());
                }
            }
            if let Some(idx) = line.find("AppData=") {
                let rest = &line[idx + "AppData=".len()..];
                let val = rest.split_whitespace().next().unwrap_or("");
                if !val.is_empty() {
                    app_data_b64 = Some(val.to_string());
                }
            }
            if host.is_some() && app_data_b64.is_some() {
                break;
            }
        }
    })
    .await;
    let _ = lookup.kill().await;

    let (name, port, device_type) =
        mi_core::discovery::parse_lyra_app_data(app_data_b64?.as_bytes())?;
    let host = host?;

    let mut getaddr = Command::new("dns-sd")
        .args(["-G", "v4", &host])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let gstdout = getaddr.stdout.take()?;
    let mut glines = BufReader::new(gstdout).lines();
    let mut peer_ip: Option<Ipv4Addr> = None;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while let Ok(Some(line)) = glines.next_line().await {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() >= 6 && cols[1] == "Add" {
                if let Ok(ip) = cols[5].parse::<Ipv4Addr>()
                    && !ip.is_loopback()
                    && !ip.is_link_local()
                {
                    peer_ip = Some(ip);
                    break;
                }
            }
        }
    })
    .await;
    let _ = getaddr.kill().await;

    let ip = peer_ip?;
    let ifaces = interfaces().unwrap_or_default();
    let local_ip = find_local_ip_in_subnet(ip, None)
        .ok()
        .flatten()
        .or_else(|| ifaces.first().map(|i| i.address))
        .unwrap_or(Ipv4Addr::UNSPECIFIED);

    Some(DiscoveredDeviceDto {
        id: format!("hc-{ip}-{port}"),
        instance: key.to_string(),
        name,
        ip: ip.to_string(),
        port,
        local_ip: local_ip.to_string(),
        device_type,
    })
}

#[cfg(test)]
mod tests {
    use super::RememberedDevice;

    #[test]
    fn reconnect_distinguishes_same_name_and_respects_manual_disconnect() {
        let first = RememberedDevice {
            account_id: "account".into(),
            peer_id: "aaaaaaaa".into(),
            name: "Phone".into(),
            ip: "192.168.1.21".into(),
            port: 43022,
            device_type: 1,
            paused: false,
        };
        let mut second = first.clone();
        second.ip = "192.168.1.22".into();
        let mut records = vec![first.clone()];
        second.clone().remember(&mut records);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].ip, second.ip);
        second.peer_id.clear();
        let mut legacy = vec![second.clone()];
        first.clone().remember(&mut legacy);
        assert_eq!(legacy.len(), 1);
        assert_eq!(legacy[0].peer_id, first.peer_id);
        second.paused = true;
        let mut paused = vec![second.clone()];
        assert!(RememberedDevice::reconnect_target(&paused, &first.ip, &first.name).is_none());
        first.clone().remember(&mut paused);
        assert_eq!(paused.len(), 1);
        assert!(!paused[0].paused);
        let mut same_name = vec![first.clone(), second.clone()];
        first.clone().remember(&mut same_name);
        assert_eq!(same_name.len(), 2);
        second.peer_id = "bbbbbbbb".into();
        for account in ["account", "other"] {
            let mut records = vec![first.clone()];
            let mut replacement = second.clone();
            replacement.account_id = account.into();
            replacement.name = "Tablet".into();
            replacement.ip = first.ip.clone();
            replacement.remember(&mut records);
            assert_eq!(records.len(), 2);
            assert!(records[0].ip.is_empty());
            assert_eq!(records[0].port, 0);
            assert!(records[0].matches_peer(&first.account_id, &first.peer_id));
            let moved = RememberedDevice::reconnect_target(&records, &second.ip, "Phone").unwrap();
            assert_eq!(moved.peer_id, first.peer_id);
        }
        let mut list = [first, second];
        assert!(RememberedDevice::reconnect_target(&list, &list[0].ip, "Phone").is_some());
        assert!(RememberedDevice::reconnect_target(&list, &list[1].ip, "Phone").is_none());
        assert!(RememberedDevice::reconnect_target(&list, "192.168.1.23", "Phone").is_none());
        list[1].name = "Tablet".into();
        let moved = RememberedDevice::reconnect_target(&list, &list[1].ip, "Phone").unwrap();
        assert_eq!(moved.peer_id, list[0].peer_id);
        assert!(RememberedDevice::reconnect_target(&list, &list[0].ip, "Tablet").is_none());
    }
}
