import { internalApps, launcherKey, launcherLabel, launcherDetail, LauncherIcon, type LauncherApp } from "./Launcher";
import { useListPage, type ListMemory } from "../hooks/useListPage";
import { useLayoutEffect, useMemo, useState } from "react";
import {
  Check,
  Pin,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { InstalledApp } from "../types";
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
  memory?: ListMemory;
  startEditing?: boolean;
  savingFavorites?: boolean;
  onLaunch: (app: LauncherApp) => void;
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
  memory,
  startEditing = false,
  savingFavorites = false,
  onLaunch,
  onConnect,
  desktopPackages,
  onToggleDesktop,
}: AppsViewProps) {
  const [editing, setEditing] = useState(startEditing);
  const [query, setQuery] = useState(memory?.query ?? "");
  const [filter, setFilter] = useState(memory?.filter ?? "all");
  useLayoutEffect(() => {
    if (memory) Object.assign(memory, { query, filter });
  }, [memory, query, filter]);

  const groups = useMemo(() => {
    const search = query.trim().toLocaleLowerCase();
    const matches = (app: LauncherApp) =>
      (filter !== "pinned" || desktopPackages.has(launcherKey(app))) &&
      (!search || `${launcherLabel(app)} ${launcherDetail(app)}`.toLocaleLowerCase().includes(search));
    const visible = hasDevice ? apps.filter(matches).sort((a, b) => a.name.localeCompare(b.name, "zh-CN")) : [];
    return [
      { title: "WebADB", apps: filter === "all" || filter === "pinned" ? internalApps.filter(matches) : [] },
      { title: "用户应用", apps: filter === "system" ? [] : visible.filter(app => !app.system) },
      { title: "系统应用", apps: filter === "user" ? [] : visible.filter(app => app.system) },
    ].filter(group => group.apps.length);
  }, [apps, query, filter, desktopPackages, hasDevice]);
  const count = groups.reduce((sum, group) => sum + group.apps.length, 0);
  const { root, more, limit, loadMore } = useListPage(memory, filter + query, count, !hasDevice || apps.length > 0);
  let remaining = limit;
  return (
    <section className="flex min-h-0 flex-auto flex-col" aria-label="应用列表" data-editing={editing}>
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
                  if (editing && savingFavorites) return;
                  event.preventDefault();
                  if (editing) onToggleDesktop(launcherKey(firstVisible));
                  else onLaunch(firstVisible);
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
            disabled={!hasDevice || Boolean(pending)}
            onClick={onRefresh}
            loading={Boolean(pending) && apps.length > 0}
            aria-label="刷新应用列表"
            title={pending || "刷新应用列表"}
          >
            <RefreshCw className="size-4" />
          </Button>
          <Button variant={editing ? "default" : "secondary"} aria-pressed={editing}
            className="h-11 shrink-0 rounded-xl px-3" title="选择要固定到桌面的应用" onClick={() => setEditing(!editing)}>
            {editing ? "完成" : "整理"}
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
              disabled={!hasDevice || Boolean(pending)}
            >
              重新读取
            </Button>
          </div>
        )}
      </div>

      <div ref={root} className="drawer-scroll min-h-0 flex-auto overflow-y-auto overscroll-contain px-[var(--gutter)] pb-4">
        {editing && <p role="status" className="mb-3 text-sm text-muted-foreground">{savingFavorites ? "正在保存桌面布局…" : "点选应用以固定到桌面或移除"}</p>}
        {groups.map(group => {
          if (remaining <= 0) return null;
          const items = group.apps.slice(0, remaining);
          remaining -= items.length;
          return (
            <section className="drawer-group" key={group.title}>
              <h2>{group.title}<span>{group.apps.length}</span></h2>
              <div className="drawer-grid">
                {items.map(app => {
                  const key = launcherKey(app);
                  const pinned = desktopPackages.has(key);
                  const label = launcherLabel(app);
                  return (
                    <article key={key} className="phone-drawer-tile">
                      <button type="button" className="drawer-launch disabled:cursor-wait disabled:opacity-60" disabled={editing && savingFavorites}
                        onClick={() => editing ? onToggleDesktop(key) : onLaunch(app)}
                        aria-pressed={editing ? pinned : undefined}
                        onContextMenu={event => { event.preventDefault(); setEditing(true); }}
                        aria-label={editing ? `${pinned ? "从桌面移除" : "固定到桌面"}${label}` : `打开${label}`} title={`${label} · ${launcherDetail(app)}`}>
                        <LauncherIcon app={app} className="drawer-icon" lazy running={runningPackages.has(key)} />
                        <span className="w-full truncate">{app.name === launcherDetail(app) ? app.name.split(".").at(-1) : app.name}</span>
                      </button>
                      <span className="phone-drawer-pin" aria-hidden="true" data-pinned={pinned}>
                        {pinned ? <Check size={13} /> : <Pin size={13} />}
                      </span>
                    </article>
                  );
                })}
              </div>
            </section>
          );
        })}
        {count > limit && <Button ref={more} variant="ghost" className="w-full" onClick={loadMore}>显示更多应用</Button>}
        {!hasDevice ? (
          <Button variant="outline" className="mt-5 w-full" onClick={onConnect}>连接设备以浏览 Android 应用</Button>
        ) : pending && !apps.length ? (
          <Loading label={pending} layout="apps" />
        ) : !count && !error ? (
          <p className="py-12 text-center text-sm text-muted-foreground">没有匹配的应用</p>
        ) : null}
      </div>
    </section>
  );
}
