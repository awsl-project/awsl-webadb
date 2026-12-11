import { fromBase64Url, toBase64Url, type ExportedKeypair } from "./crypto";

const subtle = globalThis.crypto.subtle;

export type RosterRole = "owner" | "client";

export interface RosterRecordPayload {
  v: 1;
  kind: "grant" | "revoke";
  networkId: string;
  seq: number;
  peerId: string;
  role: RosterRole;
  name: string;
  pubKey?: JsonWebKey;
  issuedAt: number;
  issuedBy: string;
  issuerPubKey: JsonWebKey;
}

export interface SignedRosterRecord extends RosterRecordPayload {
  sig: string;
}

export interface RosterMember {
  peerId: string;
  role: RosterRole;
  name: string;
  pubKey?: JsonWebKey;
  grantedAt: number;
  revokedAt?: number;
  revoked: boolean;
}

function canonicalJwk(jwk: JsonWebKey): string {
  return JSON.stringify({
    crv: jwk.crv ?? "",
    kty: jwk.kty ?? "",
    x: jwk.x ?? "",
    y: jwk.y ?? "",
  });
}

function canonicalPayload(p: RosterRecordPayload): Uint8Array<ArrayBuffer> {
  const raw = JSON.stringify({
    v: p.v,
    kind: p.kind,
    networkId: p.networkId,
    seq: p.seq,
    peerId: p.peerId,
    role: p.role,
    name: p.name,
    pubKey: p.pubKey ? canonicalJwk(p.pubKey) : null,
    issuedAt: p.issuedAt,
    issuedBy: p.issuedBy,
    issuerPubKey: canonicalJwk(p.issuerPubKey),
  });
  const encoded = new TextEncoder().encode(raw);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

export async function generateSigningKeypair(): Promise<ExportedKeypair> {
  const pair = (await subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const [publicKeyJwk, privateKeyJwk] = await Promise.all([
    subtle.exportKey("jwk", pair.publicKey),
    subtle.exportKey("jwk", pair.privateKey),
  ]);
  return { publicKeyJwk, privateKeyJwk };
}

export async function signRosterRecord(
  payload: RosterRecordPayload,
  privateKeyJwk: JsonWebKey,
): Promise<SignedRosterRecord> {
  const key = await subtle.importKey(
    "jwk",
    privateKeyJwk,
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const sig = await subtle.sign("Ed25519", key, canonicalPayload(payload));
  return {
    ...payload,
    sig: toBase64Url(new Uint8Array(sig)),
  };
}

export async function verifyRosterRecord(
  record: SignedRosterRecord,
): Promise<boolean> {
  if (
    record.v !== 1 ||
    (record.kind !== "grant" && record.kind !== "revoke") ||
    !record.networkId ||
    !record.peerId ||
    !record.issuerPubKey ||
    typeof record.sig !== "string" ||
    !record.sig
  ) {
    return false;
  }
  try {
    const key = await subtle.importKey(
      "jwk",
      record.issuerPubKey,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const sigRaw = fromBase64Url(record.sig);
    const sigBuf = new Uint8Array(new ArrayBuffer(sigRaw.byteLength));
    sigBuf.set(sigRaw);
    const { sig: _ignored, ...payload } = record;
    return await subtle.verify(
      "Ed25519",
      key,
      sigBuf,
      canonicalPayload(payload),
    );
  } catch {
    return false;
  }
}

/**
 * Derive a 6-digit SAS verification code bound to networkId + both peers' ECDH public keys.
 * Matches on both sides iff no MITM altered either public key.
 */
export async function deriveSasCode(
  networkId: string,
  clientPubKey: JsonWebKey,
  nodePubKey: JsonWebKey,
): Promise<string> {
  const input = new TextEncoder().encode(
    `webadb-sas-v1:${networkId}:${canonicalJwk(clientPubKey)}:${canonicalJwk(nodePubKey)}`,
  );
  const buf = new Uint8Array(new ArrayBuffer(input.byteLength));
  buf.set(input);
  const hash = new Uint8Array(await subtle.digest("SHA-256", buf));
  const view = new DataView(hash.buffer);
  const num = view.getUint32(0) % 1_000_000;
  return String(num).padStart(6, "0");
}

export class MeshRoster {
  private readonly records: SignedRosterRecord[] = [];
  private readonly members = new Map<string, RosterMember>();
  private readonly memberSeq = new Map<string, number>();
  private maxSeq = 0;
  private opChain: Promise<unknown> = Promise.resolve();

  constructor(readonly networkId: string) {}

  nextSeq() {
    return this.maxSeq + 1;
  }

  /**
   * Serialize check -> nextSeq -> sign -> apply mutations so concurrent
   * grant/revoke operations never collide on the same sequence number.
   */
  runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.opChain.then(fn, fn);
    this.opChain = task.catch(() => undefined);
    return task;
  }

  async apply(record: SignedRosterRecord): Promise<boolean> {
    if (record.networkId !== this.networkId) return false;
    if (!(await verifyRosterRecord(record))) return false;
    if (record.seq > this.maxSeq) this.maxSeq = record.seq;
    this.records.push(record);

    const existing = this.members.get(record.peerId);
    const lastSeq = this.memberSeq.get(record.peerId) ?? 0;

    if (record.seq < lastSeq) {
      return true;
    }

    if (record.kind === "grant") {
      // Same-seq grant must never overwrite an existing revoke; strictly newer seq reactivates.
      if (existing?.revoked && record.seq <= lastSeq) {
        return true;
      }
      this.memberSeq.set(record.peerId, record.seq);
      this.members.set(record.peerId, {
        peerId: record.peerId,
        role: record.role,
        name: record.name,
        pubKey: record.pubKey,
        grantedAt: record.issuedAt,
        revoked: false,
      });
    } else if (record.kind === "revoke") {
      // Revoke wins ties at the same seq and always applies for >= lastSeq.
      this.memberSeq.set(record.peerId, record.seq);
      this.members.set(record.peerId, {
        peerId: record.peerId,
        role: existing?.role ?? record.role,
        name: existing?.name ?? record.name,
        pubKey: existing?.pubKey ?? record.pubKey,
        grantedAt: existing?.grantedAt ?? record.issuedAt,
        revokedAt: record.issuedAt,
        revoked: true,
      });
    }
    return true;
  }

  isRevoked(peerId: string): boolean {
    return this.members.get(peerId)?.revoked === true;
  }

  isGranted(peerId: string, pubKey?: JsonWebKey): boolean {
    const member = this.members.get(peerId);
    if (!member || member.revoked) return false;
    if (pubKey && member.pubKey) {
      return canonicalJwk(pubKey) === canonicalJwk(member.pubKey);
    }
    return true;
  }

  listMembers(): RosterMember[] {
    return [...this.members.values()].sort(
      (a, b) => Number(a.revoked) - Number(b.revoked) || b.grantedAt - a.grantedAt,
    );
  }

  exportRecords(): SignedRosterRecord[] {
    return [...this.records];
  }
}
