import { useEffect, useRef, useState } from "react";
import {
  Camera,
  Image,
  Info,
  Link,
  Pause,
  Play,
  Upload,
  Video,
} from "lucide-react";
import { formatError } from "../utils";
import type { CameraState } from "../../shared/sessions";
import { LOCAL_NODE_ID, nodeApiPath } from "../../shared/nodes";
import { isMeshNodeId, nodeFetch } from "../lib/node-transport";
import {
  CAMERA_FORMATS,
  cameraFormat,
  type CameraAspect,
} from "../../shared/camera-formats";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import { Input } from "./ui/input";
import { ChoiceMenu, Segments } from "./ui/choice";

export interface CameraPreferences {
  kind?: SourceKind;
  aspect?: CameraAspect;
}

interface Props {
  memory?: CameraPreferences;
  nodeId?: string;
  running: boolean;
  enabled: boolean;
  camera?: CameraState;
  pending: boolean;
  onConnect: () => void;
  onCancelWebcam?: () => void;
  onStartWebcam: (aspect: CameraAspect, facingMode: string) => Promise<void>;
  onStartFile: (
    file: File,
    kind: "image" | "video",
    aspect: CameraAspect,
  ) => Promise<void>;
  onStartUrl: (
    url: string,
    kind: "image" | "video" | "stream",
    aspect: CameraAspect,
  ) => Promise<void>;
  onStop: () => Promise<void>;
  onPause: (paused: boolean) => Promise<void>;
}

type SourceKind = "image" | "video" | "url" | "webcam";
type MediaKind = "image" | "video" | "stream";
const sources = [
  { value: "image", label: "图片", icon: Image },
  { value: "video", label: "视频", icon: Video },
  { value: "url", label: "媒体链接", icon: Link },
  { value: "webcam", label: "本机摄像头", icon: Camera },
] as const;

