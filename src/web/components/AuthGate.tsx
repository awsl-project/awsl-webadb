import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { readAppearance, readStoredPreferences } from "../lib/appearance";
import { LakeWallpaper } from "./LakeWallpaper";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Loading } from "./ui/loading";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fromBase64Url, toBase64Url } from "../../shared/mesh/crypto";
import { disconnectAllBrowserMeshNetworks } from "../lib/node-transport";

export interface ConsoleAuthStatus {
  initialized: boolean;
  authenticated: boolean;
  totpEnabled: boolean;
  setupTokenRequired?: boolean;
  setupBlocked?: boolean;
  passkeyCount: number;
  passkeys?: Array<{ id: string; name: string; createdAt: number }>;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ConsoleAuthStatus | null>(null);
  const [authSupported, setAuthSupported] = useState<boolean | null>(null);
  const [statusError, setStatusError] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [action, setAction] = useState("");
  const busy = Boolean(action);
  const [error, setError] = useState("");

  // Post-login security drawer (2FA + Passkey)
  const [securityOpen, setSecurityOpen] = useState(false);
  const [pendingTotp, setPendingTotp] = useState<{
    secret: string;
    otpauthUrl: string;
    qrDataUrl: string;
  } | null>(null);
  const [confirmTotpCode, setConfirmTotpCode] = useState("");
  const [passkeyName, setPasskeyName] = useState("");
  const [notice, setNotice] = useState("");

