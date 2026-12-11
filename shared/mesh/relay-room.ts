import {
  decodeRelayPacket,
  encodeRelayPacket,
  type RelayControlMessage,
  type RelayPeerInfo,
} from "./protocol";

export interface RelaySocket {
  sendText(data: string): void;
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

interface AttachedPeer {
  info: RelayPeerInfo;
  networkId: string;
  clientIp?: string;
  socket: RelaySocket;
}

const MAX_PEERS_PER_NETWORK = 64;

export interface NearbyNodeRecord {
  networkId: string;
  nodeId: string;
  name: string;
  pubKey: JsonWebKey;
  clientIp: string;
}

export interface RelayHubHooks {
  onNodeRegistered?: (node: NearbyNodeRecord) => void;
  onNodeHeartbeat?: (node: NearbyNodeRecord) => void;
  onNodeUnregistered?: (networkId: string, nodeId: string) => void;
}

export class RelayHub {
  private readonly networks = new Map<string, Map<string, AttachedPeer>>();
  private readonly socketToPeer = new Map<RelaySocket, AttachedPeer>();
  private readonly socketToIp = new Map<RelaySocket, string>();

  constructor(private readonly hooks?: RelayHubHooks) {}

  setSocketIp(socket: RelaySocket, ip: string) {
    if (ip) this.socketToIp.set(socket, ip);
  }

  listNearbyNodes(clientIp: string): Array<{
    networkId: string;
    nodeId: string;
    name: string;
    pubKey: JsonWebKey;
  }> {
    if (!clientIp) return [];
    const out: Array<{
      networkId: string;
      nodeId: string;
      name: string;
      pubKey: JsonWebKey;
    }> = [];
    for (const peer of this.socketToPeer.values()) {
      if (peer.info.role === "node" && peer.clientIp === clientIp) {
        out.push({
          networkId: peer.networkId,
          nodeId: peer.info.peerId,
          name: peer.info.name,
          pubKey: peer.info.pubKey,
        });
      }
    }
    return out;
  }

  get stats() {
    let peers = 0;
    for (const room of this.networks.values()) {
      peers += room.size;
    }
    return { networks: this.networks.size, peers };
  }

  handleText(socket: RelaySocket, raw: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.sendError(socket, "Invalid JSON control frame");
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.sendError(socket, "Invalid control message");
      return;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.type !== "string") {
      this.sendError(socket, "Missing control message type");
      return;
    }
    const msg = parsed as RelayControlMessage;

    if (msg.type === "ping") {
      if (record.ts !== undefined && typeof record.ts !== "number") {
        this.sendError(socket, "Invalid ping payload");
        return;
      }
      const sender = this.socketToPeer.get(socket);
      if (sender && sender.info.role === "node" && sender.clientIp) {
        this.hooks?.onNodeHeartbeat?.({
          networkId: sender.networkId,
          nodeId: sender.info.peerId,
          name: sender.info.name,
          pubKey: sender.info.pubKey,
          clientIp: sender.clientIp,
        });
      }
      socket.sendText(JSON.stringify({ type: "pong", ts: msg.ts }));
      return;
    }

