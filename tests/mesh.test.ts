import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import NodeWebSocket from "ws";

import {
  EncryptedChannel,
  decodeInviteToken,
  deriveSessionKey,
  encodeInviteToken,
  generateEcdhKeypair,
  signInviteProof,
  verifyInviteProof,
} from "../src/shared/mesh/crypto";
import {
  MeshRoster,
  generateSigningKeypair,
  signRosterRecord,
} from "../src/shared/mesh/roster";
import { RelayHub, type RelaySocket } from "../src/shared/mesh/relay-room";
import workerEntry, { MeshRoom } from "../worker/index";
import { toUpstreamWsUrl } from "../src/server/node-registry";
import { parseCliArgs } from "../src/cli/helpers";
import {
  ControlBuffer,
  MUX_FLAG_DATA,
  MUX_KIND_ADB,
  decodeMuxFrame,
  decodeRelayPacket,
  encodeMuxFrame,
  encodeRelayPacket,
} from "../src/shared/mesh/protocol";
import {
  createClientIpResolver,
  createRelayServer,
  normalizeClientIp,
} from "../src/server/relay";
import { cliMeshIdentity } from "../src/server/mesh/client-identity";
import { createMeshAgent } from "../src/server/mesh/agent";
import {
  MeshTunnelClient,
  type MeshWebSocketLike,
} from "../src/shared/mesh/client";

test("E2EE EncryptedChannel rejects tampered ciphertext and replayed frames", async () => {
  const a = await generateEcdhKeypair();
  const b = await generateEcdhKeypair();
  const keyA = await deriveSessionKey(a.privateKeyJwk, b.publicKeyJwk, "net:c:n");
  const keyB = await deriveSessionKey(b.privateKeyJwk, a.publicKeyJwk, "net:c:n");
  const clientChan = new EncryptedChannel(keyA, "client");
  const nodeChan = new EncryptedChannel(keyB, "node");

  const pt = new TextEncoder().encode("hello-scrcpy");
  const ct = await clientChan.encrypt(pt);
  const decrypted = await nodeChan.decrypt(ct);
  expect(new TextDecoder().decode(decrypted)).toBe("hello-scrcpy");

  // Replay rejected
  await expect(nodeChan.decrypt(ct)).rejects.toThrow(/Replayed/);

  // Tamper rejected
  const ct2 = await clientChan.encrypt(pt);
  ct2[ct2.length - 1] ^= 0xff;
  await expect(nodeChan.decrypt(ct2)).rejects.toThrow();
});

test("Invite encoding, proof verification, and mux/relay framing round-trip", async () => {
  const kp = await generateEcdhKeypair();
  const token = encodeInviteToken({
    v: 1,
    networkId: "net-abc",
    nodeId: "node-1",
    nodeName: "Mac Mini",
    nodePubKey: kp.publicKeyJwk,
    secret: "top-secret",
    relays: ["wss://relay.example.com"],
  });
  const decoded = decodeInviteToken(token);
  expect(decoded?.networkId).toBe("net-abc");
  expect(decoded?.relays).toEqual(["wss://relay.example.com"]);
  expect(decodeInviteToken("invalid-token")).toBeNull();

  const proof = await signInviteProof("top-secret", "net-abc", "cli-1");
  expect(await verifyInviteProof("top-secret", "net-abc", "cli-1", proof)).toBe(
    true,
  );
  expect(await verifyInviteProof("wrong", "net-abc", "cli-1", proof)).toBe(
    false,
  );

  const mux = encodeMuxFrame({
    streamId: 7,
    flags: MUX_FLAG_DATA,
    kind: MUX_KIND_ADB,
    payload: new Uint8Array([1, 2, 3, 4]),
  });
  const parsedMux = decodeMuxFrame(mux);
  expect(parsedMux.streamId).toBe(7);
  expect(parsedMux.kind).toBe(MUX_KIND_ADB);
  expect(Array.from(parsedMux.payload)).toEqual([1, 2, 3, 4]);

  const pkt = encodeRelayPacket("node-1", new Uint8Array([9, 8, 7]));
  const parsedPkt = decodeRelayPacket(pkt);
  expect(parsedPkt.peerId).toBe("node-1");
  expect(Array.from(parsedPkt.encryptedPayload)).toEqual([9, 8, 7]);
});

test("cancelled control fragments are discarded before the next message", async () => {
  const buffer = new ControlBuffer();
  let count = 0;
  const received: Uint8Array[] = [];
  const send = async (flags: number, payload: Uint8Array) => {
    count++;
    const full = buffer.accept({ flags, payload, streamId: 0, kind: 0 });
    if (full) received.push(full);
  };
  await buffer.send(new Uint8Array(100_000), send, () => count >= 3);
  const next = new Uint8Array(50_000).fill(7);
  await buffer.send(next, send);
  expect(received).toEqual([next]);
});

test("a failed fragment write cannot contaminate a later message on the same path", async () => {
  const sender = new ControlBuffer();
  const receiver = new ControlBuffer();
  const received: Uint8Array[] = [];
  let writes = 0;
  const write = async (flags: number, payload: Uint8Array) => {
    if (++writes === 2) throw new Error("channel interrupted");
    const full = receiver.accept({ flags, payload, streamId: 0, kind: 0 });
    if (full) received.push(full);
  };
  await expect(sender.send(new Uint8Array(40_000), write)).rejects.toThrow("channel interrupted");
  const next = new Uint8Array(40_000).fill(7);
  await sender.send(next, write);
  expect(received).toEqual([next]);
});

