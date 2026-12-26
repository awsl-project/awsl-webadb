import { memo, useEffect, useRef, useState } from "react";
import {
  Battery,
  BatteryCharging,
  BatteryFull,
  BatteryLow,
  Bell,
  Camera,
  ChevronRight,
  Link2,
  Power,
  Usb,
  Volume2,
  Wifi,
  WifiOff,
} from "lucide-react";
import type { DeviceSnapshot, PanelView } from "../types";
import type { CameraState } from "../../shared/sessions";
import type { DeviceConnectionError } from "../lib/device-health";
import { SettingSwitch } from "./ui/choice";
import { Button } from "./ui/button";

interface PhoneStatusBarProps {
  debugVideo: boolean;
  onDebugVideo: (value: boolean) => void;
  deviceName?: string;
  wireless: boolean;
  snapshot: DeviceSnapshot;
  connectionError?: DeviceConnectionError["kind"];
  camera?: CameraState;
  controlPending: string;
  onShowDesktop: () => void;
  onOpenCamera: () => void;
  onOpen: (view: PanelView) => void;
  onQuickControl: (label: string, command: readonly string[]) => void;
  onQuickScreenshot: () => void;
}

const connectionLabels: Record<DeviceConnectionError["kind"], string> = {
  login: "需要登录",
  forbidden: "权限不足",
  network: "连接断开",
};

