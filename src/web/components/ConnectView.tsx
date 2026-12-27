import { Activity, useMemo, useState } from "react";
import { ChevronDown, Monitor, Plus, ShieldCheck, Smartphone, Wifi } from "lucide-react";
import { Icon } from "@/components/Icon";
import { AddNodeForm } from "./AddNodeForm";
import { HyperConnectPanel, type HyperConnectPanelProps } from "./HyperConnectPanel";
import { NetworkSettings } from "./NetworkSettings";
import { Loading } from "./ui/loading";
import { Button } from "@/components/ui/button";
import type { DeviceRecord } from "../types";
import {
  forgetBrowserNetwork, hasHiddenNodes, isMeshNodeId, restoreHiddenNodes,
} from "../lib/node-transport";
import { useSavedConnections, type SavedConnection } from "../hooks/useSavedConnections";
import { isNetworkDevice } from "../utils";
import { reloginHref, type DeviceConnectionError } from "../lib/device-health";
import type {
  ConnectionAction,
  RememberedDevice,
} from "../../shared/remembered-devices";
import { parseDeviceAddress } from "../../shared/address";
import { WirelessForm } from "./WirelessForm";
import {
  LOCAL_NODE_ID,
  normalizeNodeId,
  type AddNodeInput,
  type NodeSummary,
} from "../../shared/nodes";
import type {
  AccountNetworkInfo,
  MeshStatusSummary,
} from "../hooks/useNodes";

export interface ConnectViewProps {
  nodes?: NodeSummary[];
  hasLocalBackend?: boolean;
  accountNetwork?: AccountNetworkInfo | null;
  meshStatus?: MeshStatusSummary | null;
  selectedNodeId?: string;
  nodesBusy?: boolean;
  onAddNode?: (input: AddNodeInput) => Promise<unknown>;
  onAddBrowserInvite?: (invite: string) => Promise<unknown>;
  onRemoveNode?: (nodeId: string) => Promise<unknown>;
  onRestoreLocalNode?: () => Promise<unknown>;
  onManageNodeAdb?: (
    nodeId: string,
    action: "install" | "start" | "upgrade" | "uninstall",
  ) => Promise<unknown>;
  onSaveMeshRelays?: (relays: string[]) => Promise<unknown>;
  onJoinMesh?: (invite: string) => Promise<unknown>;
  onRespondMeshKnock?: (
    peerId: string,
    action: "approve" | "reject",
  ) => Promise<unknown>;
  onRevokeMeshMember?: (peerId: string) => Promise<unknown>;
  onRetryP2p?: (nodeId: string) => Promise<boolean>;
  onUpdateNode?: (nodeId: string) => Promise<boolean>;
  devices: DeviceRecord[];
  onReconnect: (item: SavedConnection) => Promise<boolean>;
  onManage: (
    action: ConnectionAction,
    address: string,
    nodeId?: string,
  ) => Promise<void>;
  selectedSerial: string;
  selectedTransportId: string;
  pendingAction: string;
  mirrorPending: string;
  connectionError: DeviceConnectionError | null;
  refreshing: boolean;
  onRefresh: () => void;
  onUseHyperConnect: HyperConnectPanelProps["onUse"];
  onSelectDevice: (device: DeviceRecord) => void;
  onConnect: (address: string, nodeId?: string) => Promise<unknown>;
  onPair: (
    address: string,
    code: string,
    nodeId?: string,
  ) => Promise<string | null>;
}

type SubView = "overview" | "add-node" | "security";

const DEVICE_STATE_LABELS: Record<string, string> = {
  device: "就绪",
  unauthorized: "待授权",
  offline: "离线",
};

const REMEMBERED_LABELS: Record<RememberedDevice["state"], string> = {
  online: "已连接",
  connecting: "重连中",
  offline: "离线 · 等待重连",
  paused: "已暂停重连",
  unauthorized: "需重新授权",
};

