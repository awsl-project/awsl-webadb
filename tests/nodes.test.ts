import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import WebSocket, { WebSocketServer } from "ws";

import {
  LOCAL_NODE_ID,
  nodeApiPath,
  nodeWsAdbPath,
  normalizeNodeUrl,
  scopedDeviceKey,
} from "../src/shared/nodes";
import { reconcileSelection } from "../src/web/lib/device-selection";
import { createNodeRegistry, matchesNodeToken } from "../src/server/node-registry";
import type { DeviceRecord } from "../src/web/types";

const device = (
  serial: string,
  transportId: bigint,
  nodeId = LOCAL_NODE_ID,
): DeviceRecord => ({
  serial,
  transportId,
  nodeId,
  nodeName: nodeId,
  state: "device",
  authenticating: false,
});

test("node path and URL helpers preserve local paths and isolate remote nodes", () => {
  expect(nodeApiPath("local", "/api/apps")).toBe("/api/apps");
  expect(nodeApiPath("mac-mini", "/api/apps")).toBe(
    "/api/nodes/mac-mini/api/apps",
  );
  expect(nodeWsAdbPath("local")).toBe("/ws/adb");
  expect(nodeWsAdbPath("mac-mini")).toBe("/ws/nodes/mac-mini/adb");
  expect(scopedDeviceKey("local", "ABC")).toBe("ABC");
  expect(scopedDeviceKey("mac-mini", "ABC")).toBe("mac-mini:ABC");

  expect(normalizeNodeUrl("192.168.1.10:3000/")).toBe(
    "http://192.168.1.10:3000",
  );
  expect(normalizeNodeUrl("https://node.example.com/base///")).toBe(
    "https://node.example.com/base",
  );
  expect(normalizeNodeUrl("ftp://192.168.1.10:3000")).toBeNull();
  expect(normalizeNodeUrl("http://user:pass@192.168.1.10:3000")).toBeNull();
});

test("reconcileSelection isolates identical serials and transportIds across different nodes", () => {
  const localPhone = device("emulator-5554", 1n, "local");
  const remotePhone = device("emulator-5554", 1n, "rig-2");

  const picked = reconcileSelection([localPhone, remotePhone], remotePhone);
  expect(picked?.nodeId).toBe("rig-2");
  expect(picked?.serial).toBe("emulator-5554");
  expect(picked?.transportId).toBe(1n);

  const empty = reconcileSelection([], picked);
  expect(empty?.nodeId).toBe("rig-2");
  const afterRemoteDisconnect = reconcileSelection([localPhone], empty);
  expect(afterRemoteDisconnect?.nodeId).toBe("rig-2");
  expect(afterRemoteDisconnect?.transportId).toBeUndefined();

  const afterRemoteReconnect = reconcileSelection(
    [localPhone, device("emulator-5554", 5n, "rig-2")],
    afterRemoteDisconnect,
  );
  expect(afterRemoteReconnect?.nodeId).toBe("rig-2");
  expect(afterRemoteReconnect?.transportId).toBe(5n);
});

test("matchesNodeToken validates Bearer tokens strictly", () => {
  expect(
    matchesNodeToken({ authorization: "Bearer secret-123" }, "secret-123"),
  ).toBe(true);
  expect(
    matchesNodeToken({ authorization: "Bearer wrong" }, "secret-123"),
  ).toBe(false);
  expect(matchesNodeToken({}, "secret-123")).toBe(false);
  expect(matchesNodeToken({ authorization: "Bearer secret-123" }, "")).toBe(
    false,
  );
});

