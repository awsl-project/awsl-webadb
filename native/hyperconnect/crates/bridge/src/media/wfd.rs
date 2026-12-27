//! Screen-only WFD RTSP/RTP receiver feeding demuxed H.264/AAC frames to broadcast subscribers.
use super::{
    Control, Result,
    rtsp::{RtspMessage, parse_rtsp, rtsp_request, rtsp_send},
    ts_demux::TsDemuxer,
};
use anyhow::{Context, ensure};
use std::{
    collections::BTreeMap,
    net::{IpAddr, Ipv4Addr},
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tokio::{
    io::AsyncReadExt,
    net::{TcpStream, UdpSocket},
    sync::{Mutex, Notify, broadcast},
    task::JoinHandle,
};

const RTP_IDR_COOLDOWN: Duration = Duration::from_millis(600);
const RTP_EMPTY_MP2T: [u8; 12] = [0x80, 33, 0, 0, 0, 0, 0, 0, 0x58, 0x43, 0x4c, 0x42];
const RTCP_RECEIVER_REPORT: [u8; 8] = [0x80, 201, 0, 1, 0x58, 0x43, 0x4c, 0x42];

pub struct WfdStream {
    control: Arc<Control>,
    frames: broadcast::Sender<Vec<u8>>,
    viewer_joined: Arc<Notify>,
    task: Option<JoinHandle<()>>,
}

impl WfdStream {
    pub async fn start(local_ip: Ipv4Addr, peer: Ipv4Addr, port: u16) -> Result<Self> {
        let rtsp = tokio::time::timeout(
            Duration::from_secs(5),
            super::net::connect_tcp(local_ip, peer, port, None),
        )
        .await
        .context("WFD RTSP connection timed out")??;
        let (rtp, rtcp, _rtp_port) = bind_rtp_rtcp_pair().await?;
        let control = Control::new();
        let (frames, _) = broadcast::channel::<Vec<u8>>(256);
        let tx = frames.clone();
        let c = control.clone();
        let task = tokio::spawn(async move {
            if let Err(err) = run_wfd(rtsp, rtp, rtcp, peer, tx, c.clone()).await
                && !c.stopped.load(Ordering::Acquire)
            {
                tracing::warn!("[wfd] stream ended with error: {err:#}");
            }
            c.stop();
        });
        Ok(Self {
            control,
            frames,
            viewer_joined: Arc::new(Notify::new()),
            task: Some(task),
        })
    }

    pub fn subscribe(&self) -> Option<(broadcast::Receiver<Vec<u8>>, Arc<Control>)> {
        if self.control.stopped.load(Ordering::Acquire) {
            return None;
        }
        let rx = self.frames.subscribe();
        self.viewer_joined.notify_one();
        Some((rx, self.control.clone()))
    }

    pub async fn wait_for_end(stream: &Mutex<Self>, grace: Duration) -> &'static str {
        let (control, frames, joined) = {
            let wfd = stream.lock().await;
            (
                wfd.control.clone(),
                wfd.frames.clone(),
                wfd.viewer_joined.clone(),
            )
        };
        tokio::select! {
            _ = control.wait_stopped() => "media stream ended",
            reason = async {
                loop {
                    frames.closed().await;
                    if tokio::time::timeout(grace, joined.notified()).await.is_ok() {
                        continue;
                    }
                    let mut wfd = stream.lock().await;
                    if frames.receiver_count() == 0 {
                        wfd.stop();
                        return "no media viewers";
                    }
                }
            } => reason,
        }
    }

    pub fn request_keyframe(&self) {
        self.control.request_keyframe();
    }

    pub fn stop(&mut self) {
        self.control.stop();
        if let Some(handle) = self.task.take() {
            handle.abort();
        }
    }
}

impl Drop for WfdStream {
    fn drop(&mut self) {
        self.stop();
    }
}

fn wfd_capabilities(port: u16) -> BTreeMap<&'static str, String> {
    BTreeMap::from([
        ("wfd_audio_codecs", "AAC 00000001 00".to_string()),
        ("wfd_audio_codecs_v2", "0 2 0 0".into()),
        (
            "wfd_video_formats",
            "28 00 03 1f 00000020 00000000 00000000 00 0000 0000 00 none none".into(),
        ),
        (
            "wfd_client_rtp_ports",
            format!("RTP/AVP/UDP;unicast {port} 0 mode=play"),
        ),
        ("wfd_content_protection", "none".into()),
        ("wfd_display_edid", "none".into()),
        ("wfd_coupled_sink", "00 none".into()),
        ("wfd_connector_type", "05".into()),
        ("wfd_uibc_capability", "none".into()),
        ("wfd_uibc_setting", "disable".into()),
        ("wfd_standby_resume_capability", "none".into()),
        ("wfd_3d_video_formats", "none".into()),
    ])
}

