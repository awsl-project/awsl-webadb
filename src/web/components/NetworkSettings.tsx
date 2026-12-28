import { Card } from "./ui/card";
import { useState } from "react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import type { ConnectViewProps } from "./ConnectView";

type Props = Pick<ConnectViewProps,
  "onSaveMeshRelays" | "onJoinMesh" | "onRespondMeshKnock" | "onRevokeMeshMember"
> & {
  meshStatus: NonNullable<ConnectViewProps["meshStatus"]>;
  active: boolean;
  busy: boolean;
};

export function NetworkSettings({
  meshStatus, active, busy, onSaveMeshRelays, onJoinMesh, onRespondMeshKnock, onRevokeMeshMember,
}: Props) {
  const [relayInput, setRelayInput] = useState("");
  const [joinInviteInput, setJoinInviteInput] = useState("");
  const [inviteCopied, setInviteCopied] = useState(false);

  if (!active) return null;
  return (
    <div className="grid min-w-0 gap-4">
      {/* Identity + Invite */}
      <Card className="connection-form">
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
      </Card>

      {/* Pending SAS Knocks */}
      {meshStatus.pendingKnocks && meshStatus.pendingKnocks.length > 0 ? (
        <Card className="connection-form">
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
        </Card>
      ) : null}

      {/* Signed Roster Members */}
      {meshStatus.members && meshStatus.members.length > 0 ? (
        <Card className="connection-form">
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
        </Card>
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
  );
}
