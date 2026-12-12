import { appKey, appLabel } from "../shared/apps";
import { DevicePrompt } from "./components/DevicePrompt";
import { LakeWallpaper } from "./components/LakeWallpaper";
import { Icon } from "@/components/Icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { AndroidKeyCode } from "@yume-chan/scrcpy";

import { DEFAULT_FILES_PATH } from "./types";
import type { InstalledApp, PanelView } from "./types";
import { useToast } from "./hooks/useToast";
import { useNodes } from "./hooks/useNodes";
import { useDevices } from "./hooks/useDevices";
import {
  normalizeNodeId,
  scopedDeviceKey,
} from "../shared/nodes";
import { isMeshNodeId, isMeshNodeRelayed, nodeFetch } from "./lib/node-transport";
import { useMirror } from "./hooks/useMirror";
import { useFullscreen } from "./hooks/useFullscreen";
import { useFiles } from "./hooks/useFiles";
import { useApps } from "./hooks/useApps";
import { useDeviceControls } from "./hooks/useDeviceControls";
import { useAppWindows } from "./hooks/useAppWindows";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./components/ui/dialog";
import { cn } from "./lib/utils";
import { reloginHref } from "./lib/device-health";
import { formatError } from "./utils";

import type {
  DesktopPreferences,
  WallpaperId,
} from "./components/DesktopSettingsView";

import {
  DesktopWindow,
  type DesktopWindowState,
} from "./components/DesktopWindow";
import { MirrorDisplay, MirrorSidebar } from "./components/MirrorView";
import { Toast } from "./components/Toast";
import { PairingApprovalDialog } from "./components/PairingApprovalDialog";
import { UploadDialog } from "./components/UploadDialog";

import { WorkspaceHome } from "./components/WorkspaceHome";
import { PhoneStatusBar } from "./components/PhoneStatusBar";
import { PhoneDock } from "./components/PhoneDock";

const FilesView = lazy(() =>
  import("./components/FilesView").then((module) => ({
    default: module.FilesView,
  })),
);

const ControlsView = lazy(() =>
  import("./components/ControlsView").then((module) => ({
    default: module.ControlsView,
  })),
);

const AppsView = lazy(() =>
  import("./components/AppsView").then((module) => ({
    default: module.AppsView,
  })),
);

const DesktopSettingsView = lazy(() =>
  import("./components/DesktopSettingsView").then((module) => ({
    default: module.DesktopSettingsView,
  })),
);

const ConnectView = lazy(() =>
  import("./components/ConnectView").then((module) => ({
    default: module.ConnectView,
  })),
);

const AppInspector = lazy(() =>
  import("./components/AppInspector").then((module) => ({
    default: module.AppInspector,
  })),
);

const FileCameraPanel = lazy(() =>
  import("./components/FileCameraPanel").then((module) => ({
    default: module.FileCameraPanel,
  })),
);

const APP_META: Record<
  PanelView,
  { title: string; shortTitle: string; icon: string; tone: string }
> = {
  apps: { title: "全部应用", shortTitle: "应用", icon: "apps", tone: "dock-tone-indigo" },
  mirror: { title: "手机镜像", shortTitle: "屏幕", icon: "phone_android", tone: "dock-tone-sky" },
  controls: { title: "控制中心", shortTitle: "控制", icon: "tune", tone: "dock-tone-emerald" },
  settings: { title: "桌面设置", shortTitle: "设置", icon: "settings", tone: "dock-tone-indigo" },
  files: { title: "文件管理", shortTitle: "文件", icon: "folder", tone: "dock-tone-amber" },
  connect: { title: "设备连接", shortTitle: "连接", icon: "hub", tone: "dock-tone-sky" },
};

const DESKTOP_APPS_STORAGE = "webadb.desktop-apps.v2";
const LEGACY_DESKTOP_APPS_STORAGE = "webadb.desktop-apps";
const MAX_DESKTOP_APPS = 12;
const DESKTOP_SETTINGS_STORAGE = "webadb.desktop-settings.v1";
const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = {
  theme: "system",
  wallpaper: "ocean",
  iconSize: "standard",
  reduceMotion: false,
};
const DESKTOP_APP_PRIORITY = [
  /com\.tencent\.mm/i,
  /tv\.danmaku\.bili/i,
  /com\.coolapk\.market/i,
  /com\.android\.chrome/i,
  /(?:miui|google\.android)\.calculator/i,
  /(?:miui\.gallery|google\.android\.apps\.photos)/i,
  /(?:android|miui)\.calendar/i,
  /org\.telegram\.messenger$/i,
  /com\.discord$/i,
] as const;

function getDesktopAppPriority(packageName: string) {
  const index = DESKTOP_APP_PRIORITY.findIndex((pattern) =>
    pattern.test(packageName),
  );
  return index === -1 ? DESKTOP_APP_PRIORITY.length : index;
}

function getDefaultDesktopApps(apps: InstalledApp[]) {
  const userApps = apps.filter((app) => !app.system);
  const preferred = userApps.filter(
    (app) =>
      getDesktopAppPriority(app.packageName) < DESKTOP_APP_PRIORITY.length,
  );
  const source = preferred.length ? preferred : userApps;
  return [...source]
    .sort(
      (left, right) =>
        getDesktopAppPriority(left.packageName) -
          getDesktopAppPriority(right.packageName) ||
        left.name.localeCompare(right.name, "zh-CN") ||
        left.packageName.localeCompare(right.packageName),
    )
    .slice(0, MAX_DESKTOP_APPS);
}

function readDesktopPackages(deviceId: string) {
  if (!deviceId) {
    return null;
  }
  try {
    const stored = JSON.parse(
      localStorage.getItem(DESKTOP_APPS_STORAGE) ?? "{}",
    ) as Record<string, unknown>;
    const devicePackages = stored[deviceId];
    if (Array.isArray(devicePackages)) {
      return devicePackages
        .filter((item): item is string => typeof item === "string")
        .slice(0, MAX_DESKTOP_APPS);
    }
    const legacy = JSON.parse(
      localStorage.getItem(LEGACY_DESKTOP_APPS_STORAGE) ?? "null",
    ) as unknown;
    return Array.isArray(legacy)
      ? legacy
          .filter((item): item is string => typeof item === "string")
          .slice(0, MAX_DESKTOP_APPS)
      : null;
  } catch {
    return null;
  }
}