test("nodeRegistry persists nodes and proxies HTTP and binary ADB WebSocket traffic", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "webadb-nodes-test-"));
  const previousDataDir = process.env.WEBADB_DATA_DIR;
  process.env.WEBADB_DATA_DIR = dataDir;

  const expectedToken = "rig-secret-token";
  const remoteApp = express();
  remoteApp.use("/api", (req, res, next) => {
    if (!matchesNodeToken(req.headers, expectedToken)) {
      res.status(403).json({ message: "forbidden" });
      return;
    }
    next();
  });
  remoteApp.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      adbServer: "127.0.0.1:5037",
      versionHex: "00000029",
      deviceCount: 2,
    });
  });
  remoteApp.get("/api/ping", (req, res) => {
    res.json({ ok: true, q: req.query.v });
  });

  remoteApp.post(["/api/system-camera/frame", "/api/system-camera/rtc"], (req, res) => {
    res.sendStatus(req.headers["x-source-id"] === "active" ? 200 : 409);
  });
  const remoteServer = http.createServer(remoteApp);
  const remoteWss = new WebSocketServer({ noServer: true });
  remoteServer.on("upgrade", (req, socket, head) => {
    if (
      req.url !== "/ws/adb" ||
      !matchesNodeToken(req.headers, expectedToken)
    ) {
      socket.destroy();
      return;
    }
    remoteWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (data, isBinary) => {
        if (isBinary) ws.send(Buffer.concat([Buffer.from("echo:"), Buffer.from(data as Buffer)]), { binary: true });
      });
    });
  });

  await new Promise<void>((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
  const remotePort = (remoteServer.address() as { port: number }).port;
  const remoteUrl = `http://127.0.0.1:${remotePort}`;

  const registry = createNodeRegistry({
    localName: "hub-local",
    getLocalHealth: async () => ({
      status: "ok",
      adbServer: "127.0.0.1:5037",
      deviceCount: 1,
    }),
  });

  const hubApp = express();
  hubApp.use("/api/nodes/:nodeId/api", (req, res) => {
    void registry.proxyHttpRequest(req.params.nodeId, `/api${req.url}`, req, res);
  });
  const hubServer = http.createServer(hubApp);
  const hubWss = new WebSocketServer({ noServer: true });
  hubServer.on("upgrade", (req, socket, head) => {
    const m = /^\/ws\/nodes\/([^/]+)\/adb$/.exec(req.url ?? "");
    if (!m) {
      socket.destroy();
      return;
    }
    hubWss.handleUpgrade(req, socket, head, (ws) => {
      void registry.proxyAdbWebSocket(m[1], ws);
    });
  });
  await new Promise<void>((resolve) => hubServer.listen(0, "127.0.0.1", resolve));
  const hubPort = (hubServer.address() as { port: number }).port;

  try {
    const added = await registry.addNode({
      name: "Linux Rig",
      url: remoteUrl,
      token: expectedToken,
    });
    expect(added.status).toBe("online");
    expect(added.deviceCount).toBe(2);

    const nodes = await registry.listNodes();
    expect(nodes.length).toBe(2);
    expect(nodes[0].id).toBe("local");
    expect(nodes[1].id).toBe(added.id);

    const proxiedRes = await fetch(
      `http://127.0.0.1:${hubPort}/api/nodes/${added.id}/api/ping?v=42`,
    );
    expect(proxiedRes.status).toBe(200);
    expect(await proxiedRes.json()).toEqual({ ok: true, q: "42" });

    for (const route of ["frame", "rtc"])
      for (const source of ["active", "stale"]) {
        const reply = await fetch(
          `http://127.0.0.1:${hubPort}/api/nodes/${added.id}/api/system-camera/${route}?transportId=1`,
          { method: "POST", headers: { "X-Source-Id": source } },
        );
        expect(reply.status).toBe(source === "active" ? 200 : 409);
      }

    const wsReply = await new Promise<Buffer>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${hubPort}/ws/nodes/${added.id}/adb`,
      );
      ws.on("open", () => ws.send(Buffer.from("000chost:version"), { binary: true }));
      ws.on("message", (data) => {
        ws.close();
        resolve(Buffer.from(data as Buffer));
      });
      ws.on("error", reject);
    });
    expect(wsReply.toString("utf8")).toBe("echo:000chost:version");

    expect(await registry.removeNode("local")).toBe(true);
    expect((await registry.listNodes()).some((n) => n.id === "local")).toBe(
      false,
    );
    expect(await registry.restoreLocalNode()).toBe(true);
    expect((await registry.listNodes()).some((n) => n.id === "local")).toBe(
      true,
    );
    expect(await registry.removeNode(added.id)).toBe(true);
  } finally {
    hubWss.close();
    remoteWss.close();
    await new Promise<void>((resolve) => hubServer.close(() => resolve()));
    await new Promise<void>((resolve) => remoteServer.close(() => resolve()));
    if (previousDataDir === undefined) delete process.env.WEBADB_DATA_DIR;
    else process.env.WEBADB_DATA_DIR = previousDataDir;
    await rm(dataDir, { recursive: true, force: true });
  }
});
