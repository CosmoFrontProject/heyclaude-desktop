// Issue #15: what this app was built with. A release build (scripts/package-app.mjs with HEYCLAUDE_RELEASE etc.,
// checked by scripts/update-build-env.mjs) gets a release number, label, update URL and trusted keys through
// electron-vite's `define`; `npm run dev` and a plain build get nothing and never update themselves.
import { parseBaseUrl } from "./manifest";
import { keyFingerprint, parsePublicKey } from "./sshsig";

export interface UpdateBuild {
  release: number;
  version: string;
  url: string;
  /** Comma-separated base64 blobs of ssh-ed25519 keys. */
  keys: string;
  /** Test builds only: the source may be http://127.0.0.1 (a mock update source). */
  testLoopback?: boolean;
}

declare const __HEYCLAUDE_UPDATE_BUILD__: UpdateBuild | null | undefined;

export const DEV_BUILD: UpdateBuild = { release: 0, version: "dev", url: "", keys: "" };

export function compiledBuild(): UpdateBuild {
  const b = typeof __HEYCLAUDE_UPDATE_BUILD__ === "undefined" ? null : __HEYCLAUDE_UPDATE_BUILD__;
  return b ? { ...b } : DEV_BUILD;
}

export interface UpdateSource { url: URL; keys: Buffer[] }

/** The update source a build makes; throws (with the reason) when there is none. */
export function sourceOf(build: UpdateBuild): UpdateSource {
  if (!build.release || !build.url || !build.keys) throw new Error("这一版没有更新源（不是发布构建）");
  const url = parseBaseUrl(build.url, !!build.testLoopback);
  const keys = build.keys.split(",").map((k) => k.trim()).filter(Boolean).map(parsePublicKey);
  if (!keys.length || keys.length > 8) throw new Error("这一版的发布公钥无效");
  return { url, keys };
}

/** An update source for comparison: the URL as written and the sorted key fingerprints. */
export interface SourceId { url: string; keys: string[] }
export const sourceId = (s: UpdateSource): SourceId => ({ url: s.url.href, keys: s.keys.map(keyFingerprint).sort() });
export function sameSource(a: SourceId, b: SourceId): boolean {
  // GitHub owner/repository names are case-insensitive. HTTPS paths and key fingerprints are case-sensitive.
  const sameUrl = a.url.startsWith("github:") && b.url.startsWith("github:")
    ? a.url.toLowerCase() === b.url.toLowerCase()
    : a.url === b.url;
  return sameUrl && a.keys.length === b.keys.length && a.keys.every((k, i) => k === b.keys[i]);
}

/** The command-line switch that makes the app print its self-check line and exit (before any window or state). */
export const SELF_CHECK_FLAG = "--heyclaude-update-self-check";

export interface SelfCheckResult { release: number; version: string; source?: SourceId }

/** "release=<n> version=<label> source=no", or "... source=yes url=<url> keys=<fp>[,<fp>...]". */
export function selfCheckLine(build: UpdateBuild): string {
  let source: SourceId | undefined;
  try { source = sourceId(sourceOf(build)); } catch { source = undefined; }
  const head = `release=${build.release} version=${build.version}`;
  return source ? `${head} source=yes url=${source.url} keys=${source.keys.join(",")}` : `${head} source=no`;
}

/** Parse exactly one self-check line. */
export function parseSelfCheck(out: string): SelfCheckResult {
  const line = out.replace(/\n$/, "");
  const bad = new Error(`unexpected self-check output (${Buffer.byteLength(line)} bytes)`);
  const f = line.split(" ");
  if (line.includes("\n") || (f.length !== 3 && f.length !== 5)) throw bad;
  const value = (field: string, name: string) => field.startsWith(`${name}=`) ? field.slice(name.length + 1) : undefined;
  const rel = value(f[0], "release"), ver = value(f[1], "version"), src = value(f[2], "source");
  if (!rel || !/^\d{1,10}$/.test(rel) || ver === undefined || !ver) throw bad;
  if (src === "no" && f.length === 3) return { release: Number(rel), version: ver };
  if (src === "yes" && f.length === 5) {
    const url = value(f[3], "url"), keys = value(f[4], "keys");
    if (!url || !keys) throw bad;
    return { release: Number(rel), version: ver, source: { url, keys: keys.split(",").sort() } };
  }
  throw bad;
}
