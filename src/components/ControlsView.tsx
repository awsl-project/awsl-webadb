import { useEffect, useState } from "react";
import { RefreshCw, Smartphone } from "lucide-react";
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
  if (!hasDevice) {
    return (
      <section className="p-5 sm:p-6">
        <div className="phone-section-card flex min-h-56 flex-col items-center justify-center gap-4 p-6 text-center">
          <span className="grid size-12 place-items-center rounded-2xl bg-primary/15 text-primary">
            <Smartphone className="size-6" />
          </span>
          <div className="space-y-1">
            <strong className="block text-sm font-semibold">
              控制中心等待设备
            </strong>
            <p className="m-0 text-xs text-muted-foreground">
              连接设备后可直接使用系统按键、音量、通知栏和截图。
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="rounded-full"
            onClick={onConnect}
            type="button"
          >
            打开设备连接
          </Button>
        </div>
      </section>
    );
  }

  const batteryNum = Number.parseInt(snapshot.batteryLevel, 10);
  const hasBattery = Number.isFinite(batteryNum);
  const lowBattery = hasBattery && batteryNum < 20;

  return (
    <section className="space-y-4 p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:p-6">
      <section className="phone-section-card space-y-3.5 p-4">
        <div className="flex items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-emerald-400 to-teal-600 text-white shadow-md">
            <Icon aria-hidden="true" className="ui-icon text-xl" name="android" />
          </span>
          <div className="min-w-0 flex-1">
            <strong className="block truncate text-sm font-semibold">
              {snapshot.manufacturer !== "—" ? `${snapshot.manufacturer} ` : ""}
              {snapshot.model}
            </strong>
            <span className="block truncate font-mono text-[11px] text-muted-foreground">
              {serial}
            </span>
          </div>
          <Button
            variant="outline"
            size="icon"
            className="size-9 shrink-0 rounded-full"
            onClick={onRefresh}
            disabled={Boolean(pending)}
            aria-label="刷新设备状态"
            title={pending || "刷新状态"}
            type="button"
          >
            <RefreshCw className={`size-4 ${pending ? "animate-spin" : ""}`} />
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

        <div className="grid grid-cols-2 gap-2 text-xs">
          <div className="rounded-xl bg-muted/60 px-3 py-2">
            <span className="block text-[10px] text-muted-foreground">系统版本</span>
            <strong className="mt-0.5 block font-mono text-xs font-semibold">
              Android {snapshot.androidVersion}
            </strong>
          </div>
          <div className="rounded-xl bg-muted/60 px-3 py-2">
            <span className="block text-[10px] text-muted-foreground">屏幕分辨率</span>
            <strong className="mt-0.5 block font-mono text-xs font-semibold">
              {snapshot.resolution}
            </strong>
          </div>
        </div>
      </section>

      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {CONTROL_GROUPS.map((group) => (
          <div
            className="phone-section-card space-y-2.5 p-3.5"
            key={group.title}
          >
            <span className="block px-1 text-xs font-semibold text-muted-foreground">
              {group.title}
            </span>
            <div className="grid grid-cols-3 gap-2">
              {group.actions.map((action) => (
                <button
                  className={`phone-cc-tile ${recentAction === action.label ? "is-triggered" : ""}`}
                  key={action.label}
                  onClick={() => triggerCommand(action.label, action.command)}
                  disabled={Boolean(pending)}
                  type="button"
                >
                  <Icon
                    aria-hidden="true"
                    className="ui-icon text-primary"
                    name={action.icon}
                  />
                  <span>{action.label}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </section>

      <section className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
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
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-sky-400 to-blue-600 text-white shadow-sm">
            <Icon aria-hidden="true" className="ui-icon" name="notifications" />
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
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-indigo-400 to-purple-600 text-white shadow-sm">
            <Icon aria-hidden="true" className="ui-icon" name="instant_mix" />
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
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-amber-400 to-orange-600 text-white shadow-sm">
            <Icon
              aria-hidden="true"
              className="ui-icon"
              name="screenshot_monitor"
            />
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
