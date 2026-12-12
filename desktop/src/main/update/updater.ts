// Issue #15: one update run, after UniProject relay/internal/update/updater.go: fetch release.json, verify the
// signature and the manifest rules (replay, downgrade, expiry, hold, rollout, platform), download the file to a temporary
// file (size and SHA-256 must match), unpack it next to the app, check its code signature and run its self-check
// (release, label and update source must match). The result is a staged app that index.ts puts in place when the app
// quits. A failure at any step only records a result code; the installed app is never touched here.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { sameSource, sourceId, type SelfCheckResult, type SourceId, type UpdateSource } from "./build-info";
import { execSelfCheck, probeBesideApp, rmStaged, stageZip, verifyCodeSignature } from "./bundle";
import { MAX_ENVELOPE_BYTES, offered, openEnvelope, PLATFORM, UpdateError, type Manifest, type ManifestFile, type ResultCode } from "./manifest";
import type { UpdateFetcher } from "./fetcher";
import type { UpdateProgress } from "../../shared/types";
import { since, type UpdateState } from "./state";

export interface UpdaterDeps {
  source: UpdateSource;
  /** Release number and label of the running app. */
  release: number;
  version: string;
  /** The running app bundle (the staged release goes next to it) and its bundle ID. */
  app: string;
  bundleId: string;
  /** <userData>/update: temporary downloads. */
  dataDir: string;
  fetcher: UpdateFetcher;
  now: () => number;
  /** Test seams; the defaults run codesign and the staged app's own self-check. */
  platform?: string;
  tar?: string;
  stage?: typeof stageZip;
  verifySignature?: (app: string) => Promise<void>;
  selfCheck?: (app: string) => Promise<SelfCheckResult>;
  log?: (message: string) => void;
  /** Which step the check is on; downloads report bytes as they arrive. */
  progress?: (p: UpdateProgress) => void;
  /** Issue #72 G: the user asked for this check (立即检查): download again even an offer that failed to install today. */
  retry?: boolean;
  /** Test seam: the check that a staging directory can be made next to the app. */
  probe?: (app: string) => void;
}

/** Issue #72 G: how long a downloaded offer that could not be installed is not downloaded again by automatic checks. */
export const NO_RETRY_MS = 24 * 3600_000;
const NO_RETRY_CODES = new Set(["hash", "selfcheck", "install"]);

export interface Outcome { code: ResultCode; error?: Error; manifest?: Manifest; staged?: string; manifestHash?: string }

export function releaseUrl(base: URL, release: number, code: string): URL {
  if (base.protocol === "github:") return new URL(`https://github.com/${base.pathname}/releases/latest/download/release.json`);
  const u = new URL("release.json", base);
  u.searchParams.set("r", String(release));
  u.searchParams.set("e", code);
  return u;
}

export function fileUrl(base: URL, release: number, name: string): URL {
  return base.protocol === "github:"
    ? new URL(`https://github.com/${base.pathname}/releases/download/r${release}/${name}`)
    : new URL(`files/${name}`, base);
}

export async function fetchRelease(deps: Pick<UpdaterDeps, "source" | "fetcher">, release: number, code: string, signal: AbortSignal) {
  const base = deps.source.url;
  const res = await deps.fetcher.get(releaseUrl(base, release, code), signal, base.protocol === "github:");
  try {
    if (res.status !== 200) throw new UpdateError("http", `GET release.json: HTTP ${res.status}`);
    if (res.length !== undefined && res.length > MAX_ENVELOPE_BYTES) throw new UpdateError("format", `release.json is larger than ${MAX_ENVELOPE_BYTES} bytes`);
    const parts: Buffer[] = [];
    let n = 0;
    for await (const chunk of res.body) {
      n += chunk.length;
      if (n > MAX_ENVELOPE_BYTES) throw new UpdateError("format", `release.json is larger than ${MAX_ENVELOPE_BYTES} bytes`);
      parts.push(chunk);
    }
    return openEnvelope(Buffer.concat(parts), deps.source.keys);
  } catch (error) {
    throw error instanceof UpdateError ? error : new UpdateError("net", `GET release.json: ${(error as NodeJS.ErrnoException).code ?? "read failed"}`);
  } finally { res.close(); }
}

/** Issue #72 G: an interrupted download of the file with this SHA-256, resumed by the next attempt. */
export const partialName = (sha256: string) => `partial-${sha256}.zip`;
export const PARTIAL_RE = /^partial-[0-9a-f]{64}\.zip$/;
const MAX_RESUMES = 3;

/**
 * files/<name> into a private file; exactly f.size bytes whose SHA-256 is f.sha256, or an error.
 * Issue #72 G: an interrupted transfer keeps what arrived (<dataDir>/partial-<sha256>.zip) and continues with a
 * Range request, in this check (a few times, as long as each attempt made progress) and in later ones. A server that
 * ignores the range answers 200 and the file starts over. The size and the SHA-256 are still checked over the whole
 * file, so resuming changes nothing about what is accepted; a wrong or oversized file is deleted, not resumed.
 */
