// Issue #15: the signed release description (release.json), after UniProject docs/19 §3.2 and
// relay/internal/update/manifest.go. release.json holds the manifest's exact bytes (base64) and an SSHSIG signature
// over them, in one file that is replaced atomically, so a client never pairs a new manifest with an old signature:
//
//   {"format":"heyclaude-release-1","manifest":"<base64 of manifest.json>","signature":"-----BEGIN SSH SIGNATURE-----…"}
//
// The manifest (the signed bytes, JSON):
//
//   {"release":2026111701,"version":"d1-20261117","published":"2026-11-17T03:00:00Z","expires":"2027-01-16T03:00:00Z",
//    "rollout":["hc-0123456789"],"files":{"darwin/arm64":{"name":"heyClaude-2026111701-darwin-arm64.zip","size":…,"sha256":"…"}},
//    "source":{"url":"https://…/","keys":["SHA256:…"]}}          (source only when this release changes the update source)
//
// Unknown fields are ignored (later fields must not stop older clients from updating); known ones are checked strictly
// and a manifest with any bad field is not used at all.
import { parseBaseUrl } from "../../../scripts/update-build-env.mjs";
import { verifySshSig } from "./sshsig";

export { parseBaseUrl };

export const ENVELOPE_FORMAT = "heyclaude-release-1";
export const NAMESPACE = "heyclaude-release";
export const MAX_ENVELOPE_BYTES = 64 << 10;
export const MAX_MANIFEST_BYTES = 32 << 10;
/** An Electron app zip is ~100 MiB; anything far above that is not ours. */
export const MAX_FILE_BYTES = 512 << 20;
export const MAX_RELEASE = 9_999_999_999;
export const PLATFORM = `${process.platform}/${process.arch}`;
export const supportedPlatform = (platform: string) => ["darwin/arm64", "win32/x64", "win32/arm64"].includes(platform);
const MAX_ROLLOUT = 256;
const MAX_FILES = 16;