async fn bind_rtp_rtcp_pair() -> Result<(UdpSocket, UdpSocket, u16)> {
    let mut last_err = None;
    for _ in 0..16 {
        let rtp = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
        let rtp_port = rtp.local_addr()?.port();
        let Some(rtcp_port) = rtp_port.checked_add(1) else {
            continue;
        };
        match UdpSocket::bind((Ipv4Addr::UNSPECIFIED, rtcp_port)).await {
            Ok(rtcp) => {
                let _ = socket2::SockRef::from(&rtp).set_recv_buffer_size(2 * 1024 * 1024);
                return Ok((rtp, rtcp, rtp_port));
            }
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err
        .map(anyhow::Error::from)
        .unwrap_or_else(|| anyhow::anyhow!("failed to bind adjacent RTP/RTCP UDP port pair")))
}

struct RtpSequence {
    last: Option<u16>,
}

impl RtpSequence {
    fn observe(&mut self, packet: &[u8]) -> u16 {
        if packet.len() < 4 {
            return 0;
        }
        let seq = u16::from_be_bytes([packet[2], packet[3]]);
        let gap = match self.last {
            Some(prev) => {
                let diff = seq.wrapping_sub(prev);
                if diff > 1 && diff < 0x8000 {
                    diff - 1
                } else {
                    0
                }
            }
            None => 0,
        };
        self.last = Some(seq);
        gap
    }
}

fn rtp_payload(packet: &[u8]) -> Result<&[u8]> {
    ensure!(
        packet.len() >= 12 && packet[0] >> 6 == 2,
        "invalid RTP header"
    );
    let mut offset = 12 + (packet[0] & 15) as usize * 4;
    if packet[0] & 16 != 0 {
        ensure!(packet.len() >= offset + 4, "truncated RTP extension");
        offset += 4 + u16::from_be_bytes([packet[offset + 2], packet[offset + 3]]) as usize * 4;
    }
    let mut end = packet.len();
    if packet[0] & 32 != 0 {
        let pad = *packet.last().unwrap_or(&0) as usize;
        ensure!(pad <= end.saturating_sub(offset), "invalid RTP padding");
        end -= pad;
    }
    ensure!(offset <= end, "RTP payload out of bounds");
    Ok(&packet[offset..end])
}

fn server_ports(transport: &str) -> Option<(u16, Option<u16>)> {
    let value = transport.split(';').find_map(|field| {
        let (key, value) = field.trim().split_once('=')?;
        key.trim()
            .eq_ignore_ascii_case("server_port")
            .then_some(value.trim())
    })?;
    let mut ports = value.split('-');
    let port = |s: &str| s.trim().parse::<u16>().ok().filter(|p| *p > 0);
    let rtp = port(ports.next()?)?;
    let rtcp = ports.next().and_then(port);
    if ports.next().is_some() {
        return None;
    }
    Some((rtp, rtcp))
}

struct RtspState<'a> {
    caps: BTreeMap<&'static str, String>,
    rtp: &'a UdpSocket,
    rtcp: &'a UdpSocket,
    url: String,
    sequence: u32,
    sent: BTreeMap<u32, String>,
    session: Option<String>,
    options_sent: bool,
    setup_sent: bool,
    control: Arc<Control>,
}

