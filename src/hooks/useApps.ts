import { useCallback, useEffect, useRef, useState } from "react";
import type { AdbConnection, InstalledApp } from "../types";
import { PACKAGE_PATTERN, appKey } from "../../shared/apps";
import { fetchAppMetadata } from "../lib/app-metadata";
import { formatError } from "../utils";

export function useApps(
  selectedTransportId: string,
  withDevice: <T>(action: (adb: AdbConnection) => Promise<T>) => Promise<T>,
  onMessage: (msg: string) => void,
) {
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [appsPending, setAppsPending] = useState("");
  const [appsError, setAppsError] = useState("");
  const requestRef = useRef<AbortController | null>(null);
  const actionRef = useRef(false);
  const metadataRequests = useRef(new Map<string, number>());
  const localeRef = useRef("zh-CN");
  const appsRef = useRef(apps);
  appsRef.current = apps;
  const deviceRef = useRef(selectedTransportId);
  deviceRef.current = selectedTransportId;

  const refreshApps = useCallback(
    async (silent = false) => {
      requestRef.current?.abort();
      if (!selectedTransportId) return;
      const controller = new AbortController();
      requestRef.current = controller;
      const current = () =>
        !controller.signal.aborted && deviceRef.current === selectedTransportId;
      setAppsPending("正在读取应用");
      setAppsError("");
      try {
        const response = await fetch(
          `/api/apps?transportId=${encodeURIComponent(selectedTransportId)}`,
          {
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(20_000),
            ]),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "应用列表读取失败");
        if (!current()) return;
        const nextApps: InstalledApp[] = data.apps;
        localeRef.current = data.locale;
        metadataRequests.current = new Map();
        setApps(nextApps);
        setAppsError((data.warnings ?? []).join("；"));
        if (current() && !silent)
          onMessage(`已读取 ${nextApps.length} 个可启动应用`);
      } catch (error) {
        if (!current()) return;
        const message = formatError(error);
        setAppsError(message);
        onMessage(message);
      } finally {
        if (current()) setAppsPending("");
      }
    },
    [onMessage, selectedTransportId],
  );

  const loadMetadata = useCallback(
    async (packages: string[]) => {
      const controller = requestRef.current;
      if (!selectedTransportId || !controller || controller.signal.aborted)
        return;
      const requests = metadataRequests.current;
      const requested = new Set(packages);
      const pending = appsRef.current.filter(
        (app) =>
          requested.has(appKey(app)) &&
          !app.metadataReady &&
          (requests.get(appKey(app)) ?? 0) <= Date.now(),
      );
      for (const app of pending) requests.set(appKey(app), Infinity);
      let index = 0;
      const current = () =>
        !controller.signal.aborted && deviceRef.current === selectedTransportId;
      await Promise.all(
        Array.from({ length: Math.min(3, pending.length) }, async () => {
          while (index < pending.length && current()) {
            const app = pending[index++];
            const params = new URLSearchParams({
              transportId: selectedTransportId,
              package: app.packageName,
              userId: String(app.userId),
              locale: localeRef.current,
            });
            try {
              const metadata = await fetchAppMetadata(
                `/api/app-metadata?${params}`,
                controller.signal,
              );
              if (!current()) return;
              if (!metadata) continue;
              params.set("v", String(metadata.version));
              setApps((previous) =>
                previous.map((item) =>
                  appKey(item) === appKey(app)
                    ? {
                        ...item,
                        name: metadata.name || item.name,
                        metadataReady: true,
                        iconUrl: metadata.hasIcon
                          ? `/api/app-icon?${params}`
                          : undefined,
                      }
                    : item,
                ),
              );
            } catch {
              if (!current()) return;
              requests.set(appKey(app), Date.now() + 30_000);
            }
          }
        }),
      );
    },
    [selectedTransportId],
  );

  const stopApp = useCallback(
    async (app: InstalledApp) => {
      if (actionRef.current || !PACKAGE_PATTERN.test(app.packageName)) return;
      actionRef.current = true;
      try {
        await withDevice(
          async (adb) =>
            await adb.subprocess.noneProtocol
              .spawn([
                "am",
                "force-stop",
                "--user",
                String(app.userId),
                app.packageName,
              ])
              .wait(),
        );
        if (deviceRef.current === selectedTransportId) onMessage("已结束应用");
      } catch (error) {
        onMessage(formatError(error));
      } finally {
        actionRef.current = false;
      }
    },
    [onMessage, selectedTransportId, withDevice],
  );

  useEffect(() => {
    setApps([]);
    setAppsError("");
    setAppsPending("");
    void refreshApps(true);
    return () => requestRef.current?.abort();
  }, [refreshApps]);

  return { apps, appsPending, appsError, refreshApps, loadMetadata, stopApp };
}
