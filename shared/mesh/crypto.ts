const subtle = globalThis.crypto.subtle;

export interface ExportedKeypair {
  publicKeyJwk: JsonWebKey;
  privateKeyJwk: JsonWebKey;
}

export interface InvitePayload {
  v: 1;
  networkId: string;
  nodeId: string;
  nodeName: string;
  nodePubKey: JsonWebKey;
  secret: string;
  relays: string[];
}

export const INVITE_PREFIX = "webadb-invite:";

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function randomId(bytes = 12): string {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

export async function generateEcdhKeypair(): Promise<ExportedKeypair> {
  const pair = await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const [publicKeyJwk, privateKeyJwk] = await Promise.all([
    subtle.exportKey("jwk", pair.publicKey),
    subtle.exportKey("jwk", pair.privateKey),
  ]);
  return { publicKeyJwk, privateKeyJwk };
}

export async function deriveSessionKey(
  localPrivateJwk: JsonWebKey,
  remotePublicJwk: JsonWebKey,
  saltInfo: string,
): Promise<CryptoKey> {
  const [localPrivate, remotePublic] = await Promise.all([
    subtle.importKey(
      "jwk",
      localPrivateJwk,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    ),
    subtle.importKey(
      "jwk",
      remotePublicJwk,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    ),
  ]);

  const sharedBits = await subtle.deriveBits(
    { name: "ECDH", public: remotePublic },
    localPrivate,
    256,
  );

  const hkdfKey = await subtle.importKey("raw", sharedBits, "HKDF", false, [
    "deriveKey",
  ]);
  const enc = new TextEncoder();
  return subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode("awsl-webadb-mesh-v1"),
      info: enc.encode(saltInfo),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function signInviteProof(
  secret: string,
  networkId: string,
  peerId: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await subtle.sign(
    "HMAC",
    key,
    enc.encode(`${networkId}:${peerId}`),
  );
  return toBase64Url(new Uint8Array(sig));
}

export function sameEcPublicKey(
  a: JsonWebKey | undefined | null,
  b: JsonWebKey | undefined | null,
): boolean {
  if (!a || !b) return false;
  return (
    a.kty === b.kty &&
    a.crv === b.crv &&
    typeof a.x === "string" &&
    a.x.length > 0 &&
    a.x === b.x &&
    typeof a.y === "string" &&
    a.y.length > 0 &&
    a.y === b.y
  );
}

function canonicalEcPubKey(jwk: JsonWebKey): string {
  return JSON.stringify({
    kty: jwk.kty ?? "",
    crv: jwk.crv ?? "",
    x: jwk.x ?? "",
    y: jwk.y ?? "",
  });
}

export async function signHandshakeAckProof(
  secret: string,
  networkId: string,
  nodeId: string,
  nodePubKey: JsonWebKey,
  clientNonce: string,
  nodeNonce: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await subtle.sign(
    "HMAC",
    key,
    enc.encode(
      `ack-v1:${networkId}:${nodeId}:${canonicalEcPubKey(nodePubKey)}:${clientNonce}:${nodeNonce}`,
    ),
  );
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyHandshakeAckProof(
  secret: string,
  networkId: string,
  nodeId: string,
  nodePubKey: JsonWebKey,
  clientNonce: string,
  nodeNonce: string,
  proof: string,
): Promise<boolean> {
  if (!proof || !clientNonce || !nodeNonce) return false;
  const expected = await signHandshakeAckProof(
    secret,
    networkId,
    nodeId,
    nodePubKey,
    clientNonce,
    nodeNonce,
  );
  if (expected.length !== proof.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ proof.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyInviteProof(
  secret: string,
  networkId: string,
  peerId: string,
  proof: string,
): Promise<boolean> {
  const expected = await signInviteProof(secret, networkId, peerId);
  if (expected.length !== proof.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ proof.charCodeAt(i);
  }
  return diff === 0;
}

export function encodeInviteToken(payload: InvitePayload): string {
  const json = new TextEncoder().encode(JSON.stringify(payload));
  return `${INVITE_PREFIX}${toBase64Url(json)}`;
}

export function decodeInviteToken(raw: string): InvitePayload | null {
  const trimmed = raw.trim();
  const token = trimmed.startsWith(INVITE_PREFIX)
    ? trimmed.slice(INVITE_PREFIX.length)
    : trimmed;
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(fromBase64Url(token)),
    ) as Partial<InvitePayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.networkId !== "string" ||
      !parsed.networkId ||
      typeof parsed.nodeId !== "string" ||
      !parsed.nodeId ||
      typeof parsed.nodeName !== "string" ||
      !parsed.nodeName ||
      !parsed.nodePubKey ||
      typeof parsed.secret !== "string" ||
      !parsed.secret ||
      !Array.isArray(parsed.relays) ||
      parsed.relays.length === 0 ||
      !parsed.relays.every((r) => typeof r === "string" && r.trim().length > 0)
    ) {
      return null;
    }
    return parsed as InvitePayload;
  } catch {
    return null;
  }
}

export class EncryptedChannel {
  private sendSeq = 0;
  private recvHighSeq = -1;
  private readonly dirByte: number;
  private readonly peerDirByte: number;
  private sendChain: Promise<unknown> = Promise.resolve();
  private recvChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly key: CryptoKey,
    role: "client" | "node",
  ) {
    this.dirByte = role === "client" ? 1 : 2;
    this.peerDirByte = role === "client" ? 2 : 1;
  }

  private buildIv(dir: number, seq: number): Uint8Array<ArrayBuffer> {
    const iv = new Uint8Array(new ArrayBuffer(12));
    const view = new DataView(iv.buffer);
    view.setUint32(0, dir);
    view.setUint32(4, Math.floor(seq / 0x100000000));
    view.setUint32(8, seq >>> 0);
    return iv;
  }

  encrypt(plaintext: Uint8Array): Promise<Uint8Array> {
    const copy = new Uint8Array(new ArrayBuffer(plaintext.byteLength));
    copy.set(plaintext);
    const task = this.sendChain.then(async () => {
      const seq = this.sendSeq++;
      const iv = this.buildIv(this.dirByte, seq);
      const encrypted = new Uint8Array(
        await subtle.encrypt({ name: "AES-GCM", iv }, this.key, copy),
      );
      const out = new Uint8Array(12 + encrypted.length);
      out.set(iv, 0);
      out.set(encrypted, 12);
      return out;
    });
    this.sendChain = task.catch(() => undefined);
    return task;
  }

  decrypt(packet: Uint8Array): Promise<Uint8Array> {
    const packetCopy = new Uint8Array(packet.byteLength);
    packetCopy.set(packet);
    const task = this.recvChain.then(async () => {
      if (packetCopy.length < 12 + 16) {
        throw new Error("Encrypted packet too short");
      }
      const iv = new Uint8Array(new ArrayBuffer(12));
      iv.set(packetCopy.subarray(0, 12));
      const view = new DataView(iv.buffer);
      const dir = view.getUint32(0);
      if (dir !== this.peerDirByte) {
        throw new Error("Unexpected packet direction");
      }
      const seq = view.getUint32(4) * 0x100000000 + view.getUint32(8);
      if (seq <= this.recvHighSeq) {
        throw new Error("Replayed or out-of-order encrypted packet");
      }
      const ciphertext = new Uint8Array(
        new ArrayBuffer(packetCopy.byteLength - 12),
      );
      ciphertext.set(packetCopy.subarray(12));
      const plain = new Uint8Array(
        await subtle.decrypt({ name: "AES-GCM", iv }, this.key, ciphertext),
      );
      this.recvHighSeq = seq;
      return plain;
    });
    this.recvChain = task.catch(() => undefined);
    return task;
  }
}
