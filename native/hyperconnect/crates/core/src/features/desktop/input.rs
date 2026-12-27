//! Screen input messages.
use super::Screen;
use crate::{
    Result,
    protocol::messages::mirror::{ScreenCommand, key_input, mouse_input, text_input},
};
use anyhow::bail;

#[derive(Clone, Copy, Debug)]
#[repr(u32)]
pub enum MouseAction {
    LeftDown = 0,
    LeftUp = 1,
    RightDown = 2,
    RightUp = 3,
    LeftDoubleClick = 4,
    Move = 5,
    WheelForward = 6,
    WheelBackward = 7,
    WheelLeft = 8,
    WheelRight = 9,
}

impl Screen {
    /// Resize a standalone app virtual display while preserving phone-native DPI (`density = 0`).
    pub async fn resize_app(&self, width: u32, height: u32) -> Result<()> {
        self.resize_app_with_density(width, height, 0).await
    }

    pub async fn resize_app_with_density(&self, width: u32, height: u32, density: u32) -> Result<()> {
        let Some(package) = &self.inner.package else {
            return Ok(());
        };
        if width == 0 || height == 0 {
            bail!("dimensions must be greater than 0");
        }
        let cfg = self.configuration();
        let request = ScreenCommand::App {
            package: package.clone(),
            width,
            height,
            density,
            screen_id: cfg.screen_id,
            resize: true,
            prefer_phone_ime: false,
        };
        self.inner.channel.send(&request.encode()).await
    }

    /// Commit text after local IME composition; preedit stays on the computer.
    pub async fn commit_text(&self, text: &str) -> Result<()> {
        let cfg = self.configuration();
        self.inner
            .channel
            .send(&text_input(cfg.session_id, cfg.screen_id, text.to_owned()))
            .await
    }

    /// Coordinates are phone canvas pixels, before UI display scaling.
    pub async fn mouse(
        &self,
        action: MouseAction,
        x: i32,
        y: i32,
        state: u32,
        scroll_delta: i32,
    ) -> Result<()> {
        let cfg = self.configuration();
        self.inner
            .channel
            .send(&mouse_input(
                cfg.session_id,
                cfg.screen_id,
                action as u32,
                state,
                x,
                y,
                scroll_delta,
            ))
            .await
    }

    pub async fn key(&self, code: u32, down: bool, meta_info: u32) -> Result<()> {
        let cfg = self.configuration();
        self.inner
            .channel
            .send(&key_input(
                cfg.session_id,
                cfg.screen_id,
                code,
                meta_info,
                down,
            ))
            .await
    }
}
