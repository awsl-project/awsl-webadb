import { Folder, Grid2X2, MonitorSmartphone, PhoneCall, Radio, Settings, SlidersHorizontal, Smartphone } from "lucide-react";
import { appKey, appLabel } from "../../shared/apps";
import type { InstalledApp, PanelView } from "../types";
import { AppIcon } from "./AppIconImage";

export type WorkspaceTool = PanelView | "camera" | "phone";
export type Panel = Exclude<WorkspaceTool, "mirror" | "files">;
export const tools = {
  apps: { title: "全部应用", icon: Grid2X2, color: "#526674" },
  connect: { title: "设备连接", icon: MonitorSmartphone, color: "#087f82" },
  mirror: { title: "手机镜像", icon: Smartphone, color: "#3277ce" },
  files: { title: "文件管理", icon: Folder, color: "#bf7506" },
  controls: { title: "设备控制", icon: SlidersHorizontal, color: "#625bc9" },
  camera: { title: "推流", icon: Radio, color: "#c94863" },
  phone: { title: "WebADB 电话", icon: PhoneCall, color: "#16a34a" },
  settings: { title: "WebADB 设置", icon: Settings, color: "#53697a" },
};

const builtins = ["connect", "mirror", "files", "controls", "camera", "phone", "settings"] as const;
export const internalApps = builtins.map(tool => ({
  tool, name: tools[tool].title, key: `webadb:${tool}`,
}));
export type LauncherApp = InstalledApp | (typeof internalApps)[number];
export const launcherKey = (app: LauncherApp) => "tool" in app ? app.key : appKey(app);
const toolNames = new Set(["设置", ...internalApps.map(app => app.name)]);
const phonePrefix = (app: LauncherApp) => !("tool" in app) && toolNames.has(app.name) ? "手机" : "";
export const launcherLabel = (app: LauncherApp) => "tool" in app ? app.name : phonePrefix(app) + appLabel(app);
export const launcherName = (app: LauncherApp) => "packageName" in app && app.name === app.packageName
  ? app.name.split(".").at(-1) || app.name
  : phonePrefix(app) + app.name;
export const launcherDetail = (app: LauncherApp) => {
  if (!("tool" in app)) return app.packageName;
  return app.tool === "phone" ? "WebADB · 电话短信" : "WebADB";
};

export function LauncherIcon({ app, className, running, lazy }: {
  app: LauncherApp;
  className: string;
  running?: boolean;
  lazy?: boolean;
}) {
  if (!("tool" in app)) return (
    <AppIcon name={app.name} userId={app.userId} src={app.iconUrl}
      className={className} running={running} loading={lazy ? "lazy" : undefined} />
  );
  const { icon: Icon, color } = tools[app.tool];
  return (
    <span data-tool={app.tool} className={`builtin-icon relative ${className}`} style={{ backgroundColor: color }}>
      <Icon aria-hidden="true" strokeWidth={1.8} />
      {running && <span className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-emerald-400 ring-2 ring-background" aria-label="运行中" />}
    </span>
  );
}
