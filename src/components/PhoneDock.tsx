import { Layers } from "lucide-react";
import { Popover } from "radix-ui";
import { memo } from "react";
import { dockTools, tools, type WorkspaceTool } from "./Launcher";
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
          const { title, color, icon: DockIcon } = tools[view];
          const isCamera = view === "camera";
          const streaming = isCamera && camera?.enabled;
          const active = activeView === view;
          return (
            <button
              key={view}
              type="button"
              className={`phone-dock-item ${active || streaming ? "is-active" : ""}`}
              onClick={() => onOpen(view)}
              aria-label={title}
              aria-pressed={active}
              title={streaming ? (camera.paused ? "虚拟摄像头已暂停" : "虚拟摄像头推流中") : title}
            >
              <span className="phone-dock-squircle tool-icon relative" style={{ backgroundColor: color }}>
                <DockIcon className="size-6" aria-hidden="true" />
                {streaming && (
                  <span
                    className={`absolute top-0 right-0 size-2.5 rounded-full ${camera.paused ? "bg-amber-400" : "bg-emerald-500 animate-pulse"}`}
                    aria-hidden="true"
                  />
                )}
              </span>
              <span className="phone-dock-label">{title}</span>
              <span className="phone-dock-dot" aria-hidden="true" />
            </button>
          );
        })}

        {openApps.length > 0 ? (
          <Popover.Root>
            <Popover.Trigger className="phone-dock-item" aria-label={`运行中的应用，${openApps.length} 个`}>
              <span className="phone-dock-squircle"><Layers size={21} /></span>
              <span className="phone-dock-label">运行 {openApps.length}</span>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content className="running-picker" aria-label="运行中的应用" side="top" sideOffset={10}
                collisionPadding={10} onCloseAutoFocus={event => event.preventDefault()}>
                {openApps.map(win => (
                  <Popover.Close key={win.id} className="running-item" onClick={() => onFocusApp(win.id)}>
                    <span className="phone-dock-squircle phone-dock-app-icon">
                      {win.app.name.slice(0, 1)}
                      <AppIconImage src={win.app.iconUrl} />
                    </span>
                    <span className="truncate">{appLabel(win.app)}</span>
                    <small>{win.minimized ? "已最小化" : activeAppId === win.id ? "最小化" : "切换"}</small>
                  </Popover.Close>
                ))}
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        ) : null}
      </nav>
    </div>
  );
});
