import { NODE_UPDATE_TIMEOUT_MS } from "../nodes";

export const MAX_RELAYS = 3;

export const MUX_FLAG_DATA = 0;
export const MUX_FLAG_OPEN = 1;
export const MUX_FLAG_CLOSE = 2;
export const MUX_FLAG_CTRL_CHUNK = 3;
export const MUX_FLAG_CTRL_END = 4;

export const MAX_P2P_CHUNK_BYTES = 15_800;
export const MAX_MESH_BODY_BYTES = 11 * 1024 * 1024;
export const MAX_MESH_TIMEOUT_MS = NODE_UPDATE_TIMEOUT_MS;
export const MAX_CTRL_REASSEMBLY_BYTES = 16 * 1024 * 1024;

export const MUX_KIND_CTRL = 0;
export const MUX_KIND_ADB = 1;
export const MUX_KIND_PING = 2;

export const DEFAULT_ICE_SERVERS = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

export type RtcSignalPayload =
  | { kind: "rtc-offer"; sdp: string }
  | { kind: "rtc-answer"; sdp: string }
  | {
      kind: "rtc-ice";
      candidate: {
        candidate: string;
        sdpMid?: string | null;
        sdpMLineIndex?: number | null;
      };
    };

export interface MuxFrame {
  streamId: number;
  flags: number;
  kind: number;
  payload: Uint8Array;
}

