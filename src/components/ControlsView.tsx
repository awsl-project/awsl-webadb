import { DevicePrompt } from "./DevicePrompt";
import { useEffect, useState } from "react";
import { Spinner } from "./ui/loading";
import { RefreshCw } from "lucide-react";
import { Icon } from "@/components/Icon";
import { Button } from "@/components/ui/button";
import type { DeviceSnapshot } from "../types";

interface ControlsViewProps {
  hasDevice: boolean;
  serial: string;
  snapshot: DeviceSnapshot;
  pending: string;
  onRefresh: () => void;
  onCommand: (label: string, command: readonly string[]) => void;
  onScreenshot: () => void;
  onConnect: () => void;
}

const CONTROL_GROUPS = [
  {
    title: "导航",
    actions: [
      { label: "返回", icon: "arrow_back", command: ["input", "keyevent", "4"] },
      { label: "主页", icon: "home", command: ["input", "keyevent", "3"] },
      { label: "最近任务", icon: "view_carousel", command: ["input", "keyevent", "187"] },
    ],
  },
  {
    title: "声音",
    actions: [
      { label: "音量减", icon: "volume_down", command: ["input", "keyevent", "25"] },
      { label: "静音", icon: "volume_off", command: ["input", "keyevent", "164"] },
      { label: "音量加", icon: "volume_up", command: ["input", "keyevent", "24"] },
    ],
  },
  {
    title: "电源",
    actions: [
      { label: "电源键", icon: "power_settings_new", command: ["input", "keyevent", "26"] },
      { label: "唤醒", icon: "wb_sunny", command: ["input", "keyevent", "224"] },
      { label: "休眠", icon: "bedtime", command: ["input", "keyevent", "223"] },
    ],
  },
  {
    title: "媒体",
    actions: [
      { label: "上一首", icon: "skip_previous", command: ["input", "keyevent", "88"] },
      { label: "播放暂停", icon: "play_pause", command: ["input", "keyevent", "85"] },
      { label: "下一首", icon: "skip_next", command: ["input", "keyevent", "87"] },
    ],
  },
] as const;

export function ControlsView({
  hasDevice,
  serial,
  snapshot,
  pending,
  onRefresh,
  onCommand,
  onScreenshot,
  onConnect,
}: ControlsViewProps) {
  const [recentAction, setRecentAction] = useState("");

  useEffect(() => {
    if (!recentAction) return;
    const timer = window.setTimeout(() => setRecentAction(""), 650);
    return () => window.clearTimeout(timer);
  }, [recentAction]);

  const triggerCommand = (label: string, command: readonly string[]) => {
    setRecentAction(label);
    onCommand(label, command);
  };
  if (!hasDevice) return <DevicePrompt description="连接后可调节音量、打开通知栏或截取屏幕。" onConnect={onConnect} />;

  const batteryNum = Number.parseInt(snapshot.batteryLevel, 10);
  const hasBattery = Number.isFinite(batteryNum);
  const lowBattery = hasBattery && batteryNum < 20;

  return (
    <section className="device-controls">
      <section className="space-y-3 border-b border-border pb-4">
        <div className="flex items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-primary/10 text-primary">
            <Icon aria-hidden="true" className="ui-icon text-xl" name="android" />
          </span>
          <div className="min-w-0 flex-1">
            <strong className="block truncate text-sm font-semibold">
              {snapshot.manufacturer !== "—" ? `${snapshot.manufacturer} ` : ""}
              {snapshot.model === "—" ? "Android 设备" : snapshot.model}
            </strong>
            <span className="block text-xs break-all text-muted-foreground">
              {serial}
              {snapshot.androidVersion !== "—" && ` · Android ${snapshot.androidVersion}`}
              {snapshot.resolution !== "—" && ` · ${snapshot.resolution}`}
            </span>
          </div>
          <Button
            variant="outline"
            size="icon"
            className="size-10 shrink-0 rounded-xl"
            onClick={onRefresh}
            disabled={Boolean(pending)}
            loading={pending === "同步设备信息"}
            aria-label="刷新设备状态"
            title={pending || "刷新状态"}
            type="button"
          >
            <RefreshCw className="size-4" />
          </Button>
        </div>

        {hasBattery ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">电池 · {snapshot.batteryStatus}</span>
              <span className="font-mono font-medium tabular-nums">
                {snapshot.batteryLevel}
              </span>
            </div>
            <div className="phone-battery-bar" aria-hidden="true">
              <div
                className={`phone-battery-fill ${
                  snapshot.batteryStatus === "充电中"
                    ? "is-charging"
                    : lowBattery
                      ? "is-low"
                      : ""
                }`}
                style={{ width: `${Math.min(100, Math.max(4, batteryNum))}%` }}
              />
            </div>
          </div>
        ) : null}
      </section>

      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-5">
        {CONTROL_GROUPS.map((group) => (
          <div
            className="space-y-2"
            key={group.title}
          >
            <span className="block text-sm font-semibold">
              {group.title}
            </span>
            <div className="grid grid-cols-3 gap-2">
              {group.actions.map((action) => (
                <button
                  className={`phone-cc-tile ${recentAction === action.label ? "is-triggered" : ""}`}
                  key={action.label}
                  aria-busy={pending === action.label}
                  onClick={() => triggerCommand(action.label, action.command)}
                  disabled={Boolean(pending)}
                  type="button"
                >
                  {pending === action.label ? <Spinner /> : (
                    <Icon aria-hidden="true" className="ui-icon text-primary" name={action.icon} />
                  )}
                  <span>{action.label}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </section>

      <section className="control-shortcuts">
        <button
          className={`phone-cc-wide-tile ${recentAction === "展开通知栏" ? "is-triggered" : ""}`}
          onClick={() =>
            triggerCommand("展开通知栏", [
              "cmd",
              "statusbar",
              "expand-notifications",
            ])
          }
          disabled={Boolean(pending)}
          type="button"
        >
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
            {pending === "展开通知栏" ? <Spinner /> : <Icon aria-hidden="true" className="ui-icon" name="notifications" />}
          </span>
          <span className="min-w-0">
            <strong className="block text-xs font-semibold">通知栏</strong>
            <small className="block text-[11px] text-muted-foreground">
              展开设备通知
            </small>
          </span>
        </button>

        <button
          className={`phone-cc-wide-tile ${recentAction === "展开快捷设置" ? "is-triggered" : ""}`}
          onClick={() =>
            triggerCommand("展开快捷设置", ["cmd", "statusbar", "expand-settings"])
          }
          disabled={Boolean(pending)}
          type="button"
        >
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
            {pending === "展开快捷设置" ? <Spinner /> : <Icon aria-hidden="true" className="ui-icon" name="instant_mix" />}
          </span>
          <span className="min-w-0">
            <strong className="block text-xs font-semibold">快捷设置</strong>
            <small className="block text-[11px] text-muted-foreground">
              系统控制面板
            </small>
          </span>
        </button>

        <button
          className={`phone-cc-wide-tile ${recentAction === "设备截图" ? "is-triggered" : ""}`}
          onClick={() => {
            setRecentAction("设备截图");
            onScreenshot();
          }}
          disabled={Boolean(pending)}
          type="button"
        >
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
            {pending === "正在读取屏幕" ? <Spinner /> : <Icon aria-hidden="true" className="ui-icon" name="screenshot_monitor" />}
          </span>
          <span className="min-w-0">
            <strong className="block text-xs font-semibold">设备截图</strong>
            <small className="block text-[11px] text-muted-foreground">
              保存 PNG 到电脑
            </small>
          </span>
        </button>
      </section>
    </section>
  );
}
