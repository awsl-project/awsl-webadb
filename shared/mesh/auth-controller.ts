import {
  buildTotpUri,
  generateTotpSecret,
  hashPassword,
  signSessionToken,
  verifyPasskeyAssertion,
  verifyPassword,
  verifySessionTokenDetailed,
  verifyTotpCode,
  type AuthStateSnapshot,
  type StoredPasskey,
} from "./auth";
import {
  decodeInviteToken,
  encodeInviteToken,
  fromBase64Url,
  randomId,
} from "./crypto";
import { MAX_RELAYS, normalizeRelayUrl } from "./protocol";

const SESSION_COOKIE = "webadb_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 16;
const MAX_PENDING_CHALLENGES = 64;
const MAX_LOGIN_FAILURES_BEFORE_LOCK = 5;

interface PendingChallenge {
  challenge: string;
  purpose: "register" | "login";
  expiresAt: number;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // Ignore malformed unrelated cookies instead of blocking auth
    }
  }
  return out;
}

function buildSessionCookie(token: string, secure: boolean, maxAgeSeconds: number) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function pruneRevokedSessions(
  revoked?: Record<string, number>,
): Record<string, number> {
  const now = Date.now();
  const out: Record<string, number> = {};
  if (!revoked) return out;
  for (const [sid, exp] of Object.entries(revoked)) {
    if (typeof exp === "number" && exp > now) {
      out[sid] = exp;
    }
  }
  return out;
}

