import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PACKAGE_PATTERN } from "../../shared/apps";
import type { HyperConnectDevice } from "../../shared/hyperconnect";
import { createHyperConnectClient } from "../lib/hyperconnect";
import type { InstalledApp } from "../types";
import { formatError } from "../utils";

export function phoneApp(packageName: string, name?: string, iconBase64?: string): InstalledApp {
  return {
    packageName, userId: 0, name: name || packageName, icon: "apps", hue: 0,
    system: false, metadataReady: true,
    iconUrl: iconBase64 ? `data:image/png;base64,${iconBase64}` : undefined,
  };
}

export function useHyperConnectApps(
  nodeId: string,
  device: HyperConnectDevice | undefined,
  pins: string[] | null,
  activeStream: string,
  drawerOpen: boolean,
) {
  const key = device && JSON.stringify([nodeId, device.accountId, device.id]);
  const id = device?.capabilities?.recentApps === false || device?.capabilities?.appWindows === false
    ? undefined : device?.id;
  const [recent, setRecent] = useState<{ key?: string; apps: InstalledApp[] }>({ apps: [] });
  const [appsPending, setPending] = useState("");
  const [appsError, setError] = useState("");
  const request = useRef<AbortController | null>(null);

  const refreshApps = useCallback(async (silent = false) => {
    if (!id || document.hidden || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    if (!silent) setPending("正在读取最近应用");
    try {
      const entries = await createHyperConnectClient(nodeId).recentApps(id, controller.signal);
      if (controller.signal.aborted) return;
      const byPackage = new Map<string, InstalledApp>();
      for (const { packageName, name, iconBase64 } of entries) {
        if (!PACKAGE_PATTERN.test(packageName) || byPackage.has(packageName)) continue;
        byPackage.set(packageName, phoneApp(packageName, name, iconBase64));
      }
      setRecent({ key, apps: [...byPackage.values()] });
      setError("");
    } catch (err) {
      if (!controller.signal.aborted) setError("最近应用读取失败，" + formatError(err));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending("");
      }
    }
  }, [id, key, nodeId]);

  useEffect(() => {
    setPending("");
    setError("");
    setRecent({ apps: [] });
    void refreshApps();
    const resume = () => void refreshApps(true);
    document.addEventListener("visibilitychange", resume);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      request.current?.abort();
      request.current = null;
    };
  }, [refreshApps]);

  useEffect(() => {
    if (!id) return;
    const sync = () => void refreshApps(true);
    sync();
    if (!activeStream && !drawerOpen) return;
    const timer = window.setInterval(sync, 4000);
    return () => window.clearInterval(timer);
  }, [activeStream, drawerOpen, id, refreshApps]);

  const apps = useMemo(() => {
    if (!key || device?.capabilities?.appWindows === false) return [];
    const items = recent.key === key ? [...recent.apps] : [];
    for (const pkg of pins ?? []) {
      if (PACKAGE_PATTERN.test(pkg) && !items.some(app => app.packageName === pkg)) {
        items.push(phoneApp(pkg));
      }
    }
    return items;
  }, [device?.capabilities?.appWindows, key, pins, recent]);
  const recentCount = recent.key === key ? recent.apps.length : 0;
  return { apps, appsPending, appsError, refreshApps, recentCount };
}
