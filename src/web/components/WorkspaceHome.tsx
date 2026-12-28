import {
  type CSSProperties,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Check, Minus, Pencil, Plus, Search, X } from "lucide-react";
import { LauncherIcon, launcherKey, launcherLabel, launcherName, launcherDetail, type LauncherApp } from "./Launcher";
import type { PanelView } from "../types";
import { Loading } from "./ui/loading";
import { Button } from "./ui/button";

interface Props {
  apps: LauncherApp[];
  allApps: LauncherApp[];
  pending: string;
  runningPackages: Set<string>;
  iconSize: "compact" | "standard" | "large";
  savingFavorites?: boolean;
  onSearchActiveChange?: (active: boolean) => void;
  onOpen: (view: PanelView) => void;
  onLaunch: (app: LauncherApp) => void;
  onAddApp: () => void;
  onRemoveApp?: (packageKey: string) => void;
  onReorderApps?: (orderedKeys: string[]) => void;
}

const HomeClockWidget = memo(function HomeClockWidget() {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(id);
  }, []);

  const timeText = now.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const dateText = now.toLocaleDateString("zh-CN", {
    month: "long",
    day: "numeric",
  });

  return (
    <div className="phone-clock-hero">
      <time className="phone-clock-time" dateTime={now.toISOString()}>
        {timeText}
      </time>
      <div className="phone-clock-meta">
        <span>{dateText}</span>
        <span>{now.toLocaleDateString("zh-CN", { weekday: "long" })}</span>
      </div>
    </div>
  );
});

