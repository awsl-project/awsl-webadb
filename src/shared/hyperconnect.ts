export type DeviceProtocol = "adb" | "hyperconnect";

export interface DeviceCapabilities {
  mirror: boolean;
  appWindows: boolean;
  dynamicResize: boolean;
  audio: boolean;
  input: boolean;
  recentApps: boolean;
  allApps: boolean;
  appRelay: boolean;
  phoneCast: boolean;
  mishare: boolean;
  dragDrop: boolean;
  clipboard: boolean;
  shell: boolean;
  filesSync: boolean;
  camera: boolean;
  phoneLink: boolean;
}

export const ADB_CAPABILITIES: DeviceCapabilities = {
  mirror: true,
  appWindows: true,
  dynamicResize: true,
  audio: true,
  input: true,
  recentApps: false,
  allApps: true,
  appRelay: false,
  phoneCast: false,
  mishare: false,
  dragDrop: false,
  clipboard: false,
  shell: true,
  filesSync: true,
  camera: true,
  phoneLink: true,
};

export const HYPERCONNECT_CAPABILITIES: DeviceCapabilities = {
  mirror: true,
  appWindows: true,
  dynamicResize: true,
  audio: true,
  input: true,
  recentApps: true,
  allApps: false,
  appRelay: true,
  phoneCast: true,
  mishare: true,
  dragDrop: true,
  clipboard: true,
  shell: false,
  filesSync: false,
  camera: false,
  phoneLink: false,
};

export interface HyperConnectAccount {
  id: string;
  maskedUid: string;
  displayName: string;
  region: string;
  profile: string;
  active: boolean;
  rememberedDevices?: { name: string; ip: string; paused: boolean }[];
}

export interface HyperConnectQrState {
  loginId: string;
  status: "pending" | "success" | "error";
  qrPngBase64?: string;
  expiresInSec?: number;
  account?: HyperConnectAccount;
  error?: string;
}

export interface HyperConnectDiscoveredDevice {
  id: string;
  instance: string;
  name: string;
  ip: string;
  port: number;
  localIp: string;
  deviceType: number;
}

export interface HyperConnectDeviceCapabilities {
  mirror: boolean;
  appWindows: boolean;
  recentApps: boolean;
  relay: boolean;
  mishare: boolean;
  clipboard: boolean;
}

export interface HyperConnectDevice {
  id: string;
  accountId: string;
  name: string;
  ip: string;
  port: number;
  localIp: string;
  deviceType: number;
  state: "device" | "connecting" | "offline";
  screenCount: number;
  capabilities?: HyperConnectDeviceCapabilities;
}

export interface HyperConnectScreen {
  streamId: string;
  deviceId: string;
  kind: "desktop" | "app";
  packageName?: string;
  appName: string;
  screenId: number;
  sessionId: number;
  width: number;
  height: number;
  realWidth: number;
  realHeight: number;
  landscape: boolean;
}

export interface HyperConnectRecentApp {
  packageName: string;
  name: string;
  iconBase64?: string;
}

export interface HyperConnectClipboard {
  text?: string;
  html?: string;
  files: string[];
  updatedAtMs: number;
}

export interface HyperConnectMiShareResult {
  bytes: number;
  files: string[];
}

export interface HyperConnectRelayApp {
  package: string;
  name: string;
  description: string;
  kind: "Mirror" | "Browser" | "Office" | "Intent";
}

export interface HyperConnectRelay {
  app?: HyperConnectRelayApp;
}

export interface HyperConnectStatus {
  available: boolean;
  running: boolean;
  accounts: number;
  devices: number;
  discovered: number;
  error?: string;
}

export function isHyperConnectDeviceId(id: string | undefined): boolean {
  return Boolean(id && id.startsWith("hc-"));
}
