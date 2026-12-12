import { useListPage, type ListMemory } from "../hooks/useListPage";
import { DevicePrompt } from "./DevicePrompt";
import { ChoiceMenu, SettingSwitch } from "./ui/choice";
import { Loading } from "./ui/loading";
import { ArrowDownAZ, Clock3, HardDrive } from "lucide-react";
import { Icon } from "@/components/Icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { LinuxFileType, type AdbSync } from "@yume-chan/adb";
import type { DeviceRecord } from "../types";
import { formatFileSize, formatFileTime, getParentDevicePath } from "../utils";

const fileNameOrder = new Intl.Collator("zh-CN", { numeric: true });

interface FilesViewProps {
  memory?: ListMemory;
  selectedDevice: DeviceRecord | null;
  filesPath: string;
  filesEntries: AdbSync.OpenDir.Entry[];
  filesPending: string;
  filesError: string;
  transferProgress: number | null;
  setFileUploadDialogOpen: (open: boolean) => void;
  uploadInputRef: RefObject<HTMLInputElement | null>;
  onRefresh: (path?: string, silent?: boolean) => Promise<void>;
  onOpen: (entry: AdbSync.OpenDir.Entry) => Promise<void>;
  onDownload: (entry: AdbSync.OpenDir.Entry) => Promise<void>;
  onUpload: (files: Iterable<File> | ArrayLike<File> | null) => Promise<void>;
  onConnect: () => void;
}

