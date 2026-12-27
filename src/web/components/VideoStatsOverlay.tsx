import { useEffect, useState, type RefObject } from "react";
import { nodeFetch } from "../lib/node-transport";
import { audioOutputLevel } from "../lib/scrcpy-audio-player";
import { formatRate, videoStats } from "../lib/video-stats";

export function VideoStatsOverlay({ canvasRef, mirrorNode, hyperConnectNode }: {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  mirrorNode?: string;
  hyperConnectNode?: string;
}) {
  const [label, setLabel] = useState("正在采样…");
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const stats = videoStats(canvas);
    stats.debug = true;
    const frames = () => stats.rendered?.() ?? stats.frames;
    let last = performance.now();
    let count = frames();
    let bytes = stats.bytes;
    const controller = new AbortController();
    const ping = async () => {
      const node = mirrorNode ?? hyperConnectNode;
      if (!node || document.hidden || !canvas.clientWidth) return;
      const start = performance.now();
      try {
        const response = await nodeFetch(node, hyperConnectNode ? "/api/hyperconnect/status" : "/api/health", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3800)]),
        });
        await response.arrayBuffer();
        if (!controller.signal.aborted) stats.latency = response.ok ? performance.now() - start : undefined;
      } catch {
        if (!controller.signal.aborted) stats.latency = undefined;
      }
    };
    const probe = mirrorNode || hyperConnectNode ? window.setInterval(ping, 5000) : undefined;
    void ping();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const elapsed = (now - last) / 1000;
      const rate = (stats.bytes - bytes) / elapsed;
      const current = frames();
      const fps = Math.max(0, (current - count) / elapsed);
      const latency = stats.latency === undefined ? "—" : Math.round(stats.latency);
      const speed = formatRate(rate);
      const codec = mirrorNode ? "H.264" : stats.h264 ? `H.264 ${stats.transport ?? ""}`.trim() : stats.tiles ? `JPEG ${stats.tiles}块` : "JPEG";
      const video = stats.h264 ? stats.video : undefined;
      const resolution = video?.videoWidth
        ? `${video.videoWidth}×${video.videoHeight}`
        : `${canvas.width}×${canvas.height}`;
      const level = mirrorNode || hyperConnectNode ? "" : audioOutputLevel();
      setLabel(`${codec} · ${resolution} · ${latency} ms · ↓ ${speed} · ${fps.toFixed(1)} FPS${level ? " · " + level : ""}`);
      last = now;
      bytes = stats.bytes;
      count = current;
    }, 1000);
    return () => {
      stats.debug = false;
      controller.abort();
      clearInterval(timer);
      clearInterval(probe);
    };
  }, [canvasRef, mirrorNode, hyperConnectNode]);

  return <span className="video-stats" aria-label="视频传输统计">{label}</span>;
}
