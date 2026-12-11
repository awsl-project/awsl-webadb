import { fromBase64Url, randomId, toBase64Url } from "./crypto";

const subtle = globalThis.crypto.subtle;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function toBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function fromBase32(input: string): Uint8Array {
  const cleaned = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export interface PasswordHashRecord {
  salt: string;
  hash: string;
  iterations: number;
}

export async function hashPassword(
  password: string,
  salt = randomId(16),
  iterations = 100_000,
): Promise<PasswordHashRecord> {
  const enc = new TextEncoder();
  const baseKey = await subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: enc.encode(salt),
      iterations,
    },
    baseKey,
    256,
  );
  return {
    salt,
    hash: toBase64Url(new Uint8Array(derived)),
    iterations,
  };
}

export async function verifyPassword(
  password: string,
  record: PasswordHashRecord,
): Promise<boolean> {
  const computed = await hashPassword(password, record.salt, record.iterations);
  return timingSafeEqualStr(computed.hash, record.hash);
}

export function generateTotpSecret(): string {
  const bytes = new Uint8Array(20);
  globalThis.crypto.getRandomValues(bytes);
  return toBase32(bytes);
}

export function buildTotpUri(
  secret: string,
  account = "admin",
  issuer = "WebADB",
): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export async function generateTotpCode(
  secretBase32: string,
  timestampMs = Date.now(),
  stepSeconds = 30,
): Promise<string> {
  const counter = Math.floor(timestampMs / 1000 / stepSeconds);
  const counterBuf = new ArrayBuffer(8);
  const view = new DataView(counterBuf);
  view.setUint32(0, Math.floor(counter / 0x100000000));
  view.setUint32(4, counter >>> 0);

  const rawKey = fromBase32(secretBase32);
  const keyBuf = new Uint8Array(new ArrayBuffer(rawKey.byteLength));
  keyBuf.set(rawKey);
  const key = await subtle.importKey(
    "raw",
    keyBuf,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await subtle.sign("HMAC", key, counterBuf));
  const offset = mac[mac.length - 1] & 0x0f;
  const binCode =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(binCode % 1_000_000).padStart(6, "0");
}

export async function verifyTotpCodeStep(
  secretBase32: string,
  code: string,
  timestampMs = Date.now(),
  windowSteps = 1,
): Promise<number | null> {
  const normalized = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(normalized)) return null;
  const baseStep = Math.floor(timestampMs / 30_000);
  for (let delta = -windowSteps; delta <= windowSteps; delta++) {
    const step = baseStep + delta;
    const expected = await generateTotpCode(secretBase32, step * 30_000);
    if (timingSafeEqualStr(expected, normalized)) return step;
  }
  return null;
}

export async function verifyTotpCode(
  secretBase32: string,
  code: string,
  timestampMs = Date.now(),
  windowSteps = 1,
): Promise<boolean> {
  return (await verifyTotpCodeStep(secretBase32, code, timestampMs, windowSteps)) !== null;
}

export interface StoredPasskey {
  id: string; // base64url credentialId
  name: string;
  publicKeySpki: string; // base64url SubjectPublicKeyInfo (ES256 / P-256)
  signCount: number;
  createdAt: number;
}

function derToRawEcdsaSignature(der: Uint8Array): Uint8Array {
  // Convert ASN.1 DER ECDSA signature (SEQUENCE { INTEGER r, INTEGER s }) to 64-byte raw (r||s) for WebCrypto
  if (der.length === 64) return der;
  if (der[0] !== 0x30) throw new Error("Invalid DER signature");
  let offset = 2;
  if (der[1] & 0x80) offset += der[1] & 0x7f;
  if (der[offset] !== 0x02) throw new Error("Invalid DER r");
  const rLen = der[offset + 1];
  const rBytes = der.subarray(offset + 2, offset + 2 + rLen);
  offset += 2 + rLen;
  if (der[offset] !== 0x02) throw new Error("Invalid DER s");
  const sLen = der[offset + 1];
  const sBytes = der.subarray(offset + 2, offset + 2 + sLen);

  const out = new Uint8Array(64);
  const rTrim = rBytes[0] === 0 && rBytes.length > 32 ? rBytes.subarray(rBytes.length - 32) : rBytes;
  const sTrim = sBytes[0] === 0 && sBytes.length > 32 ? sBytes.subarray(sBytes.length - 32) : sBytes;
  out.set(rTrim, 32 - rTrim.length);
  out.set(sTrim, 64 - sTrim.length);
  return out;
}

