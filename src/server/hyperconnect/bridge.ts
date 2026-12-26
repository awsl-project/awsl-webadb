import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { appDataDirectory } from "../app-cache";

const BRIDGE_STARTUP_TIMEOUT_MS = 10_000;

function resolveBridgeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.HYPERCONNECT_BRIDGE_BIN?.trim()) {
    candidates.push(process.env.HYPERCONNECT_BRIDGE_BIN.trim());
  }
  const serverDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(serverDir, "../../..");
  const exe = process.platform === "win32" ? ".exe" : "";
  candidates.push(
    join(dirname(process.execPath), `hyperconnect-bridge${exe}`),
    join(repoRoot, "native", "hyperconnect", "target", "release", `hyperconnect-bridge${exe}`),
    join(repoRoot, "native", "hyperconnect", "target", "debug", `hyperconnect-bridge${exe}`),
    resolve(`hyperconnect-bridge${exe}`),
  );
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

export interface HyperConnectBridge {
  binaryPath: string | null;
  ensureRunning(): Promise<{ port: number; token: string }>;
  request<T>(
    method: string,
    path: string,
    body?: unknown,
    ownerId?: string,
  ): Promise<T>;
  openWebSocket(path: string): Promise<WebSocket>;
  close(): void;
}

export function createHyperConnectBridge(): HyperConnectBridge {
  const binaryPath = resolveBridgeBinary();
  let child: ChildProcess | null = null;
  let port = 0;
  let token = "";
  let starting: Promise<{ port: number; token: string }> | null = null;
  let closed = false;

  const stopChild = () => {
    const proc = child;
    child = null;
    port = 0;
    if (proc && !proc.killed) {
      proc.kill("SIGTERM");
    }
  };

  const start = async (): Promise<{ port: number; token: string }> => {
    if (closed) throw new Error("澎湃互联服务正在关闭");
    if (!binaryPath) {
      throw new Error(
        "未找到 hyperconnect-bridge 可执行文件，请先在 native/hyperconnect/ 目录执行 cargo build --release",
      );
    }
    const nextToken = randomBytes(24).toString("hex");
    const dataDir = join(appDataDirectory(), "hyperconnect");

    const proc = spawn(binaryPath, [], {
      env: {
        ...process.env,
        HYPERCONNECT_HOST: "127.0.0.1",
        HYPERCONNECT_PORT: "0",
        HYPERCONNECT_TOKEN: nextToken,
        HYPERCONNECT_DATA_DIR: dataDir,
        ...(process.env.WEBADB_SECRET_KEY
          ? { HYPERCONNECT_SECRET_KEY: process.env.WEBADB_SECRET_KEY }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;

    proc.stderr?.on("data", (chunk: Buffer) => {
      const line = chunk.toString("utf8").trim();
      if (line) console.log(`[hyperconnect] ${line}`);
    });

    const boundPort = await new Promise<number>((resolvePort, rejectPort) => {
      let stdoutBuf = "";
      const timer = setTimeout(() => {
        stopChild();
        rejectPort(new Error("hyperconnect-bridge 启动超时"));
      }, BRIDGE_STARTUP_TIMEOUT_MS);

      const cleanup = () => {
        clearTimeout(timer);
        proc.stdout?.off("data", onStdout);
        proc.off("exit", onExit);
        proc.off("error", onError);
      };

      const onStdout = (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const newline = stdoutBuf.indexOf("\n");
        if (newline === -1) return;
        const line = stdoutBuf.slice(0, newline).trim();
        try {
          const parsed = JSON.parse(line) as { port?: number };
          if (typeof parsed.port === "number" && parsed.port > 0) {
            cleanup();
            resolvePort(parsed.port);
          }
        } catch {
          // ignore non-JSON lines before banner
          stdoutBuf = stdoutBuf.slice(newline + 1);
        }
      };

      const onExit = (code: number | null, signal: string | null) => {
        cleanup();
        if (child === proc) {
          child = null;
          port = 0;
        }
        rejectPort(
          new Error(
            `hyperconnect-bridge 异常退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`,
          ),
        );
      };

      const onError = (err: Error) => {
        cleanup();
        if (child === proc) {
          child = null;
          port = 0;
        }
        rejectPort(err);
      };

      proc.stdout?.on("data", onStdout);
      proc.once("exit", onExit);
      proc.once("error", onError);
    });

    proc.once("exit", () => {
      if (child === proc) {
        child = null;
        port = 0;
      }
    });

    port = boundPort;
    token = nextToken;
    return { port, token };
  };

  const ensureRunning = async () => {
    if (child && !child.killed && port > 0) {
      return { port, token };
    }
    if (!starting) {
      starting = start().finally(() => {
        starting = null;
      });
    }
    return starting;
  };

  const request = async <T>(
    method: string,
    path: string,
    body?: unknown,
    ownerId?: string,
  ): Promise<T> => {
    const info = await ensureRunning();
    const res = await fetch(`http://127.0.0.1:${info.port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${info.token}`,
        ...(ownerId ? { "X-WebADB-Owner": ownerId } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = { message: text };
    }
    if (!res.ok) {
      const msg =
        (parsed as { message?: string } | undefined)?.message ||
        `澎湃互联请求失败 (${res.status})`;
      throw new Error(msg);
    }
    return parsed as T;
  };

  const openWebSocket = async (path: string): Promise<WebSocket> => {
    const info = await ensureRunning();
    const sep = path.includes("?") ? "&" : "?";
    const url = `ws://127.0.0.1:${info.port}${path}${sep}token=${encodeURIComponent(info.token)}`;
    return new WebSocket(url);
  };

  return {
    binaryPath,
    ensureRunning,
    request,
    openWebSocket,
    close() {
      closed = true;
      stopChild();
    },
  };
}
