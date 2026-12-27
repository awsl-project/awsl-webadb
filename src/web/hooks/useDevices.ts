import { useCallback, useEffect, useRef, useState } from "react";
import type { AdbConnection, DeviceRecord } from "../types";
import { TRACKED_STATES } from "../types";
import { getAdbClient } from "../lib/adb-client";
import { checkDeviceHealth, DeviceConnectionError } from "../lib/device-health";
import { formatError } from "../utils";
import { sessionRequest } from "../lib/app-sessions";
import type {
  ConnectionAction,
  RememberedDevice,
} from "../../shared/remembered-devices";
import {
  reconcileSelection,
  type DeviceSelection,
} from "../lib/device-selection";
import { parseDeviceAddress } from "../../shared/address";
import {
  LOCAL_NODE_ID,
  normalizeNodeId,
  type NodeSummary,
} from "../../shared/nodes";
import type { HyperConnectDevice } from "../../shared/hyperconnect";
import { createHyperConnectClient } from "../lib/hyperconnect";

const LAST_PHONE = "webadb.hyperconnect.last-phone";

const LAST_DEVICE = "webadb.last-device";

function deviceKey(device: DeviceRecord) {
  const phone = device.hyperConnect;
  return JSON.stringify(phone
    ? [device.nodeId, phone.accountId, phone.ip]
    : [device.nodeId, device.serial]);
}

function readPreference() {
  try {
    return localStorage.getItem(LAST_DEVICE) ?? localStorage.getItem(LAST_PHONE);
  } catch {
    return null;
  }
}

function rememberDevice(key: string) {
  try {
    localStorage.setItem(LAST_DEVICE, key);
    localStorage.removeItem(LAST_PHONE);
  } catch {}
}

function hyperConnectTransportId(deviceId: string): bigint {
  let hash = 2166136261n;
  for (let i = 0; i < deviceId.length; i++) {
    hash ^= BigInt(deviceId.charCodeAt(i));
    hash = (hash * 16777619n) & 0xffffffffn;
  }
  return 900_000_000_000n + hash;
}

function hyperConnectRecord(node: NodeSummary, device: HyperConnectDevice): DeviceRecord {
  return {
    serial: device.id,
    state: device.state === "device" ? "device" : "offline",
    authenticating: false,
    product: "hyperconnect",
    model: device.name,
    device: device.ip,
    transportId: hyperConnectTransportId(device.id),
    nodeId: node.id,
    nodeName: node.name,
    protocol: "hyperconnect",
    hyperConnect: device,
  };
}

const FALLBACK_NODES: NodeSummary[] = [
  { id: LOCAL_NODE_ID, name: "本机", local: true, status: "online" },
];