export const PhoneStatusBar = memo(function PhoneStatusBar({
  debugVideo,
  onDebugVideo,
  deviceName,
  wireless,
  snapshot,
  connectionError,
  camera,
  controlPending,
  onShowDesktop,
  onOpenCamera,
  onOpen,
  onQuickControl,
  onQuickScreenshot,
}: PhoneStatusBarProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const statusAreaRef = useRef<HTMLDivElement | null>(null);

  const ConnectionIcon = wireless ? Wifi : Usb;
  const online = Boolean(deviceName) && !connectionError;
  const batteryNum = Number.parseInt(snapshot.batteryLevel, 10);
  const hasBattery = Number.isFinite(batteryNum);
  const lowBattery = hasBattery && batteryNum < 20;
  const BatteryIcon =
    snapshot.batteryStatus === "充电中"
      ? BatteryCharging
      : snapshot.batteryStatus === "已充满"
        ? BatteryFull
        : lowBattery
          ? BatteryLow
          : Battery;

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        statusAreaRef.current &&
        !statusAreaRef.current.contains(event.target as Node)
      ) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPopoverOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  return (
    <header className="phone-statusbar">
      <div className="flex min-w-0 items-center gap-2.5">
        <Button
          variant="unstyled"
          size="unstyled"
          className="phone-brand-pill"
          onClick={onShowDesktop}
          type="button"
          aria-label="显示桌面"
          title="回到手机桌面"
        >
          <img
            className="size-7 rounded-lg"
            src="/brand-mark.svg"
            alt=""
            width="24"
            height="24"
          />
          <span className="hidden text-[15px] font-semibold tracking-tight sm:inline">
            WebADB Desk
          </span>
        </Button>
      </div>

      {camera?.enabled ? (
        <button
          type="button"
          onClick={onOpenCamera}
          className="phone-island-pill"
          aria-label="管理虚拟摄像头推流"
        >
          <span
            className={`size-2 rounded-full ${camera.paused ? "bg-amber-400" : "bg-emerald-400 animate-pulse"}`}
            aria-hidden="true"
          />
          <Camera className="size-3.5" aria-hidden="true" />
          <span className="max-w-32 truncate text-[11px] font-medium sm:max-w-48">
            {camera.paused ? "摄像头已暂停" : camera.sourceName || "推流中"}
          </span>
        </button>
      ) : (
        <div className="hidden sm:block" />
      )}

      <div
        ref={statusAreaRef}
        className="relative flex min-w-0 items-center justify-end gap-1.5"
      >
        <button
          type="button"
          className="phone-status-chip"
          onClick={() => {
            if (!online) {
              onOpen("connect");
              return;
            }
            setPopoverOpen((open) => !open);
          }}
          aria-expanded={popoverOpen}
          aria-haspopup="dialog"
          aria-label="设备状态与快捷控制"
          title={
            online
              ? `${deviceName} · ${wireless ? "无线" : "USB"} · 点击展开快捷状态`
              : "管理设备连接"
          }
        >
          {online ? (
            <ConnectionIcon className="size-3.5 text-emerald-400" aria-hidden="true" />
          ) : (
            <WifiOff className="size-3.5 opacity-65" aria-hidden="true" />
          )}
          <span className="max-w-24 truncate text-[13px] font-medium sm:max-w-40">
            {connectionError
              ? connectionLabels[connectionError]
              : deviceName || "未连接设备"}
          </span>
          {online && snapshot.batteryLevel !== "—" ? (
            <span
              className={`inline-flex items-center gap-1 border-l border-current/15 pl-1.5 font-mono text-xs tabular-nums ${
                lowBattery ? "text-amber-400" : "opacity-85"
              }`}
            >
              <BatteryIcon className="size-3.5" aria-hidden="true" />
              {snapshot.batteryLevel}
            </span>
          ) : null}
        </button>

        {popoverOpen && online ? (
          <div
            className="phone-status-popover"
            role="dialog"
            aria-label="设备状态与快捷控制"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="size-2 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]" />
                  <strong className="truncate text-sm font-semibold">
                    {deviceName}
                  </strong>
                </div>
                <p className="mt-1 mb-0 truncate text-xs opacity-70">
                  {snapshot.manufacturer !== "—"
                    ? `${snapshot.manufacturer} · `
                    : ""}
                  {snapshot.androidVersion !== "—"
                    ? `Android ${snapshot.androidVersion}`
                    : "已连接"}
                  {snapshot.resolution !== "—"
                    ? ` · ${snapshot.resolution}`
                    : ""}
                </p>
              </div>
              {hasBattery ? (
                <div
                  className={`flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 font-mono text-xs font-medium tabular-nums ${
                    lowBattery
                      ? "bg-amber-500/20 text-amber-300"
                      : "bg-current/10"
                  }`}
                >
                  <BatteryIcon className="size-3.5" aria-hidden="true" />
                  <span>{snapshot.batteryLevel}</span>
                </div>
              ) : null}
            </div>

            {hasBattery ? (
              <div className="phone-battery-bar" aria-hidden="true">
                <div
                  className={`phone-battery-fill ${
                    snapshot.batteryStatus === "充电中"
                      ? "is-charging"
                      : lowBattery
                        ? "is-low"
                        : ""
                  }`}
                  style={{
                    width: `${Math.min(100, Math.max(4, batteryNum))}%`,
                  }}
                />
              </div>
            ) : null}

            <div className="phone-quick-toggles">
              <button
                type="button"
                className="phone-quick-btn"
                disabled={Boolean(controlPending)}
                onClick={onQuickScreenshot}
                title="截取设备主屏 PNG"
              >
                <Camera className="size-4" aria-hidden="true" />
                <span>截屏</span>
              </button>
              <button
                type="button"
                className="phone-quick-btn"
                disabled={Boolean(controlPending)}
                onClick={() =>
                  onQuickControl("电源", ["input", "keyevent", "26"])
                }
                title="唤醒或锁屏"
              >
                <Power className="size-4" aria-hidden="true" />
                <span>电源</span>
              </button>
              <button
                type="button"
                className="phone-quick-btn"
                disabled={Boolean(controlPending)}
                onClick={() =>
                  onQuickControl("通知栏", [
                    "cmd",
                    "statusbar",
                    "expand-notifications",
                  ])
                }
                title="展开手机通知栏"
              >
                <Bell className="size-4" aria-hidden="true" />
                <span>通知</span>
              </button>
              <button
                type="button"
                className="phone-quick-btn"
                disabled={Boolean(controlPending)}
                onClick={() =>
                  onQuickControl("音量+", ["input", "keyevent", "24"])
                }
                title="增大媒体音量"
              >
                <Volume2 className="size-4" aria-hidden="true" />
                <span>音量+</span>
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 px-1">
              <div>
                <div className="text-sm font-medium">视频调试信息</div>
                <div className="text-xs opacity-75">各窗口的分辨率、延迟、接收速率和帧率</div>
              </div>
              <SettingSwitch label="视频调试信息" checked={debugVideo} onChange={onDebugVideo} />
            </div>
            <button
              type="button"
              className="phone-popover-footer-btn"
              onClick={() => {
                setPopoverOpen(false);
                onOpen("connect");
              }}
            >
              <span className="flex items-center gap-2">
                <Link2 className="size-3.5 opacity-75" aria-hidden="true" />
                <span>管理设备连接与切换</span>
              </span>
              <ChevronRight className="size-4 opacity-60" aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </div>
    </header>
  );
});