export async function download(deps: Pick<UpdaterDeps, "source" | "dataDir" | "fetcher">, release: number, f: ManifestFile, signal: AbortSignal,
  onBytes?: (received: number) => void): Promise<string> {
  mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
  const base = partialName(f.sha256), file = path.join(deps.dataDir, base);
  // Only one partial download is kept: one for another file (an older offer) is dropped.
  try { for (const name of readdirSync(deps.dataDir)) if (PARTIAL_RE.test(name) && name !== base) rmSync(path.join(deps.dataDir, name), { force: true }); } catch {}
  try { if (!lstatSync(file).isFile()) rmSync(file, { recursive: true, force: true }); } catch {}
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  // invalid: what is on disk must not be resumed (wrong bytes, or more than the manifest allows).
  let ok = false, invalid = false;
  const interrupted = (message: string) => Object.assign(new UpdateError("download", message), { interrupted: true });
  const wrong = (code: "download" | "hash", message: string) => { invalid = true; return new UpdateError(code, message); };
  try {
    if (!fstatSync(fd).isFile()) throw wrong("download", "the partial download is not a file");
    let have = fstatSync(fd).size;
    if (have >= f.size) { ftruncateSync(fd, 0); have = 0; }
    let hash = createHash("sha256");
    const buf = Buffer.alloc(1 << 20);
    for (let pos = 0; pos < have;) {
      const r = readSync(fd, buf, 0, Math.min(buf.length, have - pos), pos);
      if (r <= 0) { ftruncateSync(fd, pos); have = pos; break; }
      hash.update(buf.subarray(0, r));
      pos += r;
    }
    const fetchInto = async () => {
      const res = await deps.fetcher.get(fileUrl(deps.source.url, release, f.name), signal, deps.source.url.protocol === "github:", have || undefined);
      try {
        if (have && res.status === 206) {
          if (res.contentRange !== `bytes ${have}-${f.size - 1}/${f.size}`) throw wrong("download", `files/${f.name}: unexpected Content-Range`);
        } else if (res.status === 200) {
          if (have) { ftruncateSync(fd, 0); have = 0; hash = createHash("sha256"); }
        } else throw new UpdateError("http", `GET files/${f.name}: HTTP ${res.status}`);
        if (res.length !== undefined && res.length !== f.size - have) {
          throw wrong("download", `files/${f.name}: the server sends ${res.length + have} bytes, the manifest says ${f.size}`);
        }
        try {
          for await (const chunk of res.body) {
            if (have + chunk.length > f.size) throw wrong("download", `files/${f.name}: more bytes than the manifest says (${f.size})`);
            for (let off = 0; off < chunk.length;) off += writeSync(fd, chunk, off, chunk.length - off, have + off);
            hash.update(chunk);
            have += chunk.length;
            onBytes?.(have);
          }
        } catch (error) {
          if (error instanceof UpdateError && error.code !== "net") throw error;
          throw interrupted(`files/${f.name}: ${(error as NodeJS.ErrnoException).code ?? "read failed"}`);
        }
        if (have < f.size) throw interrupted(`files/${f.name}: got ${have} bytes, the manifest says ${f.size}`);
      } finally { res.close(); }
    };
    for (let resumes = 0; ; resumes++) {
      const before = have;
      try { await fetchInto(); break; }
      catch (error) {
        // Only an interrupted transfer that made progress is retried at once; anything else ends this check.
        const cut = !(error instanceof UpdateError) || error.code === "net" || (error as { interrupted?: boolean }).interrupted === true;
        if (!cut || signal.aborted || have === before || resumes >= MAX_RESUMES) throw error;
      }
    }
    if (hash.digest("hex") !== f.sha256) throw wrong("hash", `files/${f.name}: sha256 does not match the manifest`);
    fsyncSync(fd);
    ok = true;
    return file;
  } finally {
    let empty = true;
    try { empty = fstatSync(fd).size === 0; } catch {}
    closeSync(fd);
    if (!ok && (invalid || empty)) rmSync(file, { force: true });
  }
}

/**
 * One check. Updates st (latestSeen, manifestExpires) as UniProject does; the caller records the outcome's code
 * (recordResult) and, for "staged", the pending change.
 */
