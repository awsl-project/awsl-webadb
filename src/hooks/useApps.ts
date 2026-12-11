import { useCallback, useEffect, useRef, useState } from "react";
import type { AdbConnection, InstalledApp } from "../types";
import { PACKAGE_PATTERN, appKey } from "../../shared/apps";
import { LOCAL_NODE_ID, nodeApiPath } from "../../shared/nodes";
import { isMeshNodeId, nodeFetch } from "../lib/node-transport";
import { fetchAppMetadata } from "../lib/app-metadata";
import { formatError } from "../utils";

const MAX_MESH_ICON_CACHE = 256;
const meshIconCache = new Map<string, string>();
const meshIconInflight = new Map<string, Promise<string | undefined>>();

async function resolveMeshIconUrl(
  nodeId: string,
  apiPath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const cacheKey = `${nodeId}::${apiPath}`;
  const cached = meshIconCache.get(cacheKey);
  if (cached) return cached;
  const inflight = meshIconInflight.get(cacheKey);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const res = await nodeFetch(nodeId, apiPath, {
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000),
      });
      if (!res.ok) return undefined;
      const blob = await res.blob();
      if (!blob.size) return undefined;
      const objectUrl = URL.createObjectURL(blob);
      if (meshIconCache.size >= MAX_MESH_ICON_CACHE) {
        const oldestKey = meshIconCache.keys().next().value;
        if (oldestKey) {
          const oldestUrl = meshIconCache.get(oldestKey);
          meshIconCache.delete(oldestKey);
          if (oldestUrl) URL.revokeObjectURL(oldestUrl);
        }
      }
      meshIconCache.set(cacheKey, objectUrl);
      return objectUrl;
    } catch {
      return undefined;
    } finally {
      meshIconInflight.delete(cacheKey);
    }
  })();
  meshIconInflight.set(cacheKey, task);
  return task;
}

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
        const isMesh = isMeshNodeId(nodeId);
        const meshIconPending: Array<{ key: string; apiPath: string }> = [];
        const nextApps: InstalledApp[] = rawApps.map((item) => {
          if (!item.iconUrl) return { ...item, iconUrl: undefined };
          if (!isMesh) {
            return { ...item, iconUrl: nodeApiPath(nodeId, item.iconUrl) };
          }
          const cached = meshIconCache.get(`${nodeId}::${item.iconUrl}`);
          if (cached) return { ...item, iconUrl: cached };
          meshIconPending.push({ key: appKey(item), apiPath: item.iconUrl });
          return { ...item, iconUrl: undefined };
        });
        localeRef.current = data.locale;
        metadataRequests.current = new Map();
        setApps(nextApps);
        setAppsError((data.warnings ?? []).join("；"));
        if (current() && !silent)
          onMessage(`已读取 ${nextApps.length} 个可启动应用`);

        if (isMesh && meshIconPending.length > 0) {
          let cursor = 0;
          void Promise.all(
            Array.from(
              { length: Math.min(4, meshIconPending.length) },
              async () => {
                while (cursor < meshIconPending.length && current()) {
                  const job = meshIconPending[cursor++];
                  const blobUrl = await resolveMeshIconUrl(
                    nodeId,
                    job.apiPath,
                    controller.signal,
                  );
                  if (!blobUrl || !current()) continue;
                  setApps((prev) =>
                    prev.map((item) =>
                      appKey(item) === job.key
                        ? { ...item, iconUrl: blobUrl }
                        : item,
                    ),
                  );
                }
              },
            ),
          );
        }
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
      const pending = appsRef.current.filter(
        (app) =>
          requested.has(appKey(app)) &&
          !app.metadataReady &&
          (requests.get(appKey(app)) ?? 0) <= Date.now(),
      );
      for (const app of pending) requests.set(appKey(app), Infinity);
      let index = 0;
      const expectedKey = `${nodeId}:${selectedTransportId}`;
      const current = () =>
        !controller.signal.aborted && deviceRef.current === expectedKey;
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
              const resolvedIconUrl = metadata.hasIcon
                ? isMesh
                  ? await resolveMeshIconUrl(
                      nodeId,
                      iconApiPath,
                      controller.signal,
                    )
                  : nodeApiPath(nodeId, iconApiPath)
                : undefined;
              if (!current()) return;
              setApps((previous) =>
                previous.map((item) =>
                  appKey(item) === appKey(app)
                    ? {
                        ...item,
                        name: metadata.name || item.name,
                        metadataReady: true,
                        iconUrl: resolvedIconUrl,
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
