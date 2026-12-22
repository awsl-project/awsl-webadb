import { useEffect, useRef, useState } from "react";
import type { CameraState } from "../../shared/sessions";
import { CameraRate } from "../lib/camera-rate";

/** Live frame rate of the camera source; drops to 0 when no frame arrives for a while. */
export function CameraFps({ camera }: { camera: CameraState }) {
  const rate = useRef(new CameraRate());
  const [fps, setFps] = useState<number>();
  const { producerId, frames, lastFrameAt, paused } = camera;
  useEffect(() => {
    rate.current.update({ producerId, frames, lastFrameAt });
    setFps(rate.current.fps);
    if (!lastFrameAt) return;
    const timer = setTimeout(() => setFps(0), 3000);
    return () => clearTimeout(timer);
  }, [producerId, frames, lastFrameAt]);
  return <>{paused ? 0 : fps === undefined ? "--" : Math.round(fps)} FPS</>;
}
