import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PACKAGE_PATTERN } from "../../shared/apps";
import type { HyperConnectDevice, HyperConnectScreen } from "../../shared/hyperconnect";
import { nodeApiPath } from "../../shared/nodes";
import { internalApps, type LauncherApp } from "../components/Launcher";
import { createHyperConnectClient } from "../lib/hyperconnect";
import type { InstalledApp } from "../types";
import { formatError } from "../utils";
import { phoneApp } from "./useHyperConnectApps";

export type ScreenRequest = { kind: "desktop" | "attach" } | { kind: "app"; app: InstalledApp };

interface ScreenWindow {
  id: string;
  request: ScreenRequest;
  screen: HyperConnectScreen;
  app: LauncherApp;
  minimized: boolean;
  debugVideo?: boolean;
  zIndex: number;
}

const MAX_APP_DENSITY = 320;

export function displaySize(width: number, height: number) {
  const scale = Math.min(2560 / Math.max(width, height), Math.max(720 / Math.min(width, height), window.devicePixelRatio || 1));
  const pixels = (value: number) => Math.max(320, 2 * Math.round(value * scale / 2));
  // Match Android dp to CSS pixels, allowing at least 420 dp on the short edge of small windows.
  const shortEdge = pixels(Math.min(width, height));
  const density = Math.round(Math.max(120, Math.min(MAX_APP_DENSITY, 160 * scale, 160 * shortEdge / 420)));
  return { width: pixels(width), height: pixels(height), density };
}

