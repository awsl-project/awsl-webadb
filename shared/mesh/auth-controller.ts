import {
  buildTotpUri,
  generateTotpSecret,
  hashPassword,
  signSessionToken,
  verifyPasskeyAssertion,
  verifyPassword,
  verifySessionToken,
  verifyTotpCode,
  type AuthStateSnapshot,
  type StoredPasskey,
} from "./auth";
import {
  decodeInviteToken,
  encodeInviteToken,
  randomId,
} from "./crypto";
import { MAX_RELAYS, normalizeRelayUrl } from "./protocol";

const SESSION_COOKIE = "webadb_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 16;

interface PendingChallenge {
  challenge: string;
  purpose: "register" | "login";
  expiresAt: number;
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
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

export function createAuthController(storage: {
  load: () => Promise<AuthStateSnapshot | null>;
  save: (state: AuthStateSnapshot) => Promise<void>;
}) {
  let state: AuthStateSnapshot | null = null;
  const challenges = new Map<string, PendingChallenge>();

  async function ensureState(): Promise<AuthStateSnapshot> {
    if (state) return state;
    const loaded = await storage.load().catch(() => null);
    if (loaded && typeof loaded.sessionSecret === "string") {
      state = {
        password: loaded.password,
        totpSecret: loaded.totpSecret,
        totpEnabled: Boolean(loaded.totpEnabled),
        pendingTotpSecret: loaded.pendingTotpSecret,
        passkeys: Array.isArray(loaded.passkeys) ? loaded.passkeys : [],
        network: loaded.network,
        sessionSecret: loaded.sessionSecret,
      };
      return state;
    }
    state = {
      totpEnabled: false,
      passkeys: [],
      sessionSecret: randomId(32),
    };
    await storage.save(state);
    return state;
  }

  function pruneChallenges() {
    const now = Date.now();
    for (const [id, ch] of challenges) {
      if (ch.expiresAt <= now) challenges.delete(id);
    }
  }

  async function isAuthenticated(request: Request): Promise<boolean> {
    const s = await ensureState();
    const cookies = parseCookies(request.headers.get("Cookie"));
    const authHeader = request.headers.get("Authorization");
    const bearer = authHeader?.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : undefined;
    const token = cookies[SESSION_COOKIE] || bearer;
    return verifySessionToken(s.sessionSecret, token);
  }

  async function handle(
    request: Request,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response | null> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/auth/")) return null;

    const s = await ensureState();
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

    if (url.pathname === "/auth/status" && request.method === "GET") {
      const authenticated = await isAuthenticated(request);
      return json({
        initialized: Boolean(s.password),
        authenticated,
        totpEnabled: s.totpEnabled,
        passkeyCount: s.passkeys.length,
        passkeys: authenticated
          ? s.passkeys.map(({ id, name, createdAt }) => ({ id, name, createdAt }))
          : [],
      });
    }

    if (url.pathname === "/auth/setup" && request.method === "POST") {
      if (s.password) {
        return json({ message: "管理员密码已初始化，请直接登录" }, 409);
      }
      const body = (await request.json().catch(() => null)) as {
        password?: string;
      } | null;
      const password = typeof body?.password === "string" ? body.password : "";
      if (password.length < 8 || password.length > 128) {
        return json({ message: "密码长度需在 8~128 位之间" }, 400);
      }
      s.password = await hashPassword(password);
      await storage.save(s);
      const token = await signSessionToken(
        s.sessionSecret,
        Date.now() + SESSION_TTL_MS,
      );
      return json(
        { ok: true, token },
        200,
        buildSessionCookie(token, isSecure, Math.floor(SESSION_TTL_MS / 1000)),
      );
    }

    if (url.pathname === "/auth/login" && request.method === "POST") {
      if (!s.password) {
        return json({ message: "尚未初始化管理员密码" }, 400);
      }
      const body = (await request.json().catch(() => null)) as {
        password?: string;
        totpCode?: string;
      } | null;
      const password = typeof body?.password === "string" ? body.password : "";
      if (!(await verifyPassword(password, s.password))) {
        return json({ message: "密码错误" }, 401);
      }
      if (s.totpEnabled && s.totpSecret) {
        const code = typeof body?.totpCode === "string" ? body.totpCode : "";
        if (!code) {
          return json(
            { message: "请输入 6 位 2FA 验证码", requireTotp: true },
            401,
          );
        }
        if (!(await verifyTotpCode(s.totpSecret, code))) {
          return json({ message: "2FA 验证码错误或已过期" }, 401);
        }
      }
      const token = await signSessionToken(
        s.sessionSecret,
        Date.now() + SESSION_TTL_MS,
      );
      return json(
        { ok: true, token },
        200,
        buildSessionCookie(token, isSecure, Math.floor(SESSION_TTL_MS / 1000)),
      );
    }

    if (url.pathname === "/auth/logout" && request.method === "POST") {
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
      pruneChallenges();
      const body = (await request.json().catch(() => null)) as {
        challengeId?: string;
        credentialId?: string;
        clientDataJSON?: string;
        authenticatorData?: string;
        signature?: string;
      } | null;
      const pending = body?.challengeId
        ? challenges.get(body.challengeId)
        : undefined;
      if (!pending || pending.purpose !== "login") {
        return json({ message: "登录质询已过期，请重试" }, 400);
      }
      challenges.delete(body!.challengeId!);

      const passkey = s.passkeys.find((k) => k.id === body?.credentialId);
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
      if (typeof result.newSignCount === "number") {
        passkey.signCount = result.newSignCount;
        await storage.save(s);
      }
      const token = await signSessionToken(
        s.sessionSecret,
        Date.now() + SESSION_TTL_MS,
      );
      return json(
        { ok: true, token },
        200,
        buildSessionCookie(token, isSecure, Math.floor(SESSION_TTL_MS / 1000)),
      );
    }

    // All routes below require authenticated session
    if (!(await isAuthenticated(request))) {
      return json({ message: "请先登录" }, 401);
    }

    if (url.pathname === "/auth/network" && request.method === "GET") {
      const defaultRelay = normalizeRelayUrl(url.origin);
      if (!s.network) {
        s.network = {
          networkId: `net-${randomId(10)}`,
          inviteSecret: randomId(24),
          relays: defaultRelay ? [defaultRelay] : [],
        };
        await storage.save(s);
      }
      const relays =
        s.network.relays.length > 0
          ? s.network.relays
          : defaultRelay
            ? [defaultRelay]
            : [];
      const inviteToken =
        relays.length > 0
          ? encodeInviteToken({
              v: 1,
              networkId: s.network.networkId,
              nodeId: "console",
              nodeName: "WebADB Console",
              nodePubKey: { kty: "EC", crv: "P-256" },
              secret: s.network.inviteSecret,
              relays,
            })
          : null;
      return json({
        networkId: s.network.networkId,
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
          .map(normalizeRelayUrl)
          .filter((u): u is string => Boolean(u))
          .slice(0, MAX_RELAYS);
        s.network = {
          networkId: parsed.networkId,
          inviteSecret: parsed.secret,
          relays,
        };
        await storage.save(s);
        return json({ ok: true, networkId: s.network.networkId, relays });
      }
      if (Array.isArray(body?.relays) && s.network) {
        s.network.relays = body.relays
          .map((r) => (typeof r === "string" ? normalizeRelayUrl(r) : null))
          .filter((u): u is string => Boolean(u))
          .slice(0, MAX_RELAYS);
        await storage.save(s);
        return json({
          ok: true,
          networkId: s.network.networkId,
          relays: s.network.relays,
        });
      }
      return json({ message: "请提供 invite 或 relays" }, 400);
    }

    if (url.pathname === "/auth/totp/begin" && request.method === "POST") {
      const secret = generateTotpSecret();
      s.pendingTotpSecret = secret;
      await storage.save(s);
      return json({
        secret,
        otpauthUrl: buildTotpUri(secret, "admin", "WebADB"),
      });
    }

    if (url.pathname === "/auth/totp/confirm" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as {
        code?: string;
      } | null;
      if (!s.pendingTotpSecret) {
        return json({ message: "请先开始 2FA 绑定" }, 400);
      }
      const code = typeof body?.code === "string" ? body.code : "";
      if (!(await verifyTotpCode(s.pendingTotpSecret, code))) {
        return json({ message: "6 位验证码错误，请重试" }, 400);
      }
      s.totpSecret = s.pendingTotpSecret;
      s.pendingTotpSecret = undefined;
      s.totpEnabled = true;
      await storage.save(s);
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
      pruneChallenges();
      const body = (await request.json().catch(() => null)) as {
        challengeId?: string;
        credentialId?: string;
        name?: string;
        publicKeySpki?: string;
      } | null;
      const pending = body?.challengeId
        ? challenges.get(body.challengeId)
        : undefined;
      if (!pending || pending.purpose !== "register") {
        return json({ message: "注册质询已过期，请重试" }, 400);
      }
      challenges.delete(body!.challengeId!);

      const credId = body?.credentialId?.trim() ?? "";
      const spki = body?.publicKeySpki?.trim() ?? "";
      if (!credId || !spki) {
        return json({ message: "缺少 Passkey 公钥信息" }, 400);
      }
      if (s.passkeys.some((k) => k.id === credId)) {
        return json({ message: "该 Passkey 已存在" }, 409);
      }
      const passkey: StoredPasskey = {
        id: credId,
        name: (body?.name?.trim() || `Passkey ${s.passkeys.length + 1}`).slice(0, 48),
        publicKeySpki: spki,
        signCount: 0,
        createdAt: Date.now(),
      };
      s.passkeys = [...s.passkeys, passkey];
      await storage.save(s);
      return json({
        ok: true,
        passkey: { id: passkey.id, name: passkey.name, createdAt: passkey.createdAt },
      });
    }

    if (
      url.pathname.startsWith("/auth/passkey/") &&
      request.method === "DELETE"
    ) {
      const id = decodeURIComponent(url.pathname.slice("/auth/passkey/".length));
      const before = s.passkeys.length;
      s.passkeys = s.passkeys.filter((k) => k.id !== id);
      if (s.passkeys.length === before) {
        return json({ message: "Passkey 不存在" }, 404);
      }
      await storage.save(s);
      return json({ ok: true });
    }

    return json({ message: "Not Found" }, 404);
  }

  return { handle, isAuthenticated };
}
