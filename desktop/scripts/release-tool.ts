// Issue #15: verification for the release tool (scripts/release-app.sh calls these; nothing here signs, uploads
// or reads a private key). Run with: node --import tsx scripts/release-tool.ts <command> ...
//
//   compare <app1> <app2>                    two builds of one release: identical apart from code signatures?
//   same-code <app.asar> <app.asar>          the same compiled app code (out/) in two packages (macOS and Windows)?
//   manifest --build BUILD.txt --rollout <list> --out manifest.json [--expires-days 60] [--announce-source]
//   envelope --manifest manifest.json --sig manifest.json.sig --out release.json
//   verify --key <release_ed25519.pub> [--files-dir <dir>] release.json
//   publish-info --repo <owner/repo> <publish dir>      local checks before the first upload (release-app.sh publish)
//   republish-info --repo <owner/repo> <publish dir>    a new signed manifest for the release latest serves (issue #71)
//   verify-remote --repo <owner/repo> <publish dir>     what latest serves is this signed manifest, and its files match
//   ledger-line --manifest manifest.json
//
// Exit codes: 0 ok, 1 failed, 2 usage.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, rmSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { ENVELOPE_FORMAT, openEnvelope, parseBaseUrl, validateManifest, type Manifest } from "../src/main/update/manifest";
import { httpsFetcher } from "../src/main/update/fetcher";
import { download, fetchRelease } from "../src/main/update/updater";
import { parseSelfCheck } from "../src/main/update/build-info";
import { parsePublicKey } from "../src/main/update/sshsig";

export class UsageError extends Error {}
/**
 * Issue #71: the rollout entry of a withdrawn release (release-app.sh sign --withdraw). It is a well-formed device
 * name that no client has (clients name themselves hc-<10 hex>), so every client, old ones included, reads the
 * re-signed manifest as "not offered to this device" and drops a copy it had already staged (the manifest changed).
 */
export const WITHDRAWN = "withdrawn";
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function walk(root: string, rel = ""): Map<string, { kind: "file" | "link" | "dir"; mode: number; data?: Buffer; target?: string }> {
  const out = new Map<string, { kind: "file" | "link" | "dir"; mode: number; data?: Buffer; target?: string }>();
  for (const name of readdirSync(path.join(root, rel)).sort()) {
    const r = path.join(rel, name), full = path.join(root, r), st = lstatSync(full);
    if (st.isSymbolicLink()) out.set(r, { kind: "link", mode: 0, target: readlinkSync(full) });
    else if (st.isDirectory()) { out.set(r, { kind: "dir", mode: st.mode & 0o777 }); for (const [k, v] of walk(root, r)) out.set(k, v); }
    else out.set(r, { kind: "file", mode: st.mode & 0o777, data: readFileSync(full) });
  }
  return out;
}

