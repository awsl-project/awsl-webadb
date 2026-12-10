import { RefreshCw } from "lucide-react";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "./ui/tabs";
import { Icon } from "@/components/Icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useState } from "react";
import type { DeviceRecord } from "../types";
import { isNetworkDevice } from "../utils";
import { reloginHref, type DeviceConnectionError } from "../lib/device-health";
import type {
  ConnectionAction,
  RememberedDevice,
} from "../../shared/remembered-devices";
import { parseDeviceAddress } from "../../shared/address";

interface ConnectViewProps {
  devices: DeviceRecord[];
  remembered: RememberedDevice[];
  onManage: (action: ConnectionAction, address: string) => Promise<void>;
  selectedSerial: string;
  selectedTransportId: string;
  pendingAction: string;
  mirrorPending: string;
  connectionError: DeviceConnectionError | null;
  refreshing: boolean;
  onRefresh: () => void;
  onSelectDevice: (device: DeviceRecord) => void;
  onConnect: (address: string) => Promise<unknown>;
  onPair: (address: string, code: string) => Promise<string | null>;
}

export function ConnectView({
  devices,
  remembered,
  onManage,
  selectedSerial,
  selectedTransportId,
  pendingAction,
  mirrorPending,
  connectionError,
  refreshing,
  onRefresh,
  onSelectDevice,
  onConnect,
  onPair,
}: ConnectViewProps) {
  const [tab, setTab] = useState<"devices" | "wireless">("devices");
  const [step, setStep] = useState<1 | 2>(1);
  const [wifiAddress, setWifiAddress] = useState("");
  const [pairAddress, setPairAddress] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [paired, setPaired] = useState(false);
  const busy = Boolean(pendingAction || mirrorPending);
  const stateLabels: Record<string, string> = {
    device: "已连接",
    unauthorized: "等待授权",
    offline: "离线",
  };

  const missing = remembered.filter(
    ({ address }) => !devices.some((d) => d.serial === address),
  );
  const selectedMissing =
    selectedSerial &&
    !connectionError &&
    !devices.some((item) => item.serial === selectedSerial) &&
    !missing.some((item) => item.address === selectedSerial);
  const labels: Record<RememberedDevice["state"], string> = {
    online: "已连接",
    connecting: "重连中",
    offline: "离线 · 等待重试",
    paused: "已暂停自动重连",
    unauthorized: "需要授权 · 请在手机上确认或重新配对",
  };

  const actions = (
    address: string,
    saved?: RememberedDevice,
    online = false,
  ) => (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      {!saved && online && (
        <Button
          size="sm"
          variant="outline"
          className="h-8 rounded-full text-xs"
          disabled={busy}
          onClick={() => void onManage("remember", address)}
        >
          记住并自动重连
        </Button>
      )}
      {saved && (
        <Button
          size="sm"
          variant="ghost"
          className="h-8 rounded-full text-xs"
          disabled={busy}
          onClick={() => void onManage("forget", address)}
        >
          移除记忆
        </Button>
      )}
      {(!saved || !saved.paused) && (online || saved) && (
        <Button
          size="sm"
          variant="ghost"
          className="h-8 rounded-full text-xs"
          disabled={busy}
          onClick={() => void onManage("disconnect", address)}
        >
          {online ? "断开" : "暂停重连"}
        </Button>
      )}
      {!online && saved && (
        <Button
          size="sm"
          variant="outline"
          className="h-8 rounded-full text-xs"
          disabled={busy}
          onClick={() => void onConnect(address)}
        >
          立即连接
        </Button>
      )}
    </div>
  );

  return (
    <section className="space-y-4 p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="m-0 text-base font-semibold tracking-tight">
            连接你的 Android
          </h1>
          <p className="mt-0.5 mb-0 text-xs text-muted-foreground">
            支持 USB 数据线或同一局域网下的无线调试。
          </p>
        </div>
        <Button
          variant="outline"
          size="icon"
          className="size-9 shrink-0 rounded-full"
          onClick={onRefresh}
          disabled={refreshing}
          aria-label="刷新设备"
          type="button"
        >
          <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {connectionError ? (
        <div
          className="flex items-center gap-2.5 rounded-2xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
          role="alert"
        >
          <Icon aria-hidden="true" className="ui-icon shrink-0" name="cloud_off" />
          <span className="flex-1">{connectionError.message}</span>
          {connectionError.kind === "login" ? (
            <Button variant="link" size="xs" asChild>
              <a href={reloginHref} target="_top">
                重新登录
              </a>
            </Button>
          ) : null}
        </div>
      ) : null}

      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as typeof tab)}
        className="gap-4"
      >
        <TabsList className="w-full rounded-2xl p-1" aria-label="连接方式">
          <TabsTrigger value="devices" className="rounded-xl">
            <Icon name="usb" />
            设备列表
            <span className="rounded-full bg-current/10 px-1.5 font-mono text-[11px]">
              {devices.length +
                missing.length +
                Number(Boolean(selectedMissing))}
            </span>
          </TabsTrigger>
          <TabsTrigger value="wireless" className="rounded-xl">
            <Icon name="wifi" />
            无线连接
          </TabsTrigger>
        </TabsList>

        {tab === "devices" ? (
          <TabsContent value="devices" className="space-y-4">
            <div className="grid gap-2.5">
              {devices.map((device) => {
                const saved = remembered.find(
                  (r) => r.address === device.serial,
                );
                const selected =
                  device.transportId.toString() === selectedTransportId;
                const network = isNetworkDevice(device.serial);
                return (
                  <div
                    className={`phone-section-card p-3.5 transition-colors ${
                      selected ? "border-primary/60 ring-2 ring-primary/15" : ""
                    }`}
                    key={device.transportId.toString()}
                  >
                    <button
                      type="button"
                      className="flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-left text-foreground disabled:cursor-not-allowed disabled:opacity-65"
                      onClick={() => onSelectDevice(device)}
                      disabled={device.state !== "device" || busy}
                      aria-pressed={selected}
                    >
                      <span
                        className={`grid size-10 shrink-0 place-items-center rounded-xl text-white shadow-sm ${
                          network
                            ? "bg-gradient-to-br from-sky-400 to-blue-600"
                            : "bg-gradient-to-br from-emerald-400 to-teal-600"
                        }`}
                      >
                        <Icon
                          aria-hidden="true"
                          className="ui-icon"
                          name={network ? "wifi" : "usb"}
                        />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <strong className="truncate text-sm font-semibold">
                            {device.model ?? device.serial}
                          </strong>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              device.state === "device"
                                ? "bg-emerald-500/15 text-emerald-500"
                                : "bg-amber-500/15 text-amber-500"
                            }`}
                          >
                            {saved &&
                            device.state === "offline" &&
                            saved.state !== "online"
                              ? labels[saved.state]
                              : (stateLabels[device.state] ?? device.state)}
                          </span>
                        </div>
                        <p className="mt-0.5 mb-0 truncate font-mono text-[11px] text-muted-foreground">
                          {device.serial}
                          {devices.some(
                            (other) =>
                              other.serial === device.serial &&
                              other.transportId !== device.transportId,
                          ) && ` · #${device.transportId}`}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-full bg-muted px-2.5 py-1 text-[11px] font-medium text-muted-foreground">
                        {selected ? "当前" : saved ? "已记住" : network ? "无线" : "USB"}
                      </span>
                    </button>
                    {parseDeviceAddress(device.serial) &&
                      actions(device.serial, saved, device.state === "device")}
                  </div>
                );
              })}

              {missing.map((saved) => (
                <div
                  className="phone-section-card grid gap-1.5 p-3.5"
                  key={saved.address}
                >
                  <strong className="font-mono text-sm font-semibold">
                    {saved.address}
                  </strong>
                  <span className="text-xs text-muted-foreground">
                    {labels[saved.state]}
                  </span>
                  {actions(saved.address, saved)}
                </div>
              ))}

              {selectedMissing && (
                <div className="phone-section-card grid gap-1 p-3.5">
                  <strong className="font-mono text-sm font-semibold">
                    {selectedSerial}
                  </strong>
                  <span className="text-xs text-muted-foreground">
                    当前设备已离线
                  </span>
                </div>
              )}

              {!devices.length &&
              !missing.length &&
              !selectedMissing &&
              !connectionError ? (
                <div className="phone-section-card flex min-h-40 flex-col items-center justify-center gap-2.5 p-6 text-center">
                  <Icon
                    aria-hidden="true"
                    className="ui-icon text-3xl text-primary/70"
                    name="devices"
                  />
                  <strong className="text-sm font-semibold">
                    {refreshing ? "正在查找设备…" : "还没有发现设备"}
                  </strong>
                  <p className="m-0 text-xs text-muted-foreground">
                    使用支持数据传输的 USB 线连接手机，或切换到「无线连接」。
                  </p>
                </div>
              ) : null}
            </div>

            <section className="phone-section-card space-y-3 p-4">
              <h2 className="m-0 text-xs font-semibold text-muted-foreground">
                首次连接指引
              </h2>
              <ol className="m-0 grid list-none gap-2.5 p-0 text-xs">
                <li className="flex gap-2.5">
                  <span className="font-mono text-primary">01</span>
                  <span>
                    <strong className="font-medium">开启 USB 调试：</strong>
                    <span className="text-muted-foreground">
                      手机「设置 → 开发者选项 → USB 调试」。
                    </span>
                  </span>
                </li>
                <li className="flex gap-2.5">
                  <span className="font-mono text-primary">02</span>
                  <span>
                    <strong className="font-medium">连接并授权：</strong>
                    <span className="text-muted-foreground">
                      连接电脑，解锁手机并允许调试授权。
                    </span>
                  </span>
                </li>
                <li className="flex gap-2.5">
                  <span className="font-mono text-primary">03</span>
                  <span>
                    <strong className="font-medium">选择设备：</strong>
                    <span className="text-muted-foreground">
                      列表每 5 秒自动更新，本机需运行 <code>adb start-server</code>。
                    </span>
                  </span>
                </li>
              </ol>
            </section>
          </TabsContent>
        ) : (
          <TabsContent value="wireless" className="space-y-4">
            <div className="phone-section-card flex items-center gap-2 p-2">
              <button
                type="button"
                className={`flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl py-2 text-xs font-medium transition-colors ${
                  step === 1
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setStep(1)}
                disabled={busy}
              >
                <span>{paired ? "✓" : "1"}</span>
                <span>配对设备</span>
              </button>
              <button
                type="button"
                className={`flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl py-2 text-xs font-medium transition-colors ${
                  step === 2
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setStep(2)}
                disabled={busy}
              >
                <span>2</span>
                <span>建立连接</span>
              </button>
            </div>

            {step === 1 ? (
              <form
                className="phone-section-card grid gap-4 p-4 sm:p-5"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy) return;
                  void onPair(pairAddress, pairCode).then((host) => {
                    if (!host) return;
                    setPaired(true);
                    setPairCode("");
                    if (!wifiAddress) setWifiAddress(`${host}:`);
                    setStep(2);
                  });
                }}
              >
                <div>
                  <h2 className="m-0 text-sm font-semibold">输入配对信息</h2>
                  <p className="mt-1 mb-0 text-xs leading-relaxed text-muted-foreground">
                    Android 11 及以上：打开「无线调试 → 使用配对码配对设备」，输入手机显示的地址与 6 位配对码。
                  </p>
                </div>
                <label className="grid gap-1.5 text-xs">
                  <span className="font-medium text-muted-foreground">配对地址</span>
                  <Input
                    className="h-11 rounded-xl"
                    value={pairAddress}
                    onChange={(event) => {
                      setPairAddress(event.target.value);
                      setPaired(false);
                    }}
                    placeholder="192.168.1.88:37099"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    required
                  />
                </label>
                <label className="grid gap-1.5 text-xs">
                  <span className="font-medium text-muted-foreground">6 位配对码</span>
                  <Input
                    className="h-11 rounded-xl font-mono tracking-widest"
                    value={pairCode}
                    onChange={(event) =>
                      setPairCode(
                        event.target.value.replace(/\D/g, "").slice(0, 6),
                      )
                    }
                    placeholder="123456"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    disabled={busy}
                    required
                  />
                </label>
                <div className="flex flex-col justify-between gap-2 pt-1 sm:flex-row">
                  <Button
                    variant="ghost"
                    className="rounded-full"
                    onClick={() => setStep(2)}
                    disabled={busy}
                    type="button"
                  >
                    已配对，直接连接
                  </Button>
                  <Button
                    variant="default"
                    className="rounded-full"
                    disabled={
                      busy ||
                      !parseDeviceAddress(pairAddress) ||
                      pairCode.length !== 6
                    }
                    type="submit"
                  >
                    {pendingAction === "ADB Wi-Fi 配对"
                      ? "配对中…"
                      : "配对设备"}
                  </Button>
                </div>
              </form>
            ) : (
              <form
                className="phone-section-card grid gap-4 p-4 sm:p-5"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!busy) void onConnect(wifiAddress);
                }}
              >
                <div>
                  <h2 className="m-0 text-sm font-semibold">
                    {paired ? "配对成功，连接设备" : "连接已配对的设备"}
                  </h2>
                  <p className="mt-1 mb-0 text-xs leading-relaxed text-muted-foreground">
                    填写「无线调试」主页的 IP 地址与端口。连接端口通常与配对端口不同，请以手机显示为准。
                  </p>
                </div>
                <label className="grid gap-1.5 text-xs">
                  <span className="font-medium text-muted-foreground">连接地址</span>
                  <Input
                    className="h-11 rounded-xl font-mono"
                    value={wifiAddress}
                    onChange={(event) => setWifiAddress(event.target.value)}
                    placeholder="192.168.1.88:37123"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    required
                  />
                </label>
                <div className="flex flex-col justify-between gap-2 pt-1 sm:flex-row">
                  <Button
                    variant="ghost"
                    className="rounded-full"
                    onClick={() => setStep(1)}
                    disabled={busy}
                    type="button"
                  >
                    返回配对
                  </Button>
                  <Button
                    variant="default"
                    className="rounded-full"
                    disabled={busy || !parseDeviceAddress(wifiAddress)}
                    type="submit"
                  >
                    {pendingAction === "ADB Wi-Fi 连接"
                      ? "连接中…"
                      : "连接设备"}
                  </Button>
                </div>
              </form>
            )}
          </TabsContent>
        )}
      </Tabs>
    </section>
  );
}