export function createAuthController(
  storage: {
    load: () => Promise<AuthStateSnapshot | null>;
    save: (state: AuthStateSnapshot) => Promise<void>;
  },
  options?: {
    setupToken?: string;
  },
) {
  const configuredSetupToken = (options?.setupToken ?? "").trim();
  let state: AuthStateSnapshot | null = null;
  let loadPromise: Promise<AuthStateSnapshot> | null = null;
  let mutationChain: Promise<unknown> = Promise.resolve();
  const challenges = new Map<string, PendingChallenge>();

  function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const task = mutationChain.then(fn, fn);
    mutationChain = task.catch(() => undefined);
    return task;
  }

  async function ensureState(): Promise<AuthStateSnapshot> {
    if (state) return state;
    if (!loadPromise) {
      loadPromise = (async () => {
        // Propagate storage I/O errors instead of overwriting an existing account.
        const loaded = await storage.load();
        if (loaded !== null) {
          if (typeof loaded.sessionSecret !== "string" || !loaded.sessionSecret) {
            throw new Error("认证状态文件损坏，请检查存储后重试");
          }
          state = {
            password: loaded.password,
            totpSecret: loaded.totpSecret,
            totpEnabled: Boolean(loaded.totpEnabled),
            pendingTotpSecret: loaded.pendingTotpSecret,
            lastTotpStep: loaded.lastTotpStep,
            passkeys: Array.isArray(loaded.passkeys) ? loaded.passkeys : [],
            network: loaded.network,
            sessionSecret: loaded.sessionSecret,
            revokedSessions: pruneRevokedSessions(loaded.revokedSessions),
            failedLoginAttempts: loaded.failedLoginAttempts ?? 0,
            lockedUntil: loaded.lockedUntil,
          };
          return state;
        }
        const initial: AuthStateSnapshot = {
          totpEnabled: false,
          passkeys: [],
          sessionSecret: randomId(32),
          revokedSessions: {},
          failedLoginAttempts: 0,
        };
        await storage.save(initial);
        state = initial;
        return state;
      })().finally(() => {
        loadPromise = null;
      });
    }
    return loadPromise;
  }

  async function commitState(candidate: AuthStateSnapshot): Promise<AuthStateSnapshot> {
    await storage.save(candidate);
    state = candidate;
    return candidate;
  }

  function pruneChallenges() {
    const now = Date.now();
    for (const [id, ch] of challenges) {
      if (ch.expiresAt <= now) challenges.delete(id);
    }
    while (challenges.size >= MAX_PENDING_CHALLENGES) {
      const oldest = challenges.keys().next().value;
      if (oldest === undefined) break;
      challenges.delete(oldest);
    }
  }

  function extractToken(request: Request): string | undefined {
    const cookies = parseCookies(request.headers.get("Cookie"));
    const authHeader = request.headers.get("Authorization");
    const bearer = authHeader?.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : undefined;
    return cookies[SESSION_COOKIE] || bearer;
  }

  async function inspectSession(request: Request): Promise<{
    authenticated: boolean;
    sid?: string;
    expiresAt?: number;
  }> {
    const s = await ensureState();
    const token = extractToken(request);
    const verified = await verifySessionTokenDetailed(s.sessionSecret, token);
    if (!verified.valid || !verified.sid) {
      return { authenticated: false };
    }
    if (s.revokedSessions && s.revokedSessions[verified.sid]) {
      return { authenticated: false };
    }
    return {
      authenticated: true,
      sid: verified.sid,
      expiresAt: verified.expiresAt,
    };
  }

  async function isAuthenticated(request: Request): Promise<boolean> {
    const info = await inspectSession(request);
    return info.authenticated;
  }

  async function recordLoginFailure(): Promise<{ locked: boolean; retryAfterSec?: number }> {
    return runSerialized(async () => {
      const s = await ensureState();
      const attempts = (s.failedLoginAttempts ?? 0) + 1;
      let lockedUntil = s.lockedUntil;
      let retryAfterSec: number | undefined;
      if (attempts >= MAX_LOGIN_FAILURES_BEFORE_LOCK) {
        const lockMs =
          attempts >= 15
            ? 15 * 60_000
            : attempts >= 10
              ? 5 * 60_000
              : 60_000;
        lockedUntil = Date.now() + lockMs;
        retryAfterSec = Math.ceil(lockMs / 1000);
      }
      await commitState({
        ...s,
        failedLoginAttempts: attempts,
        lockedUntil,
      });
      return { locked: Boolean(retryAfterSec), retryAfterSec };
    });
  }

  async function handle(
    request: Request,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response | null> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/auth/")) return null;

    const isSecure = url.protocol === "https:";
    const json = (
      body: unknown,
      status = 200,
      cookie?: string,
    ): Response => {
      const headers = new Headers({
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...extraHeaders,
      });
      if (cookie) headers.set("Set-Cookie", cookie);
      return new Response(JSON.stringify(body), { status, headers });
    };

    let s: AuthStateSnapshot;
    try {
      s = await ensureState();
    } catch (error) {
      return json(
        {
          message:
            error instanceof Error ? error.message : "无法读取认证状态，请稍后重试",
        },
        503,
      );
    }

    if (url.pathname === "/auth/status" && request.method === "GET") {
      const authenticated = await isAuthenticated(request);
      return json({
        initialized: Boolean(s.password),
        authenticated,
        totpEnabled: s.totpEnabled,
        setupTokenRequired: !s.password && Boolean(configuredSetupToken),
        passkeyCount: s.passkeys.length,
        passkeys: authenticated
          ? s.passkeys.map(({ id, name, createdAt }) => ({ id, name, createdAt }))
          : [],
      });
    }

    if (url.pathname === "/auth/setup" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        password?: string;
        setupToken?: string;
      } | null;
      const password = typeof body?.password === "string" ? body.password : "";
      if (password.length < 8 || password.length > 128) {
        return json({ message: "密码长度需在 8~128 位之间" }, 400);
      }
      if (configuredSetupToken) {
        const provided =
          (typeof body?.setupToken === "string" ? body.setupToken.trim() : "") ||
          (request.headers.get("X-Setup-Token")?.trim() ?? "");
        if (!provided || !timingSafeEqualStr(provided, configuredSetupToken)) {
          return json({ message: "部署初始化令牌无效" }, 403);
        }
      }
      const passwordHash = await hashPassword(password);
      const outcome = await runSerialized(async () => {
        const current = await ensureState();
        if (current.password) {
          return { conflict: true as const };
        }
        const saved = await commitState({
          ...current,
          password: passwordHash,
        });
        const token = await signSessionToken(
          saved.sessionSecret,
          Date.now() + SESSION_TTL_MS,
        );
        return { conflict: false as const, token };
      });
      if (outcome.conflict) {
        return json({ message: "管理员密码已初始化，请直接登录" }, 409);
      }
      return json(
        { ok: true, token: outcome.token },
        200,
        buildSessionCookie(outcome.token, isSecure, Math.floor(SESSION_TTL_MS / 1000)),
      );
    }

    if (url.pathname === "/auth/login" && request.method === "POST") {
      if (!s.password) {
        return json({ message: "尚未初始化管理员密码" }, 400);
      }
      if (s.lockedUntil && s.lockedUntil > Date.now()) {
        const waitSec = Math.ceil((s.lockedUntil - Date.now()) / 1000);
        return json(
          { message: `失败次数过多，请 ${waitSec} 秒后再试`, retryAfterSec: waitSec },
          429,
        );
      }
      const body = (await request.json().catch(() => null)) as {
        password?: string;
        totpCode?: string;
      } | null;
      const password = typeof body?.password === "string" ? body.password : "";
      if (!(await verifyPassword(password, s.password))) {
        const fail = await recordLoginFailure();
        if (fail.locked) {
          return json(
            { message: `密码错误，失败次数过多，请 ${fail.retryAfterSec} 秒后再试` },
            429,
          );
        }
        return json({ message: "密码错误" }, 401);
      }
      let matchedStep: number | undefined;
      if (s.totpEnabled && s.totpSecret) {
        const code = typeof body?.totpCode === "string" ? body.totpCode : "";
        if (!code) {
          return json(
            { message: "请输入 6 位 2FA 验证码", requireTotp: true },
            401,
          );
        }
        const currentStep = Math.floor(Date.now() / 30_000);
        const valid = await verifyTotpCode(s.totpSecret, code);
        if (!valid) {
          const fail = await recordLoginFailure();
          if (fail.locked) {
            return json(
              { message: `2FA 验证码错误次数过多，请 ${fail.retryAfterSec} 秒后再试` },
              429,
            );
          }
          return json({ message: "2FA 验证码错误或已过期" }, 401);
        }
        if (typeof s.lastTotpStep === "number" && currentStep <= s.lastTotpStep) {
          return json({ message: "该 2FA 验证码已被使用，请等待下一组验证码" }, 401);
        }
        matchedStep = currentStep;
      }
      const token = await runSerialized(async () => {
        const current = await ensureState();
        const saved = await commitState({
          ...current,
          failedLoginAttempts: 0,
          lockedUntil: undefined,
          lastTotpStep: matchedStep ?? current.lastTotpStep,
        });
        return signSessionToken(saved.sessionSecret, Date.now() + SESSION_TTL_MS);
      });
      return json(
        { ok: true, token },
        200,
        buildSessionCookie(token, isSecure, Math.floor(SESSION_TTL_MS / 1000)),
      );
    }

    if (url.pathname === "/auth/logout" && request.method === "POST") {
      const session = await inspectSession(request);
      if (session.authenticated && session.sid && session.expiresAt) {
        await runSerialized(async () => {
          const current = await ensureState();
          const revoked = pruneRevokedSessions(current.revokedSessions);
          revoked[session.sid!] = session.expiresAt!;
          await commitState({ ...current, revokedSessions: revoked });
        });
      }
      return json(
        { ok: true },
        200,
        buildSessionCookie("", isSecure, 0),
      );
    }

    if (
      url.pathname === "/auth/passkey/login/options" &&
      request.method === "POST"
    ) {
      if (!s.totpEnabled || s.passkeys.length === 0) {
        return json({ message: "尚未绑定可用 Passkey" }, 400);
      }
      pruneChallenges();
      const challengeId = randomId(12);
      const challenge = randomId(32);
      challenges.set(challengeId, {
        challenge,
        purpose: "login",
        expiresAt: Date.now() + CHALLENGE_TTL_MS,
      });
      return json({
        challengeId,
        challenge,
        rpId: url.hostname,
        allowCredentials: s.passkeys.map((k) => ({ id: k.id, type: "public-key" })),
      });
    }

    if (
      url.pathname === "/auth/passkey/login/verify" &&
      request.method === "POST"
    ) {
      const body = (await request.json().catch(() => null)) as {
        challengeId?: string;
        credentialId?: string;
        clientDataJSON?: string;
        authenticatorData?: string;
        signature?: string;
      } | null;
      pruneChallenges();
      const pending = body?.challengeId
        ? challenges.get(body.challengeId)
        : undefined;
      if (!pending || pending.purpose !== "login" || pending.expiresAt <= Date.now()) {
        if (body?.challengeId) challenges.delete(body.challengeId);
        return json({ message: "登录质询已过期，请重试" }, 400);
      }
      challenges.delete(body!.challengeId!);

      const credId = body?.credentialId ?? "";
      const passkey = s.passkeys.find((k) => k.id === credId);
      if (!passkey) {
        return json({ message: "未识别的 Passkey 凭证" }, 401);
      }

      const result = await verifyPasskeyAssertion({
        passkey,
        expectedChallenge: pending.challenge,
        expectedOrigin: url.origin,
        expectedRpId: url.hostname,
        clientDataJSONBase64Url: body?.clientDataJSON ?? "",
        authenticatorDataBase64Url: body?.authenticatorData ?? "",
        signatureBase64Url: body?.signature ?? "",
      });
      if (!result.ok) {
        return json({ message: result.error || "Passkey 验证失败" }, 401);
      }
      const outcome = await runSerialized(async () => {
        const current = await ensureState();
        const stillExists = current.passkeys.find((k) => k.id === credId);
        if (!stillExists) {
          return { revoked: true as const };
        }
        const nextPasskeys =
          typeof result.newSignCount === "number"
            ? current.passkeys.map((k) =>
                k.id === credId ? { ...k, signCount: result.newSignCount! } : k,
              )
            : current.passkeys;
        const saved = await commitState({
          ...current,
          passkeys: nextPasskeys,
          failedLoginAttempts: 0,
          lockedUntil: undefined,
        });
        const token = await signSessionToken(
          saved.sessionSecret,
          Date.now() + SESSION_TTL_MS,
        );
        return { revoked: false as const, token };
      });
      if (outcome.revoked) {
        return json({ message: "该 Passkey 凭证已被移除" }, 401);
      }
      return json(
        { ok: true, token: outcome.token },
        200,
        buildSessionCookie(outcome.token, isSecure, Math.floor(SESSION_TTL_MS / 1000)),
      );
    }

    // All routes below require authenticated session
    if (!(await isAuthenticated(request))) {
      return json({ message: "请先登录" }, 401);
    }

    if (url.pathname === "/auth/network" && request.method === "GET") {
      const defaultRelay = normalizeRelayUrl(url.origin);
      const current = await runSerialized(async () => {
        const latest = await ensureState();
        if (latest.network) return latest;
        return commitState({
          ...latest,
          network: {
            networkId: `net-${randomId(10)}`,
            inviteSecret: randomId(24),
            relays: defaultRelay ? [defaultRelay] : [],
          },
        });
      });
      const net = current.network!;
      const relays =
        net.relays.length > 0
          ? net.relays
          : defaultRelay
            ? [defaultRelay]
            : [];
      const inviteToken =
        relays.length > 0
          ? encodeInviteToken({
              v: 1,
              networkId: net.networkId,
              nodeId: "console",
              nodeName: "WebADB Console",
              nodePubKey: { kty: "EC", crv: "P-256" },
              secret: net.inviteSecret,
              relays,
            })
          : null;
      return json({
        networkId: net.networkId,
        relays,
        inviteToken,
      });
    }

    if (url.pathname === "/auth/network" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        invite?: string;
        relays?: string[];
      } | null;
      if (typeof body?.invite === "string" && body.invite.trim()) {
        const parsed = decodeInviteToken(body.invite.trim());
        if (!parsed) {
          return json({ message: "无效的网络邀请码" }, 400);
        }
        const relays = parsed.relays
          .map((r) => (typeof r === "string" ? normalizeRelayUrl(r) : null))
          .filter((u): u is string => Boolean(u))
          .slice(0, MAX_RELAYS);
        if (relays.length === 0) {
          return json({ message: "邀请码中不包含有效的 Relay 地址" }, 400);
        }
        const saved = await runSerialized(async () => {
          const current = await ensureState();
          return commitState({
            ...current,
            network: {
              networkId: parsed.networkId,
              inviteSecret: parsed.secret,
              relays,
            },
          });
        });
        return json({ ok: true, networkId: saved.network!.networkId, relays });
      }
      if (Array.isArray(body?.relays)) {
        const relays = Array.from(
          new Set(
            body.relays
              .map((r) => (typeof r === "string" ? normalizeRelayUrl(r) : null))
              .filter((u): u is string => Boolean(u)),
          ),
        ).slice(0, MAX_RELAYS);
        if (relays.length === 0) {
          return json({ message: "请至少提供一个有效的 Relay 地址" }, 400);
        }
        const outcome = await runSerialized(async () => {
          const current = await ensureState();
          if (!current.network) return null;
          return commitState({
            ...current,
            network: { ...current.network, relays },
          });
        });
        if (!outcome?.network) {
          return json({ message: "尚未初始化账号网络" }, 400);
        }
        return json({
          ok: true,
          networkId: outcome.network.networkId,
          relays: outcome.network.relays,
        });
      }
      return json({ message: "请提供 invite 或 relays" }, 400);
    }

    if (url.pathname === "/auth/totp/begin" && request.method === "POST") {
      const secret = generateTotpSecret();
      await runSerialized(async () => {
        const current = await ensureState();
        await commitState({ ...current, pendingTotpSecret: secret });
      });
      return json({
        secret,
        otpauthUrl: buildTotpUri(secret, "admin", "WebADB"),
      });
    }

    if (url.pathname === "/auth/totp/confirm" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        code?: string;
      } | null;
      const pendingSecret = s.pendingTotpSecret;
      if (!pendingSecret) {
        return json({ message: "请先开始 2FA 绑定" }, 400);
      }
      const code = typeof body?.code === "string" ? body.code : "";
      if (!(await verifyTotpCode(pendingSecret, code))) {
        return json({ message: "6 位验证码错误，请重试" }, 400);
      }
      const confirmed = await runSerialized(async () => {
        const current = await ensureState();
        if (current.pendingTotpSecret !== pendingSecret) {
          return false;
        }
        await commitState({
          ...current,
          totpSecret: pendingSecret,
          pendingTotpSecret: undefined,
          totpEnabled: true,
          lastTotpStep: Math.floor(Date.now() / 30_000),
        });
        return true;
      });
      if (!confirmed) {
        return json(
          { message: "2FA 绑定已被新的请求替换，请重新扫码验证" },
          409,
        );
      }
      return json({ ok: true, totpEnabled: true });
    }

    if (
      url.pathname === "/auth/passkey/register/options" &&
      request.method === "POST"
    ) {
      if (!s.totpEnabled) {
        return json({ message: "请先绑定 2FA 后再添加 Passkey" }, 403);
      }
      if (s.passkeys.length >= MAX_PASSKEYS) {
        return json({ message: `最多绑定 ${MAX_PASSKEYS} 个 Passkey` }, 400);
      }
      pruneChallenges();
      const challengeId = randomId(12);
      const challenge = randomId(32);
      challenges.set(challengeId, {
        challenge,
        purpose: "register",
        expiresAt: Date.now() + CHALLENGE_TTL_MS,
      });
      return json({
        challengeId,
        challenge,
        rp: { id: url.hostname, name: "WebADB Console" },
        user: { id: "webadb-admin", name: "admin", displayName: "WebADB Admin" },
        excludeCredentials: s.passkeys.map((k) => ({
          id: k.id,
          type: "public-key",
        })),
      });
    }

    if (
      url.pathname === "/auth/passkey/register/verify" &&
      request.method === "POST"
    ) {
      if (!s.totpEnabled) {
        return json({ message: "请先绑定 2FA 后再添加 Passkey" }, 403);
      }
      const body = (await request.json().catch(() => null)) as {
        challengeId?: string;
        credentialId?: string;
        name?: string;
        publicKeySpki?: string;
      } | null;
      pruneChallenges();
      const pending = body?.challengeId
        ? challenges.get(body.challengeId)
        : undefined;
      if (!pending || pending.purpose !== "register" || pending.expiresAt <= Date.now()) {
        if (body?.challengeId) challenges.delete(body.challengeId);
        return json({ message: "注册质询已过期，请重试" }, 400);
      }
      challenges.delete(body!.challengeId!);

      const credId = body?.credentialId?.trim() ?? "";
      const spki = body?.publicKeySpki?.trim() ?? "";
      if (!credId || !spki) {
        return json({ message: "缺少 Passkey 公钥信息" }, 400);
      }
      // Validate SPKI is a usable ECDSA P-256 public key before storing.
      try {
        const spkiRaw = fromBase64Url(spki);
        const spkiBuf = new Uint8Array(new ArrayBuffer(spkiRaw.byteLength));
        spkiBuf.set(spkiRaw);
        await globalThis.crypto.subtle.importKey(
          "spki",
          spkiBuf,
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["verify"],
        );
      } catch {
        return json({ message: "无效的 Passkey 公钥格式（需 ECDSA P-256）" }, 400);
      }

      const outcome = await runSerialized(async () => {
        const current = await ensureState();
        if (current.passkeys.length >= MAX_PASSKEYS) {
          return { error: `最多绑定 ${MAX_PASSKEYS} 个 Passkey`, status: 400 as const };
        }
        if (current.passkeys.some((k) => k.id === credId)) {
          return { error: "该 Passkey 已存在", status: 409 as const };
        }
        const passkey: StoredPasskey = {
          id: credId,
          name: (body?.name?.trim() || `Passkey ${current.passkeys.length + 1}`).slice(0, 48),
          publicKeySpki: spki,
          signCount: 0,
          createdAt: Date.now(),
        };
        await commitState({
          ...current,
          passkeys: [...current.passkeys, passkey],
        });
        return { passkey };
      });
      if ("error" in outcome) {
        return json({ message: outcome.error }, outcome.status);
      }
      return json({
        ok: true,
        passkey: {
          id: outcome.passkey.id,
          name: outcome.passkey.name,
          createdAt: outcome.passkey.createdAt,
        },
      });
    }

    if (
      url.pathname.startsWith("/auth/passkey/") &&
      request.method === "DELETE"
    ) {
      let id: string;
      try {
        id = decodeURIComponent(url.pathname.slice("/auth/passkey/".length));
      } catch {
        return json({ message: "无效的 Passkey ID" }, 400);
      }
      const removed = await runSerialized(async () => {
        const current = await ensureState();
        const nextPasskeys = current.passkeys.filter((k) => k.id !== id);
        if (nextPasskeys.length === current.passkeys.length) return false;
        await commitState({ ...current, passkeys: nextPasskeys });
        return true;
      });
      if (!removed) {
        return json({ message: "Passkey 不存在" }, 404);
      }
      return json({ ok: true });
    }

    return json({ message: "Not Found" }, 404);
  }

  return { handle, isAuthenticated };
}