export function FilesView({
  memory,
  selectedDevice,
  filesPath,
  filesEntries,
  filesPending,
  filesError,
  transferProgress,
  setFileUploadDialogOpen,
  uploadInputRef,
  onRefresh,
  onOpen,
  onDownload,
  onUpload,
  onConnect,
}: FilesViewProps) {
  const [pathInput, setPathInput] = useState(filesPath);
  const [query, setQuery] = useState(memory?.path === filesPath ? memory.query ?? "" : "");
  const [sort, setSort] = useState(memory?.filter ?? "name");
  const [showHidden, setShowHidden] = useState(memory?.showHidden ?? false);
  const busy = Boolean(filesPending);
  useLayoutEffect(() => {
    setPathInput(filesPath);
    if (memory?.path !== filesPath) setQuery("");
  }, [filesPath, memory, selectedDevice?.serial]);
  useLayoutEffect(() => {
    if (memory) Object.assign(memory, { query, filter: sort, showHidden, path: filesPath });
  }, [memory, query, sort, showHidden, filesPath]);
  const sortedEntries = useMemo(
    () => [...filesEntries].sort((left, right) => {
      const folders =
        Number(right.type === LinuxFileType.Directory) -
        Number(left.type === LinuxFileType.Directory);
      if (folders) return folders;
      if (sort === "size" && left.size !== right.size)
        return left.size > right.size ? -1 : 1;
      if (sort === "time" && left.mtime !== right.mtime)
        return left.mtime > right.mtime ? -1 : 1;
      return fileNameOrder.compare(left.name, right.name);
    }),
    [filesEntries, sort],
  );
  const entries = useMemo(() => {
    const search = query.toLocaleLowerCase();
    return sortedEntries.filter(entry =>
      (showHidden || !entry.name.startsWith(".")) &&
      (!search || entry.name.toLocaleLowerCase().includes(search)),
    );
  }, [sortedEntries, query, showHidden]);

  const { root, more, limit, loadMore } = useListPage(memory, JSON.stringify([filesPath, query, sort, showHidden]), entries.length);
  if (!selectedDevice) return <DevicePrompt description="连接后可浏览手机存储，上传或下载文件。" onConnect={onConnect} />;

  return (
    <section className="utility-page files-page" aria-busy={busy}>
      <div className="files-toolbar flex items-center gap-2">
        <Button
          variant="outline"
          size="icon"
          className="size-10 shrink-0 rounded-xl"
          onClick={() => void onRefresh(getParentDevicePath(filesPath))}
          disabled={filesPath === "/" || busy}
          aria-label="上级目录"
          title="上级目录"
          type="button"
        >
          <Icon aria-hidden="true" className="ui-icon" name="arrow_upward" />
        </Button>
        <form
          className="flex h-10 min-w-0 flex-1 items-center gap-2 rounded-xl border border-input bg-muted/60 pr-1 pl-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void onRefresh(pathInput);
          }}
        >
          <Icon
            aria-hidden="true"
            className="ui-icon text-muted-foreground"
            name="folder_open"
          />
          <Input
            aria-label="目录路径"
            className="h-9 min-w-0 flex-1 border-0 bg-transparent dark:bg-transparent p-0 font-mono text-base shadow-none focus-visible:ring-0 sm:text-sm"
            value={pathInput}
            onChange={(event) => setPathInput(event.target.value)}
            spellCheck={false}
            disabled={busy}
          />
          <Button
            variant="ghost"
            size="icon"
            className="size-8 rounded-full"
            type="submit"
            disabled={busy}
            aria-label="转到目录"
          >
            <Icon aria-hidden="true" className="ui-icon" name="arrow_forward" />
          </Button>
        </form>
        <Button
          variant="outline"
          size="icon"
          className="size-10 shrink-0 rounded-xl"
          onClick={() => void onRefresh()}
          disabled={busy}
          loading={busy && transferProgress === null && filesEntries.length > 0}
          aria-label="刷新文件"
          title="刷新文件"
          type="button"
        >
          <Icon
            aria-hidden="true"
            className="ui-icon"
            name="refresh"
          />
        </Button>
        <Button
          variant="default"
          size="sm"
          className="file-upload h-10 rounded-xl"
          aria-label="上传文件"
          onClick={() => setFileUploadDialogOpen(true)}
          disabled={busy}
          title="上传文件"
          type="button"
        >
          <Icon aria-hidden="true" className="ui-icon" name="upload" />
          <span>上传</span>
        </Button>
        <input
          ref={uploadInputRef}
          className="hidden-input"
          aria-label="选择上传文件"
          type="file"
          multiple
          disabled={busy}
          onChange={(event) => void onUpload(event.target.files)}
        />
      </div>
      <nav className="files-locations" aria-label="常用目录">
        {[
          ["内部存储", "/sdcard", "smartphone"],
          ["下载", "/sdcard/Download", "download"],
          ["相机", "/sdcard/DCIM", "photo_camera"],
          ["图片", "/sdcard/Pictures", "image"],
          ["根目录", "/", "dns"],
        ].map(([label, path, icon]) => (
          <Button
            variant="unstyled"
            size="unstyled"
            key={path}
            className={filesPath === path ? "active" : ""}
            onClick={() => void onRefresh(path)}
            disabled={busy}
            type="button"
          >
            <Icon aria-hidden="true" className="ui-icon" name={icon} />
            {label}
          </Button>
        ))}
      </nav>
      <div className="file-filters">
        <label className="relative block min-w-0">
          <Icon
            className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted-foreground"
            name="search"
          />
          <Input
            className="h-10 rounded-xl bg-muted/50 pl-10 text-base sm:text-sm"
            placeholder="搜索文件"
            aria-label="搜索当前目录"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className="file-sort">
          <ChoiceMenu
            label="文件排序"
            value={sort}
            onChange={setSort}
            options={[
              { value: "name", label: "名称", icon: ArrowDownAZ },
              { value: "time", label: "最近修改", icon: Clock3 },
              { value: "size", label: "文件大小", icon: HardDrive },
            ]}
          />
        </div>
        <nav className="breadcrumb-bar" aria-label="路径导航">
          <Button
            variant="unstyled"
            size="unstyled"
            className="ghost-button breadcrumb-button"
            disabled={busy}
            onClick={() => void onRefresh("/")}
            type="button"
          >
            /
          </Button>
          {filesPath
            .split("/")
            .filter(Boolean)
            .map((segment, index, segments) => {
              const path = "/" + segments.slice(0, index + 1).join("/");
              return (
                <span className="breadcrumb-item" key={path}>
                  <Icon
                    aria-hidden="true"
                    className="breadcrumb-sep ui-icon"
                    name="chevron_right"
                  />
                  <Button
                    variant="unstyled"
                    size="unstyled"
                    className="ghost-button breadcrumb-button"
                    disabled={busy}
                    aria-current={path === filesPath ? "location" : undefined}
                    onClick={() => void onRefresh(path)}
                    type="button"
                  >
                    {segment}
                  </Button>
                </span>
              );
            })}
        </nav>
        <label className="file-hidden inline-flex h-10 items-center justify-self-end gap-2 text-xs">
          <SettingSwitch label="显示隐藏文件" checked={showHidden} onChange={setShowHidden} />
          隐藏文件
        </label>
      </div>
      {filesError ? (
        <div className="inline-error" role="alert">
          <Icon aria-hidden="true" className="ui-icon" name="error" />
          <span>{filesError}</span>
          <Button
            variant="unstyled"
            size="unstyled"
            onClick={() => void onRefresh(pathInput)}
            disabled={busy}
            type="button"
          >
            重试
          </Button>
        </div>
      ) : null}
      <div ref={root} className="file-list">
        {!entries.length && !busy && !filesError ? (
          <div className="feature-empty">
            <Icon
              aria-hidden="true"
              className="ui-icon"
              name={query ? "search_off" : "folder_open"}
            />
            <strong>{query ? "没有匹配的文件" : "此目录为空"}</strong>
            <p>
              {query
                ? "试试其他名称，或清空搜索。"
                : "可使用路径栏访问其他目录。"}
            </p>
          </div>
        ) : null}
        {busy && !filesEntries.length ? (
          <Loading label={filesPending} layout="files" />
        ) : null}
        {entries.slice(0, limit).map((entry) => {
          const directory = entry.type === LinuxFileType.Directory;
          const link = entry.type === LinuxFileType.Link;
          return (
            <div className="file-row" key={entry.name}>
              <Button
                variant="unstyled"
                size="unstyled"
                className="file-entry"
                onClick={() => void onOpen(entry)}
                disabled={busy}
                type="button"
                title={
                  directory
                    ? `打开 ${entry.name}`
                    : link
                      ? `访问链接 ${entry.name}`
                      : `下载 ${entry.name}`
                }
              >
                <Icon
                  aria-hidden="true"
                  className="file-icon ui-icon"
                  name={
                    directory
                      ? "folder"
                      : link
                        ? "link"
                        : /\.(png|jpg|jpeg|webp|gif|heic)$/i.test(entry.name)
                          ? "image"
                          : /\.(mp4|mkv|webm)$/i.test(entry.name)
                            ? "movie"
                            : "description"
                  }
                />
                <span className="file-main">
                  <strong>{entry.name}</strong>
                  <span>
                    {directory
                      ? "文件夹"
                      : link
                        ? "符号链接"
                        : formatFileSize(entry.size)}{" "}
                    · {formatFileTime(entry.mtime)}
                  </span>
                </span>
              </Button>
              {entry.type === LinuxFileType.File ? (
                <Button
                  variant="unstyled"
                  size="unstyled"
                  className="ghost-button file-action"
                  onClick={() => void onDownload(entry)}
                  disabled={busy}
                  aria-label={`下载 ${entry.name}`}
                  type="button"
                >
                  <Icon
                    aria-hidden="true"
                    className="ui-icon"
                    name="download"
                  />
                </Button>
              ) : (
                <Icon
                  aria-hidden="true"
                  className="file-action ui-icon"
                  name="chevron_right"
                />
              )}
            </div>
          );
        })}
        {entries.length > limit && <Button ref={more} variant="ghost" className="w-full" onClick={loadMore}>显示更多文件</Button>}
      </div>
      <footer className="files-status" role="status">
        <span>
          {filesPending ||
            `${entries.length} 项${entries.length !== filesEntries.length ? ` / 共 ${filesEntries.length} 项` : ""}`}
        </span>
        {transferProgress !== null ? (
          <span className="transfer-meter">
            <progress max={100} value={transferProgress} aria-label="文件传输进度" />
            {Math.round(transferProgress)}%
          </span>
        ) : (
          <span>ADB 已连接</span>
        )}
      </footer>
    </section>
  );
}
