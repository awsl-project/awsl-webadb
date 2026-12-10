import { appKey, appLabel } from "../../shared/apps";
import { useMemo, useState } from "react";
import {
  Check,
  LoaderCircle,
  Pin,
  RefreshCw,
  Search,
  Smartphone,
  X,
} from "lucide-react";
import type { InstalledApp } from "../types";
import { AppIcon } from "./AppIconImage";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

interface AppsViewProps {
  apps: InstalledApp[];
  error: string;
  pending: string;
  hasDevice: boolean;
  runningPackages: Set<string>;
  onRefresh: () => void;
  onLaunch: (app: InstalledApp) => void;
  onConnect: () => void;
  desktopPackages: Set<string>;
  onToggleDesktop: (packageName: string) => void;
}

export function AppsView({
  apps,
  error,
  pending,
  hasDevice,
  runningPackages,
  onRefresh,
  onLaunch,
  onConnect,
  desktopPackages,
  onToggleDesktop,
}: AppsViewProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");

  const visibleApps = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return apps
      .filter(
        (app) =>
          `${appLabel(app)} ${app.packageName}`
            .toLocaleLowerCase()
            .includes(normalized) &&
          (filter === "all" ||
            (filter === "user" && !app.system) ||
            (filter === "system" && app.system) ||
            (filter === "pinned" && desktopPackages.has(appKey(app)))),
      )
      .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));
  }, [apps, query, filter, desktopPackages]);

  const groups = useMemo(
    () => [
      { title: "用户应用", apps: visibleApps.filter((app) => !app.system) },
      { title: "系统应用", apps: visibleApps.filter((app) => app.system) },
    ],
    [visibleApps],
  );

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="应用列表">
      <div className="shrink-0 space-y-3 px-4 pt-4 pb-3 sm:px-6">
        <div className="flex items-center gap-2">
          <label className="relative block min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                const firstVisible = groups.find((group) => group.apps.length)
                  ?.apps[0];
                if (event.key === "Enter" && firstVisible) {
                  event.preventDefault();
                  onLaunch(firstVisible);
                } else if (event.key === "Escape" && query) {
                  event.stopPropagation();
                  setQuery("");
                }
              }}
              placeholder="搜索应用名称或包名，回车启动首个…"
              aria-label="搜索应用或包名"
              className="h-11 rounded-full border-border/80 bg-muted/60 pr-11 pl-10 text-base shadow-none sm:text-sm"
            />
            {query && (
              <Button
                variant="ghost"
                size="icon"
                className="absolute top-0 right-0 size-11 rounded-full"
                aria-label="清除搜索"
                onClick={() => setQuery("")}
              >
                <X className="size-4" />
              </Button>
            )}
          </label>
          <Button
            variant="outline"
            size="icon"
            className="size-11 shrink-0 rounded-full"
            disabled={!hasDevice || Boolean(pending)}
            onClick={onRefresh}
            aria-label="刷新应用列表"
            title={pending || "刷新应用列表"}
          >
            <RefreshCw className={`size-4 ${pending ? "animate-spin" : ""}`} />
          </Button>
        </div>

        <ToggleGroup
          type="single"
          value={filter}
          onValueChange={(value) => {
            if (value) setFilter(value);
          }}
          className="flex-wrap justify-start gap-1.5"
          spacing={1}
          aria-label="应用分类"
        >
          {[
            ["all", "全部应用"],
            ["user", "用户应用"],
            ["system", "系统应用"],
            ["pinned", "桌面收藏"],
          ].map(([id, label]) => (
            <ToggleGroupItem
              key={id}
              value={id}
              className="h-9 rounded-full px-3.5 text-xs"
            >
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        {error && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 rounded-2xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
          >
            <span className="flex-1">{error}</span>
            <Button
              variant="outline"
              size="sm"
              className="h-8 rounded-full"
              onClick={onRefresh}
              disabled={Boolean(pending)}
            >
              重新读取
            </Button>
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6">
        {!hasDevice ? (
          <div className="phone-section-card mt-4 flex min-h-56 flex-col items-center justify-center gap-4 p-6 text-center">
            <span className="grid size-12 place-items-center rounded-2xl bg-primary/15 text-primary">
              <Smartphone className="size-6" />
            </span>
            <div className="space-y-1">
              <strong className="block text-sm font-semibold">
                连接设备后浏览应用
              </strong>
              <p className="m-0 text-xs text-muted-foreground">
                支持查看主用户与分身应用，并将常用 App 固定到手机桌面。
              </p>
            </div>
            <Button
              variant="outline"
              className="rounded-full"
              onClick={onConnect}
            >
              连接 Android 设备
            </Button>
          </div>
        ) : pending && !visibleApps.length ? (
          <div className="flex min-h-52 items-center justify-center gap-3 text-sm text-muted-foreground">
            <LoaderCircle className="size-5 animate-spin" />
            {pending}
          </div>
        ) : !visibleApps.length && !error ? (
          <p className="py-16 text-center text-sm text-muted-foreground">
            没有匹配的应用
          </p>
        ) : null}

        {hasDevice &&
          groups
            .filter((group) => group.apps.length)
            .map((group) => (
              <section key={group.title} className="mt-2 mb-6">
                <div className="mb-3 flex items-center justify-between px-1">
                  <h2 className="m-0 text-xs font-semibold tracking-wide text-muted-foreground">
                    {group.title}
                  </h2>
                  <span className="font-mono text-[11px] text-muted-foreground/75">
                    {group.apps.length}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-[repeat(auto-fill,minmax(100px,1fr))] sm:gap-2.5">
                  {group.apps.map((app) => {
                    const key = appKey(app);
                    const pinned = desktopPackages.has(key);
                    const running = runningPackages.has(key);
                    const displayName =
                      app.name === app.packageName
                        ? app.packageName.split(".").at(-1)
                        : app.name;
                    return (
                      <article key={key} className="phone-drawer-tile">
                        <button
                          type="button"
                          className="phone-drawer-pin"
                          onClick={() => onToggleDesktop(key)}
                          aria-label={`${pinned ? "从桌面移除" : "固定到桌面"}${appLabel(app)}`}
                          aria-pressed={pinned}
                          title={pinned ? "已固定到桌面（点击移除）" : "固定到桌面"}
                        >
                          {pinned ? (
                            <Check className="size-3.5" aria-hidden="true" />
                          ) : (
                            <Pin className="size-3.5" aria-hidden="true" />
                          )}
                        </button>

                        <button
                          type="button"
                          className="flex w-full min-w-0 cursor-pointer flex-col items-center gap-2 rounded-2xl border-0 bg-transparent px-1 pt-3 pb-2 text-foreground transition-transform active:scale-95"
                          onClick={() => onLaunch(app)}
                          aria-label={`打开${appLabel(app)}`}
                          title={`${app.packageName} · 用户 ${app.userId}`}
                        >
                          <AppIcon
                            name={app.name}
                            src={app.iconUrl}
                            className="size-14 shadow-md"
                            loading="lazy"
                            userId={app.userId}
                            running={running}
                          />
                          <span className="w-full truncate text-center text-xs font-medium">
                            {displayName}
                          </span>
                        </button>
                      </article>
                    );
                  })}
                </div>
              </section>
            ))}
      </div>
    </section>
  );
}