export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A rollout entry other than "*": a device ID as the settings show it (state.ts makes "hc-<10 hex>"). */
export const DEVICE_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/;
const PLATFORM_RE = /^[a-z0-9]{1,16}\/[a-z0-9]{1,16}$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
export const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Result codes (UniProject docs/19 §4.1, plus `staged`). Only these are stored, shown and sent as `e=`.
 *   none       no earlier run                       ok         nothing newer than the running release
 *   staged     a newer release is downloaded, verified and self-checked; it replaces the app when the app quits
 *   installed  the staged release replaced the app at quit (used from this start)
 *   rollout    a newer release exists, not yet for this device
 *   platform   a newer release without a darwin/arm64 file
 *   expired    the manifest's expires has passed: nothing is installed from it
 *   stale      the manifest is older than one this device has already seen
 *   skipped    a newer release the user chose not to install (issue #72 G: 不换这一版, or a manual downgrade)
 *   locked     an automatic check found another process holding the update lock (issue #72 G)
 *   net, tls, http, format, signature, manifest, download, hash, selfcheck, install: what failed
 */
export const RESULT_CODES = ["none", "ok", "staged", "installed", "rollout", "platform", "expired", "stale", "skipped", "locked",
  "net", "tls", "http", "format", "signature", "manifest", "download", "hash", "selfcheck", "install"] as const;
export type ResultCode = typeof RESULT_CODES[number];
const FAILURES: ReadonlySet<ResultCode> = new Set(["stale", "locked", "platform", "net", "tls", "http", "format", "signature", "manifest", "download", "hash", "selfcheck", "install"]);
/**
 * Issue #71: the results after which a staged release may still be put in place. Only a check that confirmed it again
 * (staged), or one that learned nothing because the source could not be reached or another process held the lock.
 * After any other answer from the source (stale, a missing or unreadable release.json, a changed offer, ...) the
 * staged release is dropped and never installed.
 */
export const KEEPS_STAGED: ReadonlySet<ResultCode> = new Set(["staged", "net", "tls", "locked"]);
/** Whether code means the run could not do its job (expired has its own notice and is not counted). */
export const isFailure = (code: string | undefined) => FAILURES.has(code as ResultCode);

export class UpdateError extends Error {
  constructor(readonly code: ResultCode, message: string) { super(message); }
}
export const codeOf = (error: unknown): ResultCode => error instanceof UpdateError ? error.code : "net";

export interface ManifestFile { name: string; size: number; sha256: string }
export interface ManifestSource { url: string; keys: string[] }
export interface Manifest {
  release: number;
  version: string;
  published: string;
  expires: string;
  rollout: string[];
  files: Record<string, ManifestFile>;
  /**
   * Set when this release's app has another update source than the running one (a new URL or key set), announced
   * under the release key. Without it the new app's self-check must report the running app's source, so that a
   * release built with a wrong source cannot cut devices off from every later update.
   */
  source?: ManifestSource;
}

/** release.json: check the signature over the manifest's bytes, then parse and check the manifest. */
export function openEnvelope(bytes: Buffer, trusted: Buffer[]): { manifest: Manifest; raw: Buffer } {
  if (bytes.length > MAX_ENVELOPE_BYTES) throw new UpdateError("format", `release.json is larger than ${MAX_ENVELOPE_BYTES} bytes`);
  let env: unknown;
  try { env = JSON.parse(bytes.toString("utf8")); } catch { throw new UpdateError("format", "release.json is not JSON"); }
  const e = env as Record<string, unknown>;
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new UpdateError("format", "release.json is not an object");
  if (e.format !== ENVELOPE_FORMAT) throw new UpdateError("format", `release.json: format is not ${ENVELOPE_FORMAT}`);
  if (typeof e.manifest !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(e.manifest) || e.manifest.length % 4 !== 0) throw new UpdateError("format", "release.json: manifest is not base64");
  if (typeof e.signature !== "string") throw new UpdateError("format", "release.json: signature missing");
  const raw = Buffer.from(e.manifest, "base64");
  if (raw.length === 0 || raw.length > MAX_MANIFEST_BYTES) throw new UpdateError("format", `release.json: manifest is empty or larger than ${MAX_MANIFEST_BYTES} bytes`);
  if (!trusted.length) throw new UpdateError("signature", "no trusted release key");
  try { verifySshSig(e.signature, raw, NAMESPACE, trusted); }
  catch (error) { throw new UpdateError("signature", (error as Error).message); }
  return { manifest: parseManifest(raw), raw };
}

/** Decode and check signed manifest bytes (exactly one JSON object). */
export function parseManifest(raw: Buffer): Manifest {
  let value: unknown;
  try { value = JSON.parse(raw.toString("utf8")); } catch { throw new UpdateError("manifest", "manifest is not JSON"); }
  const errors = validateManifest(value);
  if (errors.length) throw new UpdateError("manifest", `manifest: ${errors.join("; ")}`);
  const m = value as Manifest;
  // Only the known fields travel on; unknown ones were ignored.
  return { release: m.release, version: m.version, published: m.published, expires: m.expires, rollout: [...m.rollout],
    files: Object.fromEntries(Object.entries(m.files).map(([p, f]) => [p, { name: f.name, size: f.size, sha256: f.sha256 }])),
    ...(m.source ? { source: { url: m.source.url, keys: [...m.source.keys] } } : {}) };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const timeOf = (s: unknown) => typeof s === "string" && TIME_RE.test(s) ? Date.parse(s) : NaN;

export function validateManifest(value: unknown): string[] {
  const errs: string[] = [];
  if (!isObject(value)) return ["not an object"];
  const m = value;
  if (!Number.isSafeInteger(m.release) || (m.release as number) < 1 || (m.release as number) > MAX_RELEASE) errs.push(`release is not in 1..${MAX_RELEASE}`);
  if (typeof m.version !== "string" || !VERSION_RE.test(m.version)) errs.push("version is not 1-64 of [A-Za-z0-9._-] starting with a letter or digit");
  const published = timeOf(m.published), expires = timeOf(m.expires);
  if (!Number.isFinite(published) || !Number.isFinite(expires) || !(expires > published)) errs.push("published and expires must be RFC 3339 times and expires must be after published");
  if (!Array.isArray(m.rollout) || m.rollout.length === 0 || m.rollout.length > MAX_ROLLOUT) errs.push(`rollout must list 1..${MAX_ROLLOUT} entries`);
  else for (const r of m.rollout) if (typeof r !== "string" || (r !== "*" && !DEVICE_RE.test(r))) errs.push("a rollout entry is not * or a device ID");
  if (!isObject(m.files) || Object.keys(m.files).length === 0 || Object.keys(m.files).length > MAX_FILES) errs.push(`files must list 1..${MAX_FILES} platforms`);
  else for (const [p, f] of Object.entries(m.files)) {
    if (!PLATFORM_RE.test(p)) errs.push("a files platform is not <os>/<arch>");
    if (!isObject(f)) { errs.push(`files[${p}] is not an object`); continue; }
    if (typeof f.name !== "string" || !FILE_NAME_RE.test(f.name)) errs.push(`files[${p}]: name is not 1-128 of [A-Za-z0-9._-]`);
    if (!Number.isSafeInteger(f.size) || (f.size as number) < 1 || (f.size as number) > MAX_FILE_BYTES) errs.push(`files[${p}]: size is not in 1..${MAX_FILE_BYTES}`);
    if (typeof f.sha256 !== "string" || !SHA256_RE.test(f.sha256)) errs.push(`files[${p}]: sha256 is not 64 lowercase hex digits`);
  }
  if (m.source !== undefined) {
    const s = m.source;
    if (!isObject(s)) errs.push("source is not an object");
    else {
      if (typeof s.url !== "string") errs.push("source: url must be a string");
      else {
        try { parseBaseUrl(s.url); } catch (error) { errs.push(`source: ${(error as Error).message}`); }
      }
      if (!Array.isArray(s.keys) || s.keys.length < 1 || s.keys.length > 8) errs.push("source: keys must list 1..8 fingerprints");
      else for (const k of s.keys) if (typeof k !== "string" || !FINGERPRINT_RE.test(k)) errs.push("source: a key is not a SHA256: fingerprint");
    }
  }
  return errs;
}

/** Whether the rollout list includes this device. */
export function offered(m: Manifest, deviceId: string): boolean {
  return DEVICE_RE.test(deviceId) && m.rollout.some((r) => r === "*" || r === deviceId);
}
