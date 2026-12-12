import { useMemo, useState } from "react";
import { ChevronDown, Monitor, Plus, ShieldCheck, Wifi } from "lucide-react";
import { Icon } from "@/components/Icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DeviceRecord } from "../types";
import {
  forgetBrowserNetwork, hasHiddenNodes, isMeshNodeId, restoreHiddenNodes, savedNetworkIds,
} from "../lib/node-transport";
import { isNetworkDevice } from "../utils";
import { reloginHref, type DeviceConnectionError } from "../lib/device-health";
import type {
  ConnectionAction,
  RememberedDevice,
} from "../../shared/remembered-devices";
import { parseDeviceAddress } from "../../shared/address";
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

interface ConnectViewProps {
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
  remembered: RememberedDevice[];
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
  remembered,
  onManage,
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
  const [view, setView] = useState<SubView>("overview");
  const [wirelessNodeId, setWirelessNodeId] = useState<string | null>(null);
  const [wirelessStep, setWirelessStep] = useState<"connect" | "pair">("connect");
  const [wifiAddress, setWifiAddress] = useState("");
  const [pairAddress, setPairAddress] = useState("");
  const [pairCode, setPairCode] = useState("");

  // Add node form state
  const [addMode, setAddMode] = useState<"cli" | "direct">("cli");
  const [browserInvite, setBrowserInvite] = useState("");
  const [networkError, setNetworkError] = useState("");
  const [cmdCopied, setCmdCopied] = useState(false);
  const [nodeName, setNodeName] = useState("");
  const [nodeUrl, setNodeUrl] = useState("");
  const [nodeToken, setNodeToken] = useState("");

  // Security & Relay form state
  const [relayInput, setRelayInput] = useState("");
  const [joinInviteInput, setJoinInviteInput] = useState("");
  const [inviteCopied, setInviteCopied] = useState(false);

  const busy = Boolean(pendingAction || mirrorPending || nodesBusy);
  const activeNodeId = normalizeNodeId(selectedNodeId);
  const pendingKnockCount = meshStatus?.pendingKnocks?.length ?? 0;
  const localAlreadyAdded = nodes.some((n) => n.local);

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

  const openWirelessForNode = (nodeId: string) => {
    if (wirelessNodeId === nodeId) {
      setWirelessNodeId(null);
      return;
    }
    setWirelessNodeId(nodeId);
    setWirelessStep("connect");
    setWifiAddress("");
    setPairAddress("");
    setPairCode("");
  };

