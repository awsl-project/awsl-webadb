import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, EllipsisVertical, LoaderCircle, Pencil, Pin, PinOff, RefreshCw, X } from "lucide-react";
import { ContextMenu, DropdownMenu } from "radix-ui";
import { type WorkspacePlugins, launcherKey, launcherLabel, launcherName, launcherDetail, LauncherIcon, type LauncherApp } from "./Launcher";
import { useListPage, type ListMemory } from "../hooks/useListPage";
import type { InstalledApp } from "../types";
import { Button } from "./ui/button";
import { DropdownMenuContent, DropdownMenuRadioItem } from "./ui/dropdown-menu";
import { PACKAGE_PATTERN } from "../../shared/apps";
import { phoneApp } from "../hooks/useHyperConnectApps";
import { Loading } from "./ui/loading";

const categories = [
  ["all", "全部应用"],
  ["webadb", "WebADB"],
  ["user", "用户应用"],
  ["system", "系统应用"],
  ["pinned", "桌面收藏"],
] as const;
const names = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

interface AppsViewProps {
  plugins: WorkspacePlugins;
  recentCount: number;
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
  onDismiss: () => void;
  desktopPackages: Set<string>;
  onToggleDesktop: (packageName: string) => void;
}

export function AppsView({
  plugins, recentCount, apps,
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
  onDismiss,
  desktopPackages,
  onToggleDesktop,
}: AppsViewProps) {
  const [editing, setEditing] = useState(startEditing);
  const [query, setQuery] = useState(memory?.query ?? "");
  const [filter, setFilter] = useState(memory?.filter ?? "all");
  const input = useRef<HTMLInputElement>(null);
  const [order, setOrder] = useState<Map<string, number>>();
  useLayoutEffect(() => {
    if (memory) Object.assign(memory, { query, filter });
  }, [memory, query, filter]);

  const { apps: internalApps, capabilities } = plugins;
  const canLaunchByPackage = !capabilities.allApps && capabilities.appWindows;
  const showRecent = capabilities.recentApps && capabilities.appWindows && filter === "all" && !query.trim();
  const sorted = useMemo(() => {
    if (showRecent) return [...apps, ...internalApps];
    const list: LauncherApp[] = hasDevice ? [...internalApps, ...apps] : [...internalApps];
    if (!order) return list.sort((a, b) => names.compare(launcherName(a), launcherName(b)));
    const position = (app: LauncherApp) => order.get(launcherKey(app)) ?? order.size;
    return list.sort((a, b) => position(a) - position(b));
  }, [apps, hasDevice, order, showRecent, internalApps]);

  const visible = useMemo(() => {
    const search = query.trim().toLocaleLowerCase();
    const matches = sorted.filter(app => {
      if (filter === "pinned" && !desktopPackages.has(launcherKey(app))) return false;
      if (filter === "webadb" && !("tool" in app)) return false;
      if (filter === "system" && ("tool" in app || !app.system)) return false;
      if (filter === "user" && ("tool" in app || app.system)) return false;
      return !search || `${launcherLabel(app)} ${launcherDetail(app)}`.toLocaleLowerCase().includes(search);
    });
    if (!search) return matches;
    const pkg = query.trim();
    if (canLaunchByPackage && filter === "all" && PACKAGE_PATTERN.test(pkg)) {
      const exact = matches.findIndex(app => !("tool" in app) && app.packageName === pkg);
      const target = exact < 0 ? phoneApp(pkg, "按包名打开") : matches.splice(exact, 1)[0];
      return [target, ...matches];
    }
    const rank = (app: LauncherApp) => {
      const name = launcherName(app).toLocaleLowerCase();
      return name === search ? 0 : name.startsWith(search) ? 1 : name.includes(search) ? 2 : 3;
    };
    return matches.sort((a, b) => rank(a) - rank(b));
  }, [sorted, query, filter, desktopPackages, canLaunchByPackage]);

  const { root, more, limit, loadMore } = useListPage(memory, filter + query, visible.length, !hasDevice || apps.length > 0);
  const idleTimer = useRef(0);
  const restoreOrder = useCallback(function schedule() {
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => {
      if (root.current?.querySelector('.drawer-launch:active, .drawer-launch[data-state="open"]')) return schedule();
      setOrder(undefined);
    }, 700);
  }, [root]);

  useEffect(() => {
    if (!order) return;
    restoreOrder();
    return () => window.clearTimeout(idleTimer.current);
  }, [apps, order, restoreOrder]);

  const keepOrder = () => {
    if (order) return restoreOrder();
    if (apps.some(app => !app.metadataReady)) {
      setOrder(new Map(sorted.map((app, index) => [launcherKey(app), index])));
    }
  };

  const activate = (app: LauncherApp) => {
    if (!editing) return onLaunch(app);
    if (!savingFavorites) onToggleDesktop(launcherKey(app));
  };

  const renderGrid = (items: LauncherApp[]) => (
    <div className="drawer-grid">
      {items.map(app => {
        const key = launcherKey(app);
        const pinned = desktopPackages.has(key);
        const label = launcherLabel(app);
        const action = pinned ? "从桌面移除" : "固定到桌面";
        return (
          <ContextMenu.Root key={key}>
            <ContextMenu.Trigger asChild disabled={editing}>
              <button type="button" className="drawer-launch" data-pinned={pinned} disabled={editing && savingFavorites}
                onClick={() => activate(app)} aria-pressed={editing ? pinned : undefined}
                aria-label={`${editing ? action : "打开"}${label}`} title={`${label} · ${launcherDetail(app)}`}>
                <LauncherIcon app={app} className="drawer-icon" lazy running={runningPackages.has(key)} />
                <span className="w-full truncate">{launcherName(app)}</span>
                {editing && (
                  <span className="phone-drawer-pin" aria-hidden="true">
                    {pinned ? <Check size={13} /> : <Pin size={13} />}
                  </span>
                )}
              </button>
            </ContextMenu.Trigger>
            <ContextMenu.Portal>
              <ContextMenu.Content className="choice-menu" collisionPadding={12}>
                <ContextMenu.Label className="max-w-56 px-3 py-2 text-sm font-medium">
                  <span className="block truncate">{label}</span>
                  <span className="block truncate text-xs text-muted-foreground">{launcherDetail(app)}</span>
                </ContextMenu.Label>
                <ContextMenu.Item className="choice-option" disabled={savingFavorites} onSelect={() => onToggleDesktop(key)}>
                  {pinned ? <PinOff size={17} /> : <Pin size={17} />} {action}
                </ContextMenu.Item>
              </ContextMenu.Content>
            </ContextMenu.Portal>
          </ContextMenu.Root>
        );
      })}
    </div>
  );

  return (
    <section className="app-drawer" aria-label="应用列表" data-editing={editing}>
      <div className="drawer-search">
        <button type="button" aria-label="关闭全部应用" title="返回桌面" onClick={onDismiss}>
          <ArrowLeft size={21} />
        </button>
        <input
          ref={input}
          type="search"
          autoFocus={autoFocus}
          autoComplete="off"
          enterKeyHint="search"
          value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter" && visible[0]) {
              event.preventDefault();
              activate(visible[0]);
            } else if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              root.current?.querySelector<HTMLButtonElement>(".drawer-launch")?.focus();
            }
          }}
          placeholder={canLaunchByPackage ? "搜索应用或输入完整包名" : "搜索应用"}
          aria-label="搜索应用或包名"
        />
        {query && (
          <button type="button" aria-label="清除搜索" onClick={() => {
            setQuery("");
            input.current?.focus();
          }}>
            <X size={19} />
          </button>
        )}
        {editing ? (
          <button type="button" className="drawer-done" onClick={() => setEditing(false)}>完成</button>
        ) : (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger aria-label="抽屉选项" title="抽屉选项">
              {pending ? <LoaderCircle className="animate-spin" size={19} /> : <EllipsisVertical size={21} />}
            </DropdownMenu.Trigger>
            <DropdownMenuContent align="end" collisionPadding={10}>
              <DropdownMenu.RadioGroup aria-label="应用分类" value={filter} onValueChange={setFilter}>
                {categories.filter(([value]) => capabilities.allApps || (value !== "user" && value !== "system")).map(([value, label]) => (
                  <DropdownMenuRadioItem key={value} value={value}>{label}</DropdownMenuRadioItem>
                ))}
              </DropdownMenu.RadioGroup>
              <DropdownMenu.Separator className="my-1 h-px bg-border" />
              <DropdownMenu.Item className="choice-option" onSelect={() => setEditing(true)}>
                <Pencil size={17} />整理桌面
              </DropdownMenu.Item>
              {(capabilities.allApps || (capabilities.appWindows && capabilities.recentApps)) && <DropdownMenu.Item className="choice-option data-disabled:opacity-50"
                disabled={!hasDevice || Boolean(pending)} onSelect={() => { setOrder(undefined); onRefresh(); }}>
                <RefreshCw size={17} />刷新应用列表
              </DropdownMenu.Item>}
            </DropdownMenuContent>
          </DropdownMenu.Root>
        )}
      </div>
      {(editing || filter !== "all") && (
        <div className="drawer-mode">
          {filter !== "all" && (
            <button type="button" aria-label="清除分类" onClick={() => setFilter("all")}>
              {categories.find(([id]) => id === filter)?.[1]} <X size={15} />
            </button>
          )}
          {editing && <span role="status">{savingFavorites ? "正在保存…" : "点选图标添加到桌面或移除"}</span>}
        </div>
      )}
      <div ref={root} className="drawer-scroll" onPointerDownCapture={keepOrder} onScroll={keepOrder} onWheel={keepOrder} onFocus={keepOrder}>
        {error && (
          <div role="alert" className="mb-2 flex items-center gap-2 text-sm text-destructive">
            <span className="flex-1">{error}</span>
            <Button variant="outline" size="sm" onClick={onRefresh} disabled={!hasDevice || Boolean(pending)}>重新读取</Button>
          </div>
        )}
        {showRecent ? (
          <>
            <section aria-label="最近应用">
              <h3 className="mx-2 mb-1 text-sm font-medium">最近应用</h3>
              {recentCount > 0
                ? renderGrid(visible.slice(0, recentCount))
                : !pending && !error && (
                  <p className="mx-2 py-2 text-sm text-muted-foreground">在手机或镜像里打开应用后，会在这里显示。</p>
                )}
            </section>
            <h3 className="mx-2 mt-4 mb-1 text-sm font-medium">
              {apps.length > recentCount ? "其他收藏和 WebADB 工具" : "WebADB 工具"}
            </h3>
            {renderGrid(visible.slice(recentCount, limit))}
          </>
        ) : renderGrid(visible.slice(0, limit))}
        {visible.length > limit && <Button ref={more} variant="ghost" className="w-full" onClick={loadMore}>显示更多应用</Button>}
        {!hasDevice ? (
          <Button variant="outline" className="mt-5 w-full" onClick={onConnect}>连接设备以浏览 Android 应用</Button>
        ) : pending && !apps.length ? (
          <Loading label={pending} layout="apps" />
        ) : !visible.length && !error ? (
          <div className="py-12 text-center text-sm text-muted-foreground">
            <p role="status">没有匹配的应用</p>
            {filter !== "all" && <Button variant="ghost" onClick={() => setFilter("all")}>搜索全部应用</Button>}
          </div>
        ) : null}
      </div>
    </section>
  );
}
