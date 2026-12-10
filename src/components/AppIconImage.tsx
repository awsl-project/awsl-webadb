import { cn } from "@/lib/utils";
import { Copy } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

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

  if (!src || failed) {
    return null;
  }

  const separator = src.includes("?") ? "&" : "?";
  const retrySrc = attempt ? `${src}${separator}retry=${attempt}` : src;
  return (
    <img
      key={retrySrc}
      src={retrySrc}
      alt=""
      loading={loading}
      decoding="async"
      onError={() => {
        if (attempt >= 2) {
          setFailed(true);
          return;
        }
        retryTimerRef.current = window.setTimeout(
          () => setAttempt((current) => current + 1),
          700 * (attempt + 1),
        );
      }}
    />
  );
});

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
  return (
    <span
      className={cn(
        "relative inline-grid size-12 shrink-0 rounded-[22%] text-sm font-semibold",
        className,
      )}
    >
      <span className="relative grid size-full place-items-center overflow-hidden rounded-[inherit] border border-white/20 bg-gradient-to-br from-white/25 to-white/5 shadow-[0_6px_18px_rgba(0,0,0,0.22),inset_0_1px_0_rgba(255,255,255,0.28)] [&>img]:absolute [&>img]:inset-0 [&>img]:size-full [&>img]:object-cover [&:has(img)>span]:invisible">
        <span>{name.trim().slice(0, 1)}</span>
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
