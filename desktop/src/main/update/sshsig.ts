// Issue #15: OpenSSH SSHSIG (PROTOCOL.sshsig), Ed25519 only: what `ssh-keygen -Y sign -n <namespace>` writes and
// `ssh-keygen -Y verify` checks. Ported from UniProject relay/internal/update/sshsig.go; verified with Node's crypto,
// no dependency.
import { createHash, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";

const MAGIC = "SSHSIG";
const SIG_VERSION = 1;
const KEY_TYPE = "ssh-ed25519";
const ARMOR_BEGIN = "-----BEGIN SSH SIGNATURE-----";
const ARMOR_END = "-----END SSH SIGNATURE-----";
const MAX_ARMORED = 8 << 10;
const KEY_SIZE = 32;
const SIG_SIZE = 64;

class Reader {
  private offset = 0;
  constructor(private readonly b: Buffer) {}
  raw(n: number): Buffer | undefined {
    if (n < 0 || this.b.length - this.offset < n) return undefined;
    const v = this.b.subarray(this.offset, this.offset + n);
    this.offset += n;
    return v;
  }
  u32(): number | undefined { const v = this.raw(4); return v ? v.readUInt32BE(0) : undefined; }
  str(): Buffer | undefined {
    const n = this.u32();
    return n === undefined || n > this.b.length - this.offset ? undefined : this.raw(n);
  }
  empty(): boolean { return this.offset === this.b.length; }
}

class Writer {
  private parts: Buffer[] = [];
  raw(b: Buffer | string) { this.parts.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); return this; }
  u32(v: number) { const b = Buffer.alloc(4); b.writeUInt32BE(v); this.parts.push(b); return this; }
  str(b: Buffer | string) { const v = Buffer.isBuffer(b) ? b : Buffer.from(b); return this.u32(v.length).raw(v); }
  done(): Buffer { return Buffer.concat(this.parts); }
}

/** An Ed25519 public key in OpenSSH form (an authorized_keys line, or its base64 blob alone) as its 32 raw bytes. */
export function parsePublicKey(text: string): Buffer {
  const f = text.trim().split(/\s+/);
  const b64 = f.length === 1 ? f[0] : f.length >= 2 && f[0] === KEY_TYPE ? f[1] : "";
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error("not an ssh-ed25519 public key");
  return parseKeyBlob(Buffer.from(b64, "base64"));
}

function parseKeyBlob(blob: Buffer): Buffer {
  const r = new Reader(blob);
  const type = r.str(), key = r.str();
  if (!type || !key || !r.empty() || type.toString() !== KEY_TYPE || key.length !== KEY_SIZE) throw new Error("not an ssh-ed25519 public key");
  return Buffer.from(key);
}

export function keyBlob(pub: Buffer): Buffer { return new Writer().str(KEY_TYPE).str(pub).done(); }

/** The authorized_keys form without a comment. */
export function marshalPublicKey(pub: Buffer): string { return `${KEY_TYPE} ${keyBlob(pub).toString("base64")}`; }

/** What `ssh-keygen -l` prints: "SHA256:" and the unpadded base64 of the SHA-256 of the key blob. */
export function keyFingerprint(pub: Buffer): string {
  return "SHA256:" + createHash("sha256").update(keyBlob(pub)).digest("base64").replace(/=+$/, "");
}

const keyObject = (pub: Buffer): KeyObject => createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pub.toString("base64url") }, format: "jwk" });

function hashMessage(alg: string, msg: Buffer): Buffer {
  if (alg === "sha512" || alg === "sha256") return createHash(alg).update(msg).digest();
  throw new Error(`signature: unsupported hash algorithm ${JSON.stringify(alg.slice(0, 32))}`);
}

/** What the Ed25519 signature covers (OpenSSH sshsig.c, with an empty reserved string). */
function signedData(namespace: string, hashAlg: string, digest: Buffer): Buffer {
  return new Writer().raw(MAGIC).str(namespace).str(Buffer.alloc(0)).str(hashAlg).str(digest).done();
}