export function useDevices(
  onMessage: (msg: string) => void,
  nodes: NodeSummary[] = FALLBACK_NODES,
) {
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [rememberedState, setRememberedState] = useState<{
    nodeId: string;
    items: RememberedDevice[];
  }>({ nodeId: LOCAL_NODE_ID, items: [] });
  const [selection, setSelection] = useState<DeviceSelection>();
  const [initialPreference] = useState(readPreference);
  const selectedSerial = selection?.serial ?? "";
  const [pendingAction, setPendingAction] = useState("");
  const [connectionError, setConnectionError] =
    useState<DeviceConnectionError | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshRef = useRef<Promise<void> | null>(null);
  const refreshNodesKeyRef = useRef("");
  const refreshGenRef = useRef(0);
  const rememberedGenRef = useRef(0);
  const actionRef = useRef(false);
  const mountedRef = useRef(false);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;

  const selectedNodeId = normalizeNodeId(selection?.nodeId);
  const remembered =
    rememberedState.nodeId === selectedNodeId ? rememberedState.items : [];
  const selectedDevice =
    devices.find(
      (device) =>
        normalizeNodeId(device.nodeId) === selectedNodeId &&
        device.serial === selectedSerial &&
        device.transportId === selection?.transportId &&
        device.state === "device",
    ) ?? null;
  const selectedTransportId = selectedDevice?.transportId.toString() ?? "";
  const currentKey = selectedDevice && deviceKey(selectedDevice);
  useEffect(() => {
    if (currentKey && !readPreference()) rememberDevice(currentKey);
  }, [currentKey]);

  const refreshDevices = useCallback(
    (silent = false) => {
      const activeNodes = nodesRef.current;
      const nodesKey = `${selectedNodeId}|${activeNodes
        .map((n) => `${n.id}:${n.status}:${n.local ? "1" : "0"}`)
        .join("|")}`;
      if (refreshRef.current && refreshNodesKeyRef.current === nodesKey) {
        return refreshRef.current;
      }
      const gen = ++refreshGenRef.current;
      refreshNodesKeyRef.current = nodesKey;
      if (activeNodes.length === 0) {
        refreshRef.current = null;
        if (mountedRef.current) {
          setDevices([]);
          setConnectionError(null);
          setRefreshing(false);
        }
        return Promise.resolve();
      }
      setRefreshing(true);
      const task = (async () => {
        try {
          const hasLocalNode = activeNodes.some((n) => n.local);
          const hasSelectedNode = activeNodes.some(
            (n) => n.id === selectedNodeId,
          );
          if (hasSelectedNode) {
            const targetRememberedNode = selectedNodeId;
            const rememberedGen = ++rememberedGenRef.current;
            void sessionRequest<RememberedDevice[]>(
              "/api/connections",
              "GET",
              undefined,
              targetRememberedNode,
            )
              .then((saved) => {
                if (
                  mountedRef.current &&
                  rememberedGenRef.current === rememberedGen &&
                  saved
                ) {
                  setRememberedState({ nodeId: targetRememberedNode, items: saved });
                }
              })
              .catch(() => undefined);
          }

          let localDevices: DeviceRecord[] | undefined;
          let localHealthError: DeviceConnectionError | null = null;
          if (hasLocalNode) {
            try {
              localDevices = await checkDeviceHealth();
            } catch (error) {
              localHealthError =
                error instanceof DeviceConnectionError
                  ? error
                  : new DeviceConnectionError("network", formatError(error));
              if (
                localHealthError.kind === "login" ||
                localHealthError.kind === "forbidden"
              ) {
                throw localHealthError;
              }
            }
          }

          const results = await Promise.allSettled(
            activeNodes.map(async (node) => {
              if (!node.local && node.status !== "online") return [] as DeviceRecord[];
              const connected = await createHyperConnectClient(node.id).listDevices()
                .then(phones => phones.map(device => hyperConnectRecord(node, device)))
                .catch(() => []);
              if (node.local && localHealthError) {
                if (connected.length) return connected;
                throw localHealthError;
              }
              const list = node.local && localDevices
                ? localDevices
                : await getAdbClient(node.id).getDevices(TRACKED_STATES).catch(error => {
                    if (connected.length) return [];
                    throw error;
                  });
              const adbMapped: DeviceRecord[] = list.map((device) => ({
                ...device,
                nodeId: node.id,
                nodeName: node.name,
                protocol: "adb",
              }));
              return [...adbMapped, ...connected];
            }),
          );

          const aggregated: DeviceRecord[] = [];
          let anySucceeded = false;
          let firstError: unknown = null;
          for (const result of results) {
            if (result.status === "fulfilled") {
              anySucceeded = true;
              aggregated.push(...result.value);
            } else if (!firstError) {
              firstError = result.reason;
            }
          }

          if (!anySucceeded && firstError) {
            throw firstError;
          }

          if (!mountedRef.current || refreshGenRef.current !== gen) return;
          setDevices(aggregated);
          setConnectionError(
            activeNodes.length === 1 && localHealthError
              ? localHealthError
              : null,
          );
          setSelection(current => {
            if (current || !initialPreference) return reconcileSelection(aggregated, current);
            const matches = aggregated.filter(item => deviceKey(item) === initialPreference);
            if (matches.length !== 1 || matches[0]?.state !== "device") return undefined;
            return reconcileSelection(aggregated, matches[0]);
          });
          if (!silent) onMessage(`已同步 ${aggregated.length} 台设备`);
        } catch (error) {
          if (!mountedRef.current || refreshGenRef.current !== gen) return;
          setDevices([]);
          const nextError =
            error instanceof DeviceConnectionError
              ? error
              : new DeviceConnectionError("network", formatError(error));
          setConnectionError(nextError);
          if (!silent) onMessage(nextError.message);
        } finally {
          if (mountedRef.current && refreshGenRef.current === gen) {
            setRefreshing(false);
          }
        }
      })();
      refreshRef.current = task;
      void task.finally(() => {
        if (refreshRef.current === task) {
          refreshRef.current = null;
        }
      });
      return task;
    },
    [initialPreference, onMessage, selectedNodeId],
  );

  const selectDevice = useCallback(
    (device: DeviceRecord) => {
      if (device.state !== "device") return;
      rememberDevice(deviceKey(device));
      setSelection(reconcileSelection(devices, device));
    },
    [devices],
  );

  const setSelectedTransportId = useCallback(
    (id: string, nodeId?: string) => {
      const targetNode = nodeId ? normalizeNodeId(nodeId) : undefined;
      const device = devices.find(
        (item) =>
          item.transportId.toString() === id &&
          item.state === "device" &&
          (!targetNode || normalizeNodeId(item.nodeId) === targetNode),
      );
      if (!device) return;
      rememberDevice(deviceKey(device));
      setSelection(reconcileSelection(devices, device));
    },
    [devices],
  );

  const selectHyperConnect = useCallback((nodeId: string, device: HyperConnectDevice) => {
    const node = nodesRef.current.find(item => item.id === nodeId);
    if (!node || device.state !== "device") return;
    const record = hyperConnectRecord(node, device);
    rememberDevice(deviceKey(record));
    refreshGenRef.current++;
    setRefreshing(false);
    setDevices(items => [...items.filter(item => item.nodeId !== nodeId || item.hyperConnect?.id !== device.id), record]);
    setSelection({ nodeId, serial: record.serial, transportId: record.transportId });
  }, []);

  const currentSelector = useCallback(() => {
    if (selectedDevice?.protocol === "hyperconnect") throw new Error("此功能需要 ADB 连接");
    if (!selectedTransportId) throw new Error("请先连接已授权的设备");
    return { transportId: BigInt(selectedTransportId) };
  }, [selectedTransportId, selectedDevice?.protocol]);

  const withDevice = useCallback(
    async <T>(action: (adb: AdbConnection) => Promise<T>) => {
      const adb = await getAdbClient(selectedNodeId).createAdb(
        currentSelector(),
      );
      try {
        return await action(adb);
      } finally {
        await adb.close().catch(() => undefined);
      }
    },
    [currentSelector, selectedNodeId],
  );

  const connectNewDevice = useCallback(
    async (value: string, nodeId = selectedNodeId) => {
      const parsed = parseDeviceAddress(value);
      if (!parsed) {
        onMessage("请输入有效的 IP 或主机名及端口，如 192.168.1.88:37123");
        return null;
      }
      if (actionRef.current) return null;
      actionRef.current = true;
      setPendingAction("ADB Wi-Fi 连接");
      const targetNodeId = normalizeNodeId(nodeId);
      try {
        await sessionRequest(
          "/api/connections/connect",
          "POST",
          { address: parsed.address },
          targetNodeId,
        );
        const nodeInfo = nodesRef.current.find((n) => n.id === targetNodeId);
        const next = (
          await getAdbClient(targetNodeId).getDevices(TRACKED_STATES)
        ).map((device) => ({
          ...device,
          nodeId: targetNodeId,
          nodeName: nodeInfo?.name ?? "本机",
        }));
        const matched = next.find(
          (device) =>
            device.serial === parsed.address && device.state === "device",
        );
        if (matched) rememberDevice(deviceKey(matched));
        await refreshDevices(true);
        setSelection((current) =>
          reconcileSelection(
            next,
            matched ?? { nodeId: targetNodeId, serial: parsed.address },
          ) ?? current,
        );
        onMessage(matched ? "已连接设备" : "连接请求已发送，等待设备授权");
        return matched ?? null;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        actionRef.current = false;
        setPendingAction("");
      }
    },
    [onMessage, refreshDevices, selectedNodeId],
  );

  const manageConnection = async (
    action: ConnectionAction,
    address: string,
    nodeId = selectedNodeId,
  ) => {
    if (actionRef.current) return;
    actionRef.current = true;
    setPendingAction("更新设备连接");
    try {
      await sessionRequest(
        "/api/connections/" + action,
        "POST",
        { address },
        nodeId,
      );
    } catch (error) {
      onMessage(formatError(error));
    } finally {
      actionRef.current = false;
      setPendingAction("");
      await refreshDevices(true);
    }
  };

  const pairWirelessDevice = useCallback(
    async (value: string, code: string, nodeId = selectedNodeId) => {
      const parsed = parseDeviceAddress(value);
      if (!parsed || !/^\d{6}$/.test(code.trim())) {
        onMessage("请输入有效的配对地址和 6 位配对码");
        return null;
      }
      if (actionRef.current) return null;
      actionRef.current = true;
      setPendingAction("ADB Wi-Fi 配对");
      try {
        await getAdbClient(nodeId).wireless.pair(parsed.address, code.trim());
        onMessage("已完成配对，请填写无线调试主页的连接端口");
        return parsed.host;
      } catch (error) {
        onMessage(formatError(error));
        return null;
      } finally {
        actionRef.current = false;
        setPendingAction("");
      }
    },
    [onMessage, selectedNodeId],
  );

  const nodeSignature = nodes
    .map((node) => `${node.id}:${node.status}`)
    .join(",");

  useEffect(() => {
    mountedRef.current = true;
    void refreshDevices(true);
    const update = () => {
      if (!document.hidden) void refreshDevices(true);
    };
    const timer = window.setInterval(update, 5000);
    document.addEventListener("visibilitychange", update);
    window.addEventListener("online", update);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("online", update);
    };
  }, [refreshDevices, nodeSignature]);

  return {
    devices,
    selectedSerial,
    selectedNodeId,
    remembered,
    manageConnection,
    selectedDevice,
    selectedTransportId,
    clearNodeSelection: (id: string) =>
      setSelection(current => current?.nodeId === id ? undefined : current),
    selectDevice,
    selectHyperConnect,
    setSelectedTransportId,
    pendingAction,
    connectionError,
    refreshing,
    refreshDevices,
    withDevice,
    currentSelector,
    connectNewDevice,
    pairWirelessDevice,
  };
}