export async function runCheck(deps: UpdaterDeps, st: UpdateState, signal: AbortSignal): Promise<Outcome> {
  const log = deps.log ?? (() => {});
  const progress = deps.progress ?? (() => {});
  try {
    progress({ phase: "checking" });
    const { manifest: m, raw } = await fetchRelease(deps, deps.release, st.lastResult ?? "none", signal);
    log(`newest release ${m.release} (${m.version}), expires ${m.expires}`);
    // Releases only grow: a manifest older than one already seen is a replay (or a mistake on the server, or a release
    // taken back by pointing latest at the previous one). Issue #71: the controller then drops a staged release too.
    if (m.release < (st.latestSeen ?? 0)) {
      return { code: "stale", manifest: m, error: new Error(`the source offers release ${m.release}, older than release ${st.latestSeen} this device has already seen`) };
    }
    const platform = deps.platform ?? PLATFORM;
    const windows = platform.startsWith("win32/");
    const manifestHash = createHash("sha256").update(raw).digest("hex");
    // A replacement signed manifest can withdraw an offer or change even a same-number artifact.
    // Invalidate its old staging before the next await, including when the new download later fails.
    if (st.pending && st.pending.manifestHash !== manifestHash) {
      rmStaged(st.pending.staged, deps.app, platform);
      delete st.pending;
    }
    st.latestSeen = m.release;
    st.manifestExpires = Date.parse(m.expires);
    // Nothing is installed from an expired manifest: an old signed manifest replayed later cannot install anything.
    if (deps.now() > st.manifestExpires) return { code: "expired", manifest: m };
    if (m.release <= deps.release) return { code: "ok", manifest: m };
    if (!offered(m, st.deviceId)) return { code: "rollout", manifest: m };
    // Issue #72 G: the user said no to this release (不换这一版, or put an older one back by hand).
    if (st.skipRelease !== undefined && m.release <= st.skipRelease) return { code: "skipped", manifest: m };
    const f = m.files[platform];
    if (!f) return { code: "platform", manifest: m, error: new Error(`release ${m.release} has no file for ${platform}`) };
    if (st.pending && st.pending.release === m.release) return { code: "staged", manifest: m, staged: st.pending.staged, manifestHash };
    // Issue #72 G: the same signed offer arrived but could not be installed within the last day: not downloaded again
    // by automatic checks (立即检查 tries again).
    const nr = st.noRetry;
    if (nr && nr.manifestHash === manifestHash && !deps.retry && since(deps.now(), nr.at) < NO_RETRY_MS) {
      return { code: nr.code, manifest: m, error: new Error(`${nr.error ?? nr.code}; not downloaded again until a day after the failure`) };
    }
    // Issue #72 G: a folder where nothing can be staged fails here, before the download.
    (deps.probe ?? probeBesideApp)(deps.app);
    log(`downloading ${f.name} (${f.size} bytes)`);
    progress({ phase: "downloading", version: m.version, received: 0, total: f.size });
    const remember = (error: unknown) => {
      if (error instanceof UpdateError && NO_RETRY_CODES.has(error.code)) st.noRetry = { manifestHash, at: deps.now(), code: error.code, error: error.message.slice(0, 200) };
    };
    let zip: string;
    try { zip = await download(deps, m.release, f, signal, received => progress({ phase: "downloading", version: m.version, received, total: f.size })); }
    catch (error) { remember(error); throw error; }
    progress({ phase: "verifying", version: m.version });
    let staged: string | undefined;
    try {
      staged = await (deps.stage ?? stageZip)(zip, deps.app, { bundleId: deps.bundleId, release: m.release, version: m.version }, platform, deps.tar);
      if (!windows) await (deps.verifySignature ?? verifyCodeSignature)(staged);
      let res: SelfCheckResult;
      try { res = await (deps.selfCheck ? deps.selfCheck(staged) : execSelfCheck(staged, 30_000, platform)); }
      catch (error) { throw new UpdateError("selfcheck", `new app self-check: ${(error as Error).message}`); }
      if (res.release !== m.release || res.version !== m.version || !res.source) {
        throw new UpdateError("selfcheck", `new app self-check says release=${res.release} version=${res.version} source=${res.source ? "yes" : "no"}, want release=${m.release} version=${m.version} source=yes`);
      }
      const current = sourceId(deps.source);
      const want: SourceId = m.source ? { url: m.source.url, keys: [...m.source.keys].sort() } : current;
      if (!sameSource(res.source, want)) {
        throw new UpdateError("selfcheck", `the new app's update source is not ${m.source ? "the one the manifest announces" : "the running app's"}`);
      }
      delete st.noRetry;
      return { code: "staged", manifest: m, staged, manifestHash };
    } catch (error) {
      if (staged) rmStaged(staged, deps.app, platform);
      if (!signal.aborted) remember(error);
      throw error;
    } finally { rmSync(zip, { force: true }); }
  } catch (error) {
    if (signal.aborted) return { code: "net", error: new Error("stopped (the app is quitting)") };
    const e = error instanceof UpdateError ? error : new UpdateError("net", String((error as Error)?.message ?? error));
    return { code: e.code, error: e };
  }
}
