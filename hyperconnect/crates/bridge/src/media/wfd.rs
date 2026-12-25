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
    sync::broadcast,
    task::JoinHandle,
};

const RTP_IDR_COOLDOWN: Duration = Duration::from_millis(600);

pub struct WfdStream {
    control: Arc<Control>,
    frames: broadcast::Sender<Vec<u8>>,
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
            task: Some(task),
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Vec<u8>> {
        self.frames.subscribe()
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

struct RtspState {
    caps: BTreeMap<&'static str, String>,
    port: u16,
    rtcp_port: u16,
    url: String,
    sequence: u32,
    sent: BTreeMap<u32, String>,
    session: Option<String>,
    options_sent: bool,
    setup_sent: bool,
    control: Arc<Control>,
}

impl RtspState {
    async fn handle(&mut self, socket: &mut TcpStream, message: RtspMessage) -> Result<()> {
        if message.start.starts_with("RTSP/") {
            let status = message.start.split_whitespace().nth(1).unwrap_or("");
            let cseq = message
                .headers
                .get("cseq")
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(0);
            if self
                .sent
                .get(&cseq)
                .is_some_and(|method| method == "SET_PARAMETER")
            {
                return Ok(());
            }
            ensure!(status == "200", "RTSP rejected: {}", message.start);
            if self.sent.get(&cseq).is_some_and(|v| v == "SETUP") {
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
            if self.sent.get(&cseq).is_some_and(|method| method == "PLAY") {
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
                                self.port, self.rtcp_port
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
    let rtcp_port = rtcp.local_addr()?.port();
    let mut rtsp_state = RtspState {
        caps: wfd_capabilities(port),
        port,
        rtcp_port,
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
                    let _ = rtcp.send_to(&[0x80, 201, 0, 1, 0x58, 0x43, 0x4c, 0x42], sender).await;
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
