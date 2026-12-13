import { cn } from "@/lib/utils";
import {
  Calculator, CalendarDays, Camera, Clock, CloudSun, Copy, Earth, Folder,
  Image, Mail, Mic, NotebookPen, Settings,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { nodeFetch } from "../lib/node-transport";

const meshIcons = new Map<string, Blob>();
type IconListener = (blob?: Blob) => void;
const pendingIcons = new Map<string, { listeners: Set<IconListener>; cancel: () => void }>();
const waiting = new Set<() => void>();
let active = 0;

function loadIcon(src: string, nodeId: string, path: string) {
  const controller = new AbortController();
  const listeners = new Set<IconListener>();
  const start = async () => {
    active++;
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const res = await nodeFetch(nodeId, path, { signal });
      if (!res.ok) throw new Error("图标加载失败");
      const blob = await res.blob();
      signal.throwIfAborted();
      if (meshIcons.size >= 256) meshIcons.delete(meshIcons.keys().next().value!);
      meshIcons.set(src, blob);
      for (const notify of listeners) notify(blob);
    } catch {
      for (const notify of listeners) notify();
    } finally {
      if (!controller.signal.aborted) pendingIcons.delete(src);
      active--;
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      }
    }
  };
  const task = {
    listeners,
    cancel() {
      pendingIcons.delete(src);
      waiting.delete(start);
      controller.abort();
    },
  };
  pendingIcons.set(src, task);
  if (active >= 4) waiting.add(start);
  else void start();
  return task;
}

function MeshIcon({ src, nodeId, path, onError }: {
  src: string;
  nodeId: string;
  path: string;
  onError: () => void;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState("");
  useEffect(() => {
    let disposed = false;
    let objectUrl = "";
    let release: (() => void) | undefined;
    const show = (blob?: Blob) => {
      if (!blob) return onError();
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    };
    const observer = new IntersectionObserver(entries => {
      if (disposed || !entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      const cached = meshIcons.get(src);
      if (cached) return show(cached);
      const task = pendingIcons.get(src) ?? loadIcon(src, nodeId, path);
      task.listeners.add(show);
      release = () => {
        task.listeners.delete(show);
        if (!task.listeners.size && pendingIcons.get(src) === task) task.cancel();
      };
    }, { rootMargin: "100px" });
    observer.observe(marker.current!);
    return () => {
      disposed = true;
      observer.disconnect();
      release?.();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src, nodeId, path, onError]);
  if (!url) return <span className="absolute inset-0" ref={marker} />;
  return (
    <img
      src={url}
      alt=""
      decoding="async"
      onError={() => {
        meshIcons.delete(src);
        onError();
      }}
    />
  );
}

interface AppIconImageProps {
  src?: string;
  loading?: "eager" | "lazy";
}

export const AppIconImage = memo(function AppIconImage({
  src,
  loading = "eager",
}: AppIconImageProps) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const retryTimerRef = useRef(0);

  useEffect(() => {
    window.clearTimeout(retryTimerRef.current);
    setAttempt(0);
    setFailed(false);
    return () => window.clearTimeout(retryTimerRef.current);
  }, [src]);

  const retry = useCallback(() => {
    if (attempt >= 2) {
      setFailed(true);
      return;
    }
    retryTimerRef.current = window.setTimeout(
      () => setAttempt(current => current + 1),
      700 * (attempt + 1),
    );
  }, [attempt]);

  if (!src || failed) {
    return null;
  }

  const mesh = /^\/api\/nodes\/(mesh%3A[^/]+)(\/api\/app-icon\?.*)$/.exec(src);
  if (mesh) return (
    <MeshIcon
      key={`${src}:${attempt}`}
      src={src}
      nodeId={decodeURIComponent(mesh[1])}
      path={mesh[2]}
      onError={retry}
    />
  );

  const separator = src.includes("?") ? "&" : "?";
  const retrySrc = attempt ? `${src}${separator}retry=${attempt}` : src;
  return (
    <img
      key={retrySrc}
      src={retrySrc}
      alt=""
      loading={loading}
      decoding="async"
      onError={retry}
    />
  );
});

const utilityIcons = [
  [/^(日历|calendar)$/i, CalendarDays, 210],
  [/^(录音机?|recorder)$/i, Mic, 350],
  [/^(文件管理器?|文件|files)$/i, Folder, 42],
  [/^(相机|camera)$/i, Camera, 265],
  [/^(天气|weather)$/i, CloudSun, 200],
  [/^(计算器|calculator)$/i, Calculator, 164],
  [/^(时钟|clock)$/i, Clock, 230],
  [/^(图库|相册|gallery|photos)$/i, Image, 300],
  [/^(浏览器|browser)$/i, Earth, 218],
  [/^(备忘录|笔记|便签|notes)$/i, NotebookPen, 40],
  [/^(设置|settings)$/i, Settings, 205],
  [/^(电子邮件|邮件|邮箱|e?mail)$/i, Mail, 12],
] as const;

export const AppIcon = memo(function AppIcon({
  name,
  src,
  className,
  loading,
  userId = 0,
  running = false,
}: AppIconImageProps & {
  name: string;
  className?: string;
  userId?: number;
  running?: boolean;
}) {
  const fallback = utilityIcons.find(([pattern]) => pattern.test(name));
  const Glyph = fallback?.[1];
  const hue = fallback?.[2] ?? ((name.codePointAt(0) ?? 0) * 137) % 360;
  return (
    <span
      className={cn(
        "relative inline-grid size-12 shrink-0 rounded-[22%] text-sm font-semibold",
        className,
      )}
    >
      <span className="relative grid size-full place-items-center overflow-hidden rounded-[inherit] bg-primary/10 text-primary [&:has(img)]:bg-transparent [&>img]:absolute [&>img]:inset-0 [&>img]:size-full [&>img]:object-cover [&:has(img)>span]:invisible">
        <span aria-hidden="true" className="grid size-full place-items-center"
          style={{ background: `hsl(${hue} 80% 86%)`, color: `hsl(${hue} 67% 27%)` }}>
          {Glyph ? <Glyph size="54%" strokeWidth={1.9} /> : name.trim().slice(0, 1)}
        </span>
        <AppIconImage src={src} loading={loading} />
      </span>
      {userId !== 0 && (
        <span
          className="absolute -right-1 -bottom-1 grid size-5 place-items-center rounded-md bg-primary text-primary-foreground shadow ring-2 ring-background"
          aria-label={`分身 · 用户 ${userId}`}
          title={`分身 · 用户 ${userId}`}
        >
          <Copy className="size-3" aria-hidden="true" />
        </span>
      )}
      {running && (
        <span
          className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)] ring-2 ring-background"
          aria-label="运行中"
        />
      )}
    </span>
  );
});
