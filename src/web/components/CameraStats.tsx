import { useEffect, useRef, useState } from "react";
import type { CameraState } from "../../shared/sessions";
import { webcamLatency } from "../lib/browser-camera";
import { CameraRate } from "../lib/camera-rate";
import { formatRate } from "../lib/video-stats";

interface Stats {
  fps?: number;
  bytesPerSecond?: number;
  latency?: number;
}

/** Codec, latency, rate and FPS of the camera source; rates drop to 0 when frames stop. */
export function CameraStats({ camera }: { camera: CameraState }) {
  const rate = useRef(new CameraRate());
  const [stats, setStats] = useState<Stats>({});
  const { producerId, frames, lastFrameAt, paused, link } = camera;
  const bytes = link?.bytes;
  const phone = link?.latency;
  useEffect(() => {
    rate.current.update({ producerId, frames, lastFrameAt, bytes });
    const { fps, bytesPerSecond } = rate.current;
    let latency = phone;
    if (phone !== undefined && webcamLatency.producerId === producerId) {
      const { milliseconds, includesPhone } = webcamLatency;
      latency =
        milliseconds === undefined
          ? undefined
          : milliseconds + (includesPhone ? 0 : phone);
    }
    setStats({ fps, bytesPerSecond, latency });
    if (!lastFrameAt) return;
    const timer = setTimeout(
      () => setStats({ fps: 0, bytesPerSecond: 0 }),
      3000,
    );
    return () => clearTimeout(timer);
  }, [producerId, frames, lastFrameAt, bytes, phone]);
  const { fps, bytesPerSecond, latency } = paused
    ? { fps: 0, bytesPerSecond: 0, latency: undefined }
    : stats;
  const parts = link
    ? [
        [link.codec, link.transport].filter(Boolean).join(" "),
        `${latency === undefined ? "—" : Math.round(latency)} ms`,
        `↑ ${bytesPerSecond === undefined ? "—" : formatRate(bytesPerSecond)}`,
      ]
    : [];
  parts.push(`${fps === undefined ? "--" : Math.round(fps)} FPS`);
  return <span aria-label="推流传输统计">{parts.join(" · ")}</span>;
}
