import { useCallback, useEffect, useRef, useState } from "react";
import { getAdbClient } from "../lib/adb-client";
import { randomSessionId } from "../utils";
import { LOCAL_NODE_ID } from "../../shared/nodes";
import { nodeFetch } from "../lib/node-transport";
import type { DeviceAudioPlayer } from "../lib/device-audio";
import type { AdbConnection, MirrorSession } from "../types";

export function useDeviceAudio(
  transportId: string,
  deviceId: string,
  onError: (message: string) => void,
  nodeId = LOCAL_NODE_ID,
) {
  const [playing, setPlaying] = useState(false);
  const session = useRef<{
    adb: AdbConnection;
    client: MirrorSession["client"];
    player: DeviceAudioPlayer;
    abort: AbortController;
    timer: number;
    leaseId: string;
    deviceId: string;
  } | null>(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const lease = useCallback(async (key: string, leaseId: string, release = false) => {
    const response = await nodeFetch(
      nodeId,
      `/api/audio-lease${release ? "/release" : ""}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: key, leaseId }),
        keepalive: release,
      },
    );
    if (!response.ok) throw new Error("音频服务不可用");
    if (release || response.status === 204) return {};
    return response.json() as Promise<{ granted?: boolean }>;
  }, [nodeId]);
  const stop = useCallback(async () => {
    generation.current++;
    const current = session.current;
    session.current = null;
    setPlaying(false);
    if (!current) return;
    clearInterval(current.timer);
    current.abort.abort();
    current.player.dispose();
    await Promise.allSettled([
      current.client.close(),
      current.adb.close(),
      lease(current.deviceId, current.leaseId, true),
    ]);
  }, [lease]);
  useEffect(() => {
    const hide = () => {
      void stop();
    };
    window.addEventListener("pagehide", hide);
    return () => {
      window.removeEventListener("pagehide", hide);
      void stop();
    };
  }, [nodeId, transportId, stop]);
  const toggle = useCallback(async () => {
    if (session.current) {
      await stop();
      return;
    }
    if (pending.current || !transportId) return;
    const leaseId = randomSessionId();
    pending.current = true;
    const token = ++generation.current;
    const key =
      deviceId.match(/^adb-(.+)-[^-]+\._adb-tls-connect\._tcp$/)?.[1] ||
      deviceId ||
      transportId;
    let adb: AdbConnection | undefined;
    let client: MirrorSession["client"] | undefined;
    let player: DeviceAudioPlayer | undefined;
    const assertCurrent = () => {
      if (generation.current !== token) throw new Error("音频启动已取消");
    };
    try {
      const { openDeviceAudioSession, playDeviceAudioWithFallback } = await import("../lib/device-audio");
      assertCurrent();
      if (!(await lease(key, leaseId)).granted)
        throw new Error("另一个页面正在播放手机声音，请先在那里停止");
      assertCurrent();
      adb = await getAdbClient(nodeId).createAdb({
        transportId: BigInt(transportId),
      });
      assertCurrent();
      const opened = await openDeviceAudioSession(adb, assertCurrent);
      client = opened.client;
      player = opened.player;
      if (!(await lease(key, leaseId)).granted) {
        await opened.stream.cancel().catch(() => undefined);
        throw new Error("另一个页面正在播放手机声音，请先在那里停止");
      }
      assertCurrent();
      const abort = new AbortController();
      const current = {
        adb,
        client,
        player,
        abort,
        timer: 0,
        deviceId: key,
        leaseId,
      };
      current.timer = window.setInterval(() => {
        void lease(key, leaseId)
          .then((result) => {
            if (!result.granted && session.current === current) void stop();
          })
          .catch(() => {
            if (session.current === current) void stop();
          });
      }, 5000);
      session.current = current;
      setPlaying(true);
      void playDeviceAudioWithFallback(
        adb,
        opened,
        abort.signal,
        () => session.current === current && generation.current === token,
        (next) => {
          current.client = next.client;
          current.player = next.player;
        },
      )
        .catch((error) => {
          if (
            !abort.signal.aborted &&
            session.current === current &&
            generation.current === token
          ) {
            onError(String(error));
          }
        })
        .finally(() => {
          if (session.current === current) void stop();
        });
    } catch (error) {
      player?.dispose();
      await Promise.allSettled([
        client?.close(),
        adb?.close(),
        lease(key, leaseId, true),
      ]);
      if (generation.current === token) onError(String(error));
    } finally {
      pending.current = false;
    }
  }, [deviceId, lease, nodeId, onError, stop, transportId]);
  return { playing, toggle, stop };
}