export function useHyperConnectWindows(
  nodeId: string,
  device: HyperConnectDevice | undefined,
  nextZIndex: () => number,
  onMessage: (message: string) => void,
) {
  const client = useMemo(() => createHyperConnectClient(nodeId), [nodeId]);
  const [windows, setWindows] = useState<ScreenWindow[]>([]);
  const [retry, setRetry] = useState<{ request: ScreenRequest; message: string }>();
  const [openingName, setOpeningName] = useState("");
  const windowsRef = useRef(windows);
  const pending = useRef(new Set<string>());
  const update = useCallback((items: ScreenWindow[]) => {
    windowsRef.current = items;
    setWindows(items);
  }, []);
  const deviceId = device?.id;
  const patch = useCallback((id: string, changes: Partial<ScreenWindow>) => {
    update(windowsRef.current.map(win => win.id === id ? { ...win, ...changes } : win));
  }, [update]);

  useEffect(() => {
    update([]);
    setRetry(undefined);
    setOpeningName("");
    if (!deviceId) return;
    const cleanupKey = JSON.stringify(["webadb.cast.cleanup", nodeId, device?.accountId, deviceId]);
    const release = (id: string) => void client.closeScreen(deviceId, id).catch(() => {});
    try {
      const ids = sessionStorage.getItem(cleanupKey);
      sessionStorage.removeItem(cleanupKey);
      if (ids) ids.split(",").forEach(release);
    } catch {}
    const events = new EventSource(nodeApiPath(nodeId, "/api/hyperconnect/events"));
    events.onmessage = event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === "screen_closed" && msg.device_id === deviceId) {
        const closed = windowsRef.current.find(win => win.id === msg.stream_id);
        if (!closed) return;
        update(windowsRef.current.filter(win => win.id !== msg.stream_id));
        if (closed.minimized || msg.reason === "closed by client") return;
        if (closed.request.kind !== "attach") {
          setRetry({ request: closed.request, message: `${closed.app.name} · 投屏已结束` });
        }
      } else if (msg.type === "screen_updated" && msg.screen?.deviceId === deviceId) {
        patch(msg.screen.streamId, { screen: msg.screen });
      }
    };
    const closeWindows = (event?: PageTransitionEvent) => {
      pending.current = new Set();
      const ids = windowsRef.current.map(win => win.id);
      if (event && !event.persisted && ids.length) {
        try { sessionStorage.setItem(cleanupKey, ids.join(",")); } catch {}
      }
      ids.forEach(release);
      update([]);
      setRetry(undefined);
      setOpeningName("");
    };
    window.addEventListener("pagehide", closeWindows);
    return () => {
      window.removeEventListener("pagehide", closeWindows);
      events.close();
      closeWindows();
    };
  }, [client, deviceId, device?.accountId, nodeId, patch, update]);

  const focusWindow = useCallback((id: string) => {
    patch(id, { minimized: false, zIndex: nextZIndex() });
  }, [nextZIndex, patch]);

  const open = useCallback(async (request: ScreenRequest) => {
    if (!deviceId) return;
    const { kind } = request;
    const supported = kind === "app" ? device?.capabilities?.appWindows : device?.capabilities?.mirror;
    if (supported === false) {
      return onMessage("当前设备不支持此投屏方式");
    }
    const app = request.kind === "app" ? request.app : undefined;
    if (app && (app.userId !== 0 || !PACKAGE_PATTERN.test(app.packageName))) {
      return onMessage("澎湃互联仅支持按主用户应用包名启动");
    }
    const key = app?.packageName ?? kind;
    setRetry(undefined);
    const existing = windowsRef.current.find(win =>
      kind === "desktop" ? win.screen.kind === "desktop" : app && win.screen.packageName === key,
    );
    if (existing) return focusWindow(existing.id);
    const opening = pending.current;
    if (opening.has(key)) return;
    opening.add(key);
    try {
      setOpeningName(app?.name ?? "手机投屏");
      let screen: HyperConnectScreen;
      // A lost pagehide can leave the RTC peer, viewer grace and phone close pending in sequence.
      const deadline = performance.now() + (kind === "desktop" ? 40_000 : 6000);
      for (let delay = 250; ; delay = Math.min(delay * 2, 1500)) {
        if (opening !== pending.current) return;
        try {
          screen = await client.openScreen(deviceId, app ? { kind, packageName: app.packageName, density: MAX_APP_DENSITY } : { kind });
          break;
        } catch (error) {
          if (!formatError(error).includes("app or desktop mirror is already open")) throw error;
          if (performance.now() >= deadline) {
            if (opening === pending.current) setRetry({ request, message: "投屏仍被占用，请先关闭其他窗口中的同一投屏" });
            return;
          }
          await new Promise(resolve => window.setTimeout(resolve, delay));
        }
      }
      if (opening !== pending.current) {
        void client.closeScreen(deviceId, screen.streamId).catch(() => {});
        return;
      }
      const item = app ?? (screen.kind === "desktop"
        ? internalApps.find(item => item.tool === "mirror")!
        : phoneApp(screen.packageName || "", screen.appName || "应用投送"));
      update([...windowsRef.current, {
        id: screen.streamId, screen, request, app: item, minimized: false, zIndex: nextZIndex(),
      }]);
    } catch (err) {
      if (opening !== pending.current) return;
      const message = formatError(err);
      if (/timed out waiting for phone to create (app )?screen/.test(message)) {
        setRetry({ request, message: app ? `${app.name} · 打开超时` : "等待手机镜像超时" });
        return;
      }
      onMessage(message);
    } finally {
      opening.delete(key);
      if (opening === pending.current && !opening.size) setOpeningName("");
    }
  }, [client, deviceId, device?.capabilities?.appWindows, device?.capabilities?.mirror, focusWindow, nextZIndex, onMessage, update]);

  const close = (id: string) => {
    if (!deviceId) return;
    update(windowsRef.current.filter(win => win.id !== id));
    void client.closeScreen(deviceId, id).catch(err => onMessage(formatError(err)));
  };
  const minimizeAll = useCallback(() => {
    update(windowsRef.current.map(win => ({ ...win, minimized: true })));
  }, [update]);
  const active = windows.filter(win => !win.minimized).sort((a, b) => b.zIndex - a.zIndex)[0];
  return {
    windows, open, close, focusWindow, minimizeAll, activeId: active?.id ?? "",
    openingName, retry, dismissRetry: () => setRetry(undefined),
    setDebugVideo: (id: string, debugVideo: boolean) => patch(id, { debugVideo }),
    resetDebugVideo: () => update(windowsRef.current.map(win => ({ ...win, debugVideo: undefined }))),
    minimizeWindow: (id: string) => patch(id, { minimized: true }),
  };
}