export function encodeMuxFrame(frame: MuxFrame): Uint8Array {
  const out = new Uint8Array(4 + frame.payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint16(0, frame.streamId);
  out[2] = frame.flags;
  out[3] = frame.kind;
  out.set(frame.payload, 4);
  return out;
}

export function decodeMuxFrame(data: Uint8Array): MuxFrame {
  if (data.byteLength < 4) {
    throw new Error("Mux frame too short");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    streamId: view.getUint16(0),
    flags: data[2],
    kind: data[3],
    payload: data.subarray(4),
  };
}

/**
 * Binary envelope routed through Relay:
 * [targetIdLen: u8][targetId: utf8][encryptedPayload: bytes]
 */
export function encodeRelayPacket(
  peerId: string,
  encryptedPayload: Uint8Array,
): Uint8Array {
  const idBytes = new TextEncoder().encode(peerId);
  if (idBytes.length === 0 || idBytes.length > 255) {
    throw new Error("Invalid peerId length");
  }
  const out = new Uint8Array(1 + idBytes.length + encryptedPayload.byteLength);
  out[0] = idBytes.length;
  out.set(idBytes, 1);
  out.set(encryptedPayload, 1 + idBytes.length);
  return out;
}

export function decodeRelayPacket(data: Uint8Array): {
  peerId: string;
  encryptedPayload: Uint8Array;
} {
  if (data.byteLength < 2) {
    throw new Error("Relay packet too short");
  }
  const idLen = data[0];
  if (idLen === 0 || data.byteLength < 1 + idLen) {
    throw new Error("Malformed relay packet");
  }
  const peerId = new TextDecoder().decode(data.subarray(1, 1 + idLen));
  return {
    peerId,
    encryptedPayload: data.subarray(1 + idLen),
  };
}

export interface RelayPeerInfo {
  peerId: string;
  role: "node" | "client";
  name: string;
  pubKey: JsonWebKey;
}

export type RelayControlMessage =
  | {
      type: "register";
      networkId: string;
      peerId: string;
      role: "node" | "client";
      name: string;
      pubKey: JsonWebKey;
      proof?: string;
    }
  | {
      type: "registered";
      peers: RelayPeerInfo[];
    }
  | {
      type: "peer-joined";
      peer: RelayPeerInfo;
    }
  | {
      type: "peer-left";
      peerId: string;
    }
  | {
      type: "handshake";
      fromPeerId?: string;
      toPeerId: string;
      pubKey: JsonWebKey;
      proof?: string;
      name?: string;
      clientNonce: string;
    }
  | {
      type: "handshake-ack";
      fromPeerId?: string;
      toPeerId: string;
      pubKey: JsonWebKey;
      ok: boolean;
      error?: string;
      clientNonce?: string;
      nodeNonce?: string;
      proof?: string;
    }
  | {
      type: "knock";
      fromPeerId?: string;
      toPeerId: string;
      pubKey: JsonWebKey;
      name: string;
    }
  | {
      type: "knock-result";
      fromPeerId?: string;
      toPeerId: string;
      approved: boolean;
      pubKey?: JsonWebKey;
      error?: string;
    }
  | {
      type: "signal";
      fromPeerId?: string;
      toPeerId: string;
      data: unknown;
    }
  | {
      type: "ping";
      ts: number;
    }
  | {
      type: "pong";
      ts: number;
    }
  | {
      type: "error";
      message: string;
    };

export interface TunnelHttpRequest {
  type: "http-req";
  reqId: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
  timeoutMs?: number;
}

export interface TunnelHttpResponse {
  type: "http-res";
  reqId: string;
  status: number;
  headers?: Record<string, string>;
  bodyBase64?: string;
  error?: string;
}

export type TunnelCtrlMessage = TunnelHttpRequest | TunnelHttpResponse;

export function normalizeRelayUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `wss://${trimmed}`;
  try {
    const url = new URL(candidate);
    if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol)) {
      return null;
    }
    if (!url.hostname || url.username || url.password) return null;
    url.protocol =
      url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path}`;
  } catch {
    return null;
  }
}

export function relayWsEndpoint(relayUrl: string): string {
  const base = normalizeRelayUrl(relayUrl);
  if (!base) throw new Error("Invalid relay URL");
  return base.endsWith("/ws") ? base : `${base}/ws`;
}

export function relayHttpBase(relayUrl: string): string {
  const base = normalizeRelayUrl(relayUrl);
  if (!base) throw new Error("Invalid relay URL");
  const url = new URL(base);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  return url.toString().replace(/\/+$/, "");
}

export class ControlBuffer {
  private chunks: Uint8Array[] = [];
  private size = 0;
  private unfinishedSend = false;
  private timer?: ReturnType<typeof setTimeout>;

  reset() {
    clearTimeout(this.timer);
    this.chunks = [];
    this.size = 0;
  }

  accept({ flags, payload }: MuxFrame) {
    if (flags === MUX_FLAG_DATA) {
      this.reset();
      return payload.byteLength <= MAX_CTRL_REASSEMBLY_BYTES ? payload : null;
    }
    if (flags !== MUX_FLAG_CTRL_CHUNK && flags !== MUX_FLAG_CTRL_END) return null;
    if (!payload.byteLength || this.size + payload.byteLength > MAX_CTRL_REASSEMBLY_BYTES) {
      this.reset();
      return null;
    }
    if (flags === MUX_FLAG_CTRL_CHUNK) {
      if (!this.size) this.timer = setTimeout(() => this.reset(), MAX_MESH_TIMEOUT_MS);
      this.chunks.push(payload);
      this.size += payload.byteLength;
      return null;
    }
    if (!this.size) return null;
    const result = new Uint8Array(this.size + payload.byteLength);
    let offset = 0;
    for (const chunk of this.chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    result.set(payload, offset);
    this.reset();
    return result;
  }

  async send(
    payload: Uint8Array,
    write: (flag: number, bytes: Uint8Array) => Promise<void>,
    cancelled?: () => boolean,
  ) {
    if (cancelled?.()) return;
    // A failed write may have left fragments on this path. Clear them before reuse.
    if (this.unfinishedSend) {
      await write(MUX_FLAG_CTRL_END, new Uint8Array());
      this.unfinishedSend = false;
      if (cancelled?.()) return;
    }
    if (payload.byteLength <= MAX_P2P_CHUNK_BYTES) return write(MUX_FLAG_DATA, payload);
    this.unfinishedSend = true;
    for (let off = 0; off < payload.length; off += MAX_P2P_CHUNK_BYTES) {
      if (cancelled?.()) {
        await write(MUX_FLAG_CTRL_END, new Uint8Array());
        break;
      }
      const end = off + MAX_P2P_CHUNK_BYTES;
      await write(
        end >= payload.length ? MUX_FLAG_CTRL_END : MUX_FLAG_CTRL_CHUNK,
        payload.subarray(off, end),
      );
    }
    this.unfinishedSend = false;
  }
}

export async function waitForCapacity(channel: {
  readonly readyState: number | string;
  readonly bufferedAmount?: number;
}, cancelled?: () => boolean) {
  const deadline = Date.now() + 15_000;
  while ((channel.bufferedAmount ?? 0) > 4 * 1024 * 1024) {
    if (cancelled?.()) throw new Error("Mesh 请求已取消");
    if (Date.now() >= deadline) throw new Error("Mesh 发送缓冲区持续拥塞");
    if (channel.readyState !== 1 && channel.readyState !== "open") {
      throw new Error("Mesh 通道已关闭");
    }
    await new Promise((resolve) => setTimeout(resolve, 8));
  }
}

export function meshResponse(res: { status: number; body: Uint8Array; headers: Record<string, string> }) {
  const body = [204, 205, 304].includes(res.status) ? null : new Uint8Array(res.body);
  return new Response(body, { status: res.status, headers: res.headers });
}
