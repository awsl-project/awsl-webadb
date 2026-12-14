import { useCallback, useEffect, useRef, useState } from "react";
import type { AdbConnection, InstalledApp } from "../types";
import { PACKAGE_PATTERN, appKey } from "../../shared/apps";
import { LOCAL_NODE_ID, nodeApiPath } from "../../shared/nodes";
import { isMeshNodeId, nodeFetch } from "../lib/node-transport";
import { fetchAppMetadata } from "../lib/app-metadata";
import { formatError } from "../utils";

export function useApps(
  selectedTransportId: string,
  withDevice: <T>(action: (adb: AdbConnection) => Promise<T>) => Promise<T>,
  onMessage: (msg: string) => void,
  nodeId = LOCAL_NODE_ID,
) {
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [appsPending, setAppsPending] = useState("");
  const [appsError, setAppsError] = useState("");
  const requestRef = useRef<AbortController | null>(null);
  const actionRef = useRef(false);
  const metadataRequests = useRef(new Map<string, number>());
  const metadataWanted = useRef(new Set<string>());
  const localeRef = useRef("zh-CN");
  const appsRef = useRef(apps);
  appsRef.current = apps;
  const deviceRef = useRef(`${nodeId}:${selectedTransportId}`);
  deviceRef.current = `${nodeId}:${selectedTransportId}`;

  const refreshApps = useCallback(
    async (silent = false) => {
      requestRef.current?.abort();
      if (!selectedTransportId) return;
      const controller = new AbortController();
      requestRef.current = controller;
      const expectedKey = `${nodeId}:${selectedTransportId}`;
      const current = () =>
        !controller.signal.aborted && deviceRef.current === expectedKey;
      setAppsPending("正在读取应用");
      setAppsError("");
      try {
        const response = await nodeFetch(
          nodeId,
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
        const rawApps = data.apps as InstalledApp[];
        const nextApps = rawApps.map(item => ({
          ...item,
          iconUrl: item.iconUrl ? nodeApiPath(nodeId, item.iconUrl) : undefined,
        }));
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
    [nodeId, onMessage, selectedTransportId],
  );

  const loadMetadata = useCallback(
    async (packages: string[]) => {
      const controller = requestRef.current;
      if (!selectedTransportId || !controller || controller.signal.aborted)
        return;
      const requests = metadataRequests.current;
      const requested = new Set(packages);
      metadataWanted.current = requested;
      const pending = appsRef.current.filter(
        (app) =>
          requested.has(appKey(app)) &&
          !app.metadataReady &&
          (requests.get(appKey(app)) ?? 0) <= Date.now(),
      );
      for (const app of pending) requests.set(appKey(app), Infinity);
      const changes = new Map<string, Partial<InstalledApp>>();
      let frame = 0;
      const flush = () => {
        frame = 0;
        if (!current()) return;
        const batch = new Map(changes);
        changes.clear();
        setApps(previous => previous.map(item => {
          const patch = batch.get(appKey(item));
          return patch ? { ...item, ...patch } : item;
        }));
      };
      let index = 0;
      const expectedKey = `${nodeId}:${selectedTransportId}`;
      const current = () =>
        !controller.signal.aborted && deviceRef.current === expectedKey;
      await Promise.all(
        Array.from({ length: Math.min(3, pending.length) }, async () => {
          while (index < pending.length && current()) {
            const app = pending[index++];
            if (!metadataWanted.current.has(appKey(app))) {
              requests.delete(appKey(app));
              continue;
            }
            const params = new URLSearchParams({
              transportId: selectedTransportId,
              package: app.packageName,
              userId: String(app.userId),
              locale: localeRef.current,
            });
            try {
              const isMesh = isMeshNodeId(nodeId);
              const metadata = await fetchAppMetadata(
                isMesh
                  ? `/api/app-metadata?${params}`
                  : nodeApiPath(nodeId, `/api/app-metadata?${params}`),
                controller.signal,
                isMesh
                  ? (path, init) => nodeFetch(nodeId, path, init)
                  : fetch,
              );
              if (!current()) return;
              if (!metadata) continue;
              params.set("v", String(metadata.version));
              const iconApiPath = `/api/app-icon?${params}`;
              changes.set(appKey(app), {
                name: metadata.name || app.name,
                metadataReady: true,
                iconUrl: metadata.hasIcon ? nodeApiPath(nodeId, iconApiPath) : undefined,
              });
              if (!frame) frame = requestAnimationFrame(flush);
            } catch {
              if (!current()) return;
              requests.set(appKey(app), Date.now() + 30_000);
            }
          }
        }),
      );
    },
    [nodeId, selectedTransportId],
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
        if (deviceRef.current === `${nodeId}:${selectedTransportId}`) onMessage("已结束应用");
      } catch (error) {
        onMessage(formatError(error));
      } finally {
        actionRef.current = false;
      }
    },
    [nodeId, onMessage, selectedTransportId, withDevice],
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
