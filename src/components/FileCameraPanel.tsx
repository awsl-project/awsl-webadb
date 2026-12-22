import { useEffect, useRef, useState } from "react";
import { CameraStats } from "./CameraStats";
import {
  Camera,
  Image,
  Info,
  Link,
  Pause,
  Play,
  Images,
  Ratio,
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
import { Input } from "./ui/input";
import { ChoiceMenu, Segments } from "./ui/choice";

export interface CameraPreferences {
  kind?: SourceKind;
  aspect?: CameraAspect;
  facingMode?: string;
  urlKind?: "" | MediaKind;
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
  const [facingMode, setFacingMode] = useState(memory?.facingMode ?? "default");
  const webcamAvailable = Boolean(navigator.mediaDevices?.getUserMedia);
  const [urlKind, setUrlKind] = useState<"" | MediaKind>(memory?.urlKind ?? "");
  const [url, setUrl] = useState("");
  const outputAspect = enabled ? camera?.aspect : undefined;
  const [aspect, setAspect] = useState<CameraAspect>(
    outputAspect ?? memory?.aspect ?? camera?.aspect ?? "original",
  );
  useEffect(() => {
    if (outputAspect) setAspect(outputAspect);
  }, [outputAspect, camera?.producerId]);
  useEffect(() => {
    if (memory) Object.assign(memory, { kind, aspect, facingMode, urlKind });
  }, [memory, kind, aspect, facingMode, urlKind]);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const previewUrl = source?.url;
  const frameKey = camera?.sourceKind === "image" && camera.lastFrameAt
    ? camera.producerId : camera?.lastFrameAt;
  const [meshFrameUrl, setMeshFrameUrl] = useState<string>("");
  useEffect(
    () => () => {
      if (meshFrameUrl) URL.revokeObjectURL(meshFrameUrl);
    },
    [meshFrameUrl],
  );
  useEffect(() => {
    if (!enabled || !frameKey || !camera?.transportId || !isMeshNodeId(nodeId)) {
      setMeshFrameUrl("");
      return;
    }
    const controller = new AbortController();
    const apiPath = `/api/system-camera/frame?transportId=${camera.transportId}&t=${frameKey}`;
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
  }, [frameKey, camera?.transportId, enabled, nodeId]);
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
  const hasPreview = enabled
    ? Boolean(camera?.lastFrameAt)
    : Boolean(selectedFile);
  const previewLabel =
    previewWidth && previewHeight
      ? `${previewWidth} × ${previewHeight}`
      : "原始比例";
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
  const fileMode = kind === "image" || kind === "video";
  const SourceIcon = sources.find((item) => item.value === kind)!.icon;
  const fileLabel = kind === "image" ? "图片" : "视频";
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
      <div className="camera-source-body">
        <div className="camera-monitor">
          <div className="camera-monitor-label">
            <span
              role="status"
              className="camera-stream-status"
              data-state={
                enabled ? (camera?.paused ? "paused" : "live") : "idle"
              }
            >
              {status}
            </span>
            <span>
              {enabled
                ? `${currentType} · ${previewLabel}`
                : selectedFile
                  ? previewLabel
                  : "画面预览"}
            </span>
          </div>
          <div className="camera-stage">
            <div
              className="camera-frame"
              style={
                hasPreview
                  ? {
                      aspectRatio: previewRatio,
                      width: `min(100%, ${previewRatio * 100}cqh)`,
                    }
                  : undefined
              }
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
                      `/api/system-camera/frame?transportId=${camera.transportId}&t=${frameKey}`,
                    )}
                    alt="当前推流画面"
                  />
                )
              ) : !enabled && selectedFile ? (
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
                <div className="camera-placeholder">
                  <SourceIcon size={36} strokeWidth={1.6} aria-hidden="true" />
                  {enabled ? (
                    "正在等待画面"
                  ) : fileMode ? (
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => inputRef.current?.click()}
                    >
                      选择{fileLabel}文件
                    </button>
                  ) : kind === "webcam" ? (
                    "开始推流后显示摄像头画面"
                  ) : (
                    "连接媒体后显示画面"
                  )}
                </div>
              )}
            </div>
          </div>
          {enabled && (
            <div className="camera-monitor-label flex-wrap">
              <span className="truncate" title={camera?.sourceName}>
                {camera?.sourceName}
              </span>
              {camera && camera.sourceKind !== "image" && (
                <span className="shrink-0">
                  <CameraStats camera={camera} />
                </span>
              )}
            </div>
          )}
        </div>
        <div className="camera-options">
          <h2>{enabled ? "切换来源" : "推流来源"}</h2>
          <Segments
            label="推流来源"
            options={sources}
            disabled={pending}
            value={kind}
            onChange={(value) => {
              setKind(value);
              setError("");
            }}
          />
          <div className="camera-source-fields">
            {kind === "webcam" ? (
              <div className="camera-field">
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
                    ? "授权后请保持此页打开。"
                    : "请通过 HTTPS 或本机 localhost 打开支持摄像头的浏览器。"}
                </p>
              </div>
            ) : kind === "url" ? (
              <div className="grid gap-3">
                <label className="camera-field">
                  <span>
                    链接类型 <span className="text-muted-foreground">必选</span>
                  </span>
                  <ChoiceMenu<MediaKind | "">
                    label="链接类型"
                    placeholder="请选择链接类型"
                    value={urlKind}
                    disabled={pending}
                    onChange={setUrlKind}
                    options={[
                      {
                        value: "image",
                        label: "图片直链",
                        detail: "持续静止画面",
                        icon: Image,
                      },
                      {
                        value: "video",
                        label: "视频直链",
                        detail: "循环播放",
                        icon: Video,
                      },
                      {
                        value: "stream",
                        label: "实时视频流",
                        detail: "HLS / RTSP / RTMP",
                        icon: Link,
                      },
                    ]}
                  />
                </label>
                <label className="camera-field">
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
                          : "粘贴视频流地址"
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
                  hidden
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
                {selectedFile || enabled ? (
                  <button
                    type="button"
                    className="camera-file"
                    disabled={pending}
                    onClick={() => inputRef.current?.click()}
                  >
                    <Images size={20} />
                    <span className="truncate">
                      {selectedFile?.file.name || `选择${fileLabel}文件`}
                    </span>
                    {selectedFile && <span>更换</span>}
                  </button>
                ) : (
                  <p className="camera-help">
                    {kind === "image"
                      ? "图片最大 20 MB，推流时保持静止画面。"
                      : "视频最大 1 GB，推流时循环播放。"}
                  </p>
                )}
              </>
            )}
          </div>
          <label className="camera-field camera-aspect">
            <span>
              <Ratio size={18} aria-hidden="true" />
              输出比例
            </span>
            <ChoiceMenu
              label="输出比例"
              value={aspect}
              disabled={pending}
              onChange={setAspect}
              options={CAMERA_FORMATS.map((item) => ({
                ...item,
                detail: item.width
                  ? `${item.width} × ${item.height}`
                  : "跟随来源",
              }))}
            />
            <span className="leading-relaxed text-muted-foreground">
              {format.value === "original"
                ? "保留原比例，长边最多 1280 像素。"
                : `${format.width} × ${format.height} · 等比补黑边`}
              {enabled && "（下次推流生效）"}
            </span>
          </label>
          {(error || camera?.error) && (
            <p
              className="rounded-2xl bg-destructive/10 p-3 text-sm text-destructive"
              role="alert"
            >
              {error || camera?.error}
            </p>
          )}
        </div>
      </div>
      <footer className="file-camera-actions">
        <span className="mr-auto hidden items-center gap-2 text-xs text-muted-foreground min-[700px]:flex">
          <Info className="size-4" />
          {enabled ? "收起面板后继续推流" : "输出到 Android 虚拟摄像头"}
        </span>
        {!running ? (
          <Button className="flex-1 sm:flex-none" onClick={onConnect}>
            连接设备
          </Button>
        ) : (
          <Button
            disabled={!canStart}
            loading={pending}
            onClick={start}
            className="stream-start"
          >
            <Play className="size-4" />
            {enabled ? "切换并推流" : "开始推流"}
          </Button>
        )}
        {enabled && camera?.managedBy === "server" && (
          <Button
            variant="outline"
            className="stream-pause"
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
            className="stream-stop"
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
