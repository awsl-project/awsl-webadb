//! Pure-Rust `tokio-rustls` HTTPS file server for native `TYPE_DRAG` file drops into phone apps.
use std::{
    collections::BTreeMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, ensure};
use der::Encode;
use pkcs8::EncodePrivateKey;
use rustls::ServerConfig;
use rustls_pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    net::TcpListener,
    sync::watch,
    task::JoinSet,
};
use tokio_rustls::TlsAcceptor;

use crate::{
    Result,
    protocol::messages::files::{ResourceEntry, resource_list},
    session::Session,
};

struct Resource {
    path: PathBuf,
    name: String,
    size: u64,
    complete: AtomicBool,
}

struct Shared {
    files: BTreeMap<String, Arc<Resource>>,
    bytes: AtomicU64,
    completed: AtomicUsize,
}

pub(crate) struct ResourceServer {
    shared: Arc<Shared>,
    port: u16,
    address: Ipv4Addr,
    stop: watch::Sender<bool>,
    task: Option<tokio::task::JoinHandle<Result<()>>>,
}

impl ResourceServer {
    pub(crate) async fn start(
        session: &Session,
        _screen_id: u32,
        paths: Vec<PathBuf>,
    ) -> Result<Self> {
        let mut files = BTreeMap::new();
        for path in paths {
            let metadata = tokio::fs::metadata(&path)
                .await
                .context("failed to stat dropped file")?;
            ensure!(
                metadata.is_file(),
                "dropping into an app currently requires regular files"
            );
            let name = path
                .file_name()
                .context("dropped file has no filename")?
                .to_string_lossy()
                .into_owned();
            files.insert(
                uuid::Uuid::new_v4().simple().to_string(),
                Arc::new(Resource {
                    path,
                    name,
                    size: metadata.len(),
                    complete: AtomicBool::new(false),
                }),
            );
        }

        let local_ip = session.local_ip();
        let peer_ip = session.peer_ip();
        let listener = TcpListener::bind(SocketAddr::from((local_ip, 0))).await?;
        let port = listener.local_addr()?.port();

        let cert3_der = CertificateDer::from(session.account().cert3.to_der()?);
        let cert2_der = CertificateDer::from(session.account().cert2.to_der()?);
        let key_der = session
            .account()
            .pkey
            .to_pkcs8_der()
            .map_err(|err| anyhow::anyhow!("failed to encode P-256 private key: {err}"))?;
        let private_key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_der.as_bytes().to_vec()));

        let config = ServerConfig::builder_with_provider(
            rustls::crypto::aws_lc_rs::default_provider().into(),
        )
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(vec![cert3_der, cert2_der], private_key)
        .context("failed to configure rustls TLS server for file drop")?;
        let acceptor = TlsAcceptor::from(Arc::new(config));

        let shared = Arc::new(Shared {
            files,
            bytes: AtomicU64::new(0),
            completed: AtomicUsize::new(0),
        });
        let (stop, mut stopped) = watch::channel(false);
        let shared_loop = Arc::clone(&shared);
        let task = tokio::spawn(async move {
            let mut conns = JoinSet::new();
            loop {
                tokio::select! {
                    _ = stopped.changed() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, addr)) = accepted else { break; };
                        if addr.ip() != IpAddr::V4(peer_ip) {
                            continue;
                        }
                        let acc = acceptor.clone();
                        let sh = Arc::clone(&shared_loop);
                        conns.spawn(async move {
                            let _ = tokio::time::timeout(
                                Duration::from_secs(60),
                                handle_https_client(acc, stream, sh),
                            ).await;
                        });
                    }
                }
            }
            conns.abort_all();
            Ok(())
        });

        Ok(Self {
            shared,
            port,
            address: local_ip,
            stop,
            task: Some(task),
        })
    }

    pub(crate) fn clip_data(&self) -> Vec<u8> {
        let entries: Vec<ResourceEntry> = self
            .shared
            .files
            .iter()
            .map(|(id, file)| ResourceEntry {
                url: format!("https://{}:{}/api/1.0/file?id={id}", self.address, self.port),
                name: file.name.clone(),
                size: file.size,
            })
            .collect();
        resource_list(&entries)
    }

    pub(crate) async fn close(mut self) -> Result<(usize, usize, u64)> {
        self.stop.send_replace(true);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
        Ok((
            self.shared.files.len(),
            self.shared.completed.load(Ordering::Relaxed),
            self.shared.bytes.load(Ordering::Relaxed),
        ))
    }
}

impl Drop for ResourceServer {
    fn drop(&mut self) {
        if self.task.is_some() {
            self.stop.send_replace(true);
        }
    }
}

async fn handle_https_client(
    acceptor: TlsAcceptor,
    stream: tokio::net::TcpStream,
    shared: Arc<Shared>,
) -> Result<()> {
    let mut tls = acceptor.accept(stream).await?;
    let mut req_buf = vec![0u8; 8192];
    let n = tls.read(&mut req_buf).await?;
    if n == 0 {
        return Ok(());
    }
    let header_text = String::from_utf8_lossy(&req_buf[..n]);
    let mut lines = header_text.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");

    let id = target
        .split_once("?id=")
        .map(|(_, v)| v.split('&').next().unwrap_or(""))
        .unwrap_or("");
    let Some(resource) = shared.files.get(id).cloned() else {
        let _ = tls
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Ok(());
    };

    let mut range_start = 0u64;
    let mut range_end = resource.size.saturating_sub(1);
    let mut is_partial = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':')
            && k.trim().eq_ignore_ascii_case("range")
            && let Some(spec) = v.trim().strip_prefix("bytes=")
            && let Some((s, e)) = spec.split_once('-')
        {
            if let Ok(start) = s.trim().parse::<u64>() {
                range_start = start.min(resource.size);
                is_partial = true;
            }
            if !e.trim().is_empty()
                && let Ok(end) = e.trim().parse::<u64>()
            {
                range_end = end.min(resource.size.saturating_sub(1));
            }
        }
    }

    let length = if resource.size == 0 || range_start >= resource.size {
        0
    } else {
        range_end.saturating_sub(range_start) + 1
    };

    let status = if is_partial {
        "206 Partial Content"
    } else {
        "200 OK"
    };
    let mut resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/octet-stream\r\nAccept-Ranges: bytes\r\nContent-Length: {length}\r\nConnection: close\r\n"
    );
    if is_partial && resource.size > 0 {
        resp.push_str(&format!(
            "Content-Range: bytes {range_start}-{range_end}/{}\r\n",
            resource.size
        ));
    }
    resp.push_str("\r\n");
    tls.write_all(resp.as_bytes()).await?;

    if method != "HEAD" && length > 0 {
        let mut file = File::open(&resource.path).await?;
        file.seek(std::io::SeekFrom::Start(range_start)).await?;
        let mut remaining = length;
        let mut buf = vec![0u8; 64 * 1024];
        while remaining > 0 {
            let to_read = (remaining as usize).min(buf.len());
            let read_n = file.read(&mut buf[..to_read]).await?;
            if read_n == 0 {
                break;
            }
            tls.write_all(&buf[..read_n]).await?;
            shared.bytes.fetch_add(read_n as u64, Ordering::Relaxed);
            remaining -= read_n as u64;
        }
        if !resource.complete.swap(true, Ordering::AcqRel) {
            shared.completed.fetch_add(1, Ordering::Relaxed);
        }
    }
    let _ = tls.shutdown().await;
    Ok(())
}
