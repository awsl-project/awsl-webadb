import { useState } from "react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import type { ConnectViewProps } from "./ConnectView";
import { forgetBrowserNetwork, savedNetworkIds } from "../lib/node-transport";
import { Segments } from "./ui/choice";
import { useConfirmation } from "./ui/confirmation";

type Props = Pick<ConnectViewProps,
  "accountNetwork" | "hasLocalBackend" | "nodesBusy" | "onAddNode" |
  "onAddBrowserInvite" | "onRestoreLocalNode" | "onRefresh"
> & {
  busy: boolean;
  localAlreadyAdded: boolean;
  onDone: () => void;
};

export function AddNodeForm({
  accountNetwork, hasLocalBackend, nodesBusy, onAddNode, onAddBrowserInvite,
  onRestoreLocalNode, onRefresh, busy, localAlreadyAdded, onDone,
}: Props) {
  const removal = useConfirmation(accountNetwork?.networkId ?? "");
  const [addMode, setAddMode] = useState<"cli" | "direct">("cli");
  const [browserInvite, setBrowserInvite] = useState("");
  const [networkError, setNetworkError] = useState("");
  const [cmdCopied, setCmdCopied] = useState(false);
  const [nodeName, setNodeName] = useState("");
  const [nodeUrl, setNodeUrl] = useState("");
  const [nodeToken, setNodeToken] = useState("");

  return (
    <div className="space-y-5 pt-2">
      {removal.dialog}
      {networkError && <p role="alert" className="text-sm text-destructive">{networkError}</p>}
      {[...new Set([...savedNetworkIds(), ...(accountNetwork ? [accountNetwork.networkId] : [])])].map(id => {
        const bound = id === accountNetwork?.networkId;
        return (
          <div key={id} className="flex flex-wrap items-center justify-between gap-2">
            <code className="text-xs">{id}</code>
            <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
              const prompt = bound
                ? "解除此账号的网络绑定并清除此浏览器的记录？下次同步将生成新网络。"
                : "忘记此浏览器保存的网络及其所有节点？";
              if (!(await removal.ask(bound ? "解除账号绑定" : "忘记此网络", prompt))) return;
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
        <Segments
          label="接入方式"
          value={addMode}
          onChange={setAddMode}
          options={[
            { value: "cli", label: "邀请码接入" },
            { value: "direct", label: "局域网直连" },
          ]}
        />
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
                    onDone();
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
                    loading={nodesBusy}
                    disabled={busy || !browserInvite.trim()}
                    type="submit"
                  >
                    接入网络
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
                  if (ok) onDone();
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
                onDone();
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
                loading={nodesBusy}
                disabled={busy || !nodeName.trim() || !nodeUrl.trim()}
                type="submit"
              >
                添加物理机
              </Button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
