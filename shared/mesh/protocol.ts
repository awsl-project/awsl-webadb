export const MAX_RELAYS = 3;

export const MUX_FLAG_DATA = 0;
export const MUX_FLAG_OPEN = 1;
export const MUX_FLAG_CLOSE = 2;
export const MUX_FLAG_CTRL_CHUNK = 3;
export const MUX_FLAG_CTRL_END = 4;

export const MAX_P2P_CHUNK_BYTES = 15_800;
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
