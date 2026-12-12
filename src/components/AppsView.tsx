import { DevicePrompt } from "./DevicePrompt";
import { appKey, appLabel } from "../../shared/apps";
import { useMemo, useState } from "react";
import {
  Check,
  Pin,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { InstalledApp } from "../types";
import { AppIcon } from "./AppIconImage";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Segments } from "./ui/choice";
import { Loading } from "./ui/loading";

interface AppsViewProps {
  apps: InstalledApp[];
  error: string;
  pending: string;
  hasDevice: boolean;
  autoFocus?: boolean;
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
  autoFocus,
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

  if (!hasDevice) return <DevicePrompt description="连接后可浏览、启动应用，或将它们固定到桌面。" onConnect={onConnect} />;

  return (
    <section className="flex min-h-0 flex-auto flex-col" aria-label="应用列表">
      <div className="app-filters shrink-0 space-y-3 px-[var(--gutter)] pt-4 pb-3">
        <div className="flex items-center gap-2">
          <label className="relative block min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus={autoFocus}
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
              placeholder="搜索应用或包名"
              aria-label="搜索应用或包名"
              className="h-11 rounded-xl border-border/80 bg-muted/60 pr-11 pl-10 text-base shadow-none sm:text-sm"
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
            className="size-11 shrink-0 rounded-xl"
            disabled={Boolean(pending)}
            onClick={onRefresh}
            loading={Boolean(pending) && visibleApps.length > 0}
            aria-label="刷新应用列表"
            title={pending || "刷新应用列表"}
          >
            <RefreshCw className="size-4" />
          </Button>
        </div>

        <Segments
          label="应用分类"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "全部应用" },
            { value: "user", label: "用户应用" },
            { value: "system", label: "系统应用" },
            { value: "pinned", label: "桌面收藏" },
          ]}
        />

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

      <div className="min-h-0 flex-auto overflow-y-auto overscroll-contain px-[var(--gutter)] pb-4">
        {pending && !visibleApps.length ? (
          <Loading label={pending} layout="apps" />
        ) : !visibleApps.length && !error ? (
          <p className="py-16 text-center text-sm text-muted-foreground">
            没有匹配的应用
          </p>
        ) : null}

        {groups
            .filter((group) => group.apps.length)
            .map((group) => (
              <section key={group.title} className="mt-2 mb-6 last:mb-0">
                <div className="mb-1 flex items-center justify-between px-1">
                  <h2 className="m-0 text-sm font-semibold tracking-wide text-muted-foreground">
                    {group.title}
                  </h2>
                  <span className="font-mono text-sm text-muted-foreground">
                    {group.apps.length}
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-x-6 min-[660px]:grid-cols-2">
                  {group.apps.map((app) => {
                    const key = appKey(app);
                    const pinned = desktopPackages.has(key);
                    const running = runningPackages.has(key);
                    const displayName =
                      app.name === app.packageName
                        ? app.packageName.split(".").at(-1)
                        : app.name;
                    return (
                      <article key={key} className="phone-drawer-tile only:col-span-full">
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 items-center gap-3 bg-transparent py-3 pl-1 text-left"
                          onClick={() => onLaunch(app)}
                          aria-label={`打开${appLabel(app)}`}
                          title={`${app.packageName} · 用户 ${app.userId}`}
                        >
                          <AppIcon
                            name={app.name}
                            src={app.iconUrl}
                            className="size-11"
                            loading="lazy"
                            userId={app.userId}
                            running={running}
                          />
                          <span className="grid min-w-0 gap-1">
                            <span className="truncate text-[15px] font-medium">{displayName}</span>
                            <span className="truncate text-[13px] text-muted-foreground">{app.packageName}</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          className="phone-drawer-pin"
                          onClick={() => onToggleDesktop(key)}
                          aria-label={`${pinned ? "从桌面移除" : "固定到桌面"}${appLabel(app)}`}
                          aria-pressed={pinned}
                          title={pinned ? "已固定到桌面（点击移除）" : "固定到桌面"}
                        >
                          {pinned ? (
                            <Check className="size-4" aria-hidden="true" />
                          ) : (
                            <Pin className="size-4" aria-hidden="true" />
                          )}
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
