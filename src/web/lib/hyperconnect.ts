import type {
  HyperConnectAccount,
  HyperConnectClipboard,
  HyperConnectDevice,
  HyperConnectDiscoveredDevice,
  HyperConnectMiShareResult,
  HyperConnectQrState,
  HyperConnectRecentApp,
  HyperConnectRelay,
  HyperConnectScreen,
  HyperConnectStatus,
} from "../../shared/hyperconnect";
import { LOCAL_NODE_ID } from "../../shared/nodes";
import { nodeFetch } from "./node-transport";

async function hyperConnectRequest<T>(
  nodeId: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const response = await nodeFetch(nodeId, `/api/hyperconnect${path}`, init);
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = { message: text };
  }
  if (!response.ok) {
    const msg =
      (data as { message?: string } | undefined)?.message ||
      `澎湃互联请求失败 (${response.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export function createHyperConnectClient(nodeId = LOCAL_NODE_ID) {
  return {
    status: () => hyperConnectRequest<HyperConnectStatus>(nodeId, "/status"),
    listAccounts: () => hyperConnectRequest<HyperConnectAccount[]>(nodeId, "/accounts"),
    startQrLogin: (region = "cn", profile = "pc") =>
      hyperConnectRequest<HyperConnectQrState>(nodeId, "/accounts/qr/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ region, profile }),
      }),
    pollQrLogin: (loginId: string) =>
      hyperConnectRequest<HyperConnectQrState>(
        nodeId,
        `/accounts/qr/${encodeURIComponent(loginId)}`,
      ),
    removeAccount: (accountId: string) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/accounts/${encodeURIComponent(accountId)}`,
        { method: "DELETE" },
      ),
    listDiscovered: () =>
      hyperConnectRequest<HyperConnectDiscoveredDevice[]>(nodeId, "/discover"),
    scanDiscovered: () =>
      hyperConnectRequest<HyperConnectDiscoveredDevice[]>(nodeId, "/discover/scan", {
        method: "POST",
      }),
    listDevices: () => hyperConnectRequest<HyperConnectDevice[]>(nodeId, "/devices"),
    connectDevice: (payload: {
      accountId?: string;
      ip: string;
      port?: number;
      localIp?: string;
      name?: string;
      deviceType?: number;
    }) =>
      hyperConnectRequest<HyperConnectDevice>(nodeId, "/devices/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    disconnectDevice: (deviceId: string) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/disconnect`,
        { method: "POST" },
      ),
    recentApps: (deviceId: string, signal?: AbortSignal) =>
      hyperConnectRequest<HyperConnectRecentApp[]>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/apps/recent`,
        { signal },
      ),
    openScreen: (
      deviceId: string,
      payload: {
        kind: "desktop" | "app" | "attach";
        packageName?: string;
        width?: number;
        height?: number;
        density?: number;
      },
    ) =>
      hyperConnectRequest<HyperConnectScreen>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      ),
    resizeScreen: (
      deviceId: string,
      streamId: string,
      size: { width: number; height: number; density: number; sequence: number },
    ) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens/${encodeURIComponent(streamId)}/resize`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify(size),
        },
      ),
    closeScreen: (deviceId: string, streamId: string) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens/${encodeURIComponent(streamId)}`,
        { method: "DELETE", keepalive: true },
      ),
    requestKeyframe: (deviceId: string, streamId: string) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens/${encodeURIComponent(streamId)}/keyframe`,
        { method: "POST" },
      ),
    negotiateWebRtc: (
      deviceId: string,
      streamId: string,
      sdp: string,
      latency?: number,
    ) =>
      hyperConnectRequest<{ id: string; sdp: string }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens/${encodeURIComponent(streamId)}/webrtc`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sdp, latency }),
        },
      ),
    sendMouse: (
      deviceId: string,
      streamId: string,
      payload: {
        action: number;
        x: number;
        y: number;
        state?: number;
        scroll?: number;
      },
    ) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens/${encodeURIComponent(streamId)}/input/mouse`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      ),
    sendKey: (
      deviceId: string,
      streamId: string,
      payload: { code: number; down: boolean; meta?: number },
    ) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens/${encodeURIComponent(streamId)}/input/key`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      ),
    sendText: (deviceId: string, streamId: string, text: string) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens/${encodeURIComponent(streamId)}/input/text`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        },
      ),
    getClipboard: (deviceId: string) =>
      hyperConnectRequest<HyperConnectClipboard>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/clipboard`,
      ),
    setClipboard: (deviceId: string, text: string) =>
      hyperConnectRequest<{ ok: boolean }>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/clipboard`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        },
      ),
    sendMiShareFile: (
      deviceId: string,
      fileName: string,
      contentBase64: string,
    ) =>
      hyperConnectRequest<HyperConnectMiShareResult>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/mishare/send`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName, contentBase64 }),
        },
      ),
    dropFileToScreen: (
      deviceId: string,
      streamId: string,
      payload: {
        fileName: string;
        contentBase64: string;
        x: number;
        y: number;
      },
    ) =>
      hyperConnectRequest<HyperConnectMiShareResult>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/screens/${encodeURIComponent(streamId)}/drop`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      ),
    listReceivedMiShare: (deviceId: string) =>
      hyperConnectRequest<string[]>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/mishare/received`,
      ),
    getRelay: (deviceId: string) =>
      hyperConnectRequest<HyperConnectRelay>(
        nodeId,
        `/devices/${encodeURIComponent(deviceId)}/relay`,
      ),
  };
}
