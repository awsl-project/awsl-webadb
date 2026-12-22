export interface VideoStats {
  bytes: number;
  frames: number;
  latency?: number;
  debug?: boolean;
  h264?: boolean;
  /** How app window video arrives. */
  transport?: "WebRTC" | "ADB";
  tiles?: number;
  rendered?: () => number;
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