    if (msg.type === "register") {
      if (
        typeof record.networkId !== "string" ||
        !record.networkId ||
        record.networkId.length > 128 ||
        typeof record.peerId !== "string" ||
        !record.peerId ||
        record.peerId.length > 128 ||
        typeof record.name !== "string" ||
        !record.name ||
        !record.pubKey ||
        typeof record.pubKey !== "object" ||
        Array.isArray(record.pubKey) ||
        (record.role !== "node" && record.role !== "client")
      ) {
        this.sendError(socket, "Invalid register payload");
        return;
      }

      this.detachPeer(socket);

      let room = this.networks.get(msg.networkId);
      if (!room) {
        room = new Map();
        this.networks.set(msg.networkId, room);
      }
      if (!room.has(msg.peerId) && room.size >= MAX_PEERS_PER_NETWORK) {
        this.sendError(socket, "Network peer limit reached");
        socket.close(1013, "Network full");
        return;
      }

      const existing = room.get(msg.peerId);
      if (existing && existing.socket !== socket) {
        this.socketToPeer.delete(existing.socket);
        existing.socket.close(1000, "Replaced by new session");
      }

      const peer: AttachedPeer = {
        networkId: msg.networkId,
        clientIp: this.socketToIp.get(socket),
        socket,
        info: {
          peerId: msg.peerId,
          role: msg.role,
          name: msg.name.slice(0, 64),
          pubKey: msg.pubKey,
        },
      };
      room.set(msg.peerId, peer);
      this.socketToPeer.set(socket, peer);
      if (peer.info.role === "node" && peer.clientIp) {
        this.hooks?.onNodeRegistered?.({
          networkId: peer.networkId,
          nodeId: peer.info.peerId,
          name: peer.info.name,
          pubKey: peer.info.pubKey,
          clientIp: peer.clientIp,
        });
      } else if (existing?.info.role === "node") {
        this.hooks?.onNodeUnregistered?.(
          existing.networkId,
          existing.info.peerId,
        );
      }

      const otherPeers = [...room.values()]
        .filter((p) => p.info.peerId !== peer.info.peerId)
        .map((p) => p.info);

      socket.sendText(
        JSON.stringify({
          type: "registered",
          peers: otherPeers,
        } satisfies RelayControlMessage),
      );

      const joinedMsg = JSON.stringify({
        type: "peer-joined",
        peer: peer.info,
      } satisfies RelayControlMessage);
      for (const other of room.values()) {
        if (other.info.peerId !== peer.info.peerId) {
          other.socket.sendText(joinedMsg);
        }
      }
      return;
    }

    const sender = this.socketToPeer.get(socket);
    if (!sender) {
      this.sendError(socket, "Must register first");
      return;
    }
    const room = this.networks.get(sender.networkId);
    if (!room) return;

    if (
      msg.type === "handshake" ||
      msg.type === "handshake-ack" ||
      msg.type === "knock" ||
      msg.type === "knock-result" ||
      msg.type === "signal"
    ) {
      if (typeof record.toPeerId !== "string" || !record.toPeerId) {
        this.sendError(socket, "Missing target peerId");
        return;
      }
      const target = room.get(msg.toPeerId);
      if (!target) {
        this.sendError(socket, `Peer ${msg.toPeerId} is offline`);
        return;
      }
      target.socket.sendText(
        JSON.stringify({
          ...msg,
          fromPeerId: sender.info.peerId,
        }),
      );
      return;
    }

    this.sendError(socket, "Unknown control message type");
  }

  handleBinary(socket: RelaySocket, data: Uint8Array) {
    const sender = this.socketToPeer.get(socket);
    if (!sender) {
      socket.close(1008, "Unregistered binary frame");
      return;
    }
    const room = this.networks.get(sender.networkId);
    if (!room) return;

    try {
      const { peerId: targetPeerId, encryptedPayload } = decodeRelayPacket(data);
      const target = room.get(targetPeerId);
      if (!target) return;
      target.socket.sendBinary(
        encodeRelayPacket(sender.info.peerId, encryptedPayload),
      );
    } catch {
      socket.close(1003, "Malformed binary relay packet");
    }
  }

  private detachPeer(socket: RelaySocket) {
    const peer = this.socketToPeer.get(socket);
    if (!peer) return;
    this.socketToPeer.delete(socket);
    const room = this.networks.get(peer.networkId);
    if (!room) return;
    if (room.get(peer.info.peerId)?.socket === socket) {
      room.delete(peer.info.peerId);
      if (peer.info.role === "node") {
        this.hooks?.onNodeUnregistered?.(peer.networkId, peer.info.peerId);
      }
      const leftMsg = JSON.stringify({
        type: "peer-left",
        peerId: peer.info.peerId,
      } satisfies RelayControlMessage);
      for (const other of room.values()) {
        other.socket.sendText(leftMsg);
      }
    }
    if (room.size === 0) {
      this.networks.delete(peer.networkId);
    }
  }

  handleClose(socket: RelaySocket) {
    this.socketToIp.delete(socket);
    this.detachPeer(socket);
  }

  private sendError(socket: RelaySocket, message: string) {
    socket.sendText(
      JSON.stringify({ type: "error", message } satisfies RelayControlMessage),
    );
  }
}