export async function verifyPasskeyAssertion(params: {
  passkey: StoredPasskey;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  clientDataJSONBase64Url: string;
  authenticatorDataBase64Url: string;
  signatureBase64Url: string;
}): Promise<{ ok: boolean; newSignCount?: number; error?: string }> {
  try {
    const clientDataBytes = fromBase64Url(params.clientDataJSONBase64Url);
    const clientData = JSON.parse(
      new TextDecoder().decode(clientDataBytes),
    ) as { type?: string; challenge?: string; origin?: string };

    if (clientData.type !== "webauthn.get") {
      return { ok: false, error: "Invalid WebAuthn assertion type" };
    }
    if (clientData.challenge !== params.expectedChallenge) {
      return { ok: false, error: "Challenge mismatch" };
    }
    if (clientData.origin !== params.expectedOrigin) {
      return { ok: false, error: "Origin mismatch" };
    }

    const authData = fromBase64Url(params.authenticatorDataBase64Url);
    if (authData.length < 37) {
      return { ok: false, error: "Authenticator data too short" };
    }

    // Verify rpIdHash
    const rpIdBytes = new TextEncoder().encode(params.expectedRpId);
    const rpIdBuf = new Uint8Array(new ArrayBuffer(rpIdBytes.byteLength));
    rpIdBuf.set(rpIdBytes);
    const expectedRpHash = new Uint8Array(await subtle.digest("SHA-256", rpIdBuf));
    for (let i = 0; i < 32; i++) {
      if (authData[i] !== expectedRpHash[i]) {
        return { ok: false, error: "RP ID hash mismatch" };
      }
    }

    // Verify User Present (0x01) and User Verified (0x04) bits since Passkey replaces password + 2FA
    if ((authData[32] & 0x01) === 0) {
      return { ok: false, error: "User presence not verified" };
    }
    if ((authData[32] & 0x04) === 0) {
      return { ok: false, error: "User verification (PIN/biometric) required" };
    }

    const signCount = new DataView(
      authData.buffer,
      authData.byteOffset + 33,
      4,
    ).getUint32(0);
    if (
      params.passkey.signCount > 0 &&
      signCount > 0 &&
      signCount <= params.passkey.signCount
    ) {
      return { ok: false, error: "Passkey signCount regression detected" };
    }

    const cdBuf = new Uint8Array(new ArrayBuffer(clientDataBytes.byteLength));
    cdBuf.set(clientDataBytes);
    const clientDataHash = new Uint8Array(await subtle.digest("SHA-256", cdBuf));

    const signedData = new Uint8Array(new ArrayBuffer(authData.length + 32));
    signedData.set(authData, 0);
    signedData.set(clientDataHash, authData.length);

    const spkiRaw = fromBase64Url(params.passkey.publicKeySpki);
    const spkiBuf = new Uint8Array(new ArrayBuffer(spkiRaw.byteLength));
    spkiBuf.set(spkiRaw);
    const pubKey = await subtle.importKey(
      "spki",
      spkiBuf,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );

    const rawSig = derToRawEcdsaSignature(
      fromBase64Url(params.signatureBase64Url),
    );
    const sigBuf = new Uint8Array(new ArrayBuffer(rawSig.byteLength));
    sigBuf.set(rawSig);

    const verified = await subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pubKey,
      sigBuf,
      signedData,
    );
    if (!verified) {
      return { ok: false, error: "Invalid Passkey signature" };
    }
    return { ok: true, newSignCount: signCount };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface BoundAccountNetwork {
  networkId: string;
  inviteSecret: string;
  relays: string[];
}

export interface AuthStateSnapshot {
  password?: PasswordHashRecord;
  totpSecret?: string;
  totpEnabled: boolean;
  pendingTotpSecret?: string;
  lastTotpStep?: number;
  passkeys: StoredPasskey[];
  network?: BoundAccountNetwork;
  sessionSecret: string;
  revokedSessions?: Record<string, number>;
  failedLoginAttempts?: number;
  lockedUntil?: number;
}

export async function signSessionToken(
  secret: string,
  expiresAt: number,
  sid?: string,
): Promise<string> {
  const sessionId = sid || randomId(12);
  const payload = `${sessionId}.${expiresAt}`;
  const enc = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await subtle.sign("HMAC", key, enc.encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifySessionTokenDetailed(
  secret: string,
  token: string | undefined,
): Promise<{ valid: boolean; sid?: string; expiresAt?: number }> {
  if (!token) return { valid: false };
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false };
  const [sid, expStr, sig] = parts;
  if (!sid || !expStr || !sig) return { valid: false };
  const expiresAt = Number(expStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    return { valid: false };
  }
  const expected = await signSessionToken(secret, expiresAt, sid);
  if (!timingSafeEqualStr(expected, token)) return { valid: false };
  return { valid: true, sid, expiresAt };
}

export async function verifySessionToken(
  secret: string,
  token: string | undefined,
): Promise<boolean> {
  const res = await verifySessionTokenDetailed(secret, token);
  return res.valid;
}
