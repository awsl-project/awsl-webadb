import { memo } from "react";
import { Camera } from "lucide-react";
import { tools } from "./WorkspacePanel";
import type { PanelView } from "../types";
import type { CameraState } from "../../shared/sessions";
import type { AppWindow } from "../hooks/useAppWindows";
import { appLabel } from "../../shared/apps";
import { AppIconImage } from "./AppIconImage";

interface PhoneDockProps {
  activeView?: PanelView;
  camera?: CameraState;
  cameraOpen: boolean;
  openApps: AppWindow[];
  activeAppId: string;
  onOpen: (view: PanelView) => void;
  onOpenCamera: () => void;
  onFocusApp: (id: string) => void;
}

const DOCK_SYSTEM_APPS = ["apps", "mirror", "files", "controls"] as const;

export const PhoneDock = memo(function PhoneDock({
  activeView,
  camera,
  cameraOpen,
  openApps,
  activeAppId,
  onOpen,
  onOpenCamera,
  onFocusApp,
}: PhoneDockProps) {
  return (
    <div className="phone-dock-anchor">
      <nav className="phone-dock" aria-label="底部停靠栏">
        {DOCK_SYSTEM_APPS.map(view => {
          const { title: label, icon: DockIcon } = tools[view];
          const isActive = activeView === view && !cameraOpen;
          return (
            <button
              key={view}
              type="button"
              className={`phone-dock-item ${isActive ? "is-active" : ""}`}
              onClick={() => onOpen(view)}
              aria-label={label}
              aria-pressed={isActive}
              title={label}
            >
              <span className="phone-dock-squircle">
                <DockIcon className="size-6" aria-hidden="true" />
              </span>
              <span className="phone-dock-label">{label}</span>
              <span className="phone-dock-dot" aria-hidden="true" />
            </button>
          );
        })}

        <button
          type="button"
          className={`phone-dock-item ${cameraOpen || camera?.enabled ? "is-active" : ""}`}
          onClick={onOpenCamera}
          aria-label="打开系统摄像头"
          aria-pressed={cameraOpen}
          title={
            camera?.enabled
              ? camera.paused
                ? "虚拟摄像头已暂停"
                : "虚拟摄像头推流中"
              : "系统摄像头"
          }
        >
          <span className="phone-dock-squircle relative">
            <Camera className="size-6" aria-hidden="true" />
            {camera?.enabled ? (
              <span
                className={`absolute -top-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-black/40 ${
                  camera.paused ? "bg-amber-300" : "bg-emerald-300 animate-pulse"
                }`}
                aria-hidden="true"
              />
            ) : null}
          </span>
          <span className="phone-dock-label">摄像头</span>
          <span className="phone-dock-dot" aria-hidden="true" />
        </button>

        {openApps.length > 0 ? (
          <>
            <span className="phone-dock-divider" aria-hidden="true" />
            {openApps.map((win) => {
              const isFocused = activeAppId === win.id && !win.minimized;
              return (
                <button
                  key={win.id}
                  type="button"
                  className={`phone-dock-item is-running ${isFocused ? "is-active" : ""}`}
                  onClick={() => onFocusApp(win.id)}
                  aria-label={`切换到 ${appLabel(win.app)}`}
                  title={`${appLabel(win.app)}${win.minimized ? "（已最小化）" : ""}`}
                >
                  <span className="phone-dock-squircle phone-dock-app-icon">
                    <span className="text-xs font-semibold">
                      {win.app.name.trim().slice(0, 1)}
                    </span>
                    <AppIconImage src={win.app.iconUrl} />
                  </span>
                  <span className="phone-dock-label">{win.app.name}</span>
                  <span className="phone-dock-dot" aria-hidden="true" />
                </button>
              );
            })}
          </>
        ) : null}
      </nav>
    </div>
  );
});
