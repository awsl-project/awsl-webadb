export interface VideoStats {
  bytes: number;
  frames: number;
  latency?: number;
  debug?: boolean;
  h264?: boolean;
  /** How app window video arrives. */
  transport?: "WebRTC" | "ADB" | "WebSocket";
  tiles?: number;
  rendered?: () => number;
  video?: HTMLVideoElement;
}

export function formatRate(bytesPerSecond: number) {
  const rate = bytesPerSecond / 1000;
  return rate < 1000 ? rate.toFixed(1) + " KB/s" : (rate / 1000).toFixed(2) + " MB/s";
}

const streams = new WeakMap<HTMLCanvasElement, VideoStats>();

export function videoStats(canvas: HTMLCanvasElement) {
  let stats = streams.get(canvas);
  if (!stats) {
    stats = { bytes: 0, frames: 0 };
    streams.set(canvas, stats);
  }
  return stats;
}