  const showConsole = authSupported === false || status?.authenticated === true;
  useLayoutEffect(() => {
    if (showConsole) return;
    const { skin, theme } = readAppearance(readStoredPreferences());
    const root = document.documentElement;
    root.dataset.skin = skin;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const resolved = theme === "system" ? (media.matches ? "dark" : "light") : theme;
      root.dataset.theme = resolved;
      root.style.colorScheme = resolved;
    };
    applyTheme();
    if (theme !== "system") return;
    media.addEventListener("change", applyTheme);
    return () => media.removeEventListener("change", applyTheme);
  }, [showConsole]);

  const fetchStatus = useCallback(async () => {
    setStatusError("");
    try {
      const res = await fetch("/auth/status", {
        cache: "no-store",
        credentials: "include",
      });
      if (res.status === 404) {
        setAuthSupported(false);
        return;
      }
      if (!res.ok) {
        setAuthSupported(true);
        setStatusError(`无法验证控制台登录状态 (${res.status})，请重试`);
        return;
      }
      const data = (await res.json().catch(() => null)) as ConsoleAuthStatus | null;
      if (!data || typeof data.initialized !== "boolean") {
        setAuthSupported(true);
        setStatusError("控制台认证状态响应格式无效，请重试");
        return;
      }
      setAuthSupported(true);
      setStatus(data);
    } catch {
      setAuthSupported(true);
      setStatusError("无法连接到控制台认证服务，请检查网络后重试");
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < 8) {
      setError("密码至少需要 8 位");
      return;
    }
    if (password !== confirmPassword) {
      setError("两次输入的密码不一致");
      return;
    }
    setAction("setup");
    setError("");
    try {
      const res = await fetch("/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          password,
          setupToken: setupToken.trim() || undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(data.message || "初始化失败");
      setPassword("");
      setConfirmPassword("");
      setSetupToken("");
      await fetchStatus();
      setSecurityOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAction("");
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAction("login");
    setError("");
    try {
      const res = await fetch("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          password,
          totpCode: totpCode.trim() || undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(data.message || "登录失败");
      setPassword("");
      setTotpCode("");
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAction("");
    }
  };

  const handlePasskeyLogin = async () => {
    if (!navigator.credentials?.get) {
      setError("当前浏览器不支持 Passkey (WebAuthn)");
      return;
    }
    setAction("passkey");
    setError("");
    try {
      const optRes = await fetch("/auth/passkey/login/options", {
        method: "POST",
        credentials: "include",
      });
      const opts = (await optRes.json()) as {
        challengeId: string;
        challenge: string;
        rpId: string;
        allowCredentials: Array<{ id: string; type: "public-key" }>;
        message?: string;
      };
      if (!optRes.ok) throw new Error(opts.message || "无法获取 Passkey 质询");

      const cred = (await navigator.credentials.get({
        publicKey: {
          challenge: toArrayBuffer(fromBase64Url(opts.challenge)),
          rpId: opts.rpId,
          allowCredentials: opts.allowCredentials.map((c) => ({
            id: toArrayBuffer(fromBase64Url(c.id)),
            type: "public-key",
          })),
          userVerification: "required",
        },
      })) as PublicKeyCredential | null;
      if (!cred) throw new Error("已取消 Passkey 验证");

      const response = cred.response as AuthenticatorAssertionResponse;
      const verifyRes = await fetch("/auth/passkey/login/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          challengeId: opts.challengeId,
          credentialId: toBase64Url(new Uint8Array(cred.rawId)),
          clientDataJSON: toBase64Url(new Uint8Array(response.clientDataJSON)),
          authenticatorData: toBase64Url(
            new Uint8Array(response.authenticatorData),
          ),
          signature: toBase64Url(new Uint8Array(response.signature)),
        }),
      });
      const verifyData = (await verifyRes.json().catch(() => ({}))) as {
        message?: string;
      };
      if (!verifyRes.ok) {
        throw new Error(verifyData.message || "Passkey 登录失败");
      }
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAction("");
    }
  };

  const handleBeginTotp = async () => {
    setAction("begin");
    setError("");
    setNotice("");
    try {
      const res = await fetch("/auth/totp/begin", {
        method: "POST",
        credentials: "include",
      });
      const data = (await res.json()) as {
        secret: string;
        otpauthUrl: string;
        message?: string;
      };
      if (!res.ok) throw new Error(data.message || "无法生成 2FA 密钥");
      const { default: QRCode } = await import("qrcode");
      const qrDataUrl = await QRCode.toDataURL(data.otpauthUrl, {
        width: 200,
        margin: 2,
      });
      setPendingTotp({
        secret: data.secret,
        otpauthUrl: data.otpauthUrl,
        qrDataUrl,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAction("");
    }
  };

  const handleConfirmTotp = async (e: React.FormEvent) => {
    e.preventDefault();
    setAction("confirm");
    setError("");
    setNotice("");
    try {
      const res = await fetch("/auth/totp/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ code: confirmTotpCode.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(data.message || "2FA 绑定失败");
      setPendingTotp(null);
      setConfirmTotpCode("");
      setNotice("2FA 已启用，现在可以绑定 Passkey (Touch ID / Face ID) 了");
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAction("");
    }
  };

  const handleRegisterPasskey = async () => {
    if (!navigator.credentials?.create) {
      setError("当前浏览器不支持 Passkey (WebAuthn)");
      return;
    }
    setAction("register");
    setError("");
    setNotice("");
    try {
      const optRes = await fetch("/auth/passkey/register/options", {
        method: "POST",
        credentials: "include",
      });
      const opts = (await optRes.json()) as {
        challengeId: string;
        challenge: string;
        rp: { id: string; name: string };
        user: { id: string; name: string; displayName: string };
        excludeCredentials: Array<{ id: string; type: "public-key" }>;
        message?: string;
      };
      if (!optRes.ok) throw new Error(opts.message || "无法开始 Passkey 注册");

      const cred = (await navigator.credentials.create({
        publicKey: {
          challenge: toArrayBuffer(fromBase64Url(opts.challenge)),
          rp: opts.rp,
          user: {
            id: toArrayBuffer(new TextEncoder().encode(opts.user.id)),
            name: opts.user.name,
            displayName: opts.user.displayName,
          },
          pubKeyCredParams: [{ alg: -7, type: "public-key" }],
          authenticatorSelection: {
            residentKey: "preferred",
            userVerification: "required",
          },
          excludeCredentials: opts.excludeCredentials.map((c) => ({
            id: toArrayBuffer(fromBase64Url(c.id)),
            type: "public-key",
          })),
        },
      })) as PublicKeyCredential | null;
      if (!cred) throw new Error("已取消 Passkey 注册");

      const response = cred.response as AuthenticatorAttestationResponse;
      const spki = response.getPublicKey?.();
      if (!spki) {
        throw new Error("当前浏览器未提供 Passkey 公钥导出 (getPublicKey)");
      }
      const verifyRes = await fetch("/auth/passkey/register/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          challengeId: opts.challengeId,
          credentialId: toBase64Url(new Uint8Array(cred.rawId)),
          name: passkeyName.trim() || "本机 Passkey",
          publicKeySpki: toBase64Url(new Uint8Array(spki)),
          clientDataJSON: toBase64Url(new Uint8Array(response.clientDataJSON)),
        }),
      });
      const verifyData = (await verifyRes.json().catch(() => ({}))) as {
        message?: string;
      };
      if (!verifyRes.ok) {
        throw new Error(verifyData.message || "保存 Passkey 失败");
      }
      setPasskeyName("");
      setNotice("Passkey 绑定成功");
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAction("");
    }
  };

  if (authSupported === null) {
    return <Loading layout="startup" label="正在连接控制台" />;
  }

  if (!authSupported) {
    return <>{children}</>;
  }

  if (statusError && !status?.authenticated) {
    return (
      <div className="console-entry">
        <LakeWallpaper />
        <div className="console-form">
          <img src="/brand-mark.svg" alt="" width="40" height="40" />
          <div className="grid gap-1">
            <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
              WebADB Console
            </span>
            <h1 className="text-xl font-semibold">无法验证登录状态</h1>
            <p className="text-xs text-muted-foreground">{statusError}</p>
          </div>
          <Button onClick={() => void fetchStatus()} type="button">
            重试
          </Button>
        </div>
      </div>
    );
  }

  if (!status?.authenticated) {
    return (
      <div className="console-entry">
        <LakeWallpaper />
        <div className="console-form">
          <img src="/brand-mark.svg" alt="" width="40" height="40" />
          <div className="grid gap-1">
            <span className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
              WebADB Console
            </span>
            <h1 className="text-xl font-semibold">
              {status?.initialized ? "登录控制台" : "初始化管理员密码"}
            </h1>
            <p className="text-xs text-muted-foreground">
              {status?.initialized
                ? status.totpEnabled
                  ? "支持密码 + 2FA 或已绑定的 Passkey 登录。"
                  : "输入管理员密码登录控制台。"
                : "首次部署请设置管理员密码，登录后可绑定 2FA 与 Passkey。"}
            </p>
          </div>

          {error ? (
            <p className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          ) : null}

          {!status?.initialized ? (
            status?.setupBlocked ? (
              <div className="grid gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-foreground">
                <p className="font-medium">
                  当前为公开部署，首次初始化前需先配置部署令牌以防止被他人抢先注册。
                </p>
                <code className="rounded bg-background/80 px-2 py-1 font-mono text-[11px]">
                  wrangler secret put WEBADB_SETUP_TOKEN
                </code>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void fetchStatus()}
                  type="button"
                >
                  已配置，重新检查
                </Button>
              </div>
            ) : (
            <form className="grid gap-3" onSubmit={handleSetup}>
              <Input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="设置管理员密码（至少 8 位）"
                autoComplete="new-password"
                disabled={busy}
                required
              />
              <Input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="再次确认密码"
                autoComplete="new-password"
                disabled={busy}
                required
              />
              {status?.setupTokenRequired ? (
                <Input
                  type="password"
                  value={setupToken}
                  onChange={(e) => setSetupToken(e.target.value)}
                  placeholder="部署初始化令牌 (WEBADB_SETUP_TOKEN)"
                  autoComplete="off"
                  disabled={busy}
                  required
                />
              ) : null}
              <Button loading={busy} type="submit">
                完成初始化并进入
              </Button>
            </form>
            )
          ) : (
            <div className="grid gap-3">
              {status.totpEnabled && status.passkeyCount > 0 ? (
                <Button
                  variant="default"
                  disabled={busy}
                  loading={action === "passkey"}
                  onClick={() => void handlePasskeyLogin()}
                  type="button"
                >
                  使用 Passkey 登录 (Touch ID / Face ID)
                </Button>
              ) : null}
              <form className="grid gap-3" onSubmit={handleLogin}>
                <Input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="管理员密码"
                  autoComplete="current-password"
                  disabled={busy}
                  required
                />
                {status.totpEnabled ? (
                  <Input
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    placeholder="6 位 2FA 验证码"
                    inputMode="numeric"
                    maxLength={6}
                    autoComplete="one-time-code"
                    disabled={busy}
                    required
                  />
                ) : null}
                <Button
                  variant={
                    status.totpEnabled && status.passkeyCount > 0
                      ? "outline"
                      : "default"
                  }
                  loading={action === "login"}
                  disabled={busy}
                  type="submit"
                >
                  登录
                </Button>
              </form>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      {children}
      <div className="fixed right-3 bottom-[calc(100px+env(safe-area-inset-bottom))] z-[11000] min-[960px]:bottom-4">
        <Button
          size="xs"
          variant="outline"
          onClick={() => setSecurityOpen((v) => !v)}
          type="button"
        >
          账号安全 {!status.totpEnabled ? "· 未绑 2FA" : `· Passkey (${status.passkeyCount})`}
        </Button>
      </div>
      {securityOpen ? (
        <Dialog open onOpenChange={setSecurityOpen}>
          <DialogContent className="max-h-[85dvh] overflow-y-auto bg-card sm:max-w-md">
            <DialogTitle>账号安全</DialogTitle>
            <DialogDescription>管理控制台的双重验证和通行密钥</DialogDescription>
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          {notice ? <p className="text-xs text-emerald-600">{notice}</p> : null}

          <div className="grid gap-2 border-t border-border pt-2 text-xs">
            <div className="flex items-center justify-between">
              <span>2FA 动态验证码 (TOTP)</span>
              <span className={status.totpEnabled ? "ok" : "warn"}>
                {status.totpEnabled ? "已启用" : "未绑定"}
              </span>
            </div>
            {!status.totpEnabled && !pendingTotp ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                loading={action === "begin"}
                onClick={() => void handleBeginTotp()}
                type="button"
              >
                绑定双重验证 (2FA)
              </Button>
            ) : null}
            {pendingTotp ? (
              <form className="grid gap-2.5" onSubmit={handleConfirmTotp}>
                <p className="text-muted-foreground">
                  用 Apple 密码 / 1Password / Google Authenticator 扫描二维码：
                </p>
                <div className="mx-auto rounded-xl border border-border bg-white p-2">
                  <img
                    src={pendingTotp.qrDataUrl}
                    alt="2FA 二维码"
                    className="size-44"
                  />
                </div>
                <details className="text-[11px] text-muted-foreground">
                  <summary className="cursor-pointer select-none">
                    无法扫码？查看手动密钥
                  </summary>
                  <code className="mt-1 block break-all rounded bg-muted p-1.5 font-mono">
                    {pendingTotp.secret}
                  </code>
                </details>
                <Input
                  value={confirmTotpCode}
                  onChange={(e) => setConfirmTotpCode(e.target.value)}
                  placeholder="输入 6 位验证码确认绑定"
                  inputMode="numeric"
                  maxLength={6}
                  required
                />
                <Button size="sm" loading={action === "confirm"} disabled={busy} type="submit">
                  确认启用 2FA
                </Button>
              </form>
            ) : null}
          </div>

          <div className="grid gap-2 border-t border-border pt-2 text-xs">
            <div className="flex items-center justify-between">
              <span>Passkey 免密登录</span>
              <span className="text-muted-foreground">
                {status.passkeyCount} 个
              </span>
            </div>
            {!status.totpEnabled ? (
              <p className="text-muted-foreground">
                请先完成 2FA 绑定，之后即可添加 Passkey (Touch ID / Face ID)。
              </p>
            ) : (
              <>
                <div className="flex gap-1.5">
                  <Input
                    value={passkeyName}
                    onChange={(e) => setPasskeyName(e.target.value)}
                    placeholder="Passkey 名称（如 MacBook）"
                    disabled={busy}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    loading={action === "register"}
                    onClick={() => void handleRegisterPasskey()}
                    type="button"
                  >
                    添加
                  </Button>
                </div>
                {status.passkeys?.map((pk) => (
                  <div
                    key={pk.id}
                    className="flex items-center justify-between rounded border border-border px-2 py-1"
                  >
                    <span className="truncate">{pk.name}</span>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={async () => {
                        await fetch(`/auth/passkey/${encodeURIComponent(pk.id)}`, {
                          method: "DELETE",
                          credentials: "include",
                        });
                        await fetchStatus();
                      }}
                      type="button"
                    >
                      移除
                    </Button>
                  </div>
                ))}
              </>
            )}
          </div>

          <div className="border-t border-border pt-2">
            <Button
              size="sm"
              variant="ghost"
              className="w-full"
              onClick={async () => {
                setError("");
                try {
                  const res = await fetch("/auth/logout", {
                    method: "POST",
                    credentials: "include",
                  });
                  if (!res.ok) {
                    const data = (await res.json().catch(() => ({}))) as {
                      message?: string;
                    };
                    throw new Error(data.message || `退出登录失败 (${res.status})`);
                  }
                  disconnectAllBrowserMeshNetworks();
                  setSecurityOpen(false);
                  setStatus((prev) =>
                    prev ? { ...prev, authenticated: false } : prev,
                  );
                  await fetchStatus();
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                }
              }}
              type="button"
            >
              退出登录
            </Button>
          </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
