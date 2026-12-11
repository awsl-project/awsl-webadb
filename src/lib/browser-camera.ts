import {
  browserCameraSize,
  type CameraAspect,
} from "../../shared/camera-formats";
import { LOCAL_NODE_ID } from "../../shared/nodes";
import { sessionRequest } from "./app-sessions";
import { nodeFetch } from "./node-transport";

export const cameraStopRequested = Symbol("camera stop requested");

export async function startBrowserCamera(
  transportId: string,
  producerId: string,
  aspect: CameraAspect,
  facingMode: string,
  controller: AbortController,
  report: (error: unknown) => void,
  nodeId = LOCAL_NODE_ID,
) {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new Error("请通过 HTTPS 或本机 localhost 打开支持摄像头的浏览器");
  const { signal } = controller;
  const query = "?transportId=" + encodeURIComponent(transportId);
  const path = "/api/system-camera";
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  let stream: MediaStream | undefined;
  let registered = false;
  let timer: ReturnType<typeof setTimeout>;
  const release = () => {
    if (!registered) return;
    registered = false;
    void nodeFetch(nodeId, path + query, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ producerId }),
      keepalive: true,
    }).catch(() => {});
  };
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      video.srcObject = null;
      if (signal.reason !== cameraStopRequested) release();
    },
    { once: true },
  );

  try {
    const acquire = navigator.mediaDevices
      .getUserMedia({
        video: {
          width: { ideal: 1280 },
          frameRate: { ideal: 12 },
          ...(facingMode && { facingMode: { ideal: facingMode } }),
        },
        audio: false,
      })
      .then((media) => {
        if (signal.aborted) media.getTracks().forEach((track) => track.stop());
        return media;
      });
    stream = await Promise.race([
      acquire,
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      ),
    ]);
    signal.throwIfAborted();
    stream.getVideoTracks()[0].addEventListener(
      "ended",
      () => {
        report(new Error("本机摄像头已断开"));
        controller.abort();
      },
      { once: true },
    );
    video.srcObject = stream;
    await video.play();
    signal.throwIfAborted();
    const sourceWidth = video.videoWidth;
    const sourceHeight = video.videoHeight;
    const canvas = document.createElement("canvas");
    Object.assign(canvas, browserCameraSize(aspect, sourceWidth, sourceHeight));
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("浏览器无法生成摄像头画面");

    try {
      await sessionRequest(
        path + query,
        "POST",
        {
          producerId,
          sourceKind: "webcam",
          sourceName: "本机摄像头",
          aspect,
          sourceWidth,
          sourceHeight,
        },
        nodeId,
      );
    } finally {
      // A missing response can still mean the server accepted this producer.
      registered = true;
      if (signal.aborted) release();
    }
    if (signal.aborted) return;

    const send = async () => {
      const scale = Math.min(
        canvas.width / video.videoWidth,
        canvas.height / video.videoHeight,
      );
      const w = video.videoWidth * scale;
      const h = video.videoHeight * scale;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(
        video,
        (canvas.width - w) / 2,
        (canvas.height - h) / 2,
        w,
        h,
      );
      const frame = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) =>
            blob ? resolve(blob) : reject(new Error("摄像头帧编码失败")),
          "image/jpeg",
          0.8,
        );
      });
      signal.throwIfAborted();
      const response = await nodeFetch(nodeId, path + "/frame" + query, {
        method: "POST",
        headers: { "Content-Type": "image/jpeg", "X-Source-Id": producerId },
        body: frame,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (response.status === 409) {
        controller.abort();
        return;
      }
      if (!response.ok)
        throw new Error((await response.json()).message || "摄像头推流失败");
      await response.json();
      if (!signal.aborted)
        timer = setTimeout(
          () =>
            void send().catch((error) => {
              if (!signal.aborted) report(error);
              controller.abort();
            }),
          1000 / 12,
        );
    };
    await send();
  } catch (error) {
    if (signal.aborted) return;
    controller.abort();
    if (error instanceof DOMException) {
      if (error.name === "NotAllowedError")
        throw new Error("摄像头访问被拒绝，请检查网站的摄像头权限");
      if (error.name === "NotFoundError")
        throw new Error("未找到可用的本机摄像头");
      if (error.name === "NotReadableError")
        throw new Error("无法读取本机摄像头，请检查设备连接和占用情况");
    }
    throw error;
  }
}
