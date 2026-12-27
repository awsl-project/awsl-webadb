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

export function displaySize(width: number, height: number) {
  const scale = Math.min(2560 / Math.max(width, height), Math.max(720 / Math.min(width, height), window.devicePixelRatio || 1));
  const pixels = (value: number) => Math.max(320, 2 * Math.round(value * scale / 2));
  return { width: pixels(width), height: pixels(height) };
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
    return () => {
      events.close();
      pending.current = new Set();
      for (const { id } of windowsRef.current) void client.closeScreen(deviceId, id).catch(() => {});
      windowsRef.current = [];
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
      const screen = await client.openScreen(deviceId, app
        ? { kind, packageName: app.packageName }
        : { kind });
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
