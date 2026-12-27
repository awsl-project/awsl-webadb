import type { Express, Request, Response } from "express";
import express from "express";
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
import { EncodedUnitReader, sendExternalH264Stream } from "../rtc";
import type { HyperConnectBridge } from "./bridge";

function sendError(res: Response, error: unknown, status = 400) {
  res.status(status).json({
    message: error instanceof Error ? error.message : String(error),
  });
}

function requestOwner(req: Request): string {
  const raw = String(req.headers["x-webadb-owner"] ?? "").trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(raw) ? raw : "default";
}

export function installHyperConnectRoutes(
  app: Express,
  bridge: HyperConnectBridge,
) {
  app.get("/api/hyperconnect/status", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    if (!bridge.binaryPath) {
      const payload: HyperConnectStatus = {
        available: false,
        running: false,
        accounts: 0,
        devices: 0,
        discovered: 0,
        error: "未检测到 hyperconnect-bridge 二进制文件",
      };
      res.json(payload);
      return;
    }
    try {
      const health = await bridge.request<{
        ok: boolean;
        accounts: number;
        devices: number;
        discovered: number;
      }>("GET", "/health", undefined, requestOwner(req));
      const payload: HyperConnectStatus = {
        available: true,
        running: Boolean(health.ok),
        accounts: health.accounts ?? 0,
        devices: health.devices ?? 0,
        discovered: health.discovered ?? 0,
      };
      res.json(payload);
    } catch (error) {
      const payload: HyperConnectStatus = {
        available: true,
        running: false,
        accounts: 0,
        devices: 0,
        discovered: 0,
        error: error instanceof Error ? error.message : String(error),
      };
      res.json(payload);
    }
  });

  app.get("/api/hyperconnect/accounts", async (req, res) => {
    try {
      const accounts = await bridge.request<HyperConnectAccount[]>(
        "GET",
        "/accounts",
        undefined,
        requestOwner(req),
      );
      res.set("Cache-Control", "no-store").json(accounts);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post(
    "/api/hyperconnect/accounts/qr/start",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const result = await bridge.request<HyperConnectQrState>(
          "POST",
          "/accounts/qr/start",
          {
            region:
              typeof req.body?.region === "string" ? req.body.region : "cn",
            profile:
              typeof req.body?.profile === "string" ? req.body.profile : "pc",
          },
          requestOwner(req),
        );
        res.set("Cache-Control", "no-store").json(result);
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.get("/api/hyperconnect/accounts/qr/:loginId", async (req, res) => {
    try {
      const loginId = encodeURIComponent(String(req.params.loginId ?? ""));
      const result = await bridge.request<HyperConnectQrState>(
        "GET",
        `/accounts/qr/${loginId}`,
        undefined,
        requestOwner(req),
      );
      res.set("Cache-Control", "no-store").json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.delete("/api/hyperconnect/accounts/:accountId", async (req, res) => {
    try {
      const accountId = encodeURIComponent(String(req.params.accountId ?? ""));
      await bridge.request("DELETE", `/accounts/${accountId}`, undefined, requestOwner(req));
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/hyperconnect/discover", async (_req, res) => {
    try {
      const list = await bridge.request<HyperConnectDiscoveredDevice[]>(
        "GET",
        "/discover",
      );
      res.set("Cache-Control", "no-store").json(list);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/hyperconnect/discover/scan", async (_req, res) => {
    try {
      const list = await bridge.request<HyperConnectDiscoveredDevice[]>(
        "POST",
        "/discover/scan",
      );
      res.set("Cache-Control", "no-store").json(list);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/hyperconnect/devices", async (req, res) => {
    try {
      const list = await bridge.request<HyperConnectDevice[]>(
        "GET",
        "/devices",
        undefined,
        requestOwner(req),
      );
      res.set("Cache-Control", "no-store").json(list);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post(
    "/api/hyperconnect/devices/connect",
    express.json({ limit: "8kb" }),
    async (req, res) => {
      try {
        const device = await bridge.request<HyperConnectDevice>(
          "POST",
          "/devices/connect",
          req.body ?? {},
          requestOwner(req),
        );
        res.json(device);
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/disconnect",
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        await bridge.request(
          "POST",
          `/devices/${deviceId}/disconnect`,
          undefined,
          requestOwner(req),
        );
        res.json({ ok: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.get("/api/hyperconnect/devices/:deviceId/apps/recent", async (req, res) => {
    try {
      const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
      const apps = await bridge.request<HyperConnectRecentApp[]>(
        "GET",
        `/devices/${deviceId}/apps/recent`,
        undefined,
        requestOwner(req),
      );
      res.set("Cache-Control", "no-store").json(apps);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post(
    "/api/hyperconnect/devices/:deviceId/screens",
    express.json({ limit: "8kb" }),
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const screen = await bridge.request<HyperConnectScreen>(
          "POST",
          `/devices/${deviceId}/screens`,
          req.body ?? {},
          requestOwner(req),
        );
        if (res.destroyed) {
          await bridge.request("DELETE", `/devices/${deviceId}/screens/${encodeURIComponent(screen.streamId)}`, undefined, requestOwner(req));
          return;
        }
        res.json(screen);
      } catch (error) {
        if (!res.destroyed) sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/screens/:streamId/resize",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const streamId = encodeURIComponent(String(req.params.streamId ?? ""));
        await bridge.request(
          "POST",
          `/devices/${deviceId}/screens/${streamId}/resize`,
          req.body ?? {},
          requestOwner(req),
        );
        res.json({ ok: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/screens/:streamId/input/mouse",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const streamId = encodeURIComponent(String(req.params.streamId ?? ""));
        await bridge.request(
          "POST",
          `/devices/${deviceId}/screens/${streamId}/input/mouse`,
          req.body ?? {},
          requestOwner(req),
        );
        res.json({ ok: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/screens/:streamId/input/key",
    express.json({ limit: "4kb" }),
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const streamId = encodeURIComponent(String(req.params.streamId ?? ""));
        await bridge.request(
          "POST",
          `/devices/${deviceId}/screens/${streamId}/input/key`,
          req.body ?? {},
          requestOwner(req),
        );
        res.json({ ok: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/screens/:streamId/input/text",
    express.json({ limit: "16kb" }),
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const streamId = encodeURIComponent(String(req.params.streamId ?? ""));
        await bridge.request(
          "POST",
          `/devices/${deviceId}/screens/${streamId}/input/text`,
          req.body ?? {},
          requestOwner(req),
        );
        res.json({ ok: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/screens/:streamId/keyframe",
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const streamId = encodeURIComponent(String(req.params.streamId ?? ""));
        await bridge.request(
          "POST",
          `/devices/${deviceId}/screens/${streamId}/keyframe`,
          undefined,
          requestOwner(req),
        );
        res.json({ ok: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/screens/:streamId/webrtc",
    express.json({ limit: "64kb" }),
    async (req, res) => {
      try {
        const sdp = typeof req.body?.sdp === "string" ? req.body.sdp : "";
        if (!sdp) throw new Error("缺少 WebRTC SDP offer");
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const streamId = encodeURIComponent(String(req.params.streamId ?? ""));
        const owner = requestOwner(req);
        const rtcSession = await sendExternalH264Stream(
          sdp,
          async (push, signal) => {
            const ws = await bridge.openWebSocket(
              `/ws/media/${streamId}?owner=${encodeURIComponent(owner)}`,
            );
            const reader = new EncodedUnitReader();
            const stop = () => {
              if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
                ws.close();
              }
            };
            if (signal.aborted) {
              stop();
              return;
            }
            signal.addEventListener("abort", stop, { once: true });
            ws.on("message", (data, isBinary) => {
              if (!isBinary || signal.aborted) return;
              const buf = Buffer.isBuffer(data)
                ? data
                : Buffer.from(data as ArrayBuffer);
              if (buf.length < 15 || buf[0] !== 0x01) return;
              for (const unit of reader.push(buf.subarray(1))) {
                push(unit);
              }
            });
            ws.on("close", () => {
              if (!signal.aborted) rtcSession.close();
            });
            ws.on("error", () => {
              if (!signal.aborted) rtcSession.close();
            });
          },
          () => {
            void bridge
              .request(
                "POST",
                `/devices/${deviceId}/screens/${streamId}/keyframe`,
                undefined,
                owner,
              )
              .catch(() => undefined);
          },
          req.body?.latency,
        );
        res.json({ id: rtcSession.id, sdp: rtcSession.answer });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.delete(
    "/api/hyperconnect/devices/:deviceId/screens/:streamId",
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const streamId = encodeURIComponent(String(req.params.streamId ?? ""));
        await bridge.request(
          "DELETE",
          `/devices/${deviceId}/screens/${streamId}`,
          undefined,
          requestOwner(req),
        );
        res.json({ ok: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.get("/api/hyperconnect/devices/:deviceId/clipboard", async (req, res) => {
    try {
      const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
      const dto = await bridge.request<HyperConnectClipboard>(
        "GET",
        `/devices/${deviceId}/clipboard`,
        undefined,
        requestOwner(req),
      );
      res.set("Cache-Control", "no-store").json(dto);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post(
    "/api/hyperconnect/devices/:deviceId/clipboard",
    express.json({ limit: "2mb" }),
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const text = typeof req.body?.text === "string" ? req.body.text : "";
        await bridge.request(
          "POST",
          `/devices/${deviceId}/clipboard`,
          { text },
          requestOwner(req),
        );
        res.json({ ok: true });
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/mishare/send",
    express.json({ limit: "86mb" }),
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const result = await bridge.request<HyperConnectMiShareResult>(
          "POST",
          `/devices/${deviceId}/mishare/send`,
          req.body ?? {},
          requestOwner(req),
        );
        res.json(result);
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.get(
    "/api/hyperconnect/devices/:deviceId/mishare/received",
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const files = await bridge.request<string[]>(
          "GET",
          `/devices/${deviceId}/mishare/received`,
          undefined,
          requestOwner(req),
        );
        res.set("Cache-Control", "no-store").json(files);
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  app.post(
    "/api/hyperconnect/devices/:deviceId/screens/:streamId/drop",
    express.json({ limit: "86mb" }),
    async (req, res) => {
      try {
        const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
        const streamId = encodeURIComponent(String(req.params.streamId ?? ""));
        const result = await bridge.request<HyperConnectMiShareResult>(
          "POST",
          `/devices/${deviceId}/screens/${streamId}/drop`,
          req.body ?? {},
          requestOwner(req),
        );
        res.json(result);
      } catch (error) {
        sendError(res, error);
      }
    },
  );

  const proxyBridgeDownload =
    (bridgePath: string) => async (req: Request, res: Response) => {
      try {
        const name = String(req.query.name ?? "").trim();
        if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
          throw new Error("无效的文件名");
        }
        const info = await bridge.ensureRunning();
        const upstream = await fetch(
          `http://127.0.0.1:${info.port}${bridgePath}?name=${encodeURIComponent(name)}`,
          { headers: { Authorization: `Bearer ${info.token}` } },
        );
        if (!upstream.ok) {
          res.status(upstream.status).json({ message: "文件不存在" });
          return;
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        res
          .setHeader("Cache-Control", "no-store")
          .setHeader(
            "Content-Disposition",
            `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          )
          .type("application/octet-stream")
          .send(buf);
      } catch (error) {
        sendError(res, error);
      }
    };

  app.get("/api/hyperconnect/mishare/download", proxyBridgeDownload("/mishare/download"));
  app.get("/api/hyperconnect/clipboard/file", proxyBridgeDownload("/clipboard/file"));

  app.get("/api/hyperconnect/devices/:deviceId/relay", async (req, res) => {
    try {
      const deviceId = encodeURIComponent(String(req.params.deviceId ?? ""));
      const relay = await bridge.request<HyperConnectRelay>(
        "GET",
        `/devices/${deviceId}/relay`,
        undefined,
        requestOwner(req),
      );
      res.set("Cache-Control", "no-store").json(relay);
    } catch (error) {
      sendError(res, error);
    }
  });

  app.get("/api/hyperconnect/events", async (req, res) => {
    const owner = requestOwner(req);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    let ws: Awaited<ReturnType<HyperConnectBridge["openWebSocket"]>> | null =
      null;
    const heartbeat = setInterval(() => {
      if (!res.destroyed) res.write(": ping\n\n");
    }, 15_000);

    const cleanup = () => {
      clearInterval(heartbeat);
      if (ws && (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING)) {
        ws.close();
      }
      ws = null;
    };
    res.on("close", cleanup);

    try {
      ws = await bridge.openWebSocket(
        `/ws/events?owner=${encodeURIComponent(owner)}`,
      );
      if (res.destroyed) {
        cleanup();
        return;
      }
      ws.on("message", (data) => {
        if (!res.destroyed) {
          res.write(`data: ${data.toString("utf8")}\n\n`);
        }
      });
      ws.on("close", () => {
        cleanup();
        if (!res.destroyed) res.end();
      });
      ws.on("error", () => {
        cleanup();
        if (!res.destroyed) res.end();
      });
    } catch (error) {
      cleanup();
      if (!res.destroyed) {
        res.write(
          `data: ${JSON.stringify({
            type: "error",
            message: error instanceof Error ? error.message : String(error),
          })}\n\n`,
        );
        res.end();
      }
    }
  });
}