  return (
    <section className="utility-page connect-page !h-auto !overflow-visible">
      {/* Top Bar */}
      <header className="connection-heading">
        <div>
          <h1>
            {view === "overview"
              ? "物理机与设备"
              : view === "add-node"
                ? "添加物理机"
                : "网络与安全"}
          </h1>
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
                aria-label="刷新"
                type="button"
              >
                <Icon
                  aria-hidden="true"
                  className={`ui-icon ${refreshing ? "spinning" : ""}`}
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
      {networkError && <p role="alert">{networkError}</p>}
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

      {/* SUBVIEW 1: ADD NODE */}
      {view === "add-node" ? (
        <div className="space-y-5 pt-2">
          {[...new Set([...savedNetworkIds(), ...(accountNetwork ? [accountNetwork.networkId] : [])])].map(id => {
            const bound = id === accountNetwork?.networkId;
            return (
              <div key={id} className="flex flex-wrap items-center justify-between gap-2">
                <code className="text-xs">{id}</code>
                <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
                  const prompt = bound
                    ? "解除此账号的网络绑定并清除此浏览器的记录？下次同步将生成新网络。"
                    : "忘记此浏览器保存的网络及其所有节点？";
                  if (!window.confirm(prompt)) return;
                  setNetworkError("");
                  try {
                    await forgetBrowserNetwork(id, bound);
                    onRefresh();
                  } catch (error) {
                    setNetworkError(String(error));
                  }
                }}>
                  {bound ? "解除账号绑定" : "忘记此网络"}
                </Button>
              </div>
            );
          })}
          {hasLocalBackend ? (
            <div className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-muted/40 p-1">
              <Button
                size="sm"
                variant={addMode === "cli" ? "default" : "ghost"}
                onClick={() => setAddMode("cli")}
                type="button"
              >
                邀请码接入
              </Button>
              <Button
                size="sm"
                variant={addMode === "direct" ? "default" : "ghost"}
                onClick={() => setAddMode("direct")}
                type="button"
              >
                局域网直连
              </Button>
            </div>
          ) : null}

          {addMode === "cli" ? (
            <div className="space-y-4">
              {accountNetwork?.inviteToken ? (
                <div className="space-y-3 rounded-xl border border-border bg-muted/20 p-4">
                  <div className="space-y-1">
                    <h2 className="text-sm font-semibold">
                      在物理机终端运行以下命令加入当前网络
                    </h2>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      在连着 Android 手机的 Mac Mini / Linux 终端粘贴执行，节点会自动连接{" "}
                      <code className="font-mono">
                        {accountNetwork.relays[0] || "Relay"}
                      </code>{" "}
                      并出现在本控制台（网络 ID：
                      <code className="font-mono">
                        {accountNetwork.networkId}
                      </code>
                      ）。
                    </p>
                  </div>
                  <pre className="overflow-x-auto rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all select-all">
                    {`awsl-webadb join ${accountNetwork.inviteToken}`}
                  </pre>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="text-xs text-muted-foreground">
                      首次运行后启动 <code className="font-mono">awsl-webadb serve</code> 即可在线
                    </span>
                    <Button
                      size="sm"
                      variant="default"
                      type="button"
                      onClick={() => {
                        const cmd = `awsl-webadb join ${accountNetwork.inviteToken}`;
                        void navigator.clipboard?.writeText(cmd).then(() => {
                          setCmdCopied(true);
                          setTimeout(() => setCmdCopied(false), 2000);
                        });
                      }}
                    >
                      {cmdCopied ? "已复制命令" : "复制加入命令"}
                    </Button>
                  </div>
                </div>
              ) : null}

              {onAddBrowserInvite ? (
                <details
                  className="rounded-xl border border-border bg-muted/10 p-4"
                  open={!accountNetwork?.inviteToken}
                >
                  <summary className="cursor-pointer text-sm font-medium select-none">
                    {accountNetwork?.inviteToken
                      ? "导入或切换到已有网络的邀请码"
                      : "粘贴物理机邀请码接入网络"}
                  </summary>
                  <form
                    className="mt-4 space-y-3"
                    onSubmit={async (event) => {
                      event.preventDefault();
                      if (busy || !browserInvite.trim()) return;
                      const entry = await onAddBrowserInvite(
                        browserInvite.trim(),
                      );
                      if (entry) {
                        setBrowserInvite("");
                        setView("overview");
                      }
                    }}
                  >
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      粘贴已有物理机的 <code className="font-mono">webadb-invite:...</code>{" "}
                      邀请码，控制台会自动同步绑定到你的账号。
                    </p>
                    <div className="space-y-1.5">
                      <label className="block text-xs font-medium text-foreground">
                        网络邀请码
                      </label>
                      <Input
                        value={browserInvite}
                        onChange={(e) => setBrowserInvite(e.target.value)}
                        placeholder="webadb-invite:..."
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy}
                        required
                      />
                    </div>
                    <div className="connect-actions">
                      <Button
                        size="sm"
                        variant="default"
                        disabled={busy || !browserInvite.trim()}
                        type="submit"
                      >
                        {nodesBusy ? "正在接入…" : "接入网络"}
                      </Button>
                    </div>
                  </form>
                </details>
              ) : null}
            </div>
          ) : null}