export function FileCameraPanel({
  memory,
  nodeId = LOCAL_NODE_ID,
  running,
  enabled,
  camera,
  pending,
  onConnect,
  onCancelWebcam,
  onStartWebcam,
  onStartFile,
  onStartUrl,
  onStop,
  onPause,
}: Props) {
  const [kind, setKind] = useState<SourceKind>(
    memory?.kind ?? (camera?.sourceKind === "webcam" ? "webcam" : "image"),
  );
  const [source, setSource] = useState<{
    file: File;
    url: string;
    kind: "image" | "video";
    width?: number;
    height?: number;
  } | null>(null);
  const [facingMode, setFacingMode] = useState("default");
  const webcamAvailable = Boolean(navigator.mediaDevices?.getUserMedia);
  const [urlKind, setUrlKind] = useState<"" | MediaKind>("");
  const [url, setUrl] = useState("");
  const outputAspect = enabled ? camera?.aspect : undefined;
  const [aspect, setAspect] = useState<CameraAspect>(
    outputAspect ?? memory?.aspect ?? camera?.aspect ?? "original",
  );
  useEffect(() => {
    if (outputAspect) setAspect(outputAspect);
  }, [outputAspect, camera?.producerId]);
  useEffect(() => {
    if (memory) Object.assign(memory, { kind, aspect });
  }, [memory, kind, aspect]);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const previewUrl = source?.url;
  const [meshFrameUrl, setMeshFrameUrl] = useState<string>("");
  useEffect(() => () => {
    if (meshFrameUrl) URL.revokeObjectURL(meshFrameUrl);
  }, [meshFrameUrl]);
  useEffect(() => {
    if (!enabled || !camera?.lastFrameAt || !isMeshNodeId(nodeId)) {
      setMeshFrameUrl("");
      return;
    }
    const controller = new AbortController();
    const apiPath = `/api/system-camera/frame?transportId=${camera.transportId}&t=${camera.lastFrameAt}`;
    void nodeFetch(nodeId, apiPath, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const blob = await res.blob();
        if (controller.signal.aborted || !blob.size) return;
        const nextUrl = URL.createObjectURL(blob);
        setMeshFrameUrl(nextUrl);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [camera?.lastFrameAt, camera?.transportId, enabled, nodeId]);
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );
  const run = async (operation: () => Promise<void>) => {
    setError("");
    try {
      await operation();
    } catch (error) {
      setError(formatError(error));
    }
  };
  const selectedFile = source?.kind === kind ? source : null;
  const format = cameraFormat(aspect);
  const previewWidth = enabled
    ? camera?.width
    : format.width || selectedFile?.width;
  const previewHeight = enabled
    ? camera?.height
    : format.height || selectedFile?.height;
  const previewRatio =
    previewWidth && previewHeight ? previewWidth / previewHeight : 16 / 9;
  const previewLabel = enabled
    ? `${camera?.width} × ${camera?.height}`
    : format.value === "original"
      ? "原始比例"
      : format.value;
  const rememberSize = (width: number, height: number) => {
    if (!selectedFile || !width || !height) return;
    setSource((current) =>
      current?.url === selectedFile.url
        ? { ...current, width, height }
        : current,
    );
  };
  const canStart =
    running &&
    !pending &&
    (kind === "webcam"
      ? webcamAvailable
      : kind === "url"
        ? Boolean(url.trim() && urlKind)
        : Boolean(selectedFile));
  const status = pending
    ? "正在准备来源"
    : enabled
      ? camera?.paused
        ? "已暂停"
        : camera?.sourceKind === "webcam"
          ? "实时推流中"
          : "后台推流中"
      : "未推流";
  const currentType =
    camera?.sourceKind === "webcam"
      ? "本机摄像头"
      : camera?.sourceKind === "stream"
        ? "实时视频流"
        : camera?.sourceKind === "video"
          ? "循环视频"
          : "静态图片";
  const start = () => {
    if (!canStart) return;
    void run(() =>
      kind === "webcam"
        ? onStartWebcam(aspect, facingMode === "default" ? "" : facingMode)
        : kind === "url"
          ? onStartUrl(url.trim(), urlKind as MediaKind, aspect)
          : onStartFile(selectedFile!.file, kind, aspect),
    );
  };
  return (
    <section
      className="file-camera-panel flex min-h-0 flex-1 flex-col"
      aria-label="系统摄像头来源"
    >
      <div className="camera-source-body grid min-h-0 flex-1 grid-cols-1 content-start gap-5 overflow-y-auto overscroll-contain px-[var(--gutter)] py-4 min-[650px]:grid-cols-[minmax(0,1fr)_32%]">
        <div className="min-w-0 space-y-3">
          <div className="flex items-center justify-between gap-3 text-xs">
            <strong className="text-sm font-semibold">推流来源</strong>
            <span className="text-muted-foreground">选择来源后开始推流</span>
          </div>
          <div>
            <Segments
              label="推流来源"
              options={sources}
              disabled={pending}
              value={kind}
              onChange={value => {
                setKind(value);
                setError("");
              }}
            />
            <div className="mt-4">
              {kind === "webcam" ? (
                <div className="grid gap-2 text-xs">
                  <label htmlFor="webcam-facing">摄像头</label>
                  <ChoiceMenu
                    id="webcam-facing"
                    label="摄像头"
                    value={facingMode}
                    disabled={pending || !webcamAvailable}
                    onChange={setFacingMode}
                    options={[
                      { value: "default", label: "设备默认" },
                      { value: "environment", label: "优先后置" },
                      { value: "user", label: "优先前置" },
                    ]}
                  />
                  <p className="m-0 leading-relaxed text-muted-foreground">
                    {webcamAvailable
                      ? "开始后请求摄像头权限。推流期间请保持此网页打开。"
                      : "请通过 HTTPS 或本机 localhost 打开支持摄像头的浏览器。"}
                  </p>
                </div>
              ) : kind === "url" ? (
                <div className="space-y-4">
                  <label className="grid gap-2 text-xs">
                    <span>
                      链接类型{" "}
                      <span className="text-muted-foreground">必选</span>
                    </span>
                    <ChoiceMenu<MediaKind | "">
                      label="链接类型"
                      placeholder="请选择链接类型"
                      value={urlKind}
                      disabled={pending}
                      onChange={setUrlKind}
                      options={[
                        { value: "image", label: "图片直链", detail: "持续静止画面", icon: Image },
                        { value: "video", label: "视频直链", detail: "循环播放", icon: Video },
                        { value: "stream", label: "实时视频流", detail: "HLS / RTSP / RTMP", icon: Link },
                      ]}
                    />
                  </label>
                  <label className="grid gap-2 text-xs">
                    <span>媒体地址</span>
                    <Input
                      aria-label="媒体或视频流链接"
                      type="url"
                      className="h-11 text-base sm:text-sm"
                      placeholder={
                        urlKind === "image"
                          ? "https://…/image.jpg"
                          : urlKind === "video"
                            ? "https://…/video.mp4"
                            : "rtsp://… 或 https://…/live.m3u8"
                      }
                      value={url}
                      disabled={pending}
                      onChange={(event) => setUrl(event.currentTarget.value)}
                    />
                    <span className="leading-relaxed text-muted-foreground">
                      填写媒体直链，普通网页地址无法播放。
                    </span>
                  </label>
                </div>
              ) : (
                <>
                  <input
                    ref={inputRef}
                    aria-label={
                      kind === "image" ? "摄像头图片文件" : "摄像头视频文件"
                    }
                    className="sr-only"
                    type="file"
                    accept={kind === "image" ? "image/*" : "video/*"}
                    disabled={pending}
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      if (!file) return;
                      event.currentTarget.value = "";
                      setError("");
                      if (
                        !file.size ||
                        file.size > (kind === "image" ? 20 : 1024) * 1024 * 1024
                      ) {
                        setError(
                          kind === "image"
                            ? "请选择 20 MB 以内的图片"
                            : "请选择 1 GB 以内的视频",
                        );
                        return;
                      }
                      setSource({ file, url: URL.createObjectURL(file), kind });
                    }}
                  />
                  <Button
                    variant="outline"
                    disabled={pending}
                    onClick={() => inputRef.current?.click()}
                    className="h-auto min-h-28 w-full flex-col gap-2 rounded-xl border-dashed p-4 whitespace-normal"
                  >
                    <Upload className="size-6 text-primary" />
                    <span className="max-w-full text-center text-sm break-all">
                      {selectedFile
                        ? selectedFile.file.name
                        : `选择${kind === "image" ? "图片" : "视频"}文件`}
                    </span>
                    <span className="text-xs font-normal text-muted-foreground">
                      {selectedFile
                        ? `${(selectedFile.file.size / 1024 / 1024).toFixed(1)} MB · 点击更换`
                        : kind === "image"
                          ? "最大 20 MB · 持续供帧"
                          : "最大 1 GB · 循环播放"}
                    </span>
                  </Button>
                </>
              )}
            </div>
          </div>
          <label className="grid gap-2 border-t border-border pt-4 text-xs">
            <span className="flex items-center gap-2 font-medium">
              <Camera className="size-4 text-muted-foreground" />
              输出比例
            </span>
            <ChoiceMenu
              label="输出比例"
              value={aspect}
              disabled={pending}
              onChange={setAspect}
              options={CAMERA_FORMATS.map(item => ({
                ...item,
                detail: item.width ? `${item.width} × ${item.height}` : "跟随来源",
              }))}
            />
            <span className="leading-relaxed text-muted-foreground">
              {format.value === "original"
                ? "跟随来源比例，最长边 1280，不额外补边。"
                : `${format.width} × ${format.height} · 等比缩放补黑，不裁剪。`}
              {enabled && " 下次推流时应用。"}
            </span>
          </label>
          {enabled && (
            <div className="space-y-2 rounded-lg border border-border bg-muted p-3">
              <p className="m-0 text-xs text-muted-foreground">
                当前输出 · {currentType} · {camera?.width} × {camera?.height}
              </p>
              <p
                className="m-0 truncate font-mono text-xs"
                title={camera?.sourceName}
              >
                {camera?.sourceName}
              </p>
            </div>
          )}
          {(error || camera?.error) && (
            <p
              className="m-0 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
              role="alert"
            >
              {error || camera?.error}
            </p>
          )}
        </div>
        <div className="mx-auto w-full space-y-3 self-start">
          <div className="flex items-center justify-between text-xs">
            <strong className="font-medium">
              {enabled ? "当前输出画面" : "画面预览"}
            </strong>
            <span className="font-mono text-muted-foreground">
              {previewLabel}
            </span>
          </div>
          <div
            className="mx-auto flex max-w-full items-center justify-center overflow-hidden rounded-2xl border border-border bg-[#11151d] shadow-lg"
            style={{
              aspectRatio: previewRatio,
              width: Math.min(340, 260 * previewRatio),
            }}
          >
            {enabled && camera?.lastFrameAt ? (
              isMeshNodeId(nodeId) ? (
                meshFrameUrl ? (
                  <img
                    className="size-full object-contain"
                    src={meshFrameUrl}
                    alt="当前推流画面"
                  />
                ) : null
              ) : (
                <img
                  className="size-full object-contain"
                  src={nodeApiPath(
                    nodeId,
                    `/api/system-camera/frame?transportId=${camera.transportId}&t=${camera.lastFrameAt}`,
                  )}
                  alt="当前推流画面"
                />
              )
            ) : selectedFile ? (
              selectedFile.kind === "image" ? (
                <img
                  className="size-full object-contain"
                  src={selectedFile.url}
                  alt="待推流图片"
                  onLoad={(event) =>
                    rememberSize(
                      event.currentTarget.naturalWidth,
                      event.currentTarget.naturalHeight,
                    )
                  }
                />
              ) : (
                <video
                  className="size-full object-contain"
                  src={selectedFile.url}
                  muted
                  playsInline
                  controls
                  preload="metadata"
                  onLoadedMetadata={(event) =>
                    rememberSize(
                      event.currentTarget.videoWidth,
                      event.currentTarget.videoHeight,
                    )
                  }
                />
              )
            ) : (
              <div className="flex flex-col items-center gap-3 text-[#9da5b4]">
                {kind === "webcam" ? (
                  <Camera className="size-6" />
                ) : kind === "url" ? (
                  <Link className="size-6" />
                ) : (
                  <Image className="size-6" />
                )}
                <span className="text-xs">
                  {kind === "url" || kind === "webcam"
                    ? "开始后显示实际画面"
                    : "选择文件后预览"}
                </span>
              </div>
            )}
          </div>
          <div
            className="camera-stream-status flex items-center justify-between gap-2 text-xs text-muted-foreground"
            data-state={enabled ? (camera?.paused ? "paused" : "live") : "idle"}
          >
            <Badge variant="secondary" className="gap-1.5" role="status">
              <span
                className={`size-1.5 rounded-full ${enabled ? (camera?.paused ? "bg-[var(--oh-amber)]" : "bg-[var(--oh-green)]") : "bg-muted-foreground"}`}
              />
              {status}
            </Badge>
            <span aria-hidden="true">
              {enabled ? `${camera?.frames || 0} 帧` : "等待开始"}
            </span>
          </div>
        </div>
      </div>
      <footer className="file-camera-actions flex shrink-0 items-center justify-end gap-2 border-t border-border px-[var(--gutter)] py-3">
        <span className="mr-auto hidden items-center gap-2 text-xs text-muted-foreground min-[700px]:flex">
          <Info className="size-4" />
          收起后继续推流
        </span>
        {!running ? (
          <Button className="flex-1 sm:flex-none" onClick={onConnect}>连接设备</Button>
        ) : (
          <Button
            disabled={!canStart}
            loading={pending}
            onClick={start}
            className="flex-1 rounded-xl px-2 sm:min-w-32 sm:flex-none"
          >
            <Play className="size-4" />
            {enabled ? "切换并推流" : "开始推流"}
          </Button>
        )}
        {enabled && camera?.managedBy === "server" && (
          <Button
            variant="outline"
            className="flex-1 rounded-xl px-2 sm:min-w-24 sm:flex-none"
            disabled={pending}
            onClick={() => void run(() => onPause(!camera?.paused))}
          >
            {camera?.paused ? (
              <Play className="size-4" />
            ) : (
              <Pause className="size-4" />
            )}
            {camera?.paused ? "继续" : "暂停"}
          </Button>
        )}
        {(enabled || onCancelWebcam) && (
          <Button
            variant="outline"
            className="flex-1 rounded-xl px-2 text-destructive hover:text-destructive sm:min-w-32 sm:flex-none"
            disabled={!onCancelWebcam && (!enabled || pending)}
            onClick={onCancelWebcam ?? (() => void run(onStop))}
          >
            {onCancelWebcam ? "取消启动" : "停止推流"}
          </Button>
        )}
      </footer>
    </section>
  );
}