function writeDesktopPackages(deviceId: string, packages: string[]) {
  if (!deviceId) {
    return;
  }
  try {
    const stored = JSON.parse(
      localStorage.getItem(DESKTOP_APPS_STORAGE) ?? "{}",
    ) as Record<string, unknown>;
    stored[deviceId] = packages.slice(0, MAX_DESKTOP_APPS);
    localStorage.setItem(DESKTOP_APPS_STORAGE, JSON.stringify(stored));
  } catch {}
}

function readDesktopPreferences() {
  try {
    const stored = JSON.parse(
      localStorage.getItem(DESKTOP_SETTINGS_STORAGE) ?? "null",
    ) as Partial<DesktopPreferences> | null;
    if (!stored) {
      return DEFAULT_DESKTOP_PREFERENCES;
    }
    return {
      theme: ["system", "dark", "light"].includes(stored.theme ?? "")
        ? (stored.theme as DesktopPreferences["theme"])
        : DEFAULT_DESKTOP_PREFERENCES.theme,
      wallpaper: ["ocean", "mist", "night", "sunset", "forest"].includes(
        stored.wallpaper ?? "",
      )
        ? (stored.wallpaper as WallpaperId)
        : DEFAULT_DESKTOP_PREFERENCES.wallpaper,
      iconSize: ["compact", "standard", "large"].includes(stored.iconSize ?? "")
        ? (stored.iconSize as DesktopPreferences["iconSize"])
        : DEFAULT_DESKTOP_PREFERENCES.iconSize,
      reduceMotion: Boolean(stored.reduceMotion),
    };
  } catch {
    return DEFAULT_DESKTOP_PREFERENCES;
  }
}