impl RtspState<'_> {
    async fn open_udp_return_path(&self, peer: IpAddr, transport: &str) {
        let Some((rtp, rtcp)) = server_ports(transport) else {
            return;
        };
        // Open both NAT mappings before PLAY. Some phones terminate the stream on a zero-byte datagram.
        if let Err(err) = self.rtp.send_to(&RTP_EMPTY_MP2T, (peer, rtp)).await {
            tracing::debug!("[wfd] RTP probe failed: {err}");
        }
        if let Some(port) = rtcp
            && let Err(err) = self.rtcp.send_to(&RTCP_RECEIVER_REPORT, (peer, port)).await
        {
            tracing::debug!("[wfd] RTCP probe failed: {err}");
        }
    }

    async fn handle(&mut self, socket: &mut TcpStream, message: RtspMessage) -> Result<()> {
        if message.start.starts_with("RTSP/") {
            let status = message.start.split_whitespace().nth(1).unwrap_or("");
            let cseq = message
                .headers
                .get("cseq")
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(0);
            let method = self.sent.remove(&cseq);
            if method.as_deref() == Some("SET_PARAMETER") {
                return Ok(());
            }
            ensure!(status == "200", "RTSP rejected: {}", message.start);
            if method.as_deref() == Some("SETUP") {
                self.session = Some(
                    message
                        .headers
                        .get("session")
                        .context("RTSP SETUP omitted Session")?
                        .split(';')
                        .next()
                        .unwrap()
                        .to_string(),
                );
                if let Some(transport) = message.headers.get("transport") {
                    self.open_udp_return_path(socket.peer_addr()?.ip(), transport)
                        .await;
                }
                rtsp_request(
                    socket,
                    &mut self.sequence,
                    &mut self.sent,
                    "PLAY",
                    &self.url,
                    vec![("Session", self.session.clone().unwrap())],
                )
                .await?;
            }
            if method.as_deref() == Some("PLAY") {
                self.control.request_keyframe();
            }
            return Ok(());
        }
        let method = message.start.split_whitespace().next().unwrap_or("");
        let mut headers = vec![(
            "CSeq",
            message
                .headers
                .get("cseq")
                .cloned()
                .unwrap_or_else(|| "0".into()),
        )];
        match method {
            "OPTIONS" => {
                headers.push((
                    "Public",
                    "org.wfa.wfd1.0, OPTIONS, GET_PARAMETER, SET_PARAMETER".into(),
                ));
                rtsp_send(socket, "RTSP/1.0 200 OK", &headers, "").await?;
                if !self.options_sent {
                    rtsp_request(
                        socket,
                        &mut self.sequence,
                        &mut self.sent,
                        "OPTIONS",
                        "*",
                        vec![("Require", "org.wfa.wfd1.0".into())],
                    )
                    .await?;
                    self.options_sent = true;
                }
            }
            "GET_PARAMETER" => {
                let mut body = String::new();
                for line in message.body.lines() {
                    let name = line.split(':').next().unwrap_or("").trim();
                    if let Some(value) = self.caps.get(name) {
                        body.push_str(&format!("{name}: {value}\r\n"));
                    }
                }
                rtsp_send(socket, "RTSP/1.0 200 OK", &headers, &body).await?;
            }
            "SET_PARAMETER" => {
                let values: BTreeMap<_, _> = message
                    .body
                    .lines()
                    .filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim(), v.trim())))
                    .collect();
                if let Some(value) = values.get("wfd_presentation_URL") {
                    self.url = value
                        .split_whitespace()
                        .next()
                        .context("empty presentation URL")?
                        .into();
                }
                rtsp_send(socket, "RTSP/1.0 200 OK", &headers, "").await?;
                if values.get("wfd_trigger_method") == Some(&"SETUP") && !self.setup_sent {
                    rtsp_request(
                        socket,
                        &mut self.sequence,
                        &mut self.sent,
                        "SETUP",
                        &self.url,
                        vec![(
                            "Transport",
                            format!(
                                "RTP/AVP/UDP;unicast;client_port={}-{}",
                                self.rtp.local_addr()?.port(),
                                self.rtcp.local_addr()?.port()
                            ),
                        )],
                    )
                    .await?;
                    self.setup_sent = true;
                }
            }
            _ => rtsp_send(socket, "RTSP/1.0 200 OK", &headers, "").await?,
        }
        Ok(())
    }
}

