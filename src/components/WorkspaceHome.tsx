import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { ArrowRight, Check, Grid2X2, Smartphone, Minus, Plus, Search, X } from "lucide-react";
import { appKey, appLabel } from "../../shared/apps";
import type { InstalledApp, PanelView } from "../types";
import { AppIcon } from "./AppIconImage";
import { Loading } from "./ui/loading";
import { Button } from "./ui/button";

interface Props {
  deviceName?: string;
  apps: InstalledApp[];
  allApps: InstalledApp[];
  pending: string;
  runningPackages: Set<string>;
  iconSize: "compact" | "standard" | "large";
  savingFavorites?: boolean;
  onSearchActiveChange?: (active: boolean) => void;
  onOpen: (view: PanelView) => void;
  onLaunch: (app: InstalledApp) => void;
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
    weekday: "long",
  });

  return (
    <div className="phone-clock-hero">
      <time className="phone-clock-time" dateTime={now.toISOString()}>
        {timeText}
      </time>
      <div className="phone-clock-meta">
        <span>{dateText}</span>
      </div>
    </div>
  );
});

export const WorkspaceHome = memo(function WorkspaceHome({
  deviceName,
  apps,
  allApps,
  pending,
  runningPackages,
  iconSize,
  savingFavorites = false,
  onSearchActiveChange,
  onOpen,
  onLaunch,
  onRemoveApp,
  onReorderApps,
}: Props) {
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [editMode, setEditMode] = useState(false);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const longPressTimer = useRef<number | null>(null);

  const size = {
    compact: "size-12",
    standard: "size-14 sm:size-[60px]",
    large: "size-16 sm:size-[68px]",
  }[iconSize];

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLocaleLowerCase();
    if (!q) return [];
    const source = allApps.length ? allApps : apps;
    return source
      .filter((app) =>
        `${appLabel(app)} ${app.packageName}`.toLocaleLowerCase().includes(q),
      )
      .sort((a, b) => {
        const aStarts = a.name.toLocaleLowerCase().startsWith(q) ? 0 : 1;
        const bStarts = b.name.toLocaleLowerCase().startsWith(q) ? 0 : 1;
        return aStarts - bStarts || a.name.localeCompare(b.name, "zh-CN");
      })
      .slice(0, 8);
  }, [searchQuery, allApps, apps]);

  useEffect(() => {
    onSearchActiveChange?.(searchFocused || searchQuery.trim().length > 0);
  }, [onSearchActiveChange, searchFocused, searchQuery]);

  useEffect(() => {
    setActiveIndex(0);
  }, [searchQuery]);

  useEffect(() => {
    if (searchFocused) {
      document.getElementById(`home-result-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, searchFocused]);

  // Global "/" or Cmd/Ctrl+K focuses inline home search directly
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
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
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editMode]);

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
    if (!onRemoveApp && !onReorderApps) return;
    clearLongPress();
    longPressTimer.current = window.setTimeout(() => {
      setEditMode(true);
    }, 520);
  }, [clearLongPress, onRemoveApp, onReorderApps]);

  const handleDrop = useCallback(
    (targetKey: string, event: DragEvent) => {
      event.preventDefault();
      const sourceKey = dragKey || event.dataTransfer.getData("text/plain");
      setDragKey(null);
      setDragOverKey(null);
      if (!sourceKey || sourceKey === targetKey || !onReorderApps) return;
      const keys = apps.map(appKey);
      const from = keys.indexOf(sourceKey);
      const to = keys.indexOf(targetKey);
      if (from === -1 || to === -1) return;
      const next = [...keys];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      onReorderApps(next);
    },
    [apps, dragKey, onReorderApps],
  );

  if (!deviceName) {
    return (
      <section className="phone-home-scroll phone-welcome" aria-label="手机桌面">
        <HomeClockWidget />
        <Button variant="unstyled" size="unstyled" className="phone-start" onClick={() => onOpen("connect")}>
          <Smartphone aria-hidden="true" />
          连接设备
          <ArrowRight aria-hidden="true" />
        </Button>
        <p>通过 USB 或无线调试连接 Android 设备</p>
      </section>
    );
  }

  const showResults = searchFocused && searchQuery.trim().length > 0;

  return (
    <section
      className="phone-home-scroll"
      aria-label="手机桌面"
      onClick={(event) => {
        if (editMode && event.target === event.currentTarget) {
          setEditMode(false);
        }
      }}
    >
      <div className="phone-home-stage">
        <HomeClockWidget />

        <div ref={searchBoxRef} className="relative z-10">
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
                  const chosen = searchResults[activeIndex] ?? searchResults[0];
                  if (chosen) {
                    setSearchQuery("");
                    setSearchFocused(false);
                    onLaunch(chosen);
                  }
                }
              }}
              placeholder="搜索应用或分身，按回车启动"
              aria-label="搜索或打开全部应用"
              className="min-w-0 flex-1 border-0 bg-transparent text-base text-inherit outline-none placeholder:text-current/60 sm:text-sm [&::-webkit-search-cancel-button]:hidden"
            />
            {searchQuery ? (
              <button
                type="button"
                className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-current/10 text-inherit hover:bg-current/20"
                aria-label="清除搜索"
                onClick={() => {
                  setSearchQuery("");
                  searchInputRef.current?.focus();
                }}
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                className="hidden shrink-0 cursor-pointer items-center gap-1 rounded-full border border-current/15 bg-current/5 px-2 py-0.5 font-mono text-[10px] text-inherit opacity-75 hover:opacity-100 sm:inline-flex"
                onClick={() => onOpen("apps")}
                title="打开全部应用抽屉"
              >
                <Grid2X2 className="size-3" aria-hidden="true" />
                <span>/</span>
              </button>
            )}
          </div>

          {showResults ? (
            <div
              id="home-results"
              className="phone-search-results"
              role="listbox"
              aria-label="搜索结果"
            >
              {searchResults.length ? (
                searchResults.map((app, index) => {
                  const key = appKey(app);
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
                      onClick={() => {
                        setSearchQuery("");
                        setSearchFocused(false);
                        onLaunch(app);
                      }}
                    >
                      <AppIcon
                        name={app.name}
                        src={app.iconUrl}
                        className="size-9"
                        userId={app.userId}
                        running={runningPackages.has(key)}
                      />
                      <span className="min-w-0 flex-1 text-left">
                        <strong className="block truncate text-xs font-semibold">
                          {appLabel(app)}
                        </strong>
                        <span className="block truncate font-mono text-[10px] opacity-65">
                          {app.packageName}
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

        <section aria-label="桌面应用" className="phone-app-section">
          {editMode ? (
            <div className="mb-3 flex items-center justify-between gap-2 rounded-2xl border border-white/15 bg-black/25 px-3.5 py-2 text-xs backdrop-blur-md">
              <span className="opacity-85">
                编辑主屏：拖动图标调整顺序，点击减号移除
              </span>
              <button
                type="button"
                className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground"
                onClick={() => setEditMode(false)}
              >
                <Check className="size-3.5" aria-hidden="true" />
                完成
              </button>
            </div>
          ) : null}

          {apps.length ? (
            <div className="phone-app-grid">
              {apps.map((app) => {
                const key = appKey(app);
                const isRunning = runningPackages.has(key);
                const shortName =
                  app.name === app.packageName
                    ? app.packageName.split(".").at(-1)
                    : app.name;
                return (
                  <div
                    key={key}
                    className={`phone-app-tile-wrap ${editMode ? "is-editing" : ""} ${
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
                    onDrop={(event) => handleDrop(key, event)}
                    onDragEnd={() => {
                      setDragKey(null);
                      setDragOverKey(null);
                    }}
                    onContextMenu={(event) => {
                      if (!onRemoveApp && !onReorderApps) return;
                      event.preventDefault();
                      setEditMode((v) => !v);
                    }}
                  >
                    {editMode && onRemoveApp ? (
                      <button
                        type="button"
                        className="phone-app-remove-badge"
                        disabled={savingFavorites}
                        onClick={(event) => {
                          event.stopPropagation();
                          onRemoveApp(key);
                        }}
                        aria-label={`从桌面移除${appLabel(app)}`}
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
                        if (editMode) return;
                        onLaunch(app);
                      }}
                      title={`${app.packageName} · 用户 ${app.userId}（右键或长按整理桌面）`}
                      aria-label={`打开${appLabel(app)}`}
                    >
                      <AppIcon
                        name={app.name}
                        src={app.iconUrl}
                        className={`phone-app-squircle ${size}`}
                        userId={app.userId}
                        running={isRunning}
                      />
                      <span className="phone-app-label">{shortName}</span>
                    </button>
                  </div>
                );
              })}

              <button
                type="button"
                className="phone-app-tile phone-app-tile-add"
                onClick={() => {
                  setEditMode(false);
                  onOpen("apps");
                }}
                aria-label="添加应用到桌面"
                title="管理桌面固定应用"
              >
                <span className={`phone-app-add-box ${size}`}>
                  <Plus className="size-5 opacity-75" aria-hidden="true" />
                </span>
                <span className="phone-app-label opacity-75">添加应用</span>
              </button>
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
    </section>
  );
});