          {addMode === "direct" && hasLocalBackend && onAddNode ? (
            <div className="space-y-4">
              {!localAlreadyAdded && onRestoreLocalNode ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/30 px-4 py-3 text-xs">
                  <span className="text-muted-foreground">
                    检测到当前电脑正在运行 WebADB 节点（<code>127.0.0.1</code>）
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={async () => {
                      const ok = await onRestoreLocalNode();
                      if (ok) setView("overview");
                    }}
                    type="button"
                  >
                    + 添加当前电脑
                  </Button>
                </div>
              ) : null}
              <form
                className="space-y-4 rounded-xl border border-border bg-muted/20 p-4"
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (busy || !nodeName.trim() || !nodeUrl.trim()) return;
                  const added = await onAddNode({
                    name: nodeName.trim(),
                    url: nodeUrl.trim(),
                    token: nodeToken.trim() || undefined,
                  });
                  if (added) {
                    setNodeName("");
                    setNodeUrl("");
                    setNodeToken("");
                    setView("overview");
                  }
                }}
              >
                <div className="space-y-1">
                  <h2 className="text-sm font-semibold">直连单台物理机</h2>
                  <p className="text-xs text-muted-foreground">
                    适合局域网或内网直连，输入目标物理机的 WebADB 地址即可纳管。
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium">物理机名称</label>
                  <Input
                    value={nodeName}
                    onChange={(e) => setNodeName(e.target.value)}
                    placeholder="例如 Mac Mini"
                    autoComplete="off"
                    disabled={busy}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium">服务地址</label>
                  <Input
                    value={nodeUrl}
                    onChange={(e) => setNodeUrl(e.target.value)}
                    placeholder="http://192.168.1.10:3000"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-xs font-medium">
                    访问令牌（可选）
                  </label>
                  <Input
                    value={nodeToken}
                    onChange={(e) => setNodeToken(e.target.value)}
                    placeholder="WEBADB_NODE_TOKEN"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                </div>
                <div className="connect-actions">
                  <Button
                    size="sm"
                    variant="default"
                    disabled={busy || !nodeName.trim() || !nodeUrl.trim()}
                    type="submit"
                  >
                    {nodesBusy ? "添加中…" : "添加物理机"}
                  </Button>
                </div>
              </form>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* SUBVIEW 2: MESH SECURITY & RELAY */}
      {view === "security" && meshStatus ? (
        <div className="grid min-w-0 gap-4">
          {/* Identity + Invite */}
          <section className="connection-form">
            <h2>当前节点身份与邀请码</h2>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
              <dt className="text-muted-foreground">节点 ID</dt>
              <dd className="font-mono">{meshStatus.nodeId}</dd>
              <dt className="text-muted-foreground">网络 ID</dt>
              <dd className="font-mono">{meshStatus.networkId}</dd>
            </dl>
            {meshStatus.relays.length > 0 ? (
              <div className="grid gap-1.5">
                {meshStatus.relays.map((relay) => (
                  <div
                    key={relay.url}
                    className="flex items-center justify-between rounded-lg border border-border px-3 py-1.5 text-xs"
                  >
                    <span className="truncate font-mono">{relay.url}</span>
                    <span className={relay.status === "connected" ? "ok" : "warn"}>
                      {relay.status === "connected"
                        ? typeof relay.rttMs === "number"
                          ? `已连接 · ${relay.rttMs} ms`
                          : "已连接"
                        : relay.status === "connecting"
                          ? "连接中"
                          : "离线"}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
            {meshStatus.inviteToken ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="default"
                  type="button"
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(meshStatus.inviteToken!)
                      .then(() => {
                        setInviteCopied(true);
                        setTimeout(() => setInviteCopied(false), 2000);
                      });
                  }}
                >
                  {inviteCopied ? "已复制网络邀请码" : "复制网络邀请码"}
                </Button>
              </div>
            ) : null}
          </section>

          {/* Pending SAS Knocks */}
          {meshStatus.pendingKnocks && meshStatus.pendingKnocks.length > 0 ? (
            <section className="connection-form">
              <h2>待确认配对（核对 6 位验证码）</h2>
              <div className="grid gap-2">
                {meshStatus.pendingKnocks.map((knock) => (
                  <div
                    key={knock.peerId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-xs"
                  >
                    <div className="grid gap-0.5">
                      <strong>{knock.name}</strong>
                      <span className="font-mono text-base font-semibold tracking-widest">
                        {knock.sasCode.slice(0, 3)} {knock.sasCode.slice(3)}
                      </span>
                    </div>
                    {onRespondMeshKnock ? (
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="default"
                          disabled={busy}
                          onClick={() =>
                            void onRespondMeshKnock(knock.peerId, "approve")
                          }
                          type="button"
                        >
                          批准
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void onRespondMeshKnock(knock.peerId, "reject")
                          }
                          type="button"
                        >
                          拒绝
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Signed Roster Members */}
          {meshStatus.members && meshStatus.members.length > 0 ? (
            <section className="connection-form">
              <h2>已授权设备（Ed25519 签名名册）</h2>
              <div className="grid gap-1.5">
                {meshStatus.members.map((member) => (
                  <div
                    key={member.peerId}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-1.5 text-xs"
                  >
                    <span className="truncate font-mono">
                      {member.name} ({member.peerId})
                    </span>
                    {member.revoked ? (
                      <span className="warn">已吊销</span>
                    ) : onRevokeMeshMember ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void onRevokeMeshMember(member.peerId)}
                        type="button"
                      >
                        吊销
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Relay & Join Network */}
          {onSaveMeshRelays ? (
            <form
              className="connection-form"
              onSubmit={async (event) => {
                event.preventDefault();
                if (busy) return;
                const urls = relayInput
                  .split(/[\s,]+/)
                  .map((s) => s.trim())
                  .filter(Boolean);
                await onSaveMeshRelays(urls);
              }}
            >
              <h2>Relay 中继</h2>
              <label className="field">
                <span>中继地址（最多 3 个，用逗号分隔）</span>
                <Input
                  value={relayInput}
                  onChange={(e) => setRelayInput(e.target.value)}
                  placeholder="wss://relay.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
              <div className="connect-actions">
                <Button variant="outline" disabled={busy} type="submit">
                  保存中继
                </Button>
              </div>
            </form>
          ) : null}

          {onJoinMesh ? (
            <form
              className="connection-form"
              onSubmit={async (event) => {
                event.preventDefault();
                if (busy || !joinInviteInput.trim()) return;
                const joined = await onJoinMesh(joinInviteInput.trim());
                if (joined) setJoinInviteInput("");
              }}
            >
              <h2>将本节点加入已有网络</h2>
              <label className="field">
                <span>网络邀请码</span>
                <Input
                  value={joinInviteInput}
                  onChange={(e) => setJoinInviteInput(e.target.value)}
                  placeholder="webadb-invite:..."
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
              <div className="connect-actions">
                <Button
                  variant="default"
                  disabled={busy || !joinInviteInput.trim()}
                  type="submit"
                >
                  加入网络
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      ) : null}

      {/* SUBVIEW 3: OVERVIEW — HOST-GROUPED DEVICES */}
      {view === "overview" ? (
        nodes.length === 0 ? (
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
              const nodeMissingRemembered =
                node.id === activeNodeId
                  ? remembered.filter(
                      ({ address }) =>
                        !nodeDevices.some((d) => d.serial === address),
                    )
                  : [];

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
                    {node.status === "online" && (
                      <Button size="sm" variant={isWirelessOpen ? "default" : "outline"}
                        disabled={busy} onClick={() => openWirelessForNode(node.id)} aria-expanded={isWirelessOpen}>
                        <Wifi aria-hidden="true" />无线连接
                      </Button>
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

                  {/* Inline Per-Host Wireless Pairing Drawer */}
                  {isWirelessOpen ? (
                    <div className="grid gap-3 rounded-xl border border-border bg-background p-3">
                      <div className="flex items-center justify-between gap-1">
                        <div className="flex gap-1">
                          <Button
                            size="xs"
                            variant={
                              wirelessStep === "connect" ? "default" : "ghost"
                            }
                            onClick={() => setWirelessStep("connect")}
                            type="button"
                          >
                            已配对
                          </Button>
                          <Button
                            size="xs"
                            variant={
                              wirelessStep === "pair" ? "default" : "ghost"
                            }
                            onClick={() => setWirelessStep("pair")}
                            type="button"
                          >
                            首次配对
                          </Button>
                        </div>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setWirelessNodeId(null)}
                          type="button"
                        >
                          收起
                        </Button>
                      </div>

                      {wirelessStep === "pair" ? (
                        <form
                          className="grid grid-cols-[minmax(0,1fr)_auto] gap-2.5 sm:grid-cols-[minmax(0,1fr)_120px_auto]"
                          onSubmit={async (e) => {
                            e.preventDefault();
                            if (busy) return;
                            const host = await onPair(
                              pairAddress,
                              pairCode,
                              node.id,
                            );
                            if (host) {
                              setWifiAddress(`${host}:`);
                              setPairCode("");
                              setWirelessStep("connect");
                            }
                          }}
                        >
                          <Input
                            className="col-span-2 sm:col-span-1"
                            aria-label="配对地址"
                            value={pairAddress}
                            onChange={(e) => setPairAddress(e.target.value)}
                            placeholder="配对地址 IP:端口"
                            disabled={busy}
                            required
                          />
                          <Input
                            value={pairCode}
                            onChange={(e) => setPairCode(e.target.value)}
                            placeholder="6 位配对码"
                            inputMode="numeric"
                            maxLength={6}
                            disabled={busy}
                            required
                          />
                          <Button
                            size="sm"
                            disabled={
                              busy ||
                              !parseDeviceAddress(pairAddress) ||
                              !/^\d{6}$/.test(pairCode.trim())
                            }
                            type="submit"
                          >
                            配对
                          </Button>
                        </form>
                      ) : (
                        <form
                          className="grid gap-2.5 sm:grid-cols-[1fr_auto]"
                          onSubmit={async (e) => {
                            e.preventDefault();
                            if (busy) return;
                            await onConnect(wifiAddress, node.id);
                            setWifiAddress("");
                            setWirelessNodeId(null);
                          }}
                        >
                          <Input
                            value={wifiAddress}
                            onChange={(e) => setWifiAddress(e.target.value)}
                            aria-label="无线连接地址"
                            placeholder="连接地址 IP:端口"
                            disabled={busy}
                            required
                          />
                          <Button
                            size="sm"
                            disabled={busy || !parseDeviceAddress(wifiAddress)}
                            type="submit"
                          >
                            连接手机
                          </Button>
                        </form>
                      )}
                    </div>
                  ) : null}

                  {/* Devices under this Host */}
                  {nodeDevices.length > 0 || nodeMissingRemembered.length > 0 ? (
                    <div className="grid gap-2">
                      {nodeDevices.map((device) => {
                        const isSelected =
                          node.id === activeNodeId &&
                          device.transportId.toString() === selectedTransportId;
                        const saved =
                          node.id === activeNodeId
                            ? remembered.find((r) => r.address === device.serial)
                            : undefined;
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
                              <div className="device-card-top">
                                <Icon
                                  aria-hidden="true"
                                  className="device-card-icon ui-icon"
                                  name={
                                    isNetworkDevice(device.serial)
                                      ? "wifi"
                                      : "usb"
                                  }
                                />
                                <div className="device-card-content">
                                  <div className="device-head">
                                    <strong>
                                      {device.model ?? device.serial}
                                    </strong>
                                    <span
                                      className={
                                        device.state === "device" ? "ok" : "warn"
                                      }
                                    >
                                      {DEVICE_STATE_LABELS[device.state] ??
                                        device.state}
                                    </span>
                                  </div>
                                  <p>{device.serial}</p>
                                </div>
                              </div>
                              <div className="device-tags">
                                <span>
                                  {isNetworkDevice(device.serial)
                                    ? "无线"
                                    : "USB"}
                                </span>
                                <span>
                                  {device.state === "device"
                                    ? isSelected
                                      ? "当前控制中"
                                      : "点击控制"
                                    : "请检查设备授权/连接"}
                                </span>
                              </div>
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
                          key={saved.address}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border px-3 py-2 text-xs"
                        >
                          <div>
                            <strong className="font-mono">
                              {saved.address}
                            </strong>{" "}
                            <span className="text-muted-foreground">
                              · {REMEMBERED_LABELS[saved.state]}
                            </span>
                          </div>
                          <div className="flex gap-1.5">
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() =>
                                void onConnect(saved.address, node.id)
                              }
                              type="button"
                            >
                              重连
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() =>
                                void onManage("forget", saved.address, node.id)
                              }
                              type="button"
                            >
                              移除
                            </Button>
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
        )
      ) : null}
    </section>
  );
}