async fn run_wfd(
    mut socket: TcpStream,
    rtp: UdpSocket,
    rtcp: UdpSocket,
    peer: Ipv4Addr,
    frames_tx: broadcast::Sender<Vec<u8>>,
    control: Arc<Control>,
) -> Result<()> {
    let port = rtp.local_addr()?.port();
    let mut rtsp_state = RtspState {
        caps: wfd_capabilities(port),
        rtp: &rtp,
        rtcp: &rtcp,
        url: format!(
            "rtsp://{}:{}/wfd1.0/streamid=0",
            peer,
            socket.peer_addr()?.port()
        ),
        sequence: 0,
        sent: BTreeMap::new(),
        session: None,
        options_sent: false,
        setup_sent: false,
        control: control.clone(),
    };
    let mut demux = TsDemuxer::default();
    let mut seq = RtpSequence { last: None };
    let mut last_idr: Option<Instant> = None;
    let mut buffer = Vec::new();
    let mut tcp_buf = vec![0u8; 65536];
    let mut udp_buf = vec![0u8; 65536];
    let mut rtcp_buf = vec![0u8; 2048];

    let result = async {
        loop {
            if control.stopped.load(Ordering::Acquire) {
                break;
            }
            if let Some(session) = &rtsp_state.session
                && control.keyframe_requested.swap(false, Ordering::AcqRel)
            {
                rtsp_state.sequence += 1;
                rtsp_state
                    .sent
                    .insert(rtsp_state.sequence, "SET_PARAMETER".to_string());
                rtsp_send(
                    &mut socket,
                    &format!("SET_PARAMETER {} RTSP/1.0", rtsp_state.url),
                    &[
                        ("CSeq", rtsp_state.sequence.to_string()),
                        ("Session", session.clone()),
                    ],
                    "wfd_idr_request\r\n",
                )
                .await?;
            }
            tokio::select! {
                _ = control.wait_stopped() => break,
                _ = control.keyframe_wake.notified() => continue,
                n = socket.read(&mut tcp_buf) => {
                    let n = n?;
                    if n == 0 {
                        break;
                    }
                    buffer.extend_from_slice(&tcp_buf[..n]);
                }
                packet = rtp.recv_from(&mut udp_buf) => {
                    let Ok((n, sender)) = packet else { continue; };
                    if sender.ip() != IpAddr::V4(peer) {
                        continue;
                    }
                    let Ok(payload) = rtp_payload(&udp_buf[..n]) else { continue; };
                    if seq.observe(&udp_buf[..n]) > 0
                        && last_idr.is_none_or(|t| t.elapsed() >= RTP_IDR_COOLDOWN)
                    {
                        last_idr = Some(Instant::now());
                        control.request_keyframe();
                    }
                    if payload.first() == Some(&0x47) && payload.len().is_multiple_of(188) {
                        for frame in demux.feed(payload) {
                            let _ = frames_tx.send(frame);
                        }
                    }
                }
                packet = rtcp.recv_from(&mut rtcp_buf) => {
                    let Ok((_, sender)) = packet else { continue; };
                    if sender.ip() != IpAddr::V4(peer) {
                        continue;
                    }
                    let _ = rtcp.send_to(&RTCP_RECEIVER_REPORT, sender).await;
                }
            }
            while let Some(message) = parse_rtsp(&mut buffer)? {
                rtsp_state.handle(&mut socket, message).await?;
            }
        }
        Ok::<(), anyhow::Error>(())
    }
    .await;

    if let Some(session) = rtsp_state.session {
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            if rtsp_request(
                &mut socket,
                &mut rtsp_state.sequence,
                &mut rtsp_state.sent,
                "TEARDOWN",
                &rtsp_state.url,
                vec![("Session", session)],
            )
            .await
            .is_ok()
            {
                let _ = socket.read(&mut tcp_buf).await;
            }
        })
        .await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::timeout;

    fn stream() -> Mutex<WfdStream> {
        Mutex::new(WfdStream {
            control: Control::new(),
            frames: broadcast::channel(1).0,
            viewer_joined: Arc::new(Notify::new()),
            task: None,
        })
    }

    #[tokio::test]
    async fn only_expire_an_idle_stream_and_refuse_late_viewers() {
        let stream = stream();
        let (viewer, _) = stream.lock().await.subscribe().unwrap();
        let end = WfdStream::wait_for_end(&stream, Duration::from_millis(5));
        tokio::pin!(end);
        assert!(timeout(Duration::from_millis(20), &mut end).await.is_err());
        drop(viewer);
        assert_eq!(
            timeout(Duration::from_secs(1), end).await.unwrap(),
            "no media viewers"
        );
        assert!(stream.lock().await.subscribe().is_none());
    }

    #[tokio::test]
    async fn release_a_failed_stream_even_with_a_viewer() {
        let stream = stream();
        let (_viewer, control) = stream.lock().await.subscribe().unwrap();
        control.stop();
        let end = WfdStream::wait_for_end(&stream, Duration::from_secs(20));
        assert_eq!(
            timeout(Duration::from_secs(1), end).await.unwrap(),
            "media stream ended"
        );
    }

    #[test]
    fn setup_only_uses_advertised_server_ports() {
        let transport = "RTP/AVP/UDP;unicast;client_port=50993-50994";
        assert_eq!(server_ports(transport), None);
        assert_eq!(
            server_ports(&format!("{transport};server_port=13768-13769")),
            Some((13768, Some(13769)))
        );
        assert_eq!(server_ports("Server_Port=13768"), Some((13768, None)));
        assert_eq!(server_ports("server_port=0-1"), None);
        assert_eq!(server_ports("server_port=65536"), None);
    }
}