const MACHO = new Set([0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);
const isMachO = (b: Buffer) => b.length >= 4 && MACHO.has(b.readUInt32BE(0));
function cdhashOf(file: string): string | undefined {
  try {
    const r = execFileSync("/bin/sh", ["-c", 'exec /usr/bin/codesign -d --verbose=3 -- "$1" 2>&1', "sh", file], { encoding: "utf8" });
    return /^CDHash=([0-9a-f]+)$/m.exec(r)?.[1];
  } catch { return undefined; }
}

/**
 * Two builds of one release are the same release when every file, link and mode is identical, except that a Mach-O
 * file may differ in its embedded signature as long as its CodeDirectory hash (cdhash: the hashes of its code and
 * of the bundle's sealed resources, without the CMS signature and its signing time) is the same. Ad-hoc builds
 * measured byte-identical (issue #15 report); a named identity's CMS blob carries a signing time, the cdhash does not.
 */
export function compareBuilds(a: string, b: string): { files: number; identical: number; signatureOnly: string[]; differences: string[]; asarSha256: string } {
  const ta = walk(a), tb = walk(b);
  const differences: string[] = [], signatureOnly: string[] = [];
  let identical = 0;
  for (const name of new Set([...ta.keys(), ...tb.keys()])) {
    const x = ta.get(name), y = tb.get(name);
    if (!x || !y) { differences.push(`${name}: only in ${x ? "the first" : "the second"} build`); continue; }
    if (x.kind !== y.kind || x.mode !== y.mode || x.target !== y.target) { differences.push(`${name}: type, mode or link differs`); continue; }
    if (x.kind !== "file") { identical++; continue; }
    if (x.data!.equals(y.data!)) { identical++; continue; }
    if (isMachO(x.data!) && isMachO(y.data!)) {
      const ha = cdhashOf(path.join(a, name)), hb = cdhashOf(path.join(b, name));
      if (ha && ha === hb) { signatureOnly.push(name); continue; }
    }
    differences.push(`${name}: content differs`);
  }
  const asar = path.join("Contents", "Resources", "app.asar");
  const asarSha256 = ta.get(asar)?.data ? sha256(ta.get(asar)!.data!) : "";
  return { files: ta.size, identical, signatureOnly, differences, asarSha256 };
}

type BuildFile = { name: string; size: number; sha256: string };
/** file is the darwin/arm64 package (required for the release build self-check); files holds every platform's, that one included. */
/**
 * The app's own code (out/: main process, preload, renderer, the server bundle) in two app.asar archives, file by
 * file. A Windows package cannot run its self-check on this Mac; it must carry exactly the code of the macOS app whose
 * self-check passed. Returns the paths that differ or exist in only one of them.
 */
export function compareAppCode(a: string, b: string): { files: number; differences: string[] } {
  const asar = createRequire(import.meta.url)("@electron/asar") as { listPackage(p: string, o: object): string[]; extractFile(p: string, f: string): Buffer; statFile(p: string, f: string): { files?: unknown; link?: unknown } };
  const code = (archive: string) => new Set(asar.listPackage(archive, { isPack: false }).map((f) => f.replace(/\\/g, "/").replace(/^\//, ""))
    .filter((f) => f.startsWith("out/") && !("files" in asar.statFile(archive, f)) && !("link" in asar.statFile(archive, f))));
  const ca = code(a), cb = code(b), differences: string[] = [];
  for (const f of new Set([...ca, ...cb])) {
    if (!ca.has(f) || !cb.has(f)) { differences.push(`${f}: only in ${ca.has(f) ? "the first" : "the second"}`); continue; }
    if (!asar.extractFile(a, f).equals(asar.extractFile(b, f))) differences.push(`${f}: content differs`);
  }
  if (!ca.size) differences.push("no out/ files in the first archive");
  return { files: ca.size, differences };
}

export interface BuildInfo { commit: string; release: number; version: string; file: BuildFile; files: Record<string, BuildFile>; selfcheck?: string }

/** BUILD.txt as release-app.sh build writes it. */
export function parseBuildTxt(text: string): BuildInfo {
  const lines = text.split("\n");
  const get = (k: string) => lines.find((l) => l.startsWith(`${k} `))?.slice(k.length + 1);
  const files: Record<string, BuildFile> = {};
  for (const line of lines.filter((l) => l.startsWith("file "))) {
    const parts = line.split(" ");
    if (parts.length !== 5 || files[parts[1]]) throw new Error(`BUILD.txt: bad or repeated file line for ${parts[1] ?? "?"}`);
    files[parts[1]] = { name: parts[2], size: Number(parts[3]), sha256: parts[4] };
  }
  const release = Number(get("release")), version = get("version") ?? "";
  if (!Number.isSafeInteger(release) || release < 1 || !version || !files["darwin/arm64"]) throw new Error("BUILD.txt lacks release, version or the darwin/arm64 file line");
  return { commit: get("commit") ?? "", release, version, file: files["darwin/arm64"], files, selfcheck: get("selfcheck") };
}

const stamp = (t: Date) => t.toISOString().replace(/\.\d{3}Z$/, "Z");

/** manifest.json from BUILD.txt; the bytes written are exactly what gets signed. */
export function makeManifest(build: BuildInfo, o: { rollout: string[]; expiresDays: number; announceSource: boolean; now?: Date }): Buffer {
  const now = o.now ?? new Date();
  const published = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const m: Manifest = { release: build.release, version: build.version, published: stamp(published), expires: stamp(new Date(published.getTime() + o.expiresDays * 86400_000)),
    rollout: o.rollout, files: { ...build.files, "darwin/arm64": build.file } };
  if (o.announceSource) {
    // The build's own update source, as its self-check printed it: the running clients then accept an app whose
    // source differs from theirs (a new URL or a new key). release-app.sh sign passes this for every release
    // (2026-11-27): clients still on an earlier source need it in each later release, not only the one that changed it.
    const sc = build.selfcheck ? parseSelfCheck(build.selfcheck) : undefined;
    if (!sc?.source) throw new Error("--announce-source: BUILD.txt has no selfcheck line with source=yes");
    m.source = sc.source;
  }
  const errors = validateManifest(m);
  if (errors.length) throw new Error(`manifest: ${errors.join("; ")}`);
  return Buffer.from(JSON.stringify(m));
}

export function makeEnvelope(manifest: Buffer, signature: string): Buffer {
  return Buffer.from(JSON.stringify({ format: ENVELOPE_FORMAT, manifest: manifest.toString("base64"), signature }));
}

/** The client's own checks on a release.json, offline, plus the file's size and hash when filesDir is given. */
export function verifyRelease(envelope: Buffer, keyLine: string, filesDir?: string): string[] {
  return verifyFiles(openEnvelope(envelope, [parsePublicKey(keyLine)]), filesDir);
}

function verifyFiles({ manifest: m, raw }: ReturnType<typeof openEnvelope>, filesDir?: string): string[] {
  const out = [`ok: release ${m.release} (${m.version}), published ${m.published}, expires ${m.expires}`, `rollout: ${m.rollout.join(",")}`, `manifest sha256: ${sha256(raw)}`];
  if (m.source) out.push(`source change: url=${m.source.url} keys=${m.source.keys.join(",")}`);
  for (const [platform, f] of Object.entries(m.files)) {
    let line = `file ${platform}: ${f.name} ${f.size} ${f.sha256}`;
    if (filesDir) {
      const file = path.join(filesDir, f.name);
      if (!existsSync(file)) throw new Error(`${f.name} is not in ${filesDir}`);
      const data = readFileSync(file);
      if (data.length !== f.size || sha256(data) !== f.sha256) throw new Error(`${f.name}: size or sha256 does not match the manifest`);
      line += " (checked)";
    }
    out.push(line);
  }
  return out;
}

/**
 * Issue #71: a new signed manifest may replace release.json of the release latest serves (withdraw it, or widen its
 * rollout): same release number, the same files byte for byte (only release.json is uploaded again), and different
 * signed bytes. Another release, or one that is not latest, is refused: pointing latest back at an older release is
 * what makes clients see a replay (stale) instead of a withdrawal.
 */
export function republishProblem(latest: Manifest, latestRaw: Buffer, next: Manifest, nextRaw: Buffer): void {
  if (latest.release !== next.release) {
    throw new Error(`latest serves r${latest.release}, not r${next.release}: only the release latest serves can be re-signed (publish a larger release number instead)`);
  }
  if (latestRaw.equals(nextRaw)) throw new Error(`latest already serves this signed manifest for r${next.release}`);
  const files = (m: Manifest) => JSON.stringify(Object.entries(m.files).sort(([a], [b]) => a.localeCompare(b)));
  if (files(latest) !== files(next)) throw new Error("the files differ from the published ones: a re-signed manifest must list the same packages (build a new release for new packages)");
}

export function ledgerLine(manifest: Buffer): string {
  const m = JSON.parse(manifest.toString("utf8")) as Manifest;
  return JSON.stringify({ published: m.published, release: m.release, version: m.version, rollout: m.rollout, expires: m.expires, manifest_sha256: sha256(manifest) });
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const flags = new Map<string, string>(), bools = new Set<string>(), positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--announce-source") bools.add(a);
    else if (a.startsWith("--")) { if (rest[i + 1] === undefined) throw new UsageError(`${a} needs a value`); flags.set(a, rest[++i]); }
    else positional.push(a);
  }
  const need = (k: string) => { const v = flags.get(k); if (!v) throw new UsageError(`${cmd} needs ${k}`); return v; };
  switch (cmd) {
    case "compare": {
      if (positional.length !== 2) throw new UsageError("compare <app1> <app2>");
      const r = compareBuilds(positional[0], positional[1]);
      console.log(`compared ${r.files} entries: ${r.identical} identical, ${r.signatureOnly.length} differ only in their signature (same cdhash), ${r.differences.length} differ`);
      for (const d of r.differences.slice(0, 20)) console.log(`  differs: ${d}`);
      console.log(`app.asar sha256 ${r.asarSha256}`);
      return r.differences.length ? 1 : 0;
    }
    case "same-code": {
      if (positional.length !== 2) throw new UsageError("same-code <app.asar> <app.asar>");
      const r = compareAppCode(positional[0], positional[1]);
      console.log(`compared ${r.files} code files: ${r.differences.length} differ`);
      for (const d of r.differences.slice(0, 20)) console.log(`  differs: ${d}`);
      return r.differences.length ? 1 : 0;
    }
    case "manifest": {
      const days = Number(flags.get("--expires-days") ?? "60");
      if (!Number.isInteger(days) || days < 1 || days > 999) throw new UsageError("--expires-days must be 1..999");
      const build = parseBuildTxt(readFileSync(need("--build"), "utf8"));
      const out = makeManifest(build, { rollout: need("--rollout").split(",").filter(Boolean), expiresDays: days, announceSource: bools.has("--announce-source") });
      writeFileSync(need("--out"), out, { flag: "wx", mode: 0o600 });
      return 0;
    }
    case "envelope":
      writeFileSync(need("--out"), makeEnvelope(readFileSync(need("--manifest")), readFileSync(need("--sig"), "ascii")), { flag: "wx", mode: 0o644 });
      return 0;
    case "verify": {
      if (positional.length !== 1) throw new UsageError("verify --key <pub> [--files-dir <dir>] <release.json>");
      for (const line of verifyRelease(readFileSync(positional[0]), readFileSync(need("--key"), "utf8"), flags.get("--files-dir"))) console.log(line);
      return 0;
    }
    case "publish-info":
    case "republish-info":
    case "verify-remote": {
      if (positional.length !== 1) throw new UsageError(`${cmd} needs the sign output directory`);
      const dir = positional[0];
      const url = parseBaseUrl(`github:${need("--repo")}`);
      const keys = [parsePublicKey(readFileSync(path.join(dir, "release.pub"), "utf8"))];
      const expected = openEnvelope(readFileSync(path.join(dir, "release.json")), keys);
      const m = expected.manifest;
      if (Date.now() > Date.parse(m.expires)) throw new Error("signed manifest expired");
      if (!m.files["darwin/arm64"]) throw new Error("missing file for darwin/arm64");
      const names = Object.values(m.files).map(f => f.name);
      if (new Set(["release.json", ...names]).size !== names.length + 1) throw new Error("duplicate release asset names");
      if (cmd === "publish-info") {
        verifyFiles(expected, path.join(dir, "..", "files"));
        // Manifest validation restricts each value to a single shell-safe line.
        console.log([m.release, m.version, ...names].join("\n"));
        return 0;
      }
      const deps = { source: { url, keys }, fetcher: httpsFetcher() };
      const signal = new AbortController().signal;
      const latest = await fetchRelease(deps, 0, "none", signal);
      if (cmd === "republish-info") {
        republishProblem(latest.manifest, latest.raw, expected.manifest, expected.raw);
        console.log(String(m.release));
        return 0;
      }
      if (!latest.raw.equals(expected.raw)) throw new Error("latest does not serve the signed manifest from this publish directory");
      const dataDir = mkdtempSync(path.join(os.tmpdir(), "hc-verify-release-"));
      try {
        for (const file of Object.values(latest.manifest.files)) {
          const zip = await download({ ...deps, dataDir }, latest.manifest.release, file, signal);
          rmSync(zip);
        }
      } finally { rmSync(dataDir, { recursive: true, force: true }); }
      console.log(`已从公开地址核对签名、大小和 SHA-256（r${m.release}）。`);
      return 0;
    }
    case "ledger-line":
      console.log(ledgerLine(readFileSync(need("--manifest"))));
      return 0;
    default:
      throw new UsageError(`unknown command ${cmd ?? "(none)"}`);
  }
}

// realpath on both sides: /tmp is a symbolic link on macOS, and a silent no-op here would look like success.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) {
    console.error(`release-tool: ${error instanceof UsageError ? "" : "error: "}${(error as Error).message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
