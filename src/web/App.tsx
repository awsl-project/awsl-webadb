import { appKey, appLabel, MAX_DESKTOP_APPS } from "../shared/apps";
import { DevicePrompt } from "./components/DevicePrompt";
import { LakeWallpaper } from "./components/LakeWallpaper";
import { Icon } from "@/components/Icon";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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

import type { DeviceRecord, InstalledApp, PanelView } from "./types";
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

import { WorkspacePanel } from "./components/WorkspacePanel";
import { internalApps, launcherKey, type LauncherApp, type Panel, type WorkspaceTool } from "./components/Launcher";
import type { ListMemory } from "./hooks/useListPage";
import { useConfirmation } from "./components/ui/confirmation";
import { Loading, Spinner } from "./components/ui/loading";
import { reloginHref } from "./lib/device-health";
import { formatError, isNetworkDevice } from "./utils";

import {
  DesktopSettingsView,
  type DesktopPreferences,
  type WallpaperId,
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
import type { SavedConnection } from "./hooks/useSavedConnections";
import { createHyperConnectClient } from "./lib/hyperconnect";
import { PhoneStatusBar } from "./components/PhoneStatusBar";
import { PhoneDock } from "./components/PhoneDock";

import { FilesView } from "./components/FilesView";
import { ControlsView } from "./components/ControlsView";
import { AppsView } from "./components/AppsView";
import { ConnectView } from "./components/ConnectView";
import type { HyperConnectPanelProps } from "./components/HyperConnectPanel";
import { HyperConnectScreenWindow } from "./components/HyperConnectScreenWindow";
import { useHyperConnectApps } from "./hooks/useHyperConnectApps";
import { useHyperConnectWindows, type ScreenRequest } from "./hooks/useHyperConnectWindows";
import { FileCameraPanel, type CameraPreferences } from "./components/FileCameraPanel";
import { PhoneLinkPanel } from "./components/PhoneLinkPanel";

const AppInspector = lazy(() =>
  import("./components/AppInspector").then((module) => ({
    default: module.AppInspector,
  })),
);

interface DeviceSession {
  drawer: ListMemory;
  files: ListMemory;
  camera: CameraPreferences;
}

function shortcutPositions(keys: string[]) {
  return keys.flatMap((key, position) =>
    internalApps.some(app => app.key === key) ? [{ key, position }] : [],
  );
}

const DESKTOP_APPS_STORAGE = "webadb.desktop-apps.v2";
const LEGACY_DESKTOP_APPS_STORAGE = "webadb.desktop-apps";
const DESKTOP_SETTINGS_STORAGE = "webadb.desktop-settings.v1";
const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = {
  theme: "system",
  wallpaper: "ocean",
  iconSize: "standard",
  reduceMotion: false,
  shortcuts: internalApps.map(({ key }, position) => ({ key, position })),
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
  return userApps
    .sort(
      (left, right) =>
        getDesktopAppPriority(left.packageName) -
          getDesktopAppPriority(right.packageName) ||
        left.name.localeCompare(right.name, "zh-CN") ||
        left.packageName.localeCompare(right.packageName),
    )
    .slice(0, 12);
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
    ) as (Partial<DesktopPreferences> & { launcherVersion?: number }) | null;
    if (!stored) {
      return DEFAULT_DESKTOP_PREFERENCES;
    }
    const shortcuts = Array.isArray(stored.shortcuts)
      ? stored.shortcuts.filter((item, index, all) =>
        item && internalApps.some(app => app.key === item.key) &&
        Number.isInteger(item.position) && item.position >= 0 &&
        all.findIndex(other => other?.key === item.key) === index,
      )
      : [];
    if (stored.launcherVersion !== 3) {
      const missing = internalApps.filter(app => !shortcuts.some(pin => pin.key === app.key));
      for (const pin of shortcuts) pin.position += missing.length;
      shortcuts.unshift(...missing.map(({ key }, position) => ({ key, position })));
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
      shortcuts,
    };
  } catch {
    return DEFAULT_DESKTOP_PREFERENCES;
  }
}

const mobileLayoutQuery = "(max-width: 560px), (max-width: 900px) and (pointer: coarse)";

