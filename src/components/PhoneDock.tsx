import { memo } from "react";
import { dockTools, tools, type WorkspaceTool } from "./WorkspacePanel";
import type { CameraState } from "../../shared/sessions";
import type { AppWindow } from "../hooks/useAppWindows";
import { appLabel } from "../../shared/apps";
import { AppIconImage } from "./AppIconImage";

interface PhoneDockProps {
  activeView?: WorkspaceTool;
  camera?: CameraState;
  openApps: AppWindow[];
  activeAppId: string;
  onOpen: (view: WorkspaceTool) => void;
  onFocusApp: (id: string) => void;
}

export const PhoneDock = memo(function PhoneDock({
  activeView,
  camera,
  openApps,
  activeAppId,
  onOpen,
  onFocusApp,
}: PhoneDockProps) {
  return (
    <div className="phone-dock-anchor">
      <nav className="phone-dock" aria-label="底部停靠栏">
        {dockTools.map(view => {
          const { title, icon: DockIcon } = tools[view];
          const isCamera = view === "camera";
          const streaming = isCamera && camera?.enabled;
          const active = activeView === view;
          return (
            <button
              key={view}
              type="button"
              className={`phone-dock-item ${active || streaming ? "is-active" : ""}`}
              onClick={() => onOpen(view)}
              aria-label={isCamera ? "打开系统摄像头" : title}
              aria-pressed={active}
              title={streaming ? (camera.paused ? "虚拟摄像头已暂停" : "虚拟摄像头推流中") : title}
            >
              <span className="phone-dock-squircle relative">
                <DockIcon className="size-6" aria-hidden="true" />
                {streaming && (
                  <span
                    className={`absolute top-0 right-0 size-2.5 rounded-full ${camera.paused ? "bg-amber-400" : "bg-emerald-500 animate-pulse"}`}
                    aria-hidden="true"
                  />
                )}
              </span>
              <span className="phone-dock-label">{isCamera ? "摄像头" : title}</span>
              <span className="phone-dock-dot" aria-hidden="true" />
            </button>
          );
        })}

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
