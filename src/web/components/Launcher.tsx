import { lazy } from "react";
import { Folder, Grid2X2, MonitorSmartphone, PhoneCall, Radio, Settings, SlidersHorizontal, Smartphone } from "lucide-react";
import { ADB_CAPABILITIES, HYPERCONNECT_CAPABILITIES, type DeviceCapabilities, type HyperConnectDevice } from "../../shared/hyperconnect";
import { appKey, appLabel } from "../../shared/apps";
import type { InstalledApp, PanelView } from "../types";
import { AppIcon } from "./AppIconImage";

export type WorkspaceTool = PanelView | "camera" | "phone";
export type Panel = Exclude<WorkspaceTool, "mirror" | "files">;
export const tools = {
  apps: { title: "全部应用", icon: Grid2X2, color: "#526674" },
  connect: { title: "设备连接", icon: MonitorSmartphone, color: "#087f82" },
  mirror: { requires: "mirror", title: "手机镜像", icon: Smartphone, color: "#3277ce" },
  files: {
    requires: "filesSync", title: "文件管理", icon: Folder, color: "#bf7506",
    View: lazy(() => import("./FilesView").then(module => ({ default: module.FilesView }))),
  },
  controls: {
    requires: "shell", title: "设备控制", icon: SlidersHorizontal, color: "#625bc9",
    View: lazy(() => import("./ControlsView").then(module => ({ default: module.ControlsView }))),
  },
  camera: {
    requires: "camera", title: "推流", icon: Radio, color: "#c94863",
    View: lazy(() => import("./FileCameraPanel").then(module => ({ default: module.FileCameraPanel }))),
  },
  phone: {
    requires: "phoneLink", title: "WebADB 电话", icon: PhoneCall, color: "#16a34a",
    View: lazy(() => import("./PhoneLinkPanel").then(module => ({ default: module.PhoneLinkPanel }))),
  },
  settings: { title: "WebADB 设置", icon: Settings, color: "#53697a" },
} as const;

const builtins = (Object.keys(tools) as WorkspaceTool[]).filter(tool => tool !== "apps");
export const internalApps = builtins.map(tool => ({
  tool, name: tools[tool].title, key: `webadb:${tool}`,
}));

export function workspacePlugins(phone?: HyperConnectDevice) {
  const capabilities = { ...(phone ? HYPERCONNECT_CAPABILITIES : ADB_CAPABILITIES) };
  const reported: Partial<DeviceCapabilities> = phone?.capabilities ?? {};
  for (const key of Object.keys(capabilities) as (keyof DeviceCapabilities)[]) {
    if (reported[key] === false) capabilities[key] = false;
  }
  const supports = (id: WorkspaceTool) => {
    const plugin = tools[id];
    return !("requires" in plugin) || capabilities[plugin.requires];
  };
  return { capabilities, supports, apps: internalApps.filter(app => supports(app.tool)) };
}

export type WorkspacePlugins = ReturnType<typeof workspacePlugins>;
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