export const WorkspaceHome = memo(function WorkspaceHome({
  apps,
  allApps,
  pending,
  runningPackages,
  iconSize,
  savingFavorites = false,
  onSearchActiveChange,
  onOpen,
  onLaunch,
  onAddApp,
  onRemoveApp,
  onReorderApps,
}: Props) {
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [editMode, setEditing] = useState(false);
  const [moveFrom, setMoveFrom] = useState<string | null>(null);
  const setEditMode = useCallback((editing: boolean) => {
    setEditing(editing);
    setMoveFrom(null);
  }, []);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const launchSearchResult = (app: LauncherApp) => {
    searchInputRef.current?.blur();
    setSearchQuery("");
    setSearchFocused(false);
    onLaunch(app);
  };
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const pagerRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(0);
  const [{ columns, rows, side }, setGrid] = useState({ columns: 4, rows: 6, side: false });
  const pageSize = columns * rows;
  const firstPageSize = side ? (columns - 2) * rows : columns * (rows - 2);
  const pageCount = 1 + Math.ceil(Math.max(0, apps.length - firstPageSize) / pageSize);
  const currentPage = Math.min(page, pageCount - 1);
  const swipe = useRef<{ x: number; y: number; atTop: boolean; atBottom: boolean } | null>(null);
  const longPressTimer = useRef<number | null>(null);

  const scrollToPage = useCallback((index: number, behavior: ScrollBehavior = "auto") => {
    const pager = pagerRef.current;
    if (pager) pager.scrollTo({ left: index * pager.clientWidth, behavior });
  }, []);

  useLayoutEffect(() => {
    const first = pagerRef.current?.firstElementChild;
    if (!first) return;
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      if (!width || !height) return;
      const side = width >= 460 && window.matchMedia("(orientation: landscape)").matches;
      const columns = Math.max(3, Math.min(side ? 6 : 4, Math.floor(width / 70)));
      const rows = Math.max(side ? 2 : 3, Math.min(side ? 4 : 6, Math.floor(height / 66)));
      setGrid({ columns, rows, side });
    });
    observer.observe(first);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const alignPage = () => scrollToPage(currentPage, "instant");
    window.addEventListener("resize", alignPage);
    return () => window.removeEventListener("resize", alignPage);
  }, [currentPage, scrollToPage]);

  const size = {
    compact: "size-12",
    standard: "size-14 sm:size-16",
    large: "size-16 sm:size-[72px]",
  }[iconSize];

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLocaleLowerCase();
    if (!q) return [];
    const source = allApps.length ? allApps : apps;
    const rank = (app: LauncherApp) => {
      if ("tool" in app && app.tool === "settings" && "设置".startsWith(q)) return -1;
      return launcherName(app).toLocaleLowerCase().startsWith(q) ? 0 : 1;
    };
    return source
      .filter((app) =>
        `${launcherLabel(app)} ${launcherDetail(app)}`.toLocaleLowerCase().includes(q),
      )
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, "zh-CN"))
      .slice(0, 8);
  }, [searchQuery, allApps, apps]);

  const showResults = searchFocused && searchQuery.trim().length > 0;
  useEffect(() => {
    onSearchActiveChange?.(showResults);
  }, [onSearchActiveChange, showResults]);

  useEffect(() => {
    setActiveIndex(0);
  }, [searchQuery]);

  useEffect(() => {
    if (searchFocused) {
      searchInputRef.current?.focus();
      document.getElementById(`home-result-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, searchFocused]);

  // Global "/" or Cmd/Ctrl+K focuses inline home search directly
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.defaultPrevented || event.isComposing || target instanceof HTMLCanvasElement) return;
      const inEditable =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      if (event.key === "Escape" && editMode) {
        setEditMode(false);
        return;
      }
      if (inEditable || !searchInputRef.current || document.querySelector('[aria-modal="true"], [data-slot="dialog-content"]')) return;
      if (
        (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) ||
        (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey))
      ) {
        event.preventDefault();
        scrollToPage(0, "instant");
        setPage(0);
        setSearchFocused(true);
        searchInputRef.current.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editMode, setEditMode, scrollToPage]);

  useEffect(() => {
    if (!searchFocused) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        searchBoxRef.current &&
        !searchBoxRef.current.contains(event.target as Node)
      ) {
        setSearchFocused(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [searchFocused]);

  const clearLongPress = useCallback(() => {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  }, []);

  const handleTilePointerDown = useCallback(() => {
    if (editMode || (!onRemoveApp && !onReorderApps)) return;
    clearLongPress();
    longPressTimer.current = window.setTimeout(() => {
      setEditMode(true);
    }, 520);
  }, [clearLongPress, editMode, onRemoveApp, onReorderApps, setEditMode]);

  const moveApp = useCallback(
    (sourceKey: string, targetKey: string) => {
      setMoveFrom(null);
      if (savingFavorites || sourceKey === targetKey || !onReorderApps) return;
      const keys = apps.map(launcherKey);
      const from = keys.indexOf(sourceKey);
      const to = keys.indexOf(targetKey);
      if (from === -1 || to === -1) return;
      const next = [...keys];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      onReorderApps(next);
    },
    [apps, onReorderApps, savingFavorites],
  );

  useEffect(() => clearLongPress, [clearLongPress]);

  const editControls = editMode ? (
    <div className="home-app-heading">
      <span role="status">
        {moveFrom ? "点选目标位置，再点原图标取消" : "点选或拖动排序，点减号移除"}
      </span>
      <button type="button" onClick={onAddApp} aria-label="添加应用到桌面" title="添加应用">
        <Plus size={18} />
      </button>
      <button
        type="button"
        className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground"
        onClick={() => setEditMode(false)}
      >
        <Check className="size-3.5" aria-hidden="true" />
        完成
      </button>
    </div>
  ) : null;

  const widgets = (
      <div className="phone-home-widgets">
        {editControls ?? <HomeClockWidget />}

        <div
          ref={searchBoxRef}
          className="home-search relative z-10"
          onBlur={event => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setSearchFocused(false);
          }}
        >
          <div className="phone-search-pill-box">
            <Search
              className="size-4 shrink-0 opacity-70"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="search"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={showResults}
              aria-controls={showResults ? "home-results" : undefined}
              aria-activedescendant={showResults && searchResults[activeIndex] ? `home-result-${activeIndex}` : undefined}
              value={searchQuery}
              onFocus={() => setSearchFocused(true)}
              onChange={(event) => {
                setSearchQuery(event.target.value);
                setSearchFocused(true);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape") {
                  if (searchQuery) {
                    setSearchQuery("");
                  } else {
                    setSearchFocused(false);
                    searchInputRef.current?.blur();
                  }
                  return;
                }
                if (!searchResults.length) return;
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setActiveIndex((i) => (i + 1) % searchResults.length);
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setActiveIndex(
                    (i) => (i - 1 + searchResults.length) % searchResults.length,
                  );
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  launchSearchResult(searchResults[activeIndex] ?? searchResults[0]);
                }
              }}
              placeholder="搜索应用"
              aria-label="搜索或打开全部应用"
              className="min-w-0 flex-1 border-0 bg-transparent text-base text-inherit outline-none placeholder:text-current/60 [&::-webkit-search-cancel-button]:hidden"
            />
            {searchQuery ? (
              <button
                type="button"
                className="-mr-3 grid size-11 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-current/10 text-inherit hover:bg-current/20"
                aria-label="清除搜索"
                onClick={() => {
                  setSearchQuery("");
                  searchInputRef.current?.focus();
                }}
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : (
              <>
                <kbd className="hidden rounded-md border border-current/20 px-2 text-xs opacity-75 sm:block"
                  aria-hidden="true">/</kbd>
                {apps.length > 0 && !editMode && (
                  <button
                    type="button"
                    className="-mr-3 grid size-11 shrink-0 place-items-center rounded-full text-current/70 hover:bg-current/10"
                    onClick={() => setEditMode(true)}
                    aria-label="整理"
                    title="整理桌面"
                  >
                    <Pencil size={16} aria-hidden="true" />
                  </button>
                )}
              </>
            )}
          </div>

          {showResults ? (
            <div
              id="home-results"
              className="phone-search-results"
              role="listbox"
              tabIndex={-1}
              aria-label="搜索结果"
            >
              {searchResults.length ? (
                searchResults.map((app, index) => {
                  const key = launcherKey(app);
                  const isActive = index === activeIndex;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="option"
                      id={`home-result-${index}`}
                      tabIndex={-1}
                      aria-selected={isActive}
                      className={`phone-search-result-row ${isActive ? "is-active" : ""}`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => launchSearchResult(app)}
                    >
                      <LauncherIcon app={app} className="size-9" running={runningPackages.has(key)} />
                      <span className="min-w-0 flex-1 text-left">
                        <strong className="block truncate text-xs font-semibold">
                          {launcherLabel(app)}
                        </strong>
                        <span className="block truncate font-mono text-[10px] opacity-65">
                          {launcherDetail(app)}
                        </span>
                      </span>
                      <span className="shrink-0 rounded-full bg-current/10 px-2 py-0.5 text-[10px] opacity-75">
                        启动
                      </span>
                    </button>
                  );
                })
              ) : (
                <div className="flex items-center justify-between gap-3 px-3 py-3 text-xs opacity-75">
                  <span>未找到匹配 “{searchQuery}” 的应用</span>
                  <button
                    type="button"
                    className="cursor-pointer rounded-full border border-current/15 bg-current/10 px-2.5 py-1 text-[11px] text-inherit"
                    onClick={() => {
                      setSearchFocused(false);
                      onOpen("apps");
                    }}
                  >
                    查看全部
                  </button>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
  );

  const renderPage = (index: number, pageApps: LauncherApp[]) => (
    <div
      key={index}
      className="phone-home-page"
      inert={index !== currentPage}
      aria-hidden={index !== currentPage}
      onTouchStart={event => {
        const el = event.currentTarget;
        const touch = event.touches[0];
        swipe.current = !searchFocused && event.touches.length === 1 ? {
          x: touch.clientX,
          y: touch.clientY,
          atTop: el.scrollTop <= 0,
          atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 1,
        } : null;
      }}
      onTouchMove={event => {
        const start = swipe.current;
        if (!start) return;
        const touch = event.touches[0];
        if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) clearLongPress();
      }}
      onTouchEnd={event => {
        const start = swipe.current;
        swipe.current = null;
        if (!start) return;
        const dx = start.x - event.changedTouches[0].clientX;
        const dy = start.y - event.changedTouches[0].clientY;
        if (editMode || Math.abs(dy) <= Math.max(72, Math.abs(dx))) return;
        if (start.atBottom && dy > 0) onOpen("apps");
        if (start.atTop && dy < 0 && index === 0) searchInputRef.current?.focus();
      }}
      onTouchCancel={() => { swipe.current = null; }}
      onClick={(event) => {
        if (!editMode || !(event.target instanceof Element)) return;
        if (event.target.matches(".phone-home-page, .phone-home-stage, .phone-app-grid")) setEditMode(false);
      }}
    >
      <div
        className="phone-home-stage"
        data-side={side}
        style={{ "--columns": columns, "--rows": rows } as CSSProperties}
      >
        {index === 0 && widgets}
        <section aria-label="桌面应用" className="phone-app-section">
          {index !== 0 && editControls}
          {apps.length ? (
            <div className="phone-app-grid">
              {pageApps.map((app) => {
                const key = launcherKey(app);
                const isRunning = runningPackages.has(key);
                return (
                  <div
                    key={key}
                    className={`phone-app-tile-wrap ${
                      dragOverKey === key ? "is-drag-over" : ""
                    }`}
                    draggable={Boolean(onReorderApps) && !savingFavorites}
                    onDragStart={(event) => {
                      if (savingFavorites) {
                        event.preventDefault();
                        return;
                      }
                      clearLongPress();
                      setDragKey(key);
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("text/plain", key);
                    }}
                    onDragOver={(event) => {
                      if (!onReorderApps) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      if (dragOverKey !== key) setDragOverKey(key);
                    }}
                    onDragLeave={() => {
                      if (dragOverKey === key) setDragOverKey(null);
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      if (dragKey) moveApp(dragKey, key);
                      setDragKey(null);
                      setDragOverKey(null);
                    }}
                    onDragEnd={() => {
                      setDragKey(null);
                      setDragOverKey(null);
                    }}
                    onContextMenu={(event) => {
                      if (!onRemoveApp && !onReorderApps) return;
                      event.preventDefault();
                      setEditMode(true);
                    }}
                  >
                    {editMode && onRemoveApp ? (
                      <button
                        type="button"
                        className="phone-app-remove-badge"
                        disabled={savingFavorites}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (key === moveFrom) setMoveFrom(null);
                          onRemoveApp(key);
                        }}
                        aria-label={`从桌面移除${launcherLabel(app)}`}
                        title="从桌面移除"
                      >
                        <Minus className="size-3" strokeWidth={3} aria-hidden="true" />
                      </button>
                    ) : null}

                    <button
                      type="button"
                      className={`phone-app-tile ${isRunning ? "is-running" : ""}`}
                      onPointerDown={handleTilePointerDown}
                      onPointerUp={clearLongPress}
                      onPointerLeave={clearLongPress}
                      onPointerCancel={clearLongPress}
                      onClick={() => {
                        if (!editMode) return onLaunch(app);
                        if (savingFavorites || !onReorderApps) return;
                        if (moveFrom) moveApp(moveFrom, key);
                        else setMoveFrom(key);
                      }}
                      title={`${launcherDetail(app)}（右键或长按整理桌面）`}
                      aria-pressed={editMode ? moveFrom === key : undefined}
                      aria-label={`${editMode ? "排序" : "打开"}${launcherLabel(app)}`}
                    >
                      <LauncherIcon app={app} className={`phone-app-squircle ${size}`} running={isRunning} />
                      <span className="phone-app-label">{launcherName(app)}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          ) : pending ? (
            <Loading label={pending} />
          ) : (
            <div className="phone-apps-empty">
              <div className="phone-apps-empty-copy">
                <strong className="text-sm font-medium">
                  将常用应用放到主屏
                </strong>
                <p className="mt-1 mb-0 text-xs opacity-70">
                  在「全部应用」中选择要固定的应用。
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="phone-connect-cta"
                onClick={() => onOpen("apps")}
              >
                打开全部应用
              </Button>
            </div>
          )}
        </section>
      </div>
    </div>
  );

  return (
    <section className="phone-home" aria-label="手机桌面">
      <div
        className="phone-home-scroll"
        ref={pagerRef}
        onScroll={({ currentTarget }) => {
          if (!currentTarget.clientWidth) return;
          const next = Math.round(currentTarget.scrollLeft / currentTarget.clientWidth);
          if (next === page || next < 0 || next >= pageCount) return;
          setSearchFocused(false);
          setPage(next);
        }}
      >
        {renderPage(0, apps.slice(0, firstPageSize))}
        {Array.from({ length: pageCount - 1 }, (_, index) => {
          const start = firstPageSize + index * pageSize;
          return renderPage(index + 1, apps.slice(start, start + pageSize));
        })}
      </div>
      {pageCount > 1 && (
        <nav className="home-pages" aria-label="桌面分页">
          {Array.from({ length: pageCount }, (_, index) => (
            <button
              key={index}
              type="button"
              aria-label={`第 ${index + 1} 页`}
              aria-current={index === currentPage ? "page" : undefined}
              onClick={() => scrollToPage(index)}
            />
          ))}
        </nav>
      )}
    </section>
  );
});
