import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppWindow, ClipboardCopy, ClipboardPaste, MonitorSmartphone, QrCode, RefreshCw, Send, Smartphone, Trash2, Unplug, Wifi } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createHyperConnectClient } from "../lib/hyperconnect";
import { HyperConnectScreenWindow } from "./HyperConnectScreenWindow";
import { LOCAL_NODE_ID, nodeApiPath } from "../../shared/nodes";
import type {
  HyperConnectAccount,
  HyperConnectDevice,
  HyperConnectDiscoveredDevice,
  HyperConnectQrState,
  HyperConnectRecentApp,
  HyperConnectRelay,
  HyperConnectScreen,
  HyperConnectStatus,
} from "../../shared/hyperconnect";

export interface HyperConnectPanelProps {
  nodeId: string;
  active: boolean;
  onMessage?: (msg: string) => void;
}

const REGIONS = [
  { id: "cn", label: "中国大陆 (CN)" },
  { id: "sg", label: "新加坡 (SG)" },
  { id: "de", label: "欧洲 (DE)" },
  { id: "ru", label: "俄罗斯 (RU)" },
  { id: "i2", label: "印度 (IN)" },
  { id: "us", label: "美国 (US)" },
] as const;

export function HyperConnectPanel({
  nodeId,
  active,
  onMessage,
}: HyperConnectPanelProps) {
  const client = useMemo(() => createHyperConnectClient(nodeId), [nodeId]);
  const [status, setStatus] = useState<HyperConnectStatus | null>(null);
  const [accounts, setAccounts] = useState<HyperConnectAccount[]>([]);
  const [discovered, setDiscovered] = useState<HyperConnectDiscoveredDevice[]>(
    [],
  );
  const [devices, setDevices] = useState<HyperConnectDevice[]>([]);
  const [region, setRegion] = useState("cn");
  const [qrState, setQrState] = useState<HyperConnectQrState | null>(null);
  const [manualAddress, setManualAddress] = useState("");
  const [customPkg, setCustomPkg] = useState("");
  const [clipboardText, setClipboardText] = useState("");
  const [receivedByDevice, setReceivedByDevice] = useState<
    Record<string, string[]>
  >({});
  const [recentByDevice, setRecentByDevice] = useState<
    Record<string, HyperConnectRecentApp[]>
  >({});
  const [relayByDevice, setRelayByDevice] = useState<
    Record<string, HyperConnectRelay>
  >({});
  const [phoneCastPrompt, setPhoneCastPrompt] = useState<{
    deviceId: string;
    kind: "mirror" | "attach";
  } | null>(null);
  const [openScreens, setOpenScreens] = useState<HyperConnectScreen[]>([]);
  const openScreensRef = useRef<HyperConnectScreen[]>([]);
  openScreensRef.current = openScreens;
  const [activeStreamId, setActiveStreamId] = useState("");
  const zCounterRef = useRef(80);
  const [zMap, setZMap] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  // Clean up any open bridge screen sessions when the panel unmounts
  useEffect(() => {
    return () => {
      for (const screen of openScreensRef.current) {
        void client
          .closeScreen(screen.deviceId, screen.streamId)
          .catch(() => undefined);
      }
    };
  }, [client]);

  const refresh = useCallback(async () => {
    setError("");
    try {
      const nextStatus = await client.status();
      setStatus(nextStatus);
      if (!nextStatus.available) return;
      const [accs, disc, devs] = await Promise.all([
        client.listAccounts(),
        client.listDiscovered(),
        client.listDevices(),
      ]);
      setAccounts(accs);
      setDiscovered(disc);
      setDevices(devs);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client]);

  useEffect(() => {
    if (!active) {
      stopPolling();
      return;
    }
    void refresh();
    if (nodeId !== LOCAL_NODE_ID && !nodeApiPath(nodeId, "/api/hyperconnect/events")) {
      return stopPolling;
    }
    const es = new EventSource(nodeApiPath(nodeId, "/api/hyperconnect/events"));
    es.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as {
          type?: string;
          devices?: HyperConnectDiscoveredDevice[];
          accounts?: HyperConnectAccount[];
          device?: HyperConnectDevice;
          device_id?: string;
          clipboard?: { text?: string };
          relay?: HyperConnectRelay;
          kind?: "mirror" | "attach";
          result?: { files?: string[]; bytes?: number };
        };
        if (msg.type === "discovery_updated" && Array.isArray(msg.devices)) {
          setDiscovered(msg.devices);
        } else if (msg.type === "accounts_updated" && Array.isArray(msg.accounts)) {
          setAccounts(msg.accounts);
        } else if (msg.type === "device_updated" && msg.device) {
          setDevices((prev) => [
            ...prev.filter((d) => d.id !== msg.device!.id),
            msg.device!,
          ]);
        } else if (msg.type === "device_removed" && msg.device_id) {
          setDevices((prev) => prev.filter((d) => d.id !== msg.device_id));
        } else if (msg.type === "clipboard_updated" && msg.clipboard?.text) {
          setClipboardText(msg.clipboard.text);
        } else if (msg.type === "relay_updated" && msg.device_id && msg.relay) {
          setRelayByDevice((prev) => ({ ...prev, [msg.device_id!]: msg.relay! }));
        } else if (msg.type === "phone_cast_requested" && msg.device_id && msg.kind) {
          setPhoneCastPrompt({ deviceId: msg.device_id, kind: msg.kind });
        } else if (msg.type === "mi_share_received" && msg.result?.files?.length) {
          if (msg.device_id) {
            const names = msg.result.files.map((p) => p.split(/[\\/]/).pop() || p);
            setReceivedByDevice((prev) => ({
              ...prev,
              [msg.device_id!]: [
                ...new Set([...(prev[msg.device_id!] ?? []), ...names]),
              ],
            }));
          }
          onMessage?.(`收到 MiShare 文件：${msg.result.files.join(", ")}`);
        }
      } catch {
        // ignore non-JSON events
      }
    };
    return () => {
      es.close();
      stopPolling();
    };
  }, [active, nodeId, onMessage, refresh, stopPolling]);

  // Resume QR polling if panel becomes active again while login is still pending
  useEffect(() => {
    if (!active || qrState?.status !== "pending" || !qrState.loginId) {
      stopPolling();
      return;
    }
    if (pollTimerRef.current !== null) return;
    const loginId = qrState.loginId;
    pollTimerRef.current = window.setInterval(() => {
      void client
        .pollQrLogin(loginId)
        .then((next) => {
          setQrState((prev) => ({
            ...next,
            qrPngBase64: next.qrPngBase64 ?? prev?.qrPngBase64,
          }));
          if (next.status === "success") {
            stopPolling();
            onMessage?.(
              `小米账号 ${next.account?.displayName ?? ""} 登录成功`,
            );
            setQrState(null);
            void refresh();
          } else if (next.status === "error") {
            stopPolling();
            setError(next.error || "扫码登录失败");
          }
        })
        .catch(() => undefined);
    }, 2000);
    return stopPolling;
  }, [active, client, onMessage, qrState?.loginId, qrState?.status, refresh, stopPolling]);

  const startQr = async () => {
    stopPolling();
    setBusy(true);
    setError("");
    try {
      const started = await client.startQrLogin(region, "pc");
      setQrState(started);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveAccount = async (accountId: string) => {
    setBusy(true);
    setError("");
    try {
      await client.removeAccount(accountId);
      onMessage?.("已退出小米账号");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleScan = async () => {
    setBusy(true);
    setError("");
    try {
      const list = await client.scanDiscovered();
      setDiscovered(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectDiscovered = async (item: HyperConnectDiscoveredDevice) => {
    setBusy(true);
    setError("");
    try {
      const dev = await client.connectDevice({
        ip: item.ip,
        port: item.port,
        localIp: item.localIp,
        name: item.name,
        deviceType: item.deviceType,
      });
      onMessage?.(`已通过澎湃互联连接 ${dev.name}`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectManual = async () => {
    const trimmed = manualAddress.trim();
    const match = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(trimmed);
    if (!match || match[1]!.split(".").some((part) => Number(part) > 255)) {
      setError("请输入手机 IPv4 地址，可选填端口，如 192.168.1.50");
      return;
    }
    const port = match[2] === undefined ? undefined : Number(match[2]);
    if (port !== undefined && (port < 1 || port > 65535)) {
      setError("端口范围应为 1-65535");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const dev = await client.connectDevice({ ip: match[1]!, port });
      setManualAddress("");
      onMessage?.(`已通过澎湃互联连接 ${dev.name}`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (deviceId: string) => {
    setBusy(true);
    setError("");
    try {
      await client.disconnectDevice(deviceId);
      setOpenScreens((prev) => prev.filter((s) => s.deviceId !== deviceId));
      onMessage?.("已断开澎湃互联设备");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const focusScreen = (streamId: string) => {
    const nextZ = ++zCounterRef.current;
    setZMap((prev) => ({ ...prev, [streamId]: nextZ }));
    setActiveStreamId(streamId);
  };

  const handleOpenDesktop = async (deviceId: string) => {
    setBusy(true);
    setError("");
    try {
      const screen = await client.openScreen(deviceId, { kind: "desktop" });
      setOpenScreens((prev) => [...prev, screen]);
      focusScreen(screen.streamId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(
        message.includes("timed out waiting for phone to create screen")
          ? "等待手机创建投屏超时，请解锁手机后重试，并留意手机上的投屏授权提示。"
          : message,
      );
    } finally {
      setBusy(false);
    }
  };

  const handleOpenApp = async (deviceId: string, packageName: string) => {
    const pkg = packageName.trim();
    if (!pkg) return;
    setBusy(true);
    setError("");
    try {
      const screen = await client.openScreen(deviceId, {
        kind: "app",
        packageName: pkg,
        width: 540,
        height: 960,
      });
      setOpenScreens((prev) => [...prev, screen]);
      focusScreen(screen.streamId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLoadRecent = async (deviceId: string) => {
    setBusy(true);
    setError("");
    try {
      const apps = await client.recentApps(deviceId);
      setRecentByDevice((prev) => ({ ...prev, [deviceId]: apps }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCloseScreen = async (screen: HyperConnectScreen) => {
    setOpenScreens((prev) =>
      prev.filter((item) => item.streamId !== screen.streamId),
    );
    await client
      .closeScreen(screen.deviceId, screen.streamId)
      .catch(() => undefined);
  };

  const handlePushClipboard = async (deviceId: string) => {
    const text = clipboardText.trim();
    if (!text) return;
    setBusy(true);
    setError("");
    try {
      await client.setClipboard(deviceId, text);
      onMessage?.("已推送文本到设备剪贴板");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePullClipboard = async (deviceId: string) => {
    setBusy(true);
    setError("");
    try {
      const cb = await client.getClipboard(deviceId);
      if (cb.text) {
        setClipboardText(cb.text);
        await navigator.clipboard?.writeText(cb.text).catch(() => undefined);
        onMessage?.("已读取设备剪贴板内容");
      } else {
        onMessage?.("暂未收到设备侧新剪贴板内容");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSendFile = async (deviceId: string, file: File) => {
    setBusy(true);
    setError("");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const res = await client.sendMiShareFile(deviceId, file.name, btoa(binary));
      onMessage?.(`MiShare 已发送 ${res.files.join(", ")} (${res.bytes} 字节)`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!active) return null;

  return (
    <div className="mt-3 rounded-lg border border-border/60 bg-muted/20 p-3 text-sm space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <strong className="text-sm">小米澎湃互联（免 ADB）</strong>
          <p className="text-xs text-muted-foreground">
            使用同一小米账号扫码登录，自动发现局域网内开启澎湃互联的小米 / 红米设备。
          </p>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => void refresh()}
          type="button"
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          刷新
        </Button>
      </div>

      {status && !status.available ? (
        <p className="text-xs text-amber-500">
          {status.error || "当前节点尚未构建 hyperconnect-bridge 二进制文件"}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {/* Accounts & QR Login */}
      <div className="space-y-2 rounded-md border border-border/50 bg-background/60 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            小米账号（{accounts.length}）
          </span>
          <div className="flex items-center gap-2">
            <select
              className="h-7 rounded-md border border-input bg-background px-2 text-xs"
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              disabled={busy}
            >
              {REGIONS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
            <Button
              size="xs"
              variant="default"
              disabled={busy || (status !== null && !status.available)}
              onClick={() => void startQr()}
              type="button"
            >
              <QrCode className="size-3.5" aria-hidden="true" />
              扫码登录
            </Button>
          </div>
        </div>

        {qrState && qrState.status === "pending" && qrState.qrPngBase64 ? (
          <div className="flex flex-col items-center gap-2 rounded-md border border-border/50 bg-background p-3">
            <img
              src={`data:image/png;base64,${qrState.qrPngBase64}`}
              alt="小米账号扫码登录二维码"
              className="size-44 rounded bg-white p-2"
            />
            <p className="text-xs text-muted-foreground">
              请使用小米手机“设置 → 小米账号 → 扫一扫”确认登录
            </p>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                stopPolling();
                setQrState(null);
              }}
              type="button"
            >
              取消
            </Button>
          </div>
        ) : null}

        {accounts.length > 0 ? (
          <div className="space-y-1.5">
            {accounts.map((acc) => (
              <div
                key={acc.id}
                className="flex items-center justify-between gap-2 rounded border border-border/40 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-medium">{acc.displayName}</span>
                  <span className="ml-2 font-mono text-muted-foreground">
                    {acc.maskedUid} · {acc.region.toUpperCase()}
                  </span>
                </div>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void handleRemoveAccount(acc.id)}
                  type="button"
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  退出
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            尚未登录小米账号，请点击右上角“扫码登录”。
          </p>
        )}
      </div>

      {/* Phone-initiated Cast Prompt */}
      {phoneCastPrompt ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-sky-500/40 bg-sky-500/10 px-2.5 py-2 text-xs">
          <span>
            手机主动发起{phoneCastPrompt.kind === "attach" ? "应用投送" : "屏幕镜像"}请求
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="default"
              disabled={busy}
              onClick={() => {
                const req = phoneCastPrompt;
                setPhoneCastPrompt(null);
                void client
                  .openScreen(req.deviceId, {
                    kind: req.kind === "attach" ? "attach" : "desktop",
                  })
                  .then((screen) => {
                    setOpenScreens((prev) => [...prev, screen]);
                    focusScreen(screen.streamId);
                  })
                  .catch((err) =>
                    setError(err instanceof Error ? err.message : String(err)),
                  );
              }}
              type="button"
            >
              立即接收
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setPhoneCastPrompt(null)}
              type="button"
            >
              忽略
            </Button>
          </div>
        </div>
      ) : null}

      {/* Connected HyperConnect Devices */}
      {devices.length > 0 ? (
        <div className="space-y-2">
          <span className="text-xs font-medium text-muted-foreground">
            已连接设备（{devices.length}）
          </span>
          {devices.map((dev) => {
            const recent = recentByDevice[dev.id] ?? [];
            const relayApp = relayByDevice[dev.id]?.app;
            const caps = dev.capabilities;
            const canMirror = caps ? caps.mirror : true;
            const canAppWin = caps ? caps.appWindows : true;
            const canClipboard = caps ? caps.clipboard : true;
            const canMiShare = caps ? caps.mishare : true;
            return (
              <div
                key={dev.id}
                className="space-y-2 rounded-md border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <Smartphone className="size-4 shrink-0 text-emerald-500" />
                    <div className="min-w-0">
                      <div className="truncate font-medium">{dev.name}</div>
                      <div className="font-mono text-muted-foreground">
                        {dev.ip}:{dev.port} · 澎湃互联
                        {!canMirror ? " · 无妙享桌面" : ""}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {canMirror ? (
                      <Button
                        size="xs"
                        variant="default"
                        disabled={busy}
                        onClick={() => void handleOpenDesktop(dev.id)}
                        type="button"
                      >
                        <MonitorSmartphone className="size-3.5" aria-hidden="true" />
                        屏幕镜像
                      </Button>
                    ) : null}
                    {canAppWin ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void handleLoadRecent(dev.id)}
                        type="button"
                      >
                        <AppWindow className="size-3.5" aria-hidden="true" />
                        最近应用
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void handleDisconnect(dev.id)}
                      type="button"
                    >
                      <Unplug className="size-3.5" aria-hidden="true" />
                      断开
                    </Button>
                  </div>
                </div>

                {relayApp && canAppWin ? (
                  <div className="flex items-center justify-between gap-2 rounded border border-border/50 bg-background/60 px-2 py-1">
                    <span className="truncate">
                      应用接力：<strong>{relayApp.name || relayApp.package}</strong>
                    </span>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleOpenApp(dev.id, relayApp.package)}
                      type="button"
                    >
                      接力打开
                    </Button>
                  </div>
                ) : null}

                {recent.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {recent.map((app) => (
                      <Button
                        key={app.packageName}
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void handleOpenApp(dev.id, app.packageName)}
                        type="button"
                      >
                        {app.iconBase64 ? (
                          <img
                            src={`data:image/png;base64,${app.iconBase64}`}
                            alt=""
                            className="size-3.5 rounded-sm"
                          />
                        ) : null}
                        {app.name || app.packageName}
                      </Button>
                    ))}
                  </div>
                ) : null}

                {canAppWin ? (
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={customPkg}
                      onChange={(e) => setCustomPkg(e.target.value)}
                      placeholder="按包名打开独立应用窗口（如 com.android.settings）"
                      className="h-7 text-xs font-mono"
                      disabled={busy}
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !customPkg.trim()}
                      onClick={() => void handleOpenApp(dev.id, customPkg)}
                      type="button"
                    >
                      独立窗口
                    </Button>
                  </div>
                ) : null}

                {/* Cross-device Clipboard & MiShare File Transfer */}
                {canClipboard || canMiShare ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {canClipboard ? (
                      <>
                        <Input
                          value={clipboardText}
                          onChange={(e) => setClipboardText(e.target.value)}
                          placeholder="跨设备剪贴板文本…"
                          className="h-7 min-w-[160px] flex-1 text-xs"
                          disabled={busy}
                        />
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy || !clipboardText.trim()}
                          onClick={() => void handlePushClipboard(dev.id)}
                          type="button"
                        >
                          <ClipboardCopy className="size-3.5" aria-hidden="true" />
                          推送剪贴板
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void handlePullClipboard(dev.id)}
                          type="button"
                        >
                          <ClipboardPaste className="size-3.5" aria-hidden="true" />
                          读取剪贴板
                        </Button>
                      </>
                    ) : null}
                    {canMiShare ? (
                      <label className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-input bg-background px-2 py-1 text-xs font-medium hover:bg-accent">
                        <Send className="size-3.5" aria-hidden="true" />
                        <span>MiShare 传文件</span>
                        <input
                          type="file"
                          className="hidden"
                          disabled={busy}
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            e.target.value = "";
                            if (file) void handleSendFile(dev.id, file);
                          }}
                        />
                      </label>
                    ) : null}
                  </div>
                ) : null}

                {(receivedByDevice[dev.id]?.length ?? 0) > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px] text-muted-foreground">
                    <span>已接收：</span>
                    {receivedByDevice[dev.id]!.map((fname) => (
                      <a
                        key={fname}
                        href={nodeApiPath(
                          nodeId,
                          `/api/hyperconnect/mishare/download?name=${encodeURIComponent(fname)}`,
                        )}
                        download={fname}
                        className="underline hover:text-foreground"
                      >
                        {fname}
                      </a>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {openScreens.map((screen) => (
        <HyperConnectScreenWindow
          key={screen.streamId}
          nodeId={nodeId}
          screen={screen}
          zIndex={zMap[screen.streamId] ?? 80}
          active={activeStreamId === screen.streamId}
          onFocus={() => focusScreen(screen.streamId)}
          onClose={() => void handleCloseScreen(screen)}
        />
      ))}

      {/* Discovered LAN Devices */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-muted-foreground">
            局域网自动发现（{discovered.length}）
          </span>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void handleScan()}
            type="button"
          >
            <Wifi className="size-3.5" aria-hidden="true" />
            重新扫描
          </Button>
        </div>

        {discovered.length > 0 ? (
          <div className="space-y-1.5">
            {discovered.map((item) => {
              const alreadyConnected = devices.some((d) => d.id === item.id);
              return (
                <div
                  key={item.instance || item.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-1.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium">{item.name}</div>
                    <div className="font-mono text-muted-foreground">
                      {item.ip}:{item.port}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant={alreadyConnected ? "outline" : "default"}
                    disabled={busy || accounts.length === 0 || alreadyConnected}
                    onClick={() => void handleConnectDiscovered(item)}
                    type="button"
                  >
                    {alreadyConnected ? "已连接" : "连接"}
                  </Button>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            暂未发现设备。请确认手机与本机在同一局域网并开启“小米澎湃互联 / 跨屏协同”。
          </p>
        )}

        <div className="flex items-center gap-2 pt-1">
          <Input
            value={manualAddress}
            onChange={(e) => setManualAddress(e.target.value)}
            placeholder="手机 IP（自动获取端口）"
            aria-label="手机 IP，可选填 KCP 端口"
            className="h-8 text-xs font-mono"
            disabled={busy || accounts.length === 0}
          />
          <Button
            size="xs"
            variant="outline"
            disabled={busy || accounts.length === 0 || !manualAddress.trim()}
            onClick={() => void handleConnectManual()}
            type="button"
          >
            直连
          </Button>
        </div>
      </div>
    </div>
  );
}
