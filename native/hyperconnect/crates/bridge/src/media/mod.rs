//! WFD RTSP/RTP screen stream receiver and pure-Rust MPEG-TS demuxer.
pub mod net;
pub mod rtsp;
pub mod ts_demux;
pub mod wfd;

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::Notify;

pub type Result<T> = anyhow::Result<T>;

/// Shared stop & IDR keyframe signaling for a WFD stream.
pub struct Control {
    pub stopped: AtomicBool,
    pub stop_wake: Notify,
    pub keyframe_requested: AtomicBool,
    pub keyframe_wake: Notify,
}

impl Control {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            stopped: AtomicBool::new(false),
            stop_wake: Notify::new(),
            keyframe_requested: AtomicBool::new(false),
            keyframe_wake: Notify::new(),
        })
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        self.stop_wake.notify_waiters();
    }

    pub async fn wait_stopped(&self) {
        let notified = self.stop_wake.notified();
        if !self.stopped.load(Ordering::Acquire) {
            notified.await;
        }
    }

    pub fn request_keyframe(&self) {
        self.keyframe_requested.store(true, Ordering::Release);
        self.keyframe_wake.notify_one();
    }
}
