import { Grip, Layers } from "lucide-react";
import { Popover } from "radix-ui";
import { memo } from "react";
import { LauncherIcon, launcherLabel, type internalApps, type LauncherApp, type WorkspaceTool } from "./Launcher";

interface PhoneDockProps {
  openTools: typeof internalApps;
  openApps: { id: string; app: LauncherApp; minimized: boolean }[];
  activeAppId: string;
  onOpen: (view: WorkspaceTool) => void;
  onFocusApp: (id: string) => void;
}

export const PhoneDock = memo(function PhoneDock({
  openTools,
  openApps,
  activeAppId,
  onOpen,
  onFocusApp,
}: PhoneDockProps) {
  const count = openApps.length + openTools.length;
  return (
    <div className="phone-dock-anchor">
      <nav className="phone-dock" aria-label="桌面导航">
        <button type="button" className="drawer-trigger" aria-label="全部应用" title="全部应用"
          onClick={() => onOpen("apps")}>
          <Grip size={30} strokeWidth={2.6} aria-hidden="true" />
        </button>
        {count > 0 ? (
          <Popover.Root>
            <Popover.Trigger className="phone-dock-item" aria-label={`运行中的应用，${count} 个`}>
              <Layers size={18} aria-hidden="true" />
              {count}
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content className="running-picker" aria-label="运行中的应用" side="top" sideOffset={10}
                collisionPadding={10}>
                {openTools.map(app => (
                  <Popover.Close key={app.key} className="running-item" onClick={() => onOpen(app.tool)}>
                    <LauncherIcon app={app} className="size-[34px]" />
                    <span>{app.name}</span>
                  </Popover.Close>
                ))}
                {openApps.map(win => (
                  <Popover.Close key={win.id} className="running-item" onClick={() => onFocusApp(win.id)}>
                    <LauncherIcon app={win.app} className="size-[34px]" />
                    <span className="truncate">{launcherLabel(win.app)}</span>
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
