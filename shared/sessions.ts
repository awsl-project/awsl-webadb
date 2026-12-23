import type { CameraAspect } from "./camera-formats";

export const CAMERA_WIDTH = 960;
export const CAMERA_HEIGHT = 1280;

export function videoServerPath(token: string) {
  if (!/^[0-9a-f-]{36}$/.test(token)) throw new Error("视频服务标识无效");
  return `/data/local/tmp/webadb-video-${token}.jar`;
}

export interface AppSessionState {
  id: string;
  transportId: string;
  packageName: string;
  userId: number;
  displayId: number;
  width: number;
  height: number;
  fixedAspect?: boolean;
  revision: number;
  focusedAt: number;
  minimized: boolean;
  nativeKeyboard: boolean;
  cameraTest: boolean;
}

export interface CameraState {
  aspect: CameraAspect;
  transportId: string;
  enabled: boolean;
  sourceName: string;
  sourceKind: "image" | "video" | "stream" | "webcam" | "";
  managedBy: "browser" | "server";
  paused: boolean;
  error: string;
  producerId: string;
  frames: number;
  lastFrameAt: number;
  /** How frames reach the phone; missing before the first frame and on older nodes. */
  link?: {
    codec: "H.264" | "JPEG";
    /** Browser to server; unset when the server itself reads the source. */
    transport?: "WebRTC" | "HTTP";
    /** Running total of compressed picture bytes sent to the phone. */
    bytes: number;
    /** Milliseconds until the phone confirmed the latest frame. */
    latency: number;
  };
  width: number;
  height: number;
}

export interface SessionSnapshot {
  sessions: AppSessionState[];
  cameras: CameraState[];
}

export interface AppElement {
  id: string;
  parentId: string | null;
  text: string;
  resourceId: string;
  description: string;
  className: string;
  clickable: boolean;
  editable: boolean;
  enabled: boolean;
  visible: boolean;
  checked: boolean;
  bounds: [number, number, number, number];
}
