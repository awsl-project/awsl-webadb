import { memo, useEffect, useState } from "react";
import { Link2, Plus, Search } from "lucide-react";
import { appKey, appLabel } from "../../shared/apps";
import type { InstalledApp, PanelView } from "../types";
import { AppIcon } from "./AppIconImage";
import { Button } from "./ui/button";

interface Props {
  deviceName?: string;
  apps: InstalledApp[];
  pending: string;
  runningPackages: Set<string>;
  iconSize: "compact" | "standard" | "large";
  onOpen: (view: PanelView) => void;
  onLaunch: (app: InstalledApp) => void;
}

const HomeClockWidget = memo(function HomeClockWidget({
  deviceName,
  onConnect,
}: {
  deviceName?: string;
  onConnect: () => void;
}) {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(id);
  }, []);

  const timeText = now.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const dateText = now.toLocaleDateString("zh-CN", {
    month: "long",
    day: "numeric",
    weekday: "long",
  });

  return (
    <div className="phone-clock-hero">
      <time className="phone-clock-time" dateTime={now.toISOString()}>
        {timeText}
      </time>
      <div className="phone-clock-meta">
        <span>{dateText}</span>
        {!deviceName ? (
          <button
            type="button"
            className="phone-clock-connect-pill"
            onClick={onConnect}
          >
            <Link2 className="size-3" aria-hidden="true" />
            <span>连接设备</span>
          </button>
        ) : null}
      </div>
    </div>
  );
});

export const WorkspaceHome = memo(function WorkspaceHome({
  deviceName,
  apps,
  pending,
  runningPackages,
  iconSize,
  onOpen,
  onLaunch,
}: Props) {
  const size = {
    compact: "size-12",
    standard: "size-14 sm:size-[60px]",
    large: "size-16 sm:size-[68px]",
  }[iconSize];

  return (
    <section className="phone-home-scroll" aria-label="手机桌面">
      <div className="phone-home-stage">
        <HomeClockWidget
          deviceName={deviceName}
          onConnect={() => onOpen("connect")}
        />

        <button
          type="button"
          className="phone-search-pill"
          onClick={() => onOpen("apps")}
          aria-label="搜索或打开全部应用"
        >
          <Search className="size-4 shrink-0 opacity-70" aria-hidden="true" />
          <span className="flex-1 truncate text-left text-xs sm:text-sm opacity-75">
            {deviceName
              ? "搜索手机应用、分身或快速启动…"
              : "连接设备后可搜索全部应用"}
          </span>
          <kbd className="hidden rounded-md border border-current/15 bg-current/5 px-1.5 py-0.5 font-mono text-[10px] opacity-65 sm:inline-block">
            /
          </kbd>
        </button>

        <section aria-label="桌面应用" className="phone-app-section">
          {apps.length ? (
            <div className="phone-app-grid">
              {apps.map((app) => {
                const key = appKey(app);
                const isRunning = runningPackages.has(key);
                const shortName =
                  app.name === app.packageName
                    ? app.packageName.split(".").at(-1)
                    : app.name;
                return (
                  <button
                    key={key}
                    type="button"
                    className={`phone-app-tile ${isRunning ? "is-running" : ""}`}
                    onClick={() => onLaunch(app)}
                    title={`${app.packageName} · 用户 ${app.userId}`}
                    aria-label={`打开${appLabel(app)}`}
                  >
                    <AppIcon
                      name={app.name}
                      src={app.iconUrl}
                      className={`phone-app-squircle ${size}`}
                      userId={app.userId}
                      running={isRunning}
                    />
                    <span className="phone-app-label">{shortName}</span>
                  </button>
                );
              })}
              <button
                type="button"
                className="phone-app-tile phone-app-tile-add"
                onClick={() => onOpen("apps")}
                aria-label="添加应用到桌面"
                title="管理桌面固定应用"
              >
                <span className={`phone-app-add-box ${size}`}>
                  <Plus className="size-5 opacity-75" aria-hidden="true" />
                </span>
                <span className="phone-app-label opacity-75">添加应用</span>
              </button>
            </div>
          ) : (
            <div className="phone-apps-empty">
              <div className="phone-apps-empty-copy">
                <strong className="text-sm font-medium">
                  {pending ||
                    (deviceName ? "将常用应用放到主屏" : "主屏应用会显示在这里")}
                </strong>
                <p className="mt-1 mb-0 text-xs opacity-70">
                  {deviceName
                    ? "打开底部「全部应用」，把常用 App 固定到手机桌面。"
                    : "连接 Android 设备后，可像原生手机一样直接点击启动独立应用窗口。"}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="phone-connect-cta"
                onClick={() => onOpen(deviceName ? "apps" : "connect")}
              >
                {deviceName ? "打开全部应用" : "连接设备"}
              </Button>
            </div>
          )}
        </section>
      </div>
    </section>
  );
});