export default function App() {
  const [panelView, setPanelView] = useState<PanelView>("apps");
  const [isCompactViewport, setIsCompactViewport] = useState(
    () => window.matchMedia("(max-width: 900px), (pointer: coarse)").matches,
  );
  const [isMobileLayout, setIsMobileLayout] = useState(
    () => window.matchMedia("(max-width: 900px)").matches,
  );
  const [message, setMessage] = useState("正在连接后端 bridge。");
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [systemCameraOpen, setSystemCameraOpen] = useState(false);
  const [systemPanel, setSystemPanel] = useState<Exclude<
    PanelView,
    "apps"
  > | null>(null);
  const [desktopPreference, setDesktopPreference] = useState<{
    deviceId: string;
    packages: string[] | null;
  }>({ deviceId: "", packages: null });
  const favoritesVersion = useRef(0);
  const favoritesSaving = useRef(false);
  const [favoritesBusy, setFavoritesBusy] = useState(false);
  const [homeSearchActive, setHomeSearchActive] = useState(false);
  const [desktopPreferences, setDesktopPreferences] = useState(
    readDesktopPreferences,
  );
  const [systemTheme, setSystemTheme] = useState<"dark" | "light">(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light",
  );
  const resolvedTheme =
    desktopPreferences.theme === "system"
      ? systemTheme
      : desktopPreferences.theme;
  const [mirrorWindow, setMirrorWindow] = useState<DesktopWindowState>(() => ({
    id: "mirror",
    open: false,
    minimized: false,
    maximized: false,
    x: Math.max(20, Math.round((window.innerWidth - 520) / 2)),
    y: 54,
    width: Math.min(520, window.innerWidth - 40),
    height: Math.min(760, window.innerHeight - 110),
    zIndex: 20,
  }));
  const [fileWindow, setFileWindow] = useState<DesktopWindowState>(() => {
    const width = Math.min(760, window.innerWidth - 40);
    return {
      id: "files",
      open: false,
      minimized: false,
      maximized: false,
      x: Math.max(20, Math.round((window.innerWidth - width) / 2)),
      y: 72,
      width,
      height: Math.min(650, window.innerHeight - 120),
      zIndex: 20,
    };
  });
  const mirrorFullscreen = useFullscreen(
    mirrorWindow.open && !mirrorWindow.minimized,
  );
  const filesDeviceRef = useRef("");
  const topZIndexRef = useRef(100);
  const nextZIndex = useCallback(() => {
    topZIndexRef.current += 1;
    return topZIndexRef.current;
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const updateTheme = () => setSystemTheme(media.matches ? "dark" : "light");
    media.addEventListener("change", updateTheme);
    return () => media.removeEventListener("change", updateTheme);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.style.colorScheme = resolvedTheme;
    document.documentElement.classList.toggle(
      "reduce-motion",
      desktopPreferences.reduceMotion,
    );
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute(
        "content",
        resolvedTheme === "dark" ? "#0f172a" : "#eef6ff",
      );
  }, [resolvedTheme, desktopPreferences.reduceMotion]);

  const { toasts, showToast, dismissToast } = useToast();

  const showMessage = useCallback(
    (msg: string) => {
      setMessage(msg);
      showToast(msg);
    },
    [showToast],
  );

  const nodesHook = useNodes(showMessage);
  const devicesHook = useDevices(showMessage, nodesHook.nodes);
  const selectedNodeId = devicesHook.selectedNodeId;
  const selectedNodeRelayed = isMeshNodeRelayed(selectedNodeId);
  const connectionError = devicesHook.connectionError;
  const mirror = useMirror(
    devicesHook.selectedTransportId,
    isCompactViewport,
    showMessage,
    launcherOpen || systemPanel || mirrorWindow.minimized ? "" : panelView,
    selectedNodeId,
    selectedNodeRelayed,
  );
  const files = useFiles(
    devicesHook.selectedTransportId ? `${selectedNodeId}:${devicesHook.selectedTransportId}` : "",
    devicesHook.withDevice,
    showMessage,
  );
  const apps = useApps(
    devicesHook.selectedTransportId,
    devicesHook.withDevice,
    showMessage,
    selectedNodeId,
  );
  const controls = useDeviceControls(
    devicesHook.selectedTransportId,
    devicesHook.withDevice,
    showMessage,
  );
  const appWindows = useAppWindows(
    devicesHook.selectedTransportId,
    devicesHook.selectedDevice?.serial ?? "",
    isMobileLayout,
    nextZIndex,
    showMessage,
    apps.apps,
    selectedNodeId,
  );
  const selectedRawSerial = devicesHook.selectedDevice?.serial ?? "";
  const desktopDeviceId = scopedDeviceKey(selectedNodeId, selectedRawSerial);
  const desktopPackages =
    desktopPreference.deviceId === desktopDeviceId
      ? desktopPreference.packages
      : null;

  useEffect(() => {
    const compactQuery = window.matchMedia(
      "(max-width: 900px), (pointer: coarse)",
    );
    const mobileQuery = window.matchMedia("(max-width: 900px)");
    const update = () => {
      setIsCompactViewport(compactQuery.matches);
      setIsMobileLayout(mobileQuery.matches);
    };

    update();
    compactQuery.addEventListener("change", update);
    mobileQuery.addEventListener("change", update);

    return () => {
      compactQuery.removeEventListener("change", update);
      mobileQuery.removeEventListener("change", update);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const local = readDesktopPackages(desktopDeviceId);
    setDesktopPreference({
      deviceId: desktopDeviceId,
      packages: local,
    });
    if (!desktopDeviceId || !selectedRawSerial) return;
    const favPath = `/api/favorites?device=${encodeURIComponent(selectedRawSerial)}`;
    const sync = async () => {
      const version = favoritesVersion.current;
      try {
        const response = await nodeFetch(selectedNodeId, favPath, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("读取收藏失败");
        const data = await response.json();
        if (controller.signal.aborted || version !== favoritesVersion.current)
          return;
        if (Array.isArray(data.packages)) {
          writeDesktopPackages(desktopDeviceId, data.packages);
          setDesktopPreference({
            deviceId: desktopDeviceId,
            packages: data.packages,
          });
        } else if (local) {
          const saved = await nodeFetch(selectedNodeId, favPath, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ packages: local }),
            signal: controller.signal,
          });
          if (!saved.ok) throw new Error("保存收藏失败");
        }
      } catch (error) {
        if (!controller.signal.aborted) showMessage(formatError(error));
      }
    };
    void sync();
    window.addEventListener("focus", sync);
    return () => {
      controller.abort();
      window.removeEventListener("focus", sync);
    };
  }, [desktopDeviceId, selectedNodeId, selectedRawSerial, showMessage]);

  useEffect(() => {
    try {
      localStorage.setItem(
        DESKTOP_SETTINGS_STORAGE,
        JSON.stringify(desktopPreferences),
      );
    } catch {}
  }, [desktopPreferences]);

  useEffect(() => {
    if (panelView !== "mirror") {
      mirror.setMirrorQualityMenuOpen(false);
    }
  }, [panelView]);

  useEffect(() => {
    if (panelView !== "files" || !devicesHook.selectedTransportId) {
      return;
    }

    const filesKey = `${selectedNodeId}:${devicesHook.selectedTransportId}`;
    const changed = filesDeviceRef.current !== filesKey;
    filesDeviceRef.current = filesKey;
    void files.refreshFiles(changed ? DEFAULT_FILES_PATH : undefined, true);
  }, [panelView, selectedNodeId, devicesHook.selectedTransportId]);

  const focusWindow = useCallback(
    (id: PanelView) => {
      setSystemCameraOpen(false);
      setPanelView(id);
      appWindows.blur();
      if (id === "apps") {
        setLauncherOpen(true);
        setSystemPanel(null);
        return;
      }
      if (id === "files") {
        setLauncherOpen(false);
        setSystemPanel(null);
        setFileWindow((current) => ({
          ...current,
          open: true,
          minimized: false,
          zIndex: nextZIndex(),
        }));
        return;
      }
      if (id === "mirror") {
        setLauncherOpen(false);
        setSystemPanel(null);
        setMirrorWindow((current) => ({
          ...current,
          open: true,
          minimized: false,
          zIndex: nextZIndex(),
        }));
        return;
      }
      setLauncherOpen(false);
      setSystemPanel(id);
    },
    [appWindows.blur, nextZIndex],
  );

  const toggleWindow = useCallback(
    (id: PanelView) => {
      setSystemCameraOpen(false);
      setPanelView(id);
      appWindows.blur();
      if (id === "apps") {
        setSystemPanel(null);
        setLauncherOpen((open) => !open);
        return;
      }
      if (id === "files") {
        setLauncherOpen(false);
        setSystemPanel(null);
        setFileWindow((current) =>
          current.open && !current.minimized
            ? { ...current, minimized: true }
            : {
                ...current,
                open: true,
                minimized: false,
                zIndex: nextZIndex(),
              },
        );
        return;
      }
      if (id === "mirror") {
        setLauncherOpen(false);
        setSystemPanel(null);
        setMirrorWindow((current) =>
          current.open && !current.minimized
            ? { ...current, minimized: true }
            : {
                ...current,
                open: true,
                minimized: false,
                zIndex: nextZIndex(),
              },
        );
        return;
      }
      setLauncherOpen(false);
      setSystemPanel((current) => (current === id ? null : id));
    },
    [appWindows.blur, nextZIndex],
  );

  const handleSelectDevice = useCallback(
    (device: { transportId: bigint; serial: string; nodeId?: string; nodeName?: string }) => {
      const nextId = device.transportId.toString();
      const nextNodeId = normalizeNodeId(device.nodeId);
      if (
        nextId !== devicesHook.selectedTransportId ||
        nextNodeId !== devicesHook.selectedNodeId
      ) {
        void mirror.stopMirrorSession();
      }
      devicesHook.setSelectedTransportId(nextId, nextNodeId);
      focusWindow("mirror");
      const hostPrefix =
        nodesHook.nodes.length > 1 && device.nodeName
          ? `${device.nodeName} · `
          : "";
      showMessage(`已选择设备 ${hostPrefix}${device.serial}`);
    },
    [
      devicesHook.setSelectedTransportId,
      devicesHook.selectedTransportId,
      devicesHook.selectedNodeId,
      nodesHook.nodes.length,
      focusWindow,
      mirror.stopMirrorSession,
      showMessage,
    ],
  );

  const handleConnect = useCallback(
    async (address: string, nodeId?: string) => {
      const matched = await devicesHook.connectNewDevice(address, nodeId);
      if (matched) {
        focusWindow("mirror");
      }
    },
    [devicesHook.connectNewDevice, focusWindow],
  );

  const handleRequestMirrorStart = useCallback(() => {
    focusWindow("mirror");
    mirror.requestMirrorStart();
  }, [focusWindow, mirror.requestMirrorStart]);

  const handleLaunchApp = useCallback(
    (app: InstalledApp) => {
      setSystemCameraOpen(false);
      setLauncherOpen(false);
      setSystemPanel(null);
      setPanelView("apps");
      appWindows.openApp(app);
    },
    [appWindows.openApp],
  );

  const handleStopApp = useCallback(
    (app: InstalledApp) => {
      appWindows.closePackage(appKey(app));
      void apps.stopApp(app);
    },
    [appWindows.closePackage, apps.stopApp],
  );

  const selectedDeviceName =
    devicesHook.selectedDevice?.model || devicesHook.selectedDevice?.serial;
  const defaultDesktopApps = useMemo(
    () => getDefaultDesktopApps(apps.apps),
    [apps.apps],
  );
  const currentDesktopPackages = useMemo(
    () => new Set(desktopPackages ?? defaultDesktopApps.map(appKey)),
    [desktopPackages, defaultDesktopApps],
  );
  useEffect(() => {
    void apps.loadMetadata(
      launcherOpen || homeSearchActive
        ? apps.apps.map(appKey)
        : [...currentDesktopPackages],
    );
  }, [
    apps.apps,
    apps.loadMetadata,
    launcherOpen,
    homeSearchActive,
    currentDesktopPackages,
  ]);

  const mirrorContent = !devicesHook.selectedDevice ? (
    <DevicePrompt description="连接后可查看手机画面，使用鼠标和键盘操控手机。" onConnect={() => focusWindow("connect")} />
  ) : (
    <div className="mirror-window-layout">
      <aside className="screen-sidebar">
        <Suspense fallback={null}>
          <MirrorSidebar
          onEnterFullscreen={() => {
            mirror.setMirrorQualityMenuOpen(false);
            mirrorFullscreen.toggleFullscreen();
          }}
          mirrorPending={mirror.mirrorPending}
          mirrorRunning={mirror.mirrorRunning}
          mirrorQuality={mirror.mirrorQuality}
          mirrorQualityMenuOpen={mirror.mirrorQualityMenuOpen}
          setMirrorQualityMenuOpen={mirror.setMirrorQualityMenuOpen}
          pendingAction={devicesHook.pendingAction}
          selectedDevice={devicesHook.selectedDevice}
          onRequestStart={handleRequestMirrorStart}
          onStop={() => void mirror.stopMirrorSession()}
          onUpdateQuality={mirror.updateMirrorQuality}
          onPressBack={() =>
            void mirror.pressAndroidKey(AndroidKeyCode.AndroidBack)
          }
          onPressHome={() =>
            void mirror.pressAndroidKey(AndroidKeyCode.AndroidHome)
          }
          onPressAppSwitch={() =>
            void mirror.pressAndroidKey(AndroidKeyCode.AndroidAppSwitch)
          }
          onRotate={mirror.rotateDevice}
          controlPending={controls.controlsPending}
          onControlCommand={(label, command) =>
            void controls.runControl(label, command)
          }
            onScreenshot={() => void controls.captureScreenshot()}
          />
        </Suspense>
      </aside>
      <MirrorDisplay
        canvasRef={mirror.canvasRef}
        activeMirrorViewport={mirror.activeMirrorViewport}
        mirrorRunning={mirror.mirrorRunning}
        mirrorPending={mirror.mirrorPending}
        message={message}
        onPointerDown={(event) => void mirror.handlePointerDown(event)}
        onPointerMove={(event) => void mirror.handlePointerMove(event)}
        onPointerUp={(event) => void mirror.handlePointerUp(event)}
        onWheel={mirror.handleWheel}
        onExitFullscreen={
          mirrorFullscreen.fullscreen ? mirrorFullscreen.exitFullscreen : undefined
        }
      />
    </div>
  );

  const persistDesktopPackages = useCallback(
    async (next: string[], toastText?: string) => {
      if (favoritesSaving.current) return;
      if (!desktopDeviceId) {
        showMessage("请先连接 Android 设备");
        return;
      }
      favoritesVersion.current++;
      favoritesSaving.current = true;
      setFavoritesBusy(true);
      try {
        const response = await nodeFetch(
          selectedNodeId,
          `/api/favorites?device=${encodeURIComponent(selectedRawSerial)}`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ packages: next }),
          },
        );
        if (!response.ok) throw new Error("保存收藏失败");
        writeDesktopPackages(desktopDeviceId, next);
        setDesktopPreference({ deviceId: desktopDeviceId, packages: next });
        if (toastText) showMessage(toastText);
      } catch (error) {
        showMessage(formatError(error));
      } finally {
        favoritesSaving.current = false;
        setFavoritesBusy(false);
      }
    },
    [desktopDeviceId, selectedNodeId, selectedRawSerial, showMessage],
  );

  const handleToggleDesktop = useCallback(
    async (packageName: string) => {
      const defaults = defaultDesktopApps.map(appKey);
      const current = desktopPackages ?? defaults;
      const app = apps.apps.find((item) => appKey(item) === packageName);
      if (
        !current.includes(packageName) &&
        current.length >= MAX_DESKTOP_APPS
      ) {
        showMessage(`桌面最多固定 ${MAX_DESKTOP_APPS} 个应用`);
        return;
      }
      const next = current.includes(packageName)
        ? current.filter((item) => item !== packageName)
        : [...current, packageName];
      await persistDesktopPackages(
        next,
        `${app ? appLabel(app) : packageName}${next.includes(packageName) ? " 已添加到桌面" : " 已从桌面移除"}`,
      );
    },
    [apps.apps, defaultDesktopApps, desktopPackages, persistDesktopPackages, showMessage],
  );

  const handleReorderDesktop = useCallback(
    (orderedVisibleKeys: string[]) => {
      const current = desktopPackages ?? defaultDesktopApps.map(appKey);
      const visibleSet = new Set(orderedVisibleKeys);
      let visibleIndex = 0;
      const merged = current.map((key) =>
        visibleSet.has(key) ? (orderedVisibleKeys[visibleIndex++] ?? key) : key,
      );
      while (visibleIndex < orderedVisibleKeys.length) {
        const key = orderedVisibleKeys[visibleIndex++]!;
        if (!merged.includes(key)) merged.push(key);
      }
      void persistDesktopPackages(merged.slice(0, MAX_DESKTOP_APPS));
    },
    [defaultDesktopApps, desktopPackages, persistDesktopPackages],
  );

  const contentByView: Record<PanelView, ReactNode> = {
    apps: (
      <AppsView
        apps={apps.apps}
        pending={apps.appsPending}
        error={apps.appsError}
        hasDevice={Boolean(devicesHook.selectedDevice)}
        runningPackages={appWindows.runningPackages}
        onRefresh={() => void apps.refreshApps()}
        onLaunch={handleLaunchApp}
        onConnect={() => focusWindow("connect")}
        desktopPackages={currentDesktopPackages}
        onToggleDesktop={(packageName) => void handleToggleDesktop(packageName)}
      />
    ),
    mirror: mirrorContent,
    files: (
      <Suspense
        fallback={
          <div className="grid min-h-40 place-items-center text-sm text-muted-foreground">
            正在加载文件管理…
          </div>
        }
      >
        <FilesView
          selectedDevice={devicesHook.selectedDevice}
          filesPath={files.filesPath}
          filesEntries={files.filesEntries}
          filesPending={files.filesPending}
          filesError={files.filesError}
          transferProgress={files.transferProgress}
          onConnect={() => focusWindow("connect")}
          setFileUploadDialogOpen={files.setFileUploadDialogOpen}
          uploadInputRef={files.uploadInputRef}
          onRefresh={files.refreshFiles}
          onOpen={files.openFileEntry}
          onDownload={files.downloadFileEntry}
          onUpload={files.uploadFiles}
        />
      </Suspense>
    ),
    connect: (
      <ConnectView
        nodes={nodesHook.nodes}
        hasLocalBackend={nodesHook.hasLocalBackend}
        accountNetwork={nodesHook.accountNetwork}
        meshStatus={nodesHook.meshStatus}
        selectedNodeId={selectedNodeId}
        nodesBusy={nodesHook.nodesBusy}
        onSaveMeshRelays={nodesHook.saveMeshRelays}
        onJoinMesh={nodesHook.joinMeshNetwork}
        onAddBrowserInvite={async (invite) => {
          const entry = await nodesHook.addBrowserInvite(invite);
          if (entry) void devicesHook.refreshDevices(true);
          return entry;
        }}
        onRestoreLocalNode={async () => {
          const restored = await nodesHook.restoreLocalNode();
          if (restored) void devicesHook.refreshDevices(true);
          return restored;
        }}
        onRespondMeshKnock={nodesHook.respondMeshKnock}
        onRevokeMeshMember={nodesHook.revokeMeshMember}
        onRetryP2p={nodesHook.retryNodeP2p}
        onUpdateNode={nodesHook.updateNodeSelf}
        onManageNodeAdb={async (nodeId, action) => {
          const result = await nodesHook.manageNodeAdb(nodeId, action);
          if (result) void devicesHook.refreshDevices(true);
          return result;
        }}
        onAddNode={async (input) => {
          const added = await nodesHook.addNode(input);
          if (added) void devicesHook.refreshDevices(true);
          return added;
        }}
        onRemoveNode={async (nodeId) => {
          const removed = await nodesHook.removeNode(nodeId);
          if (removed) {
            devicesHook.clearNodeSelection(nodeId);
            void devicesHook.refreshDevices(true);
          }
          return removed;
        }}
        remembered={devicesHook.remembered}
        onManage={devicesHook.manageConnection}
        connectionError={connectionError}
        refreshing={devicesHook.refreshing}
        onRefresh={() => {
          void nodesHook.refreshNodes().then(() => devicesHook.refreshDevices());
        }}
        devices={devicesHook.devices}
        selectedSerial={devicesHook.selectedSerial}
        selectedTransportId={devicesHook.selectedTransportId}
        pendingAction={devicesHook.pendingAction}
        mirrorPending={mirror.mirrorPending}
        onSelectDevice={handleSelectDevice}
        onConnect={handleConnect}
        onPair={devicesHook.pairWirelessDevice}
      />
    ),
    controls: (
      <ControlsView
        hasDevice={Boolean(devicesHook.selectedDevice)}
        serial={devicesHook.selectedDevice?.serial ?? ""}
        snapshot={controls.snapshot}
        pending={controls.controlsPending}
        onRefresh={() => void controls.refreshSnapshot()}
        onCommand={(label, command) => void controls.runControl(label, command)}
        onScreenshot={() => void controls.captureScreenshot()}
        onConnect={() => focusWindow("connect")}
      />
    ),
    settings: (
      <DesktopSettingsView
        preferences={desktopPreferences}
        onChange={setDesktopPreferences}
        onReset={() => setDesktopPreferences(DEFAULT_DESKTOP_PREFERENCES)}
      />
    ),
  };

  const openSystemCamera = () => {
    setLauncherOpen(false);
    setSystemPanel(null);
    setSystemCameraOpen((open) => !open);
  };
  const [sheetDragY, setSheetDragY] = useState(0);
  const sheetSwipeRef = useRef<{ pointerId: number; startY: number } | null>(
    null,
  );
  const activePanel = systemCameraOpen
    ? "camera"
    : launcherOpen
      ? "apps"
      : systemPanel;
  const closePanel = () => {
    setSheetDragY(0);
    setSystemCameraOpen(false);
    setLauncherOpen(false);
    setSystemPanel(null);
  };
  const panelTitle =
    activePanel === "camera"
      ? "系统摄像头"
      : activePanel
        ? APP_META[activePanel].title
        : "";
  const panelDialog = (
    <Dialog
      open={Boolean(activePanel)}
      onOpenChange={(open) => {
        if (!open) closePanel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        style={
          isMobileLayout && sheetDragY > 0
            ? {
                transform: `translateY(${sheetDragY}px)`,
                transition: "none",
              }
            : undefined
        }
        className={cn(
          "phone-sheet-dialog flex min-h-0 flex-col gap-0 overflow-hidden p-0",
          isMobileLayout
            ? "phone-sheet-mobile inset-x-0 top-[max(14px,env(safe-area-inset-top))] bottom-0 h-auto max-h-none w-full max-w-none translate-x-0 translate-y-0 rounded-t-[28px] rounded-b-none border-x-0 border-b-0 sm:max-w-none"
            : activePanel === "apps" && devicesHook.selectedDevice
              ? "h-[min(800px,calc(var(--app-viewport-height,100dvh)-4rem))] w-[calc(100%-3rem)] max-w-5xl rounded-3xl sm:max-w-5xl"
              : activePanel === "camera"
                ? "max-h-[min(780px,calc(var(--app-viewport-height,100dvh)-3rem))] w-[calc(100%-3rem)] max-w-[820px] rounded-3xl sm:max-w-[820px]"
                : "max-h-[min(780px,calc(var(--app-viewport-height,100dvh)-3rem))] w-[calc(100%-3rem)] max-w-[660px] rounded-3xl sm:max-w-[660px]",
        )}
      >
        {isMobileLayout ? (
          <div
            className="phone-sheet-grabber-zone"
            onPointerDown={(event) => {
              sheetSwipeRef.current = {
                pointerId: event.pointerId,
                startY: event.clientY,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const swipe = sheetSwipeRef.current;
              if (!swipe || swipe.pointerId !== event.pointerId) return;
              const delta = Math.max(0, event.clientY - swipe.startY);
              setSheetDragY(delta);
            }}
            onPointerUp={(event) => {
              const swipe = sheetSwipeRef.current;
              if (!swipe || swipe.pointerId !== event.pointerId) return;
              sheetSwipeRef.current = null;
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
              if (sheetDragY > 85) {
                closePanel();
              } else {
                setSheetDragY(0);
              }
            }}
            onPointerCancel={() => {
              sheetSwipeRef.current = null;
              setSheetDragY(0);
            }}
          >
            <span className="phone-sheet-grabber" aria-hidden="true" />
          </div>
        ) : null}
        <header className="phone-sheet-header">
          <span
            className={`phone-sheet-badge ${
              activePanel === "camera"
                ? "dock-tone-rose"
                : activePanel
                  ? APP_META[activePanel].tone
                  : "dock-tone-indigo"
            }`}
          >
            <Icon
              name={
                activePanel === "camera"
                  ? "camera_alt"
                  : activePanel
                    ? APP_META[activePanel].icon
                    : "apps"
              }
              className="text-white"
            />
          </span>
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-[15px] font-semibold leading-5">
              {panelTitle}
            </DialogTitle>
            <DialogDescription
              className={
                activePanel === "camera"
                  ? "mt-0.5 mb-0 text-xs text-muted-foreground"
                  : "sr-only"
              }
            >
              {activePanel === "camera"
                ? selectedDeviceName || "尚未连接设备"
                : `管理${panelTitle}`}
            </DialogDescription>
          </div>
          <button
            type="button"
            className="phone-sheet-close"
            aria-label={`关闭${panelTitle}`}
            onClick={closePanel}
          >
            <Icon name="close" />
          </button>
        </header>
        <Suspense
          fallback={
            <div className="grid min-h-40 place-items-center text-sm text-muted-foreground">
              正在加载…
            </div>
          }
        >
          {activePanel === "camera" ? (
            <FileCameraPanel
              onConnect={() => focusWindow("connect")}
              nodeId={selectedNodeId}
              running={Boolean(devicesHook.selectedTransportId)}
              enabled={appWindows.cameraEnabled}
              pending={appWindows.cameraPending}
              camera={appWindows.camera}
              onCancelWebcam={appWindows.cancelWebcam}
              onStartWebcam={appWindows.startWebcam}
              onStartFile={appWindows.startCameraFile}
              onStartUrl={appWindows.startCameraUrl}
              onStop={appWindows.stopSystemCamera}
              onPause={appWindows.pauseCamera}
            />
          ) : activePanel === "apps" ? (
            <div className="min-h-0 flex-1 overflow-hidden">
              {contentByView.apps}
            </div>
          ) : activePanel ? (
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {contentByView[activePanel]}
            </div>
          ) : null}
        </Suspense>
      </DialogContent>
    </Dialog>
  );

  const appWindowNodes = appWindows.windows.map((appWindow) => (
    <DesktopWindow
      key={appWindow.id}
      state={appWindow}
      title={appLabel(appWindow.app)}
      icon={appWindow.app.icon}
      active={appWindows.activeId === appWindow.id}
      className={`android-app-stream-window ${appWindow.wideCapable ? "freeform" : "fixed-aspect"} ${appWindow.landscape ? "landscape" : "portrait"}`}
      canMaximize={!isMobileLayout}
      onRotate={
        !isMobileLayout && appWindow.wideCapable
          ? () => appWindows.rotateWindow(appWindow.id)
          : undefined
      }
      rotateLabel={appWindow.landscape ? "旋转为竖屏" : "旋转为横屏"}
      audioAvailable={appWindow.audioAvailable}
      audioMuted={appWindow.audioMuted}
      onToggleAudio={
        appWindow.running ? () => appWindows.toggleAudio() : undefined
      }
      iconUrl={appWindow.app.iconUrl}
      onFocus={() => appWindows.focusWindow(appWindow.id)}
      onMove={(x, y) => appWindows.patchWindow(appWindow.id, { x, y })}
      onResize={
        isMobileLayout
          ? undefined
          : (width, height) =>
              appWindows.resizeDisplay(appWindow.id, width, height)
      }
      onMinimize={() => appWindows.minimizeWindow(appWindow.id)}
      onMaximize={() =>
        appWindows.patchWindow(appWindow.id, {
          maximized: !appWindow.maximized,
        })
      }
      onStopApp={() => handleStopApp(appWindow.app)}
      onClose={() => appWindows.closeWindow(appWindow.id)}
    >
      <div
        className={`app-stream-layout ${appWindow.inspectorOpen ? "with-inspector" : ""}`}
      >
        <MirrorDisplay
          canvasRef={appWindows.getCanvasRef(appWindow.id)}
          activeMirrorViewport={appWindow.viewport}
          mirrorRunning={appWindow.running}
          mirrorPending={appWindow.pending}
          message={
            appWindow.error ||
            (appWindow.running ? "应用已连接" : appWindow.pending)
          }
          pendingLabel={`正在启动 ${appWindow.app.name} 的独立窗口…`}
          emptyLabel={appWindow.error || `${appWindow.app.name} 尚未启动`}
          connectedMessage="应用已连接"
          onPointerDown={(event) => appWindows.pointerDown(appWindow.id, event)}
          onPointerMove={(event) => appWindows.pointerMove(appWindow.id, event)}
          onPointerUp={(event) => appWindows.pointerUp(appWindow.id, event)}
          onKeyDown={(event) => appWindows.keyDown(appWindow.id, event)}
          onWheel={(event) => appWindows.wheel(appWindow.id, event)}
          onPaste={(event) => appWindows.pasteText(appWindow.id, event)}
          onRetry={
            appWindow.error
              ? () => appWindows.retryWindow(appWindow.id)
              : undefined
          }
        />
        {appWindow.inspectorOpen ? (
          <Suspense fallback={null}>
            <AppInspector
              id={appWindow.id}
              nodeId={selectedNodeId}
              width={appWindow.viewport.width}
              height={appWindow.viewport.height}
              onClose={() =>
                appWindows.patchWindow(appWindow.id, { inspectorOpen: false })
              }
            />
          </Suspense>
        ) : null}
        <nav className="app-stream-navigation" aria-label="Android 导航">
          <Button
            variant="unstyled"
            size="unstyled"
            onClick={() => void appWindows.pressBack(appWindow.id)}
            aria-label="返回"
            type="button"
          >
            <Icon aria-hidden="true" className="ui-icon" name="arrow_back" />
          </Button>
          {appWindow.running && (
            <Button
              variant="unstyled"
              size="unstyled"
              className={appWindow.microphone === "active" ? "active" : ""}
              disabled={isMeshNodeId(selectedNodeId)}
              onClick={() => appWindows.toggleMicrophone(appWindow.id)}
              aria-label={`${appLabel(appWindow.app)}的本机麦克风`}
              aria-pressed={appWindow.microphone === "active"}
              title={isMeshNodeId(selectedNodeId) ? "Mesh 暂不支持实时麦克风，请使用本机或 HTTP 节点" : appWindow.microphone === "active"
                ? "关闭本机麦克风"
                : appWindow.microphone === "pending" ? "取消连接麦克风" : "开启本机麦克风"}
              type="button"
            >
              <Icon name={appWindow.microphone === "active"
                ? "mic"
                : appWindow.microphone === "pending" ? "progress_activity" : "mic_off"} />
            </Button>
          )}
          {appWindow.keyboardOpen ? (
            <Input
              autoFocus
              className="app-stream-text-input"
              aria-label={`向${appWindow.app.name}输入文字`}
              placeholder="输入后回车发送"
              maxLength={4096}
              value={appWindow.textInput}
              onChange={(event) =>
                appWindows.patchWindow(appWindow.id, {
                  textInput: event.currentTarget.value,
                })
              }
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.nativeEvent.isComposing &&
                  !appWindow.inputPending
                ) {
                  event.preventDefault();
                  if (!appWindow.textInput) {
                    void appWindows.pressEnter(appWindow.id);
                    return;
                  }
                  const content = appWindow.textInput;
                  void appWindows.inputText(appWindow.id, content);
                }
              }}
            />
          ) : null}
          <Button
            variant="unstyled"
            size="unstyled"
            className={appWindow.keyboardOpen ? "active" : ""}
            onClick={() =>
              appWindows.patchWindow(appWindow.id, {
                keyboardOpen: !appWindow.keyboardOpen,
              })
            }
            aria-label={appWindow.keyboardOpen ? "关闭输入栏" : "打开输入栏"}
            title="外部输入栏"
            type="button"
          >
            <Icon aria-hidden="true" className="ui-icon" name="edit_note" />
          </Button>
          {appWindow.keyboardOpen ? (
            <Button
              variant="unstyled"
              size="unstyled"
              onClick={() => {
                if (!appWindow.textInput) {
                  return;
                }
                const content = appWindow.textInput;
                void appWindows.inputText(appWindow.id, content);
              }}
              disabled={appWindow.inputPending || !appWindow.textInput}
              aria-label="发送输入内容"
              type="button"
            >
              <Icon aria-hidden="true" className="ui-icon" name="send" />
            </Button>
          ) : null}
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            onClick={() =>
              appWindows.patchWindow(appWindow.id, {
                inspectorOpen: !appWindow.inspectorOpen,
              })
            }
            aria-label="读取应用页面与元素"
            title="截图、XML、元素和坐标操作"
          >
            <Icon aria-hidden="true" className="ui-icon" name="code" />
          </Button>
          <Button
            variant="unstyled"
            size="unstyled"
            className={appWindow.nativeKeyboard ? "active" : ""}
            onClick={() => appWindows.toggleNativeKeyboard(appWindow.id)}
            aria-label={
              appWindow.nativeKeyboard ? "切换到外部输入模式" : "启用手机软键盘"
            }
            title={
              appWindow.nativeKeyboard
                ? "手机软键盘：已开启"
                : "手机软键盘：已关闭"
            }
            type="button"
          >
            <Icon
              aria-hidden="true"
              className="ui-icon"
              name={appWindow.nativeKeyboard ? "keyboard" : "keyboard_hide"}
            />
          </Button>
        </nav>
      </div>
    </DesktopWindow>
  ));

  const desktopApps = useMemo(
    () =>
      desktopPackages
        ? desktopPackages
            .map((packageName) =>
              apps.apps.find((app) => appKey(app) === packageName),
            )
            .filter((app): app is InstalledApp => Boolean(app))
        : defaultDesktopApps,
    [desktopPackages, apps.apps, defaultDesktopApps],
  );

  const handleShowDesktop = useCallback(() => {
    appWindows.minimizeAll();
    setFileWindow((current) => ({ ...current, minimized: true }));
    setMirrorWindow((current) => ({ ...current, minimized: true }));
    setLauncherOpen(false);
    setSystemPanel(null);
    setSystemCameraOpen(false);
  }, [appWindows.minimizeAll]);

  const handleQuickControl = useCallback(
    (label: string, command: readonly string[]) => {
      void controls.runControl(label, command);
    },
    [controls.runControl],
  );

  const handleQuickScreenshot = useCallback(() => {
    void controls.captureScreenshot();
  }, [controls.captureScreenshot]);

  const activeDockView: PanelView | undefined = launcherOpen
    ? "apps"
    : (systemPanel ??
      (!appWindows.activeId && !mirrorWindow.minimized && mirrorWindow.open
        ? "mirror"
        : !appWindows.activeId && !fileWindow.minimized && fileWindow.open
          ? "files"
          : undefined));

  return (
    <main
      className={`app-shell ${isMobileLayout ? "mobile-shell" : "desktop-shell"} ${desktopPreferences.reduceMotion ? "reduce-motion" : ""}`}
      data-theme={resolvedTheme}
      data-wallpaper={desktopPreferences.wallpaper}
      data-icon-size={desktopPreferences.iconSize}
      onKeyDown={(event) => {
        const target = event.target;
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          (target instanceof HTMLElement && target.isContentEditable)
        ) {
          event.stopPropagation();
        }
      }}
    >
      <section className="desktop-workspace dex-desktop">
        {desktopPreferences.wallpaper === "ocean" && <LakeWallpaper />}
        <PhoneStatusBar
          deviceName={selectedDeviceName ?? undefined}
          snapshot={controls.snapshot}
          connectionError={connectionError?.kind}
          camera={appWindows.camera}
          controlPending={controls.controlsPending}
          onShowDesktop={handleShowDesktop}
          onOpenCamera={openSystemCamera}
          onOpen={focusWindow}
          onQuickControl={handleQuickControl}
          onQuickScreenshot={handleQuickScreenshot}
        />
        {connectionError ? (
          <div
            className="connection-banner"
            data-relogin={connectionError.kind === "login" ? "" : undefined}
            role="status"
          >
            <Icon aria-hidden="true" className="ui-icon" name="cloud_off" />
            <span>
              {connectionError.kind === "network"
                ? "连接服务不可用，正在自动重试"
                : connectionError.message}
            </span>
            {connectionError.kind === "login" ? (
              <Button variant="link" size="xs" asChild>
                <a href={reloginHref} target="_top">重新登录</a>
              </Button>
            ) : connectionError.kind === "network" ? (
              <Button
                variant="unstyled"
                size="unstyled"
                onClick={() => focusWindow("connect")}
                type="button"
              >
                查看连接
              </Button>
            ) : null}
          </div>
        ) : null}

        <WorkspaceHome
          deviceName={selectedDeviceName ?? undefined}
          apps={desktopApps}
          allApps={apps.apps}
          pending={apps.appsPending}
          runningPackages={appWindows.runningPackages}
          iconSize={desktopPreferences.iconSize}
          savingFavorites={favoritesBusy}
          onSearchActiveChange={setHomeSearchActive}
          onOpen={focusWindow}
          onLaunch={handleLaunchApp}
          onRemoveApp={(key) => void handleToggleDesktop(key)}
          onReorderApps={handleReorderDesktop}
        />

        <PhoneDock
          activeView={activeDockView}
          camera={appWindows.camera}
          cameraOpen={systemCameraOpen}
          openApps={appWindows.windows}
          activeAppId={appWindows.activeId}
          onOpen={toggleWindow}
          onOpenCamera={openSystemCamera}
          onFocusApp={(id) => {
            setSystemCameraOpen(false);
            setLauncherOpen(false);
            setSystemPanel(null);
            const target = appWindows.windows.find((w) => w.id === id);
            if (target && appWindows.activeId === id && !target.minimized) {
              appWindows.minimizeWindow(id);
            } else {
              appWindows.focusWindow(id);
            }
          }}
        />

        <DesktopWindow
          state={mirrorWindow}
          title="手机镜像"
          icon="phone_android"
          active={
            mirrorWindow.open &&
            !mirrorWindow.minimized &&
            panelView === "mirror" &&
            !appWindows.activeId
          }
          className={`mirror-manager-window ${mirrorFullscreen.fullscreen ? "mirror-fullscreen" : ""}`}
          canMaximize={!isMobileLayout}
          onFocus={() => {
            appWindows.blur();
            setPanelView("mirror");
            setMirrorWindow((current) => ({
              ...current,
              zIndex: nextZIndex(),
            }));
          }}
          onMove={(x, y) =>
            setMirrorWindow((current) => ({ ...current, x, y }))
          }
          onResize={(width, height) =>
            setMirrorWindow((current) => ({ ...current, width, height }))
          }
          onMinimize={() =>
            setMirrorWindow((current) => ({ ...current, minimized: true }))
          }
          onMaximize={() =>
            setMirrorWindow((current) => ({
              ...current,
              maximized: !current.maximized,
            }))
          }
          onClose={() => {
            setMirrorWindow((current) => ({
              ...current,
              open: false,
              minimized: false,
            }));
            void mirror.stopMirrorSession();
          }}
        >
          {mirrorContent}
        </DesktopWindow>

        <DesktopWindow
          state={fileWindow}
          title="文件管理"
          icon="folder"
          active={
            fileWindow.open &&
            !fileWindow.minimized &&
            panelView === "files" &&
            !appWindows.activeId
          }
          className="file-manager-window"
          canMaximize={!isMobileLayout}
          onFocus={() => {
            appWindows.blur();
            setPanelView("files");
            setFileWindow((current) => ({ ...current, zIndex: nextZIndex() }));
          }}
          onMove={(x, y) => setFileWindow((current) => ({ ...current, x, y }))}
          onResize={(width, height) =>
            setFileWindow((current) => ({ ...current, width, height }))
          }
          onMinimize={() =>
            setFileWindow((current) => ({ ...current, minimized: true }))
          }
          onMaximize={() =>
            setFileWindow((current) => ({
              ...current,
              maximized: !current.maximized,
            }))
          }
          onClose={() =>
            setFileWindow((current) => ({
              ...current,
              open: false,
              minimized: false,
            }))
          }
        >
          {contentByView.files}
        </DesktopWindow>

        {panelDialog}
        <PairingApprovalDialog
          knocks={nodesHook.meshStatus?.pendingKnocks ?? []}
          busy={nodesHook.nodesBusy}
          onApprove={(peerId, sasCode) =>
            nodesHook.respondMeshKnock(peerId, "approve", sasCode)
          }
          onReject={(peerId) =>
            nodesHook.respondMeshKnock(peerId, "reject")
          }
        />
        {appWindowNodes}
      </section>

      {files.fileUploadDialogOpen ? (
        <UploadDialog
          filesPath={files.filesPath}
          pending={files.filesPending}
          uploadInputRef={files.uploadInputRef}
          onUpload={files.uploadFiles}
          onClose={() => {
            if (!files.filesPending) files.setFileUploadDialogOpen(false);
          }}
        />
      ) : null}

      <Toast toasts={toasts} onDismiss={dismissToast} />
    </main>
  );
}