test("End-to-end Relay + MeshAgent + MeshTunnelClient proxies E2EE HTTP and ADB TCP", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "webadb-mesh-e2e-"));
  const prevDir = process.env.WEBADB_DATA_DIR;
  process.env.WEBADB_DATA_DIR = dataDir;

  // 1. Mock local HTTP server on physical machine
  const localApp = express();
  localApp.get("/api/health", (_req, res) =>
    res.json({ status: "ok", deviceCount: 3 }),
  );
  const localHttp = http.createServer(localApp);
  await new Promise<void>((r) => localHttp.listen(0, "127.0.0.1", r));
  const localHttpPort = (localHttp.address() as { port: number }).port;

  // 2. Mock local ADB TCP server on physical machine
  const mockAdb = net.createServer((sock) => {
    sock.on("data", (chunk) => {
      sock.write(Buffer.concat([Buffer.from("OKAY:"), chunk]));
    });
  });
  await new Promise<void>((r) => mockAdb.listen(0, "127.0.0.1", r));
  const mockAdbPort = (mockAdb.address() as { port: number }).port;

  // 3. Self-hosted Relay server
  const relay = createRelayServer({ host: "127.0.0.1", port: 0 });
  const boundRelay = await relay.listen();
  const relayUrl = `ws://127.0.0.1:${boundRelay.port}`;

  // 4. Physical machine MeshAgent connected to Relay
  const agent = createMeshAgent({
    adbHost: "127.0.0.1",
    adbPort: mockAdbPort,
    localWebOrigin: `http://127.0.0.1:${localHttpPort}`,
    initialRelays: [relayUrl],
    nodeName: "MacMini-Office",
  });
  await agent.start();

  // Wait until agent connects to relay
  for (let i = 0; i < 30; i++) {
    const st = await agent.getStatus();
    if (st.relays[0]?.status === "connected") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const status = await agent.getStatus();
  expect(status.relays[0]?.status).toBe("connected");
  expect(status.inviteToken).toBeTruthy();

  // 5. Client races a dead relay + live relay using the invite token
  const invite = decodeInviteToken(status.inviteToken!)!;
  invite.relays = ["ws://127.0.0.1:1", relayUrl];

  let socket: NodeWebSocket;
  const client = new MeshTunnelClient({
    invite,
    wsFactory: (url) => {
      const ws = new NodeWebSocket(url);
      if (new URL(url).origin === relayUrl) socket = ws;
      return ws as unknown as MeshWebSocketLike;
    },
  });

  try {
    const winningRelay = await client.connect(5_000);
    expect(winningRelay).toBe(relayUrl);
    expect(client.listOnlineNodes().some((n) => n.peerId === status.nodeId)).toBe(
      true,
    );

    // E2EE HTTP request through Relay
    const healthRes = await client.request(status.nodeId, "/api/health");
    expect(healthRes.status).toBe(200);
    expect(healthRes.json()).toEqual({ status: "ok", deviceCount: 3 });

    await expect(client.request(status.nodeId, "/api/echo", {
      method: "POST",
      body: new Uint8Array(11 * 1024 * 1024 + 1),
    })).rejects.toThrow(/11 MiB/);

    // E2EE binary ADB TCP stream through Relay
    const connector = client.createAdbConnector(status.nodeId);
    const conn = await connector.connect();
    const writer = conn.writable.getWriter();
    const reader = conn.readable.getReader();
    await writer.write(new TextEncoder().encode("000chost:version"));
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe("OKAY:000chost:version");
    await conn.close();

    // Concurrent multi-chunk (>15,800 B) control requests must not interleave chunks
    const payloadA = "A".repeat(24_000);
    const payloadB = "B".repeat(24_000);
    localApp.post("/api/echo", express.text({ type: "*/*", limit: "1mb" }), (req, res) => {
      res.type("text/plain").send(String(req.body));
    });
    const [resA, resB] = await Promise.all([
      client.request(status.nodeId, "/api/echo", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: payloadA,
      }),
      client.request(status.nodeId, "/api/echo", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: payloadB,
      }),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(new TextDecoder().decode(resA.body)).toBe(payloadA);
    expect(new TextDecoder().decode(resB.body)).toBe(payloadB);

    let posts = 0;
    localApp.post("/api/cancelled", (_req, res) => {
      posts++;
      res.end();
    });
    for (const [body, blockedFrame] of [["short", 1], ["x".repeat(14_000), 2]] as const) {
      const controller = new AbortController();
      let checks = 0;
      Object.defineProperty(socket!, "bufferedAmount", {
        configurable: true,
        get() {
          if (++checks !== blockedFrame) return 0;
          queueMicrotask(() => controller.abort());
          return 5 * 1024 * 1024;
        },
      });
      try {
        await expect(client.request(status.nodeId, "/api/cancelled", {
          method: "POST", body, signal: controller.signal, timeoutMs: 1000,
        })).rejects.toThrow(/abort/i);
      } finally {
        Reflect.deleteProperty(socket!, "bufferedAmount");
      }
      const next = await client.request(status.nodeId, "/api/echo", {
        method: "POST", headers: { "Content-Type": "text/plain" }, body: payloadB,
      });
      expect(new TextDecoder().decode(next.body)).toBe(payloadB);
      expect(posts).toBe(0);
    }

    const slowStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    localApp.get("/api/slow", async (_req, res) => {
      slowStarted.resolve();
      await release.promise;
      res.end();
    });
    const slow = client.request(status.nodeId, "/api/slow");
    await slowStarted.promise;
    try {
      expect((await client.request(status.nodeId, "/api/health", { timeoutMs: 1000 })).status).toBe(200);
    } finally {
      release.resolve();
      await slow;
    }

    const clients = await Promise.all([1, 2].map(async () =>
      new MeshTunnelClient({ invite, ...await cliMeshIdentity(invite.networkId) }),
    ));
    try {
      await Promise.all(clients.map(async (cli) => {
        await cli.connect();
        await cli.request(status.nodeId, "/api/health");
      }));
      const members = (await agent.getStatus()).members.filter(m => m.peerId.startsWith("cli-key-"));
      expect(members).toHaveLength(1);
      expect((await agent.getStatus()).connectedClients).toBe(3);
      await agent.revokeMember(members[0]!.peerId);
      expect((await agent.getStatus()).connectedClients).toBe(1);
    } finally {
      for (const cli of clients) cli.close();
    }

    // Reconnecting with the same long-term clientId/keypair succeeds with fresh session keys
    client.close();
    await client.connect(5_000);
    const afterReconnect = await client.request(status.nodeId, "/api/health");
    expect(afterReconnect.status).toBe(200);
    expect(afterReconnect.json()).toEqual({ status: "ok", deviceCount: 3 });

    // Mismatched invited nodePubKey must be rejected before establishing a session
    const fakeKeypair = await generateEcdhKeypair();
    const badClient = new MeshTunnelClient({
      invite: { ...invite, nodePubKey: fakeKeypair.publicKeyJwk },
      wsFactory: (url) => new NodeWebSocket(url) as unknown as MeshWebSocketLike,
    });
    try {
      await badClient.connect(5_000);
      await expect(
        badClient.request(status.nodeId, "/api/health"),
      ).rejects.toThrow(/公钥/);
    } finally {
      badClient.close();
    }
  } finally {
    client.close();
    agent.close();
    await relay.close();
    await new Promise<void>((r) => localHttp.close(() => r()));
    await new Promise<void>((r) => mockAdb.close(() => r()));
    if (prevDir === undefined) delete process.env.WEBADB_DATA_DIR;
    else process.env.WEBADB_DATA_DIR = prevDir;
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("console unbinds only the authenticated account's current network", async () => {
  const previous = process.env.WEBADB_DATA_DIR;
  const dir = await mkdtemp(join(tmpdir(), "webadb-console-"));
  process.env.WEBADB_DATA_DIR = dir;
  const relay = createRelayServer({ host: "127.0.0.1", port: 0 });
  try {
    const { port } = await relay.listen();
    const url = `http://127.0.0.1:${port}/auth`;
    const setup = await fetch(url + "/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: crypto.randomUUID(), setupToken: process.env.WEBADB_SETUP_TOKEN }),
    });
    expect(setup.status).toBe(200);
    const cookie = setup.headers.get("set-cookie")!.split(";")[0];
    const network = async () => (await fetch(url + "/network", { headers: { cookie } })).json();
    const unbind = (networkId: string, session = cookie) => fetch(url + "/network", {
      method: "DELETE",
      headers: { cookie: session, "Content-Type": "application/json" },
      body: JSON.stringify({ networkId }),
    });
    const { networkId } = await network();
    expect((await unbind(networkId, "")).status).toBe(401);
    expect((await unbind("stale")).status).toBe(409);
    expect((await unbind(networkId)).status).toBe(200);
    expect((await network()).networkId).not.toBe(networkId);
  } finally {
    await relay.close();
    if (previous === undefined) delete process.env.WEBADB_DATA_DIR;
    else process.env.WEBADB_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("MeshRoster prevents same-seq grant from overwriting revoke and rejects malformed RelayRoom control frames", async () => {
  const signing = await generateSigningKeypair();
  const roster = new MeshRoster("net-test");

  const revokeRec = await signRosterRecord(
    {
      v: 1,
      kind: "revoke",
      networkId: "net-test",
      seq: 5,
      peerId: "cli-1",
      role: "client",
      name: "cli-1",
      issuedAt: Date.now(),
      issuedBy: "node-1",
      issuerPubKey: signing.publicKeyJwk,
    },
    signing.privateKeyJwk,
  );
  const sameSeqGrant = await signRosterRecord(
    {
      v: 1,
      kind: "grant",
      networkId: "net-test",
      seq: 5,
      peerId: "cli-1",
      role: "client",
      name: "cli-1",
      issuedAt: Date.now(),
      issuedBy: "node-1",
      issuerPubKey: signing.publicKeyJwk,
    },
    signing.privateKeyJwk,
  );
  expect(await roster.apply(revokeRec)).toBe(true);
  expect(roster.isRevoked("cli-1")).toBe(true);
  expect(await roster.apply(sameSeqGrant)).toBe(true);
  expect(roster.isRevoked("cli-1")).toBe(true);
  expect(roster.isGranted("cli-1")).toBe(false);

  // RelayRoom must validate non-object JSON and non-string register fields without throwing
  const room = new RelayHub();
  const errors: string[] = [];
  const fakeSocket: RelaySocket = {
    sendText: (text) => errors.push(text),
    sendBinary: () => undefined,
    close: () => undefined,
  };
  expect(() => room.handleText(fakeSocket, "null")).not.toThrow();
  expect(() => room.handleText(fakeSocket, "123")).not.toThrow();
  expect(() =>
    room.handleText(
      fakeSocket,
      JSON.stringify({
        type: "register",
        networkId: "net-1",
        peerId: "p-1",
        role: "client",
        name: 12345,
        pubKey: { kty: "EC" },
      }),
    ),
  ).not.toThrow();
  expect(errors.length).toBe(3);

  // CLI --no-restart boolean flag
  const parsed = parseCliArgs(["update-node", "--no-restart"]);
  expect(parsed.flags.has("no-restart")).toBe(true);
});

test("Worker /nearby discovers nodes registered in name-isolated Durable Object rooms and cleans up on disconnect", async () => {
  type Listener = (ev?: any) => void;
  class MockCfSocket {
    peer!: MockCfSocket;
    private listeners = new Map<string, Listener[]>();
    accepted = false;
    closed = false;
    accept() {
      this.accepted = true;
    }
    send(data: string | ArrayBuffer | Uint8Array) {
      if (this.closed || this.peer.closed) return;
      for (const fn of this.peer.listeners.get("message") ?? []) {
        fn({ data });
      }
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      for (const fn of this.listeners.get("close") ?? []) fn();
      if (!this.peer.closed) {
        this.peer.closed = true;
        for (const fn of this.peer.listeners.get("close") ?? []) fn();
      }
    }
    addEventListener(event: string, listener: Listener) {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    }
  }

  let lastClientSocket: MockCfSocket | null = null;
  const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
  (globalThis as Record<string, unknown>).WebSocketPair = class {
    0: MockCfSocket;
    1: MockCfSocket;
    constructor() {
      const client = new MockCfSocket();
      const server = new MockCfSocket();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
      lastClientSocket = client;
    }
  };

  try {
    // Simulate Cloudflare Durable Objects isolated strictly by name, with persistent DO storage
    const rooms = new Map<string, MeshRoom>();
    const storageByRoom = new Map<string, Map<string, unknown>>();
    const makeState = (roomName: string) => {
      let store = storageByRoom.get(roomName);
      if (!store) {
        store = new Map<string, unknown>();
        storageByRoom.set(roomName, store);
      }
      return {
        blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
        storage: {
          get: async <T = unknown>(key: string) => store.get(key) as T | undefined,
          put: async (key: string, value: unknown) => {
            store.set(key, value);
          },
          delete: async (key: string) => store.delete(key),
          list: async <T = unknown>(options?: { prefix?: string }) => {
            const out = new Map<string, T>();
            const prefix = options?.prefix ?? "";
            for (const [k, v] of store.entries()) {
              if (!prefix || k.startsWith(prefix)) {
                out.set(k, v as T);
              }
            }
            return out;
          },
        },
      };
    };
    const env = {
      MESH_ROOM: {
        idFromName(name: string) {
          return name;
        },
        get(id: unknown): Pick<MeshRoom, "fetch"> {
          const key = String(id);
          let room = rooms.get(key);
          if (!room) {
            room = new MeshRoom(makeState(key), env);
            rooms.set(key, room);
          }
          return room;
        },
      },
    };

    const nodeIp = "203.0.113.42";
    const keypair = await generateEcdhKeypair();

    // 1. Open node WS through Worker entrypoint -> routes to DO "net:fixture"
    const wsReq = new Request("https://relay.example.com/ws?network=fixture", {
      headers: {
        Upgrade: "websocket",
        "CF-Connecting-IP": nodeIp,
      },
    });
    const wsRes = await workerEntry.fetch(wsReq, env);
    expect(wsRes.status).toBe(101);
    expect(rooms.has("net:fixture")).toBe(true);
    expect(lastClientSocket).not.toBeNull();
    const firstNodeSocket = lastClientSocket!;

    // 2. Register node over the WS
    const received: string[] = [];
    firstNodeSocket.addEventListener("message", (ev: { data: string }) => {
      received.push(ev.data);
    });
    firstNodeSocket.send(
      JSON.stringify({
        type: "register",
        networkId: "fixture",
        peerId: "node-fixture-1",
        role: "node",
        name: "Lab Node",
        pubKey: keypair.publicKeyJwk,
      }),
    );
    // Allow microtasks for DO-to-DO /_nearby/register sync to flush
    await new Promise((r) => setTimeout(r, 20));
    expect(received.some((m) => m.includes('"type":"registered"'))).toBe(true);

    // 3. Query /nearby from the SAME IP through Worker entrypoint -> routes to DO "global:reach"
    const nearbyRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    expect(nearbyRes.status).toBe(200);
    expect(rooms.has("global:reach")).toBe(true);
    const nearbyBody = (await nearbyRes.json()) as {
      nodes: Array<{ networkId: string; nodeId: string; name: string }>;
    };
    expect(nearbyBody.nodes).toHaveLength(1);
    expect(nearbyBody.nodes[0]).toMatchObject({
      networkId: "fixture",
      nodeId: "node-fixture-1",
      name: "Lab Node",
    });

    // 4. Simulate idle eviction of "global:reach" DO while "net:fixture" WS stays alive
    rooms.delete("global:reach");
    const afterEvictRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    const afterEvictBody = (await afterEvictRes.json()) as {
      nodes: Array<{ networkId: string; nodeId: string; name: string }>;
    };
    expect(afterEvictBody.nodes).toHaveLength(1);
    expect(afterEvictBody.nodes[0]).toMatchObject({
      networkId: "fixture",
      nodeId: "node-fixture-1",
      name: "Lab Node",
    });

    // 5. Query /nearby from a DIFFERENT IP -> must NOT see the node
    const otherIpRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": "198.51.100.99" },
      }),
      env,
    );
    const otherIpBody = (await otherIpRes.json()) as { nodes: unknown[] };
    expect(otherIpBody.nodes).toEqual([]);

    // 6. Replacing the node peerId with a client session unregisters the old node
    const wsRes2 = await workerEntry.fetch(wsReq, env);
    expect(wsRes2.status).toBe(101);
    const replacingClientSocket = lastClientSocket!;
    replacingClientSocket.send(
      JSON.stringify({
        type: "register",
        networkId: "fixture",
        peerId: "node-fixture-1",
        role: "client",
        name: "Console Client",
        pubKey: keypair.publicKeyJwk,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    rooms.delete("global:reach");
    const afterReplaceRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    const afterReplaceBody = (await afterReplaceRes.json()) as { nodes: unknown[] };
    expect(afterReplaceBody.nodes).toEqual([]);

    // 7. Re-register as node, then close WS -> /nearby must be cleaned up from memory & storage
    const wsRes3 = await workerEntry.fetch(wsReq, env);
    expect(wsRes3.status).toBe(101);
    const secondNodeSocket = lastClientSocket!;
    secondNodeSocket.send(
      JSON.stringify({
        type: "register",
        networkId: "fixture",
        peerId: "node-fixture-1",
        role: "node",
        name: "Lab Node",
        pubKey: keypair.publicKeyJwk,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    secondNodeSocket.close();
    await new Promise((r) => setTimeout(r, 20));
    rooms.delete("global:reach");
    const afterCloseRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    const afterCloseBody = (await afterCloseRes.json()) as { nodes: unknown[] };
    expect(afterCloseBody.nodes).toEqual([]);

    // 8. Rapid node -> client -> node replacement with delayed /_nearby/unregister must not erase the new node
    const originalGlobalGet = env.MESH_ROOM.get.bind(env.MESH_ROOM);
    let delayNextUnregister = false;
    env.MESH_ROOM.get = (id: unknown) => {
      const room = originalGlobalGet(id);
      if (String(id) !== "global:reach") return room;
      return {
        fetch: async (req: Request) => {
          if (delayNextUnregister && new URL(req.url).pathname === "/_nearby/unregister") {
            delayNextUnregister = false;
            await new Promise((r) => setTimeout(r, 40));
          }
          return room.fetch(req);
        },
      };
    };

    const wsResA = await workerEntry.fetch(wsReq, env);
    expect(wsResA.status).toBe(101);
    const nodeSocketA = lastClientSocket!;
    nodeSocketA.send(
      JSON.stringify({
        type: "register",
        networkId: "fixture",
        peerId: "node-race-1",
        role: "node",
        name: "Node A",
        pubKey: keypair.publicKeyJwk,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    delayNextUnregister = true;
    const wsResB = await workerEntry.fetch(wsReq, env);
    expect(wsResB.status).toBe(101);
    const clientSocketB = lastClientSocket!;
    clientSocketB.send(
      JSON.stringify({
        type: "register",
        networkId: "fixture",
        peerId: "node-race-1",
        role: "client",
        name: "Client B",
        pubKey: keypair.publicKeyJwk,
      }),
    );

    // Immediately replace client B with node C while unregister is in flight
    const wsResC = await workerEntry.fetch(wsReq, env);
    expect(wsResC.status).toBe(101);
    const nodeSocketC = lastClientSocket!;
    nodeSocketC.send(
      JSON.stringify({
        type: "register",
        networkId: "fixture",
        peerId: "node-race-1",
        role: "node",
        name: "Node C",
        pubKey: keypair.publicKeyJwk,
      }),
    );

    await new Promise((r) => setTimeout(r, 80));
    const afterRaceRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    const afterRaceBody = (await afterRaceRes.json()) as {
      nodes: Array<{ networkId: string; nodeId: string; name: string }>;
    };
    expect(afterRaceBody.nodes).toHaveLength(1);
    expect(afterRaceBody.nodes[0]).toMatchObject({
      networkId: "fixture",
      nodeId: "node-race-1",
      name: "Node C",
    });

    // 9. Transient /_nearby/unregister failure (throw + 503) retries and eventually cleans up storage
    let failUnregisterCount = 2;
    env.MESH_ROOM.get = (id: unknown) => {
      const room = originalGlobalGet(id);
      if (String(id) !== "global:reach") return room;
      return {
        fetch: async (req: Request) => {
          if (failUnregisterCount > 0 && new URL(req.url).pathname === "/_nearby/unregister") {
            failUnregisterCount -= 1;
            if (failUnregisterCount === 1) {
              throw new Error("Simulated transient DO RPC failure");
            }
            return new Response("Service Unavailable", { status: 503 });
          }
          return room.fetch(req);
        },
      };
    };

    nodeSocketC.close();
    // Backoff retries: 50ms + 100ms -> should succeed within ~250ms
    await new Promise((r) => setTimeout(r, 260));
    expect(failUnregisterCount).toBe(0);
    env.MESH_ROOM.get = originalGlobalGet;
    rooms.delete("global:reach");
    const afterRetryRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    const afterRetryBody = (await afterRetryRes.json()) as { nodes: unknown[] };
    expect(afterRetryBody.nodes).toEqual([]);
  } finally {
    if (origWebSocketPair === undefined) {
      delete (globalThis as Record<string, unknown>).WebSocketPair;
    } else {
      (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
    }
  }
});

test("Worker /nearby expires stale records after TTL and renews TTL on node ping heartbeat", async () => {
  class MockSocket {
    peer: MockSocket | null = null;
    closed = false;
    private listeners = new Map<string, Array<(ev: unknown) => void>>();

    accept() {}
    send(data: string | ArrayBuffer | Uint8Array) {
      if (this.closed || !this.peer || this.peer.closed) return;
      for (const fn of this.peer.listeners.get("message") ?? []) {
        fn({ data });
      }
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      for (const fn of this.listeners.get("close") ?? []) fn({});
      if (this.peer && !this.peer.closed) {
        this.peer.closed = true;
        for (const fn of this.peer.listeners.get("close") ?? []) fn({});
      }
    }
    addEventListener(event: string, listener: (ev: unknown) => void) {
      let arr = this.listeners.get(event);
      if (!arr) {
        arr = [];
        this.listeners.set(event, arr);
      }
      arr.push(listener);
    }
  }

  let lastClientSocket: MockSocket | null = null;
  const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
  (globalThis as Record<string, unknown>).WebSocketPair = class {
    0: MockSocket;
    1: MockSocket;
    constructor() {
      const client = new MockSocket();
      const server = new MockSocket();
      client.peer = server;
      server.peer = client;
      this[0] = client;
      this[1] = server;
      lastClientSocket = client;
    }
  };

  try {
    const rooms = new Map<string, MeshRoom>();
    const storageByRoom = new Map<string, Map<string, unknown>>();
    const makeState = (roomName: string) => {
      let store = storageByRoom.get(roomName);
      if (!store) {
        store = new Map<string, unknown>();
        storageByRoom.set(roomName, store);
      }
      return {
        blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
        storage: {
          get: async <T = unknown>(key: string) => store.get(key) as T | undefined,
          put: async (key: string, value: unknown) => {
            store.set(key, value);
          },
          delete: async (key: string) => store.delete(key),
          list: async <T = unknown>(options?: { prefix?: string }) => {
            const out = new Map<string, T>();
            const prefix = options?.prefix ?? "";
            for (const [k, v] of store.entries()) {
              if (!prefix || k.startsWith(prefix)) {
                out.set(k, v as T);
              }
            }
            return out;
          },
        },
      };
    };
    const roomOptions = {
      nearbyTtlMs: 90,
      nearbyHeartbeatIntervalMs: 25,
      nearbySyncRetryBaseMs: 15,
    };
    const env = {
      MESH_ROOM: {
        idFromName(name: string) {
          return name;
        },
        get(id: unknown) {
          const key = String(id);
          let room = rooms.get(key);
          if (!room) {
            room = new MeshRoom(makeState(key), env, roomOptions);
            rooms.set(key, room);
          }
          return room;
        },
      },
    };

    const nodeIp = "203.0.113.88";
    const keypair = await generateEcdhKeypair();
    const wsRes = await workerEntry.fetch(
      new Request("https://relay.example.com/ws?network=ttl-net", {
        headers: { Upgrade: "websocket", "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    expect(wsRes.status).toBe(101);
    const nodeSocket = lastClientSocket!;
    nodeSocket.send(
      JSON.stringify({
        type: "register",
        networkId: "ttl-net",
        peerId: "node-ttl-1",
        role: "node",
        name: "TTL Node",
        pubKey: keypair.publicKeyJwk,
      }),
    );
    await new Promise((r) => setTimeout(r, 45));

    // Ping refreshes TTL before original 90ms window elapses
    nodeSocket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
    await new Promise((r) => setTimeout(r, 60));
    const renewedRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    const renewedBody = (await renewedRes.json()) as {
      nodes: Array<{ nodeId: string }>;
    };
    expect(renewedBody.nodes).toHaveLength(1);
    expect(renewedBody.nodes[0]?.nodeId).toBe("node-ttl-1");

    // Simulate Relay crash (drop net:ttl-net without sending close/unregister) and wait past TTL
    rooms.delete("net:ttl-net");
    await new Promise((r) => setTimeout(r, 110));
    rooms.delete("global:reach");
    const expiredRes = await workerEntry.fetch(
      new Request("https://relay.example.com/nearby", {
        headers: { "CF-Connecting-IP": nodeIp },
      }),
      env,
    );
    const expiredBody = (await expiredRes.json()) as { nodes: unknown[] };
    expect(expiredBody.nodes).toEqual([]);
    // Verify expired key was purged from DO storage on restore/prune
    const globalStore = storageByRoom.get("global:reach");
    expect(globalStore?.size ?? 0).toBe(0);
  } finally {
    if (origWebSocketPair === undefined) {
      delete (globalThis as Record<string, unknown>).WebSocketPair;
    } else {
      (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
    }
  }
});

test("toUpstreamWsUrl keeps query parameters separate from pathname", () => {
  const wsUrl = new URL(
    toUpstreamWsUrl("https://node.example.com/sub/", "/ws/microphone", "?sessionId=abc&shared=1"),
  );
  expect(wsUrl.protocol).toBe("wss:");
  expect(wsUrl.pathname).toBe("/sub/ws/microphone");
  expect(wsUrl.searchParams.get("sessionId")).toBe("abc");
  expect(wsUrl.searchParams.get("shared")).toBe("1");

  const withoutLeadingQ = new URL(
    toUpstreamWsUrl("http://127.0.0.1:3000/?stale=1", "/ws/microphone", "sessionId=xyz"),
  );
  expect(withoutLeadingQ.protocol).toBe("ws:");
  expect(withoutLeadingQ.pathname).toBe("/ws/microphone");
  expect(withoutLeadingQ.searchParams.get("sessionId")).toBe("xyz");
  expect(withoutLeadingQ.searchParams.get("stale")).toBeNull();
});

test("createClientIpResolver enforces trusted proxies and safely walks multi-hop X-Forwarded-For", () => {
  // 1. Default (no trusted proxies): ignores forged X-Forwarded-For and normalizes IPv4-mapped IPv6
  const directOnly = createClientIpResolver([]);
  expect(
    directOnly.resolveClientIp({
      socket: { remoteAddress: "::ffff:198.51.100.5" },
      headers: { "x-forwarded-for": "203.0.113.10" },
    }),
  ).toBe("198.51.100.5");

  // 2. Configured trusted proxies (IPv4, IPv6, CIDR)
  const withProxies = createClientIpResolver([
    "127.0.0.1",
    "::1",
    "10.0.0.0/8",
    "fd00::/8",
  ]);

  // Untrusted direct peer cannot spoof X-Forwarded-For
  expect(
    withProxies.resolveClientIp({
      socket: { remoteAddress: "192.0.2.50" },
      headers: { "x-forwarded-for": "203.0.113.10" },
    }),
  ).toBe("192.0.2.50");

  // Single trusted proxy forwards real client IP
  expect(
    withProxies.resolveClientIp({
      socket: { remoteAddress: "::ffff:127.0.0.1" },
      headers: { "x-forwarded-for": "203.0.113.10" },
    }),
  ).toBe("203.0.113.10");

  // Multi-hop with client-forged leftmost prefix: walks right-to-left past trusted 10.0.0.5
  expect(
    withProxies.resolveClientIp({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "198.51.100.99, 203.0.113.10, 10.0.0.5" },
    }),
  ).toBe("203.0.113.10");

  // IPv6 trusted proxy CIDR + canonical IPv6 client normalization
  expect(
    withProxies.resolveClientIp({
      socket: { remoteAddress: "fd12::1" },
      headers: { "x-forwarded-for": "2001:0db8:0000:0000:0000:0000:0000:0001" },
    }),
  ).toBe("2001:db8::1");
  expect(normalizeClientIp("0000:0000:0000:0000:0000:0000:0000:0001")).toBe("::1");

  // Missing, blank, or malformed/trailing-comma X-Forwarded-For falls back safely
  expect(
    withProxies.resolveClientIp({
      socket: { remoteAddress: "127.0.0.1" },
      headers: {},
    }),
  ).toBe("127.0.0.1");
  expect(
    withProxies.resolveClientIp({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "   " },
    }),
  ).toBe("127.0.0.1");
  expect(
    withProxies.resolveClientIp({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "203.0.113.10, not-an-ip" },
    }),
  ).toBe("127.0.0.1");
  expect(
    withProxies.resolveClientIp({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "203.0.113.10, " },
    }),
  ).toBe("127.0.0.1");

  // Invalid CIDR config fails fast
  expect(() => createClientIpResolver(["not-an-ip"])).toThrow();
  expect(() => createClientIpResolver(["10.0.0.0/33"])).toThrow();
});

test("Self-hosted Relay unifies HTTP /nearby and WS registration IP resolution with trusted proxies", async () => {
  const keypair = await generateEcdhKeypair();

  const registerWsNode = async (
    port: number,
    nodeId: string,
    name: string,
    headers?: Record<string, string>,
  ) => {
    const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/ws?network=lan`, {
      headers,
    });
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.once("open", () => resolveOpen());
      ws.once("error", rejectOpen);
    });
    const registered = new Promise<void>((resolveReg) => {
      ws.on("message", (data) => {
        if (String(data).includes('"type":"registered"')) resolveReg();
      });
    });
    ws.send(
      JSON.stringify({
        type: "register",
        networkId: "lan",
        peerId: nodeId,
        role: "node",
        name,
        pubKey: keypair.publicKeyJwk,
      }),
    );
    await registered;
    return ws;
  };

  // A. Direct / unconfigured trustedProxies: forged X-Forwarded-For is ignored on both WS and HTTP
  const directRelay = createRelayServer({
    host: "127.0.0.1",
    port: 0,
    trustedProxies: [],
  });
  const directBound = await directRelay.listen();
  // Seed a remote-IP node directly in hub to verify a direct client cannot spoof its IP via /nearby
  const foreignSock: RelaySocket = {
    sendText: () => {},
    sendBinary: () => {},
    close: () => {},
  };
  directRelay.hub.setSocketIp(foreignSock, "203.0.113.10");
  directRelay.hub.handleText(
    foreignSock,
    JSON.stringify({
      type: "register",
      networkId: "lan",
      peerId: "foreign-node",
      role: "node",
      name: "Foreign Node",
      pubKey: keypair.publicKeyJwk,
    }),
  );

  const directWs = await registerWsNode(directBound.port, "direct-node", "Direct Node", {
    "X-Forwarded-For": "203.0.113.10",
  });
  try {
    // WS registration must NOT have been placed under forged IP 203.0.113.10
    expect(
      directRelay.hub.listNearbyNodes("203.0.113.10").map((n) => n.nodeId),
    ).toEqual(["foreign-node"]);
    expect(
      directRelay.hub.listNearbyNodes("127.0.0.1").map((n) => n.nodeId),
    ).toEqual(["direct-node"]);

    // HTTP /nearby with forged X-Forwarded-For must NOT discover foreign-node
    const spoofedRes = await fetch(`http://127.0.0.1:${directBound.port}/nearby`, {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    const spoofedBody = (await spoofedRes.json()) as {
      nodes: Array<{ nodeId: string }>;
    };
    expect(spoofedBody.nodes.map((n) => n.nodeId)).toEqual(["direct-node"]);
  } finally {
    directWs.close();
    await directRelay.close();
  }

  // B. Untrusted proxy configured (only 10.0.0.0/8 trusted; direct 127.0.0.1 is NOT trusted)
  const untrustedRelay = createRelayServer({
    host: "127.0.0.1",
    port: 0,
    trustedProxies: ["10.0.0.0/8"],
  });
  const untrustedBound = await untrustedRelay.listen();
  const untrustedWs = await registerWsNode(
    untrustedBound.port,
    "untrusted-node",
    "Untrusted Peer Node",
    { "X-Forwarded-For": "203.0.113.20" },
  );
  try {
    expect(untrustedRelay.hub.listNearbyNodes("203.0.113.20")).toEqual([]);
    expect(
      untrustedRelay.hub.listNearbyNodes("127.0.0.1").map((n) => n.nodeId),
    ).toEqual(["untrusted-node"]);
  } finally {
    untrustedWs.close();
    await untrustedRelay.close();
  }

  // C. Trusted proxy configured (127.0.0.1 + 10.0.0.0/8): multi-hop XFF works safely across WS & HTTP
  const proxiedRelay = createRelayServer({
    host: "127.0.0.1",
    port: 0,
    trustedProxies: ["127.0.0.1", "10.0.0.0/8"],
  });
  const proxiedBound = await proxiedRelay.listen();
  const proxiedWs = await registerWsNode(
    proxiedBound.port,
    "proxied-node",
    "Proxied Node",
    {
      // Client spoofed 198.51.100.99; real client is 203.0.113.30 behind trusted hop 10.0.0.4
      "X-Forwarded-For": "198.51.100.99, 203.0.113.30, 10.0.0.4",
    },
  );
  try {
    // Matching real client IP discovers the node
    const matchRes = await fetch(`http://127.0.0.1:${proxiedBound.port}/nearby`, {
      headers: { "X-Forwarded-For": "203.0.113.30" },
    });
    const matchBody = (await matchRes.json()) as {
      nodes: Array<{ nodeId: string }>;
    };
    expect(matchBody.nodes.map((n) => n.nodeId)).toEqual(["proxied-node"]);

    // Forged leftmost IP does NOT match
    const forgedLeftRes = await fetch(`http://127.0.0.1:${proxiedBound.port}/nearby`, {
      headers: { "X-Forwarded-For": "198.51.100.99" },
    });
    const forgedLeftBody = (await forgedLeftRes.json()) as { nodes: unknown[] };
    expect(forgedLeftBody.nodes).toEqual([]);

    // Different client IP does NOT match
    const otherRes = await fetch(`http://127.0.0.1:${proxiedBound.port}/nearby`, {
      headers: { "X-Forwarded-For": "198.51.100.50" },
    });
    const otherBody = (await otherRes.json()) as { nodes: unknown[] };
    expect(otherBody.nodes).toEqual([]);

    // Missing or invalid X-Forwarded-For falls back to 127.0.0.1 and does NOT leak 203.0.113.30's node
    const missingRes = await fetch(`http://127.0.0.1:${proxiedBound.port}/nearby`);
    expect(((await missingRes.json()) as { nodes: unknown[] }).nodes).toEqual([]);
    const invalidRes = await fetch(`http://127.0.0.1:${proxiedBound.port}/nearby`, {
      headers: { "X-Forwarded-For": "203.0.113.30, invalid-hop" },
    });
    expect(((await invalidRes.json()) as { nodes: unknown[] }).nodes).toEqual([]);
  } finally {
    proxiedWs.close();
    await proxiedRelay.close();
  }
});