export default function App() {
  const [isCompactViewport, setIsCompactViewport] = useState(
    () => window.matchMedia("(max-width: 900px), (pointer: coarse)").matches,
  );
  const [isMobileLayout, setIsMobileLayout] = useState(
    () => window.matchMedia(mobileLayoutQuery).matches,
  );
  const [debugVideo, setDebugVideo] = useState(false);
  const [message, setMessage] = useState("正在连接后端 bridge。");
  const [panels, setPanels] = useState<Panel[]>([]);
  const activePanel = panels.at(-1);
  const launcherOpen = activePanel === "apps";
  const [addingApps, setAddingApps] = useState(false);
  const [desktopPreference, setDesktopPreference] = useState<{
    deviceId: string;
    packages: string[] | null;
  }>({ deviceId: "", packages: null });
  const favoritesVersion = useRef(0);
  const favoritesSaving = useRef("");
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
    document.documentElement.dataset.wallpaper = desktopPreferences.wallpaper;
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
  }, [resolvedTheme, desktopPreferences.wallpaper, desktopPreferences.reduceMotion]);

  const { toast, showToast, dismissToast } = useToast();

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
  const hyperConnectDevice = devicesHook.selectedDevice?.hyperConnect;
  const isHyperConnectSelected = Boolean(hyperConnectDevice);
  const adbTransportId = isHyperConnectSelected
    ? ""
    : devicesHook.selectedTransportId;
  const selectedNodeRelayed = isMeshNodeRelayed(selectedNodeId);
  const connectionError = devicesHook.connectionError;
  const [connectionNoticeDismissed, setConnectionNoticeDismissed] = useState(false);
  useEffect(() => setConnectionNoticeDismissed(false), [connectionError?.kind]);
  const filesVisible = fileWindow.open && !fileWindow.minimized;
  const mirrorVisible = mirrorWindow.open && !mirrorWindow.minimized;
  const filesLayer = filesVisible ? fileWindow.zIndex : 0;
  const mirrorLayer = mirrorFullscreen.fullscreen
    ? Infinity
    : mirrorVisible ? mirrorWindow.zIndex : 0;
  const frontWindow = filesLayer > mirrorLayer ? "files" : mirrorVisible ? "mirror" : undefined;
  const deviceKey = adbTransportId ? `${selectedNodeId}:${adbTransportId}` : "";
  const selectedRawSerial = devicesHook.selectedDevice?.serial ?? "";
  const desktopDeviceId = scopedDeviceKey(selectedNodeId, selectedRawSerial);
  const [sessions] = useState(() => new Map<string, DeviceSession>());
  const session = useMemo<DeviceSession>(
    () => sessions.get(desktopDeviceId) ?? { drawer: {}, files: {}, camera: {} },
    [sessions, desktopDeviceId],
  );
  useEffect(() => {
    if (desktopDeviceId) sessions.set(desktopDeviceId, session);
  }, [sessions, desktopDeviceId, session]);
  const overwrite = useConfirmation(deviceKey);
  const files = useFiles(deviceKey, devicesHook.withDevice, showMessage, overwrite.ask, session.files.path);
  const desktopPackages =
    desktopPreference.deviceId === desktopDeviceId
      ? desktopPreference.packages
      : null;

  const adbApps = useApps(adbTransportId, devicesHook.withDevice, showMessage, selectedNodeId);
  const hyperConnectWindows = useHyperConnectWindows(selectedNodeId, hyperConnectDevice, nextZIndex, showMessage);
  const hyperConnectApps = useHyperConnectApps(
    selectedNodeId, hyperConnectDevice, desktopPackages, hyperConnectWindows.activeId, launcherOpen,
  );
  const apps = hyperConnectDevice ? hyperConnectApps : adbApps;
  const [requestedScreen, setRequestedScreen] = useState<{
    nodeId: string; deviceId: string; request: ScreenRequest;
  }>();
  const handleUseHyperConnect: HyperConnectPanelProps["onUse"] = (nodeId, device, request) => {
    if (device.state !== "device") return showMessage("请等待澎湃互联连接完成");
    setRequestedScreen(request && { nodeId, deviceId: device.id, request });
    devicesHook.selectHyperConnect(nodeId, device);
    setPanels([]);
    showMessage(`已选择 ${device.name} · Hyper Connect`);
  };
  useEffect(() => {
    if (!isHyperConnectSelected) return;
    setMirrorWindow(prev => prev.open ? { ...prev, open: false } : prev);
    setFileWindow(prev => prev.open ? { ...prev, open: false } : prev);
  }, [isHyperConnectSelected]);
  useEffect(() => {
    if (!requestedScreen) return;
    setRequestedScreen(undefined);
    if (selectedNodeId === requestedScreen.nodeId && hyperConnectDevice?.id === requestedScreen.deviceId) {
      void hyperConnectWindows.open(requestedScreen.request);
    }
  }, [requestedScreen, selectedNodeId, hyperConnectDevice?.id, hyperConnectWindows.open]);
  const controls = useDeviceControls(
    deviceKey,
    devicesHook.withDevice,
    showMessage,
  );
  const appWindows = useAppWindows(
    adbTransportId,
    isHyperConnectSelected ? "" : (devicesHook.selectedDevice?.serial ?? ""),
    isMobileLayout,
    nextZIndex,
    showMessage,
    apps.apps,
    Math.max(filesLayer, mirrorLayer),
    activePanel || mirrorFullscreen.fullscreen ? Infinity :
      Math.max(fileWindow.maximized ? filesLayer : 0, mirrorWindow.maximized ? mirrorLayer : 0),
    selectedNodeId,
  );
  const taskWindows = hyperConnectDevice ? hyperConnectWindows : appWindows;
  const mirror = useMirror(
    adbTransportId,
    isCompactViewport,
    showMessage,
    activePanel || appWindows.activeId ? "" : frontWindow ?? "",
    selectedNodeId,
    selectedNodeRelayed,
    !mirrorVisible || (fileWindow.maximized && filesLayer > mirrorLayer) ||
      appWindows.windows.some(item => item.restoreViewport && !item.minimized && item.zIndex > mirrorLayer),
  );
  useEffect(() => {
    const compactQuery = window.matchMedia(
      "(max-width: 900px), (pointer: coarse)",
    );
    const mobileQuery = window.matchMedia(mobileLayoutQuery);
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
      if (favoritesSaving.current === desktopDeviceId) return;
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
        JSON.stringify({ ...desktopPreferences, launcherVersion: 3 }),
      );
    } catch {}
  }, [desktopPreferences]);

  useEffect(() => {
    if (frontWindow !== "mirror" || activePanel || appWindows.activeId) {
      mirror.setMirrorQualityMenuOpen(false);
    }
  }, [frontWindow, activePanel, appWindows.activeId]);

  useEffect(() => {
    if (!filesVisible || !adbTransportId) {
      return;
    }

    void files.refreshFiles(undefined, true);
  }, [filesVisible, selectedNodeId, adbTransportId]);

  const openTool = useCallback(
    (id: WorkspaceTool, toggle = false) => {
      setAddingApps(false);
      if (isHyperConnectSelected && id === "mirror") {
        setPanels([]);
        void hyperConnectWindows.open({ kind: "desktop" });
        return;
      }
      if (isHyperConnectSelected && (id === "files" || id === "camera" || id === "phone" || id === "controls")) {
        return showMessage("此功能需要 ADB 连接，请在设备连接中选择 ADB 设备");
      }
      if (id !== "files" && id !== "mirror") {
        setPanels(current => {
          if (toggle && current.at(-1) === id) return [];
          const index = current.indexOf(id);
          return index < 0 ? [...current, id] : current.slice(0, index + 1);
        });
        return;
      }
      setPanels([]);
      const setWindow = id === "files" ? setFileWindow : setMirrorWindow;
      const zIndex = nextZIndex();
      setWindow(current => ({ ...current, open: true, minimized: false, zIndex }));
    },
    [nextZIndex, isHyperConnectSelected, hyperConnectWindows.open, showMessage],
  );

  const focusWindow = useCallback((id: PanelView) => openTool(id), [openTool]);
  const openSystemCamera = useCallback(() => openTool("camera", true), [openTool]);

  const handleSelectDevice = useCallback(
    (device: DeviceRecord) => {
      const nextId = device.transportId.toString();
      const nextNodeId = normalizeNodeId(device.nodeId);
      if (
        nextId !== devicesHook.selectedTransportId ||
        nextNodeId !== devicesHook.selectedNodeId
      ) {
        void mirror.stopMirrorSession();
      }
      devicesHook.setSelectedTransportId(nextId, nextNodeId);
      setAddingApps(false);
      setPanels([]);
      if (!device.hyperConnect) {
        const zIndex = nextZIndex();
        setMirrorWindow(current => ({ ...current, open: true, minimized: false, zIndex }));
      }
      const hostPrefix =
        nodesHook.nodes.length > 1 && device.nodeName
          ? `${device.nodeName} · `
          : "";
      showMessage(`已选择设备 ${hostPrefix}${device.hyperConnect ? (device.model || device.hyperConnect.ip) + " · Hyper Connect" : device.serial}`);
    },
    [
      devicesHook.setSelectedTransportId,
      devicesHook.selectedTransportId,
      devicesHook.selectedNodeId,
      nodesHook.nodes.length,
      nextZIndex,
      mirror.stopMirrorSession,
      showMessage,
    ],
  );

  const handleConnect = useCallback(
    async (address: string, nodeId?: string) => {
      const matched = await devicesHook.connectNewDevice(address, nodeId);
      if (matched) {
        setAddingApps(false);
        setPanels([]);
        const zIndex = nextZIndex();
        setMirrorWindow(current => ({ ...current, open: true, minimized: false, zIndex }));
      }
      return matched;
    },
    [devicesHook.connectNewDevice, nextZIndex],
  );

  const reconnectSaved = async (item: SavedConnection) => {
    if (!item.accountId) return Boolean(await handleConnect(item.address, item.nodeId));
    try {
      const phone = await createHyperConnectClient(item.nodeId).connectDevice({
        accountId: item.accountId, ip: item.address,
      });
      handleUseHyperConnect(item.nodeId, phone);
      return phone.state === "device";
    } catch (error) {
      showMessage(formatError(error));
      return false;
    }
  };

  const handleRequestMirrorStart = useCallback(() => {
    focusWindow("mirror");
    mirror.requestMirrorStart();
  }, [focusWindow, mirror.requestMirrorStart]);

  const handleLaunchApp = useCallback(
    (app: LauncherApp) => {
      if ("tool" in app) return openTool(app.tool);
      setPanels([]);
      if (isHyperConnectSelected) void hyperConnectWindows.open({ kind: "app", app });
      else appWindows.openApp(app);
    },
    [appWindows.openApp, hyperConnectWindows.open, isHyperConnectSelected, openTool],
  );

  const handleStopApp = useCallback(
    (app: InstalledApp) => {
      if (!adbTransportId) return;
      appWindows.closePackage(appKey(app));
      void adbApps.stopApp(app);
    },
    [adbTransportId, appWindows.closePackage, adbApps.stopApp],
  );

  const selectedDeviceName = hyperConnectDevice
    ? `${hyperConnectDevice.name || hyperConnectDevice.ip} · Hyper Connect`
    : devicesHook.selectedDevice?.model || devicesHook.selectedDevice?.serial;
  const defaultDesktopApps = useMemo(
    () => isHyperConnectSelected ? apps.apps : getDefaultDesktopApps(apps.apps),
    [apps.apps, isHyperConnectSelected],
  );
  const currentDesktopPackages = useMemo(
    () => new Set(desktopPackages ?? defaultDesktopApps.map(appKey)),
    [desktopPackages, defaultDesktopApps],
  );
  useEffect(() => {
    if (!adbTransportId) return;
    void adbApps.loadMetadata(
      launcherOpen || (!activePanel && homeSearchActive)
        ? apps.apps.map(appKey)
        : [...currentDesktopPackages],
    );
  }, [
    apps.apps,
    adbApps.loadMetadata,
    adbTransportId,
    launcherOpen,
    activePanel,
    homeSearchActive,
    currentDesktopPackages,
  ]);

  const mirrorContent = !devicesHook.selectedDevice ? (
    <DevicePrompt description="连接后可查看手机画面，使用鼠标和键盘操控手机。" onConnect={() => focusWindow("connect")} />
  ) : isHyperConnectSelected ? null : (
    <div className="mirror-window-layout">
      <aside className="screen-sidebar">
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
      </aside>
      <MirrorDisplay
        debugVideo={debugVideo && !mirrorWindow.minimized}
        mirrorNode={selectedNodeId}
        canvasRef={mirror.canvasRef}
        activeMirrorViewport={mirror.activeMirrorViewport}
        mirrorRunning={mirror.mirrorRunning}
        mirrorPending={mirror.mirrorPending}
        message={message}
        onStart={devicesHook.pendingAction ? undefined : handleRequestMirrorStart}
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
      if (!desktopDeviceId) {
        showMessage("请先连接 Android 设备");
        return;
      }
      favoritesVersion.current++;
      favoritesSaving.current = desktopDeviceId;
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
        setDesktopPreference(current => current.deviceId === desktopDeviceId
          ? { deviceId: desktopDeviceId, packages: next }
          : current);
        if (toastText) showMessage(toastText);
        return true;
      } catch (error) {
        showMessage(formatError(error));
      } finally {
        favoritesSaving.current = "";
        setFavoritesBusy(false);
      }
    },
    [desktopDeviceId, selectedNodeId, selectedRawSerial, showMessage],
  );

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

  const homeApps = useMemo(() => {
    const items: LauncherApp[] = [...desktopApps];
    for (const { key, position } of desktopPreferences.shortcuts) {
      const app = internalApps.find(item => item.key === key);
      if (app) items.splice(position, 0, app);
    }
    return items;
  }, [desktopApps, desktopPreferences.shortcuts]);

  const handleToggleDesktop = useCallback(
    async (packageName: string) => {
      if (favoritesSaving.current) return;
      const visible = homeApps.map(launcherKey);
      const without = visible.filter(key => key !== packageName);
      if (internalApps.some(app => app.key === packageName)) {
        const ordered = visible.includes(packageName) ? without : [...visible, packageName];
        setDesktopPreferences(current => ({ ...current, shortcuts: shortcutPositions(ordered) }));
        return;
      }
      const defaults = defaultDesktopApps.map(appKey);
      const current = desktopPackages ?? defaults;
      const app = apps.apps.find((item) => appKey(item) === packageName);
      if (
        !current.includes(packageName) &&
        current.length >= MAX_DESKTOP_APPS
      ) {
        showMessage(`桌面最多固定 ${MAX_DESKTOP_APPS} 个 Android 应用`);
        return;
      }
      const next = current.includes(packageName)
        ? current.filter((item) => item !== packageName)
        : [...current, packageName];
      const saved = await persistDesktopPackages(
        next,
        `${app ? appLabel(app) : packageName}${next.includes(packageName) ? " 已添加到桌面" : " 已从桌面移除"}`,
      );
      if (saved && visible.includes(packageName)) {
        setDesktopPreferences(current => ({ ...current, shortcuts: shortcutPositions(without) }));
      }
    },
    [apps.apps, homeApps, defaultDesktopApps, desktopPackages, persistDesktopPackages, showMessage],
  );

  const handleReorderDesktop = useCallback(
    async (orderedVisibleKeys: string[]) => {
      if (favoritesSaving.current) return;
      const current = desktopPackages ?? defaultDesktopApps.map(appKey);
      const shortcuts = shortcutPositions(orderedVisibleKeys);
      const androidKeys = orderedVisibleKeys.filter(key => !shortcuts.some(pin => pin.key === key));
      const visibleSet = new Set(androidKeys);
      let visibleIndex = 0;
      const merged = current.map((key) =>
        visibleSet.has(key) ? (androidKeys[visibleIndex++] ?? key) : key,
      );
      while (visibleIndex < androidKeys.length) {
        const key = androidKeys[visibleIndex++]!;
        if (!merged.includes(key)) merged.push(key);
      }
      if (merged.some((key, i) => current[i] !== key)) {
        const saved = await persistDesktopPackages(merged.slice(0, MAX_DESKTOP_APPS));
        if (!saved) return;
      }
      setDesktopPreferences(current => ({ ...current, shortcuts }));
    },
    [defaultDesktopApps, desktopPackages, persistDesktopPackages],
  );

  const pinnedApps = useMemo(() => new Set([
    ...currentDesktopPackages, ...desktopPreferences.shortcuts.map(pin => pin.key),
  ]), [currentDesktopPackages, desktopPreferences.shortcuts]);
  const searchableApps = useMemo(() => [...internalApps, ...apps.apps], [apps.apps]);

  const openTools = useMemo(() => internalApps.filter(({ tool }) =>
    (tool === "mirror" && mirrorWindow.open) ||
    (tool === "files" && fileWindow.open) ||
    (tool === "camera" && appWindows.camera?.enabled),
  ), [mirrorWindow.open, fileWindow.open, appWindows.camera?.enabled]);
  const runningPackages = useMemo(() => new Set([
    ...appWindows.runningPackages, ...openTools.map(app => app.key),
    ...hyperConnectWindows.windows.map(win => launcherKey(win.app)),
  ]), [appWindows.runningPackages, openTools, hyperConnectWindows.windows]);

  const contentByView: Record<PanelView, ReactNode> = {
    apps: (
      <AppsView
        key={desktopDeviceId}
        hyperConnect={hyperConnectDevice ? {
          recentCount: hyperConnectApps.recentCount,
          canLaunch: hyperConnectDevice.capabilities?.appWindows !== false,
        } : undefined}
        memory={session.drawer}
        startEditing={addingApps}
        onDismiss={() => setPanels([])}
        savingFavorites={favoritesBusy}
        autoFocus={!isCompactViewport}
        apps={apps.apps}
        pending={apps.appsPending}
        error={apps.appsError}
        hasDevice={Boolean(devicesHook.selectedDevice)}
        runningPackages={runningPackages}
        onRefresh={() => void apps.refreshApps()}
        onLaunch={handleLaunchApp}
        onConnect={() => focusWindow("connect")}
        desktopPackages={pinnedApps}
        onToggleDesktop={(packageName) => void handleToggleDesktop(packageName)}
      />
    ),
    mirror: mirrorContent,
    files: (
      <FilesView
        key={deviceKey}
        memory={session.files}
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
        onReconnect={reconnectSaved}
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
        onUseHyperConnect={handleUseHyperConnect}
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
        resolvedTheme={resolvedTheme}
        onChange={setDesktopPreferences}
        onConnect={() => openTool("connect")}
        deviceName={selectedDeviceName}
        onReset={() => setDesktopPreferences(current => ({ ...DEFAULT_DESKTOP_PREFERENCES, shortcuts: current.shortcuts }))}
      />
    ),
  };

  const panelDialog = activePanel && (
    <WorkspacePanel
      active={activePanel}
      mobile={isMobileLayout}
      deviceName={selectedDeviceName}
      onBack={panels.length > 1 ? () => setPanels(current => current.slice(0, -1)) : undefined}
      onClose={() => setPanels([])}
    >
      {activePanel === "camera" ? (
        <FileCameraPanel
          key={deviceKey}
          memory={session.camera}
          onConnect={() => focusWindow("connect")}
          nodeId={selectedNodeId}
          running={Boolean(adbTransportId)}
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
      ) : activePanel === "phone" ? (
        <PhoneLinkPanel
          key={deviceKey}
          nodeId={selectedNodeId}
          transportId={adbTransportId}
          serial={devicesHook.selectedDevice?.serial ?? ""}
          onConnect={() => focusWindow("connect")}
          onNotify={showMessage}
        />
      ) : activePanel === "apps" ? (
        contentByView.apps
      ) : activePanel ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {contentByView[activePanel]}
        </div>
      ) : null}
    </WorkspacePanel>
  );

  const appWindowNodes = appWindows.windows.map((appWindow) => (
    <DesktopWindow
      key={appWindow.id}
      state={appWindow}
      contentAspect={appWindow.contentAspect}
      title={appLabel(appWindow.app)}
      icon={appWindow.app.icon}
      active={appWindows.activeId === appWindow.id}
      className={`android-app-stream-window ${appWindow.wideCapable ? "freeform" : "fixed-aspect"} ${appWindow.landscape ? "landscape" : "portrait"}`}
      canMaximize={!isMobileLayout}
      maximizeLabel="等比最大化"
      filled={Boolean(appWindow.restoreViewport) && !isMobileLayout}
      onFill={!isMobileLayout && appWindow.wideCapable
        ? () => appWindows.setWindowMode(appWindow, appWindow.restoreViewport ? "normal" : "fill")
        : undefined}
      onRotate={
        !isMobileLayout && appWindow.wideCapable && !appWindow.restoreViewport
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
      onMove={(x, y) => appWindows.patchWindow(appWindow.id,
        appWindow.maximized ? { fitPosition: { x, y } } : { x, y })}
      onResize={
        isMobileLayout || appWindow.maximized
          ? undefined
          : (width, height) =>
              appWindows.resizeDisplay(appWindow.id, width, height)
      }
      onMinimize={() => appWindows.minimizeWindow(appWindow.id)}
      onMaximize={() => appWindows.setWindowMode(appWindow, appWindow.maximized ? "normal" : "fit")}
      onStopApp={() => handleStopApp(appWindow.app)}
      onClose={() => appWindows.closeWindow(appWindow.id)}
    >
      <div
        className={`app-stream-layout ${appWindow.inspectorOpen ? "with-inspector" : ""}`}
      >
        <MirrorDisplay
          debugVideo={(appWindow.debugVideo ?? debugVideo) && !appWindow.minimized}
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
          <Suspense fallback={<Loading label="正在打开界面检查器" />}>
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
              {appWindow.microphone === "pending" ? <Spinner /> : (
                <Icon name={appWindow.microphone === "active" ? "mic" : "mic_off"} />
              )}
            </Button>
          )}
          <Dialog
            open={appWindow.textDialogOpen}
            onOpenChange={(open) => appWindows.patchWindow(appWindow.id, { textDialogOpen: open })}
          >
            <DialogTrigger asChild>
              <Button variant="unstyled" size="unstyled" aria-label="输入文字" title="输入文字">
                <Icon aria-hidden="true" className="ui-icon" name="edit_note" />
              </Button>
            </DialogTrigger>
            <DialogContent
              showCloseButton={false}
              aria-describedby={undefined}
              className="top-[calc(var(--app-viewport-height,100dvh)/2)] max-h-[var(--app-viewport-height,100dvh)] overflow-y-auto bg-card sm:max-w-sm"
            >
              <DialogTitle className="truncate leading-normal">
                向{appLabel(appWindow.app)}输入文字
              </DialogTitle>
              <Input
                autoFocus
                aria-label="输入文字"
                placeholder="输入后回车发送"
                maxLength={4096}
                readOnly={appWindow.inputPending}
                value={appWindow.textInput}
                onChange={(event) => appWindows.patchWindow(appWindow.id, { textInput: event.currentTarget.value })}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  if (appWindow.inputPending) return;
                  if (!appWindow.textInput) return void appWindows.pressEnter(appWindow.id);
                  void appWindows.inputText(appWindow.id, appWindow.textInput);
                }}
              />
              <div className="flex justify-end gap-2">
                <DialogClose asChild>
                  <Button variant="ghost">取消</Button>
                </DialogClose>
                <Button
                  loading={appWindow.inputPending}
                  disabled={!appWindow.textInput}
                  onClick={() => void appWindows.inputText(appWindow.id, appWindow.textInput)}
                >
                  发送
                </Button>
              </div>
            </DialogContent>
          </Dialog>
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
            type="button"
            className={appWindow.debugVideo ?? debugVideo ? "active" : ""}
            onClick={() => appWindows.patchWindow(appWindow.id, {
              debugVideo: !(appWindow.debugVideo ?? debugVideo),
            })}
            aria-label="视频调试信息"
            aria-pressed={appWindow.debugVideo ?? debugVideo}
            title="显示编码、分辨率、延迟、速率和帧率"
          >
            <Icon aria-hidden="true" className="ui-icon" name="speed" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="unstyled"
                size="unstyled"
                className="keyboard-mode"
                aria-label={appWindow.nativeKeyboard ? "键盘模式，当前为手机软键盘" : "键盘模式，当前为电脑键盘"}
                title="切换键盘模式"
              >
                <Icon name="keyboard" />
                {appWindow.nativeKeyboard ? "手机" : "电脑"}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" side="top" aria-label="键盘模式">
              <DropdownMenuRadioGroup
                value={appWindow.keyboardMode}
                onValueChange={(mode) => {
                  if (mode === "auto" || mode === "phone" || mode === "computer")
                    appWindows.patchWindow(appWindow.id, { keyboardMode: mode });
                }}
              >
                <DropdownMenuRadioItem value="auto">自动跟随设备</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="phone">手机软键盘</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="computer">电脑键盘</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </nav>
      </div>
    </DesktopWindow>
  ));

  const handleShowDesktop = useCallback(() => {
    taskWindows.minimizeAll();
    setFileWindow((current) => ({ ...current, minimized: true }));
    setMirrorWindow((current) => ({ ...current, minimized: true }));
    setPanels([]);
  }, [taskWindows.minimizeAll]);

  const handleQuickControl = useCallback(
    (label: string, command: readonly string[]) => {
      void controls.runControl(label, command);
    },
    [controls.runControl],
  );

  const handleQuickScreenshot = useCallback(() => {
    void controls.captureScreenshot();
  }, [controls.captureScreenshot]);

  const activeTool = activePanel ?? (taskWindows.activeId ? undefined : frontWindow);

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
          switcher={{
            nodes: nodesHook.nodes,
            devices: devicesHook.devices,
            current: devicesHook.selectedDevice,
            onSelect: handleSelectDevice,
            onReconnect: reconnectSaved,
          }}
          debugVideo={debugVideo}
          onDebugVideo={(enabled) => {
            setDebugVideo(enabled);
            // The device menu covers every window, including ones switched on their own.
            for (const { id } of appWindows.windows) appWindows.patchWindow(id, { debugVideo: undefined });
            if (hyperConnectDevice) hyperConnectWindows.resetDebugVideo();
          }}
          wireless={isHyperConnectSelected || isNetworkDevice(selectedRawSerial)}
          deviceName={selectedDeviceName ?? undefined}
          snapshot={controls.snapshot}
          connectionError={isHyperConnectSelected && connectionError?.kind === "network" ? undefined : connectionError?.kind}
          camera={appWindows.camera}
          controlPending={controls.controlsPending}
          onShowDesktop={handleShowDesktop}
          onOpenCamera={openSystemCamera}
          onOpen={focusWindow}
          onQuickControl={handleQuickControl}
          onQuickScreenshot={handleQuickScreenshot}
        />
        {connectionError && !connectionNoticeDismissed ? (
          <div
            className="connection-banner"
            data-relogin={connectionError.kind === "login" ? "" : undefined}
            role="status"
          >
            <span>
              {connectionError.kind === "network"
                ? isHyperConnectSelected ? "ADB 服务不可用，正在自动重试" : "连接服务不可用，正在自动重试"
                : connectionError.message}
            </span>
            {connectionError.kind === "login" ? (
              <a href={reloginHref} target="_top">重新登录</a>
            ) : connectionError.kind === "network" ? (
              <button type="button" onClick={() => focusWindow("connect")}>查看连接</button>
            ) : null}
            <button
              type="button"
              aria-label="关闭连接提示"
              className="notice-close"
              onClick={() => setConnectionNoticeDismissed(true)}
            >
              <Icon name="close" />
            </button>
          </div>
        ) : null}

        <WorkspaceHome
          key={desktopDeviceId}
          apps={homeApps}
          allApps={searchableApps}
          pending={apps.appsPending}
          runningPackages={runningPackages}
          iconSize={desktopPreferences.iconSize}
          savingFavorites={favoritesBusy}
          onSearchActiveChange={setHomeSearchActive}
          onOpen={focusWindow}
          onLaunch={handleLaunchApp}
          onAddApp={() => {
            openTool("apps");
            setAddingApps(true);
          }}
          onRemoveApp={(key) => void handleToggleDesktop(key)}
          onReorderApps={handleReorderDesktop}
        />

        <PhoneDock
          openTools={openTools}
          openApps={taskWindows.windows}
          activeAppId={taskWindows.activeId}
          onOpen={openTool}
          onFocusApp={(id) => {
            setPanels([]);
            const target = taskWindows.windows.find((w) => w.id === id);
            if (target && taskWindows.activeId === id && !target.minimized) {
              taskWindows.minimizeWindow(id);
            } else {
              taskWindows.focusWindow(id);
            }
          }}
        />

        <DesktopWindow
          state={mirrorWindow}
          title="手机镜像"
          icon="phone_android"
          active={activeTool === "mirror"}
          className={`mirror-manager-window ${mirrorFullscreen.fullscreen ? "mirror-fullscreen" : ""}`}
          canMaximize={!isMobileLayout}
          onFocus={() => {
            setMirrorWindow((current) => ({
              ...current,
              zIndex: nextZIndex(),
            }));
          }}
          onMove={(x, y) =>
            setMirrorWindow((current) => ({ ...current, x, y }))
          }
          onResize={isMobileLayout || mirrorWindow.maximized || mirrorFullscreen.fullscreen
            ? undefined
            : (width, height) => setMirrorWindow(current => ({ ...current, width, height }))}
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
          active={activeTool === "files"}
          className="file-manager-window"
          canMaximize={!isMobileLayout}
          onFocus={() => {
            setFileWindow((current) => ({ ...current, zIndex: nextZIndex() }));
          }}
          onMove={(x, y) => setFileWindow((current) => ({ ...current, x, y }))}
          onResize={isMobileLayout || fileWindow.maximized
            ? undefined
            : (width, height) => setFileWindow(current => ({ ...current, width, height }))}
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
        {hyperConnectDevice ? hyperConnectWindows.windows.map(win => (
          <HyperConnectScreenWindow
            key={win.id}
            nodeId={selectedNodeId}
            screen={win.screen}
            name={win.app.name}
            mobile={isMobileLayout}
            minimized={win.minimized}
            zIndex={win.zIndex}
            active={hyperConnectWindows.activeId === win.id}
            debugVideo={win.debugVideo ?? debugVideo}
            onDebugVideo={enabled => hyperConnectWindows.setDebugVideo(win.id, enabled)}
            onFocus={() => hyperConnectWindows.focusWindow(win.id)}
            onMinimize={() => hyperConnectWindows.minimizeWindow(win.id)}
            onClose={() => hyperConnectWindows.close(win.id)}
          />
        )) : appWindowNodes}
      </section>

      {files.fileUploadDialogOpen ? (
        <UploadDialog
          progress={files.transferProgress}
          filesPath={files.filesPath}
          pending={files.filesPending}
          uploadInputRef={files.uploadInputRef}
          onUpload={files.uploadFiles}
          onClose={() => {
            if (!files.filesPending) files.setFileUploadDialogOpen(false);
          }}
        />
      ) : null}

      {overwrite.dialog}
      {hyperConnectDevice && (hyperConnectWindows.retry || hyperConnectWindows.openingName) && (
        <div className="update-notice" role="status">
          <div className="min-w-0 py-1">
            <div className="truncate font-medium">
              {hyperConnectWindows.retry?.message ?? `正在打开 ${hyperConnectWindows.openingName}`}
            </div>
            <div className="text-xs opacity-80">若已锁屏，请在手机上解锁</div>
          </div>
          {hyperConnectWindows.retry && <>
            <button type="button" onClick={() => {
              if (hyperConnectWindows.retry) void hyperConnectWindows.open(hyperConnectWindows.retry.request);
            }}>已解锁，重试</button>
            <button type="button" aria-label="关闭投屏提示" onClick={hyperConnectWindows.dismissRetry}>
              <Icon name="close" />
            </button>
          </>}
        </div>
      )}
      <Toast toast={toast} onDismiss={dismissToast} />
    </main>
  );
}