export function ConnectView({
  nodes = [],
  hasLocalBackend = false,
  accountNetwork = null,
  meshStatus = null,
  selectedNodeId = LOCAL_NODE_ID,
  nodesBusy = false,
  onAddNode,
  onAddBrowserInvite,
  onRemoveNode,
  onRestoreLocalNode,
  onManageNodeAdb,
  onSaveMeshRelays,
  onJoinMesh,
  onRespondMeshKnock,
  onRevokeMeshMember,
  onRetryP2p,
  onUpdateNode,
  devices,
  onReconnect,
  onManage,
  selectedTransportId,
  pendingAction,
  mirrorPending,
  connectionError,
  refreshing,
  onRefresh,
  onSelectDevice, onUseHyperConnect,
  onConnect,
  onPair,
}: ConnectViewProps) {
  const [view, setView] = useState<SubView>("overview");
  const [wirelessNodeId, setWirelessNodeId] = useState<string | null>(null);
  const [hyperConnectNodeId, setHyperConnectNodeId] = useState<string | null>(null);
  const [networkError, setNetworkError] = useState("");
  const [forgetting, setForgetting] = useState(false);
  const { saved: remembered } = useSavedConnections(nodes, refreshing);
  const [reconnecting, setReconnecting] = useState(false);
  const busy = Boolean(reconnecting || pendingAction || mirrorPending || nodesBusy || forgetting);
  const forgetNetwork = async (id: string, bound: boolean) => {
    setNetworkError("");
    setForgetting(true);
    try {
      await forgetBrowserNetwork(id, bound);
      onRefresh();
    } catch (error) {
      setNetworkError(error instanceof Error ? error.message : String(error));
    } finally {
      setForgetting(false);
    }
  };
  const activeNodeId = normalizeNodeId(selectedNodeId);
  const pendingKnockCount = meshStatus?.pendingKnocks?.length ?? 0;

  const devicesByNode = useMemo(() => {
    const map = new Map<string, DeviceRecord[]>();
    for (const node of nodes) map.set(node.id, []);
    for (const device of devices) {
      const id = normalizeNodeId(device.nodeId);
      const list = map.get(id) ?? [];
      list.push(device);
      map.set(id, list);
    }
    return map;
  }, [devices, nodes]);

  const onlineDeviceCount = devices.filter((d) => d.state === "device").length;

  return (
    <section className="utility-page connect-page !h-auto !overflow-visible">
      <header className="connection-heading">
        <div>
          {view !== "overview" && <h1>{view === "add-node" ? "添加物理机" : "网络与安全"}</h1>}
          <p>
            {view === "overview"
              ? `${nodes.length} 台物理机 · ${onlineDeviceCount} 台 Android 在线`
              : view === "add-node"
                ? "选择邀请码或局域网地址连接物理机。"
                : "管理中继、配对请求和设备授权。"}
          </p>
        </div>
        <div className="connection-tools">
          {view !== "overview" ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setView("overview")}
              type="button"
            >
              返回列表
            </Button>
          ) : (
            <>
              {hasLocalBackend && meshStatus ? (
                <Button
                  size="sm"
                  variant={pendingKnockCount > 0 ? "default" : "outline"}
                  onClick={() => setView("security")}
                  type="button"
                >
                  <ShieldCheck aria-hidden="true" />网络与安全
                  {pendingKnockCount > 0 ? ` (${pendingKnockCount})` : ""}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="default"
                onClick={() => setView("add-node")}
                type="button"
              >
                <Plus aria-hidden="true" />添加物理机
              </Button>
              <Button
                variant="outline"
                size="icon"
                onClick={onRefresh}
                disabled={refreshing}
                loading={refreshing && nodes.length > 0}
                aria-label="刷新"
                type="button"
              >
                <Icon
                  aria-hidden="true"
                  className="ui-icon"
                  name="refresh"
                />
              </Button>
            </>
          )}
        </div>
      </header>

      {hasHiddenNodes() && (
        <Button size="sm" variant="outline" onClick={restoreHiddenNodes}>恢复本页隐藏的节点</Button>
      )}
      {/* Global Auth/Connection Error */}
      {connectionError ? (
        <div className="inline-error" role="alert">
          <Icon aria-hidden="true" className="ui-icon" name="cloud_off" />
          <span>{connectionError.message}</span>
          {connectionError.kind === "login" ? (
            <Button variant="link" size="xs" asChild>
              <a href={reloginHref} target="_top">
                重新登录
              </a>
            </Button>
          ) : null}
        </div>
      ) : null}

      {networkError && <p role="alert" className="text-sm text-destructive">{networkError}</p>}

      <AddNodeForm
        active={view === "add-node"}
        accountNetwork={accountNetwork}
        hasLocalBackend={hasLocalBackend}
        localAlreadyAdded={nodes.some(node => node.local)}
        busy={busy}
        nodesBusy={nodesBusy}
        onAddBrowserInvite={onAddBrowserInvite}
        onAddNode={onAddNode}
        onRestoreLocalNode={onRestoreLocalNode}
        onForget={forgetNetwork}
        onDone={() => setView(current => current === "add-node" ? "overview" : current)}
      />

      {meshStatus && (
        <NetworkSettings
          key={meshStatus.networkId}
          active={view === "security"}
          busy={busy}
          meshStatus={meshStatus}
          onSaveMeshRelays={onSaveMeshRelays}
          onJoinMesh={onJoinMesh}
          onRespondMeshKnock={onRespondMeshKnock}
          onRevokeMeshMember={onRevokeMeshMember}
        />
      )}

      <Activity mode={view === "overview" ? "visible" : "hidden"}>
        {refreshing && !nodes.length ? <Loading label="正在查找设备" /> : nodes.length === 0 ? (
          <div className="feature-empty">
            <Icon aria-hidden="true" className="ui-icon" name="devices" />
            <strong>还没有接入任何物理机</strong>
            <p>
              当前浏览器作为纯控制台运行。粘贴网络邀请码或添加物理机地址即可开始控制 Android 设备。
            </p>
            <Button
              size="sm"
              variant="default"
              onClick={() => setView("add-node")}
              type="button"
            >
              + 添加物理机
            </Button>
          </div>
        ) : (
          <div className="grid gap-4">
            {nodes.map((node) => {
              const nodeDevices = devicesByNode.get(node.id) ?? [];
              const isWirelessOpen = wirelessNodeId === node.id;
              const isHyperConnectOpen = hyperConnectNodeId === node.id;
              const savedHere = remembered.filter(item => item.nodeId === node.id);
              const nodeMissingRemembered = savedHere.filter(item => item.accountId
                ? !isHyperConnectOpen && !nodeDevices.some(d =>
                    d.hyperConnect?.accountId === item.accountId && d.hyperConnect?.ip === item.address)
                : !nodeDevices.some(d => d.serial === item.address));

              return (
                <section
                  key={node.id}
                  className="node-card"
                >
                  <div className="node-heading">
                    <span className="node-glyph"><Monitor aria-hidden="true" /></span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <strong className="truncate text-base">{node.name}</strong>
                        <span className={`shrink-0 text-xs font-medium ${node.status === "online" ? "ok" : "warn"}`}>
                          {node.status === "online" ? "在线" : "离线"}
                        </span>
                      </div>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {node.url || node.adbServer || node.id}
                      </p>
                    </div>
                    {(node.local || node.status === "online") && (
                      <div className="flex items-center gap-1.5">
                        <Button size="sm" variant={isWirelessOpen ? "default" : "outline"}
                          disabled={busy || node.status !== "online"} onClick={() => {
                            setHyperConnectNodeId(null);
                            setWirelessNodeId(isWirelessOpen ? null : node.id);
                          }} aria-expanded={isWirelessOpen}>
                          <Wifi aria-hidden="true" />ADB 无线
                        </Button>
                        <Button size="sm" variant={isHyperConnectOpen ? "default" : "outline"}
                          disabled={busy} onClick={() => {
                            setWirelessNodeId(null);
                            setHyperConnectNodeId(isHyperConnectOpen ? null : node.id);
                          }} aria-expanded={isHyperConnectOpen}>
                          <Smartphone aria-hidden="true" />澎湃互联
                        </Button>
                      </div>
                    )}
                  </div>
                  <details className="node-settings">
                    <summary>
                      <span className="flex flex-wrap gap-x-4 gap-y-1">
                      {node.channels?.map((ch) => (
                        <span
                          key={ch.id}
                          className="inline-flex items-center gap-1.5 tabular-nums"
                          title={ch.error || ch.label}
                        >
                          <span>{ch.label}</span>
                          <span className={ch.status === "online" ? "ok" : "warn"}>
                            {ch.status === "online" &&
                            typeof ch.latencyMs === "number"
                              ? `${ch.latencyMs} ms`
                              : "离线"}
                          </span>
                        </span>
                      ))}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1">
                        管理<ChevronDown className="size-4" aria-hidden="true" />
                      </span>
                    </summary>
                    <div className="node-actions">
                      {node.adb ? (
                        <span className="min-w-0 flex-1 text-muted-foreground">
                          {node.adb.installed
                            ? `ADB ${node.adb.version || ""}${
                                node.adb.source === "homebrew"
                                  ? " · Homebrew"
                                  : node.adb.source === "managed"
                                    ? " · 托管"
                                    : " · 系统"
                              }${node.adb.upToDate ? " · 已最新" : ""}`
                            : "ADB 未安装"}
                        </span>
                      ) : node.status === "online" ? (
                        <span className="text-muted-foreground">
                          暂无 ADB 管理信息
                        </span>
                      ) : null}
                      {onManageNodeAdb && node.adb && (
                        <>
                        {!node.adb.installed && node.adb.canInstall ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              void onManageNodeAdb(node.id, "install")
                            }
                            type="button"
                          >
                            安装 ADB (
                            {node.adb.preferredInstaller === "homebrew"
                              ? "Homebrew"
                              : "托管"}
                            )
                          </Button>
                        ) : null}
                        {node.adb.installed && !node.adb.serverRunning ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              void onManageNodeAdb(node.id, "start")
                            }
                            type="button"
                          >
                            启动 ADB
                          </Button>
                        ) : null}
                        {node.adb.canUpgrade ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              void onManageNodeAdb(node.id, "upgrade")
                            }
                            type="button"
                          >
                            升级 ADB
                          </Button>
                        ) : null}
                        {node.adb.canUninstall ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onClick={() =>
                              void onManageNodeAdb(node.id, "uninstall")
                            }
                            type="button"
                          >
                            卸载 ADB
                          </Button>
                        ) : null}
                        </>
                      )}
                    </div>
                    <div className="node-actions">
                      {node.updateMethod === "none" || node.updateMethod === "tarball" ? (
                        <span className="text-xs text-muted-foreground">
                          {node.updateMethod === "none" ? "请通过原安装渠道更新" : "请用 CLI 指定更新包"}
                        </span>
                      ) : node.status === "online" && onUpdateNode ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void onUpdateNode(node.id)}
                          type="button"
                        >
                          更新节点
                        </Button>
                      ) : null}
                      {onRemoveNode ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void onRemoveNode(node.id)}
                          type="button"
                        >
                          {isMeshNodeId(node.id) ? "本页隐藏" : "移除"}
                        </Button>
                      ) : null}
                    </div>
                  </details>

                  {node.adb?.conflicts?.map((conflict) => (
                    <p key={conflict} className="text-xs text-destructive">
                      {conflict}
                    </p>
                  ))}
                  {node.error ? (
                    <p className="text-xs text-destructive">{node.error}</p>
                  ) : null}

                  {node.p2pDiag && node.status === "online" ? (
                    <details className="rounded-xl border border-border/70 bg-muted/20 px-3 py-2 text-xs">
                      <summary className="flex cursor-pointer items-center justify-between gap-2 select-none">
                        <span className="flex items-center gap-2 font-medium">
                          <span>P2P 诊断</span>
                          <span
                            className={
                              node.p2pDiag.state === "connected"
                                ? "ok"
                                : node.p2pDiag.state === "connecting"
                                  ? "text-muted-foreground"
                                  : "warn"
                            }
                          >
                            {node.p2pDiag.state === "connected"
                              ? "已直连"
                              : node.p2pDiag.state === "connecting"
                                ? "正在探测 P2P…"
                                : node.p2pDiag.reason || "未直连（点击查看原因）"}
                          </span>
                        </span>
                        {onRetryP2p && node.p2pDiag.state !== "connected" ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              void onRetryP2p(node.id);
                            }}
                            type="button"
                          >
                            重试 P2P
                          </Button>
                        ) : null}
                      </summary>
                      <div className="mt-2.5 space-y-2 border-t border-border/60 pt-2.5 text-muted-foreground">
                        {node.p2pDiag.hints.length > 0 ? (
                          <ul className="list-disc space-y-1 pl-4 text-foreground">
                            {node.p2pDiag.hints.map((hint, idx) => (
                              <li key={idx} className="leading-relaxed">
                                {hint}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        <div className="grid gap-1 font-mono text-[11px]">
                          <div>
                            ICE 状态：{node.p2pDiag.iceState || "-"}
                          </div>
                          <div>
                            本机候选 ({node.p2pDiag.localCandidates.length})：
                            {node.p2pDiag.localCandidates.join(" · ") || "无"}
                          </div>
                          <div>
                            远端候选 ({node.p2pDiag.remoteCandidates.length})：
                            {node.p2pDiag.remoteCandidates.join(" · ") || "无"}
                          </div>
                        </div>
                      </div>
                    </details>
                  ) : null}

                  {isWirelessOpen && (
                    <WirelessForm
                      nodeId={node.id}
                      busy={busy}
                      pendingAction={pendingAction}
                      onConnect={onConnect}
                      onPair={onPair}
                      onClose={() => setWirelessNodeId(null)}
                    />
                  )}

                  {isHyperConnectOpen && (
                    <HyperConnectPanel
                      nodeId={node.id}
                      active={isHyperConnectOpen}
                      onUse={onUseHyperConnect}
                      onDisconnect={onRefresh}
                    />
                  )}

                  {/* Devices under this Host */}
                  {nodeDevices.length > 0 || nodeMissingRemembered.length > 0 ? (
                    <div className="grid gap-2">
                      {nodeDevices.map((device) => {
                        const isSelected =
                          node.id === activeNodeId &&
                          device.transportId.toString() === selectedTransportId;
                        const saved = savedHere.find(r => !r.accountId && r.address === device.serial);
                        return (
                          <div
                            key={`${node.id}:${device.transportId.toString()}`}
                            className="grid gap-1"
                          >
                            <Button
                              variant="unstyled"
                              size="unstyled"
                              className={`device-card ${isSelected ? "selected" : ""}`}
                              onClick={() => onSelectDevice(device)}
                              disabled={device.state !== "device" || busy}
                              aria-pressed={isSelected}
                              type="button"
                            >
                              <Icon name={device.hyperConnect || isNetworkDevice(device.serial) ? "wifi" : "usb"} />
                              <span className="grid min-w-0 gap-1">
                                <strong className="truncate text-sm">{device.model || device.hyperConnect?.ip || device.serial}</strong>
                                <span className="break-all text-xs whitespace-normal text-muted-foreground">
                                  {device.hyperConnect ? "Hyper Connect" : isNetworkDevice(device.serial) ? "无线" : "USB"} · {device.hyperConnect?.ip ?? device.serial}
                                </span>
                              </span>
                              <span className="grid gap-1 text-right text-xs">
                                <span className={device.state === "device" ? "ok" : "warn"}>
                                  {DEVICE_STATE_LABELS[device.state] ?? device.state}
                                </span>
                                {device.state === "device"
                                  ? isSelected ? "当前控制中" : "点击控制"
                                  : "检查授权或连接"}
                              </span>
                            </Button>
                            {parseDeviceAddress(device.serial) ? (
                              <div className="flex flex-wrap gap-1.5 px-1">
                                {!saved && device.state === "device" ? (
                                  <Button
                                    size="xs"
                                    variant="outline"
                                    disabled={busy}
                                    onClick={() =>
                                      void onManage(
                                        "remember",
                                        device.serial,
                                        node.id,
                                      )
                                    }
                                    type="button"
                                  >
                                    记住重连
                                  </Button>
                                ) : null}
                                {saved ? (
                                  <Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={busy}
                                    onClick={() =>
                                      void onManage(
                                        "forget",
                                        device.serial,
                                        node.id,
                                      )
                                    }
                                    type="button"
                                  >
                                    移除记忆
                                  </Button>
                                ) : null}
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  disabled={busy}
                                  onClick={() =>
                                    void onManage(
                                      "disconnect",
                                      device.serial,
                                      node.id,
                                    )
                                  }
                                  type="button"
                                >
                                  断开
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}

                      {nodeMissingRemembered.map((saved) => (
                        <div
                          key={JSON.stringify([saved.accountId, saved.address])}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border px-3 py-2 text-xs"
                        >
                          <div>
                            <strong className="font-mono">
                              {saved.accountId ? saved.name + " · Hyper Connect" : saved.address}
                            </strong>{" "}
                            <span className="text-muted-foreground">
                              · {saved.accountId && !saved.paused ? "离线" : REMEMBERED_LABELS[saved.state]}
                            </span>
                          </div>
                          <div className="flex gap-1.5">
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={async () => {
                                setReconnecting(true);
                                try { await onReconnect(saved); }
                                finally { setReconnecting(false); }
                              }}
                              type="button"
                            >
                              重连
                            </Button>
                            {!saved.accountId && <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() =>
                                void onManage("forget", saved.address, node.id)
                              }
                              type="button"
                            >
                              移除
                            </Button>}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : node.status === "online" && !isWirelessOpen ? (
                    <p className="text-xs text-muted-foreground">
                      使用 USB 连接手机并允许调试，或选择「无线连接」。
                    </p>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}
      </Activity>
    </section>
  );
}
