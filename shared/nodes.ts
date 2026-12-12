export const NODE_UPDATE_TIMEOUT_MS = 420_000;
export const LOCAL_NODE_ID = "local";
export const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export interface NodeChannelLatency {
  id: string;
  kind: "http" | "adb" | "relay" | "p2p";
  label: string;
  status: "online" | "offline" | "connecting";
  latencyMs?: number;
  error?: string;
}

export type AdbSource = "homebrew" | "managed" | "system" | "none";

export interface AdbEnvironmentInfo {
  installed: boolean;
  source: AdbSource;
  version?: string;
  protocolVersion?: string;
  binaryPath?: string;
  serverRunning: boolean;
  canInstall: boolean;
  canUpgrade: boolean;
  canUninstall: boolean;
  upToDate?: boolean;
  preferredInstaller: "homebrew" | "managed";
  conflicts?: string[];
}

export interface NodeP2pDiagnostics {
  state: "idle" | "connecting" | "connected" | "failed";
  iceState?: string;
  localCandidates: string[];
  remoteCandidates: string[];
  reason?: string;
  hints: string[];
  updatedAt: number;
}

export interface NodeSummary {
  id: string;
  name: string;
  url?: string;
  local: boolean;
  status: "online" | "offline";
  adbServer?: string;
  versionHex?: string;
  deviceCount?: number;
  updateMethod?: "git" | "tarball" | "none";
  latencyMs?: number;
  channels?: NodeChannelLatency[];
  adb?: AdbEnvironmentInfo;
  p2pDiag?: NodeP2pDiagnostics;
  error?: string;
  hasToken?: boolean;
}

export interface AddNodeInput {
  name: string;
  url: string;
  token?: string;
}

export function normalizeNodeId(nodeId?: string) {
  return nodeId && nodeId.trim() ? nodeId.trim() : LOCAL_NODE_ID;
}

export function isValidNodeId(id: string) {
  return NODE_ID_PATTERN.test(id);
}

export function normalizeNodeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

export function nodeApiPath(nodeId: string | undefined, apiPath: string) {
  const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
  const id = normalizeNodeId(nodeId);
  if (id === LOCAL_NODE_ID) {
    return normalizedPath;
  }
  return `/api/nodes/${encodeURIComponent(id)}${normalizedPath}`;
}

export function nodeWsAdbPath(nodeId?: string) {
  const id = normalizeNodeId(nodeId);
  if (id === LOCAL_NODE_ID) {
    return "/ws/adb";
  }
  return `/ws/nodes/${encodeURIComponent(id)}/adb`;
}

export function scopedDeviceKey(nodeId: string | undefined, serial: string) {
  if (!serial) return "";
  const id = normalizeNodeId(nodeId);
  return id === LOCAL_NODE_ID ? serial : `${id}:${serial}`;
}