function dearmor(text: string): Buffer {
  const s = text.trim();
  if (!s.startsWith(ARMOR_BEGIN) || !s.endsWith(ARMOR_END)) throw new Error("signature: not an armored SSH signature");
  const body = s.slice(ARMOR_BEGIN.length, s.length - ARMOR_END.length).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body)) throw new Error("signature: not base64");
  return Buffer.from(body, "base64");
}

/**
 * Check an armored SSHSIG signature over msg, made with namespace by one of the trusted keys; returns that key.
 * Like ssh-keygen it accepts H(msg) with SHA-512 or SHA-256; unlike it, a non-empty reserved field is refused
 * (ssh-keygen always writes it empty).
 */
export function verifySshSig(armored: string, msg: Buffer, namespace: string, trusted: Buffer[]): Buffer {
  if (Buffer.byteLength(armored) > MAX_ARMORED) throw new Error("signature: larger than 8 KiB");
  const r = new Reader(dearmor(armored));
  const magic = r.raw(MAGIC.length);
  if (!magic || magic.toString() !== MAGIC) throw new Error("signature: not an SSHSIG blob");
  if (r.u32() !== SIG_VERSION) throw new Error("signature: unsupported SSHSIG version");
  const pubBlob = r.str(), ns = r.str(), reserved = r.str(), hashAlg = r.str(), sigBlob = r.str();
  if (!pubBlob || !ns || !reserved || !hashAlg || !sigBlob || !r.empty()) throw new Error("signature: malformed SSHSIG blob");
  if (ns.toString() !== namespace) throw new Error(`signature: namespace ${JSON.stringify(ns.toString().slice(0, 64))}, want ${JSON.stringify(namespace)}`);
  if (reserved.length !== 0) throw new Error("signature: non-empty reserved field");
  let pub: Buffer;
  try { pub = parseKeyBlob(pubBlob); } catch (error) { throw new Error(`signature: ${(error as Error).message}`); }
  if (!trusted.some((t) => t.equals(pub))) throw new Error(`signature: made by a key that is not trusted (${keyFingerprint(pub)})`);
  const digest = hashMessage(hashAlg.toString(), msg);
  const sr = new Reader(sigBlob);
  const sigType = sr.str(), sig = sr.str();
  if (!sigType || !sig || !sr.empty() || sigType.toString() !== KEY_TYPE || sig.length !== SIG_SIZE) throw new Error("signature: not an ssh-ed25519 signature");
  if (!edVerify(null, signedData(namespace, hashAlg.toString(), digest), keyObject(pub), sig)) throw new Error("signature: does not match the signed bytes");
  return pub;
}

/** What `ssh-keygen -Y sign -n namespace` makes; for tests and offline tools only (releases use ssh-keygen). */
export function signSshSig(privateKey: KeyObject, msg: Buffer, namespace: string, hashAlg: "sha512" | "sha256" = "sha512"): string {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" }) as { x: string };
  const pub = Buffer.from(jwk.x, "base64url");
  const sig = edSign(null, signedData(namespace, hashAlg, hashMessage(hashAlg, msg)), privateKey);
  const blob = new Writer().raw(MAGIC).u32(SIG_VERSION).str(keyBlob(pub)).str(namespace).str(Buffer.alloc(0)).str(hashAlg)
    .str(new Writer().str(KEY_TYPE).str(sig).done()).done();
  const lines = blob.toString("base64").match(/.{1,70}/g) ?? [];
  return `${ARMOR_BEGIN}\n${lines.join("\n")}\n${ARMOR_END}\n`;
}

/** The raw 32-byte public key of an Ed25519 key object. */
export function rawPublicKey(key: KeyObject): Buffer {
  return Buffer.from((createPublicKey(key).export({ format: "jwk" }) as { x: string }).x, "base64url");
}
