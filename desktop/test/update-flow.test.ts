// Issue #15: the whole update path with throwaway keys, fake app bundles in a temporary "Applications" folder and a
// mock update source on 127.0.0.1: check, download, size and hash, unpack, self-check (the staged app's own
// executable), put in place at quit, notice once, cleanup on startup, and every failure leaving the app untouched.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, lstatSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { UpdateController, type ControllerOptions } from "../src/main/update/controller";
import { cleanupBesideApp, sidePaths } from "../src/main/update/bundle";
import type { UpdateBuild } from "../src/main/update/build-info";
import { BUNDLE_ID, envelope, fakeApp, makeKey, manifest, mockSource, selfCheckFor, zipApp, type MockSource } from "./fixtures/update-fixtures";

const root = mkdtempSync(path.join(os.tmpdir(), "hc-update-flow-"));
after(() => { chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); });
const key = makeKey(), otherKey = makeKey();
let source: MockSource;
let n = 0;
let dir: string, apps: string, app: string, data: string, build: UpdateBuild;
// The update path is macOS-only (ditto, Info.plist, codesign; the updater targets darwin/arm64), so these run on
// macOS and in the macOS CI job; Ubuntu skips them.
const macOnly = process.platform !== "darwin" ? "the update path needs macOS ditto, Info.plist and codesign" : false;
const R1 = 2026111701, R2 = 2026111702, R3 = 2026111703;
const zips = path.join(root, "zips");
mkdirSync(zips);

beforeEach(async () => {
  await source?.close();
  source = await mockSource();
  dir = path.join(root, `case-${++n}`);
  apps = path.join(dir, "Applications");
  data = path.join(dir, "userData/update");
  mkdirSync(apps, { recursive: true });
  build = { release: R1, version: "t1", url: source.url, keys: key.blob, testLoopback: true };
  app = fakeApp(path.join(apps, "heyClaude.app"), { release: R1, version: "t1", selfCheck: selfCheckFor(R1, "t1", source.url, [key.fingerprint]) });
});
after(() => source?.close());

const controller = (o: Partial<ControllerOptions> = {}) => new UpdateController({
  dataDir: data, app, packaged: true, allowed: true, build, platform: "darwin/arm64",
  updater: { verifySignature: async () => {} }, firstDelayMs: 3_600_000, ...o,
});

/** Publish release `release` (an app whose self-check says `line`) on the mock source. */
function publish(release: number, version: string, o: { line?: string; rollout?: string[]; expires?: string; signer?: typeof key; tamper?: "hash" | "size"; bundleId?: string; plistVersion?: string } = {}) {
  const src = fakeApp(path.join(zips, `${release}-${version}-${n}`, "heyClaude.app"), { release, version: o.plistVersion ?? version, bundleId: o.bundleId,
    selfCheck: o.line ?? selfCheckFor(release, version, source.url, [key.fingerprint]), marker: `new ${release}` });
  const name = `heyClaude-${release}-darwin-arm64.zip`;
  const z = zipApp(src, path.join(zips, `${release}-${version}-${n}.zip`));
  let bytes = z.bytes;
  if (o.tamper === "hash") { bytes = Buffer.from(bytes); bytes[bytes.length - 1] ^= 1; }
  if (o.tamper === "size") bytes = Buffer.concat([bytes, Buffer.from("extra")]);
  source.serve(`files/${name}`, bytes);
  const m = manifest({ release, version, file: { name, size: z.size, sha256: z.sha256 }, rollout: o.rollout, expires: o.expires });
  source.serve("release.json", envelope(m, (o.signer ?? key).privateKey));
  return m;
}
const marker = (p: string) => readFileSync(path.join(p, "Contents/marker"), "utf8");
const besideApp = () => readdirSync(apps).sort();
const fileRequests = () => source.requests.filter((r) => r.startsWith("/hc/files/")).length;

test("nothing newer: ok, and the query carries the running release and the last result", { skip: macOnly }, async () => {
  publish(R1, "t1");
  const c = controller();
  assert.equal((await c.check(true)).lastCheck?.result, "ok");
  await c.check(true);
  assert.deepEqual(source.requests, [`/hc/release.json?r=${R1}&e=none`, `/hc/release.json?r=${R1}&e=ok`]);
  assert.equal(fileRequests(), 0);
});

test("a newer release is staged, put in place at quit, announced once, and the old backups are removed on startup", { skip: macOnly }, async () => {
  publish(R2, "t2");
  const c = controller();
  const status = await c.check(true);
  assert.equal(status.lastCheck?.result, "staged", status.lastCheck?.error ?? "");
  assert.deepEqual(status.pending, { kind: "update", release: R2, version: "t2" });
  assert.equal(marker(app), String(R1), "the running app is untouched until quit");
  assert.equal(besideApp().filter((x) => x.includes(".update-")).length, 1);
  assert.deepEqual(readdirSync(data).filter((x) => x.startsWith("download-")), [], "the downloaded zip is removed");
  // Already staged: the next check does not download again.
  assert.equal((await c.check(true)).lastCheck?.result, "staged");
  assert.equal(fileRequests(), 1);
  c.applyAtQuit();
  assert.equal(marker(app), `new ${R2}`);
  assert.equal(marker(sidePaths(app).prev), String(R1));
  assert.deepEqual(besideApp(), [".heyClaude.app.prev", "heyClaude.app"]);
  mkdirSync(path.join(apps, ".heyClaude.app.rolled-back"));
  mkdirSync(path.join(apps, ".heyClaude.app.prev-copy"));
  // The next start runs R2: one notice, then none.
  build = { ...build, release: R2, version: "t2" };
  const next = controller();
  assert.deepEqual(next.status().notices.length, 1);
  assert.equal(next.status().notices[0], "已更新至 t2");
  // Issue #72 G: the backup stays until the window has rendered (index.ts calls confirmStartup then).
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(existsSync(sidePaths(app).prev), "kept while the new release has not shown its window");
  next.confirmStartup();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(besideApp(), [".heyClaude.app.prev-copy", "heyClaude.app"]);
  assert.equal(next.status().lastCheck?.result, "installed");
  assert.deepEqual(controller().status().notices, []);
});

test("a check reports its steps: checking, the download as it arrives, then verifying; none once it is over", { skip: macOnly }, async () => {
  const m = publish(R2, "t2");
  const seen: NonNullable<ReturnType<UpdateController["status"]>["progress"]>[] = [];
  const c = controller({ onChange: s => { if (s.checking && s.progress) seen.push(s.progress); } });
  const final = await c.check(true);
  assert.equal(final.lastCheck?.result, "staged", final.lastCheck?.error ?? "");
  assert.equal(final.progress, undefined, "no progress once the check has ended");
  const phases = seen.map(p => p.phase).filter((p, i, all) => p !== all[i - 1]);
  assert.deepEqual(phases, ["checking", "downloading", "verifying"]);
  const downloads = seen.filter(p => p.phase === "downloading") as Extract<typeof seen[number], { phase: "downloading" }>[];
  const size = m.files["darwin/arm64"]!.size;
  assert.ok(downloads.every(p => p.version === "t2" && p.total === size));
  assert.equal(downloads[0].received, 0);
  assert.equal(downloads.at(-1)!.received, size, "the finished download is reported");
  assert.ok(downloads.every((p, i) => i === 0 || p.received >= downloads[i - 1].received));
});

test("startup leaves backups alone when the installed app does not match the running build", { skip: macOnly }, async () => {
  const backups = [sidePaths(app).prev, path.join(apps, ".heyClaude.app.rolled-back")];
  for (const backup of backups) mkdirSync(backup);
  const c = controller({ build: { ...build, release: R2, version: "t2" } });
  assert.match(c.status().reason ?? "", /发布序号不一致/);
  await new Promise(resolve => setTimeout(resolve, 0));
  for (const backup of backups) assert.ok(existsSync(backup));
});

test("startup skips a .prev symlink and preserves its target", { skip: macOnly }, async () => {
  const prev = sidePaths(app).prev;
  symlinkSync(app, prev);
  controller();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(lstatSync(prev).isSymbolicLink());
  assert.equal(marker(app), String(R1));
});

test("a release held by a 0.4.x state file can be staged again", { skip: macOnly }, async () => {
  mkdirSync(data, { recursive: true });
  writeFileSync(path.join(data, "state.json"), JSON.stringify({ latestSeen: R2, held: R2, lastRun: 1, lastResult: "held" }));
  publish(R2, "t2");
  const c = controller();
  assert.equal(c.status().lastCheck, undefined);
  assert.deepEqual(c.status().notices, []);
  assert.equal((await c.check(true)).pending?.release, R2);
  assert.equal(source.requests[0], `/hc/release.json?r=${R1}&e=none`);
});

test("replays and downgrades: stale, expired, not newer; nothing is downloaded", { skip: macOnly }, async () => {
  const c = controller();
  publish(R3, "t3", { rollout: ["hc-aaaaaaaaaa"] });
  assert.equal((await c.check(true)).lastCheck?.result, "rollout", "not for this device");
  publish(R2, "t2");
  assert.equal((await c.check(true)).lastCheck?.result, "stale", "older than the newest release seen");
  assert.match(c.status().lastCheck!.error!, /older than release 2026111703/);
  dir = path.join(dir, "fresh"); data = path.join(dir, "userData/update");
  const fresh = controller();
  publish(R2, "t2", { expires: new Date(Date.now() - 1000).toISOString() });
  // published must be before expires: rebuild with an old published time.
  const m = manifest({ release: R2, version: "t2", published: new Date(Date.now() - 2 * 86400_000).toISOString(), expires: new Date(Date.now() - 1000).toISOString(),
    file: { name: "x.zip", size: 1, sha256: "0".repeat(64) } });
  source.serve("release.json", envelope(m, key.privateKey));
  assert.equal((await fresh.check(true)).lastCheck?.result, "expired");
  assert.match(fresh.status().notices[0] ?? "", /更新信息已于 .* 过期/);
  assert.equal(fileRequests(), 0);
  // A release staged earlier is dropped once its manifest has expired.
  dir = path.join(dir, "staged"); data = path.join(dir, "userData/update");
  const staging = controller();
  publish(R2, "t2");
  assert.equal((await staging.check(true)).lastCheck?.result, "staged");
  source.serve("release.json", envelope(m, key.privateKey));
  assert.equal((await staging.check(true)).lastCheck?.result, "expired");
  assert.equal(staging.status().pending, undefined);
  assert.deepEqual(besideApp().filter((x) => x.includes(".update-")), []);
});

test("quitting after expiry or a signed rollout change keeps the installed app", { skip: macOnly }, async () => {
  let now = Date.now();
  const c = controller({ now: () => now });
  const m = publish(R2, "t2");
  assert.equal((await c.check(true)).pending?.release, R2);
  now = Date.parse(m.expires) + 1;
  c.applyAtQuit();
  assert.equal(c.lastCode, "install");
  assert.equal(marker(app), String(R1));
  now = Date.now();
  assert.equal((await c.check(true)).pending?.release, R2);
  source.serve("release.json", envelope({ ...m, rollout: ["hc-aaaaaaaaaa"] }, key.privateKey));
  assert.equal((await c.check(true)).lastCheck?.result, "rollout");
  assert.equal(c.status().pending, undefined);
  c.applyAtQuit();
  assert.equal(marker(app), String(R1));
});

test("failures record a code and leave the app untouched", { skip: macOnly }, async () => {
  const cases: Array<[string, () => void, string]> = [
    ["signature", () => publish(R2, "t2", { signer: otherKey }), "signature"],
    ["hash", () => publish(R2, "t2", { tamper: "hash" }), "hash"],
    ["size", () => publish(R2, "t2", { tamper: "size" }), "download"],
    ["self-check label", () => publish(R2, "t2", { line: selfCheckFor(R2, "t2-other", source.url, [key.fingerprint]) }), "selfcheck"],
    ["self-check source", () => publish(R2, "t2", { line: selfCheckFor(R2, "t2", "https://elsewhere.example/hc/", [key.fingerprint]) }), "selfcheck"],
    ["self-check without source", () => publish(R2, "t2", { line: `release=${R2} version=t2 source=no` }), "selfcheck"],
    ["another app", () => publish(R2, "t2", { bundleId: "com.example.other" }), "selfcheck"],
    ["Info.plist label", () => publish(R2, "t2", { plistVersion: "t9" }), "selfcheck"],
    ["no platform file", () => source.serve("release.json", envelope({ ...manifest({ release: R2, version: "t2" }), files: { "linux/amd64": { name: "a", size: 1, sha256: "0".repeat(64) } } }, key.privateKey)), "platform"],
    ["missing file", () => { publish(R2, "t2"); source.routes.delete(`/hc/files/heyClaude-${R2}-darwin-arm64.zip`); }, "http"],
    ["no release.json", () => source.routes.delete("/hc/release.json"), "http"],
    ["redirect", () => source.routes.set("/hc/release.json", (res) => { res.writeHead(302, { location: "https://example.com/" }); res.end(); }), "http"],
    ["too large", () => source.serve("release.json", Buffer.alloc(70_000, 32)), "format"],
  ];
  const c = controller();
  for (const [name, setup, want] of cases) {
    source.routes.clear();
    setup();
    const status = await c.check(true);
    assert.equal(status.lastCheck?.result, want, `${name}: ${status.lastCheck?.error ?? ""}`);
    assert.equal(status.pending, undefined, name);
    assert.equal(marker(app), String(R1), name);
    assert.deepEqual(besideApp(), ["heyClaude.app"], `${name}: nothing staged is left`);
    assert.deepEqual(readdirSync(data).filter((x) => x.startsWith("download-")), [], `${name}: no download left`);
  }
  await source.close();
  assert.equal((await c.check(true)).lastCheck?.result, "net", "source down");
});

test("an announced source change is accepted only as the signed manifest says", { skip: macOnly }, async () => {
  const newUrl = "github:Team/Updates", newKey = makeKey();
  const m = publish(R2, "t2", { line: selfCheckFor(R2, "t2", newUrl, [newKey.fingerprint]) });
  const c = controller();
  assert.equal((await c.check(true)).lastCheck?.result, "selfcheck", "not announced");
  source.serve("release.json", envelope({ ...m, source: { url: newUrl, keys: [newKey.fingerprint] } }, key.privateKey));
  assert.equal((await c.check(true)).lastCheck?.result, "staged");
});

test("automatic checks: off switch, 10-minute spacing, one at a time, a lock held by another live process", { skip: macOnly }, async () => {
  publish(R1, "t1");
  let now = Date.now();
  const c = controller({ now: () => now });
  c.setEnabled(false);
  await c.check(false);
  assert.equal(source.requests.length, 0, "switched off");
  assert.equal((await c.check(true)).lastCheck?.result, "ok", "a manual check still works");
  c.setEnabled(true);
  await c.check(false);
  assert.equal(source.requests.length, 1, "within 10 minutes of the last check");
  now += 10 * 60_000;
  const [a, b] = await Promise.all([c.check(false), c.check(false)]);
  assert.equal(a.lastCheck?.at, b.lastCheck?.at);
  assert.equal(source.requests.length, 2, "two at once share one run");
  // Another live process holds the lock: the check is skipped (issue #72 G: and recorded).
  const holder = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  try {
    writeFileSync(path.join(data, "lock"), String(holder.pid));
    await c.check(false);
    now += 10 * 60_000;
    assert.equal((await c.check(false)).lastCheck?.result, "locked");
    await assert.rejects(c.check(true), /另一个 heyClaude 正在检查更新/);
    assert.equal(source.requests.length, 2);
  } finally { holder.kill("SIGTERM"); }
  await new Promise((resolve) => holder.once("exit", resolve));
  await c.check(true);
  assert.equal(source.requests.length, 3, "a lock whose process is gone is taken over");
  assert.equal(existsSync(path.join(data, "lock")), false);
});

test("a staged copy gone missing before the next start is dropped; quit-time problems keep the installed app", { skip: macOnly }, async () => {
  publish(R2, "t2");
  const c = controller();
  await c.check(true);
  const staged = besideApp().find((x) => x.includes(".update-"))!;
  // No applyAtQuit (a crash), and the staged copy is gone by the next start: it is dropped.
  rmSync(path.join(apps, staged), { recursive: true });
  const restarted = controller();
  assert.equal(restarted.status().pending, undefined);
  // Someone put another app at the path after startup: the swap is refused.
  await restarted.check(true);
  rmSync(app, { recursive: true });
  fakeApp(app, { release: R1, version: "t1", marker: "manual" });
  restarted.applyAtQuit();
  assert.equal(marker(app), "manual");
  assert.equal(restarted.status().lastCheck?.result, "install");
  // The folder is not writable: staging fails with install, nothing changes.
  const c2 = controller();
  const downloads = fileRequests();
  chmodSync(apps, 0o555);
  try { assert.equal((await c2.check(true)).lastCheck?.result, "install"); }
  finally { chmodSync(apps, 0o755); }
  assert.equal(fileRequests(), downloads, "issue #72 G: found out before downloading");
  // A rename failing at quit (the folder became read-only) undoes itself: the installed app stays.
  assert.equal((await c2.check(true)).lastCheck?.result, "staged");
  chmodSync(apps, 0o555);
  try { c2.applyAtQuit(); } finally { chmodSync(apps, 0o755); }
  assert.equal(marker(app), "manual");
  assert.equal(c2.status().lastCheck?.result, "install");
  assert.equal(existsSync(sidePaths(app).prev), false);
  cleanupBesideApp(app);
  // Turning updates off drops a staged release.
  assert.equal((await c2.check(true)).lastCheck?.result, "staged");
  assert.equal(c2.setEnabled(false).pending, undefined);
  assert.deepEqual(besideApp().filter((x) => x.includes(".update-")), []);
  cleanupBesideApp(app);
});

test("not available: dev builds, no source, a translocated app, test processes", { skip: macOnly }, () => {
  const reason = (o: Partial<ControllerOptions>) => controller(o).status().reason ?? "";
  const dev = controller({ packaged: false, dataDir: path.join(dir, "dev-data") });
  assert.match(dev.status().reason ?? "", /开发版/);
  assert.equal(existsSync(path.join(dir, "dev-data")), false, "a dev build writes no update state");
  assert.match(reason({ build: { release: 0, version: "dev", url: "", keys: "" } }), /没有更新源/);
  assert.match(reason({ allowed: false }), /测试进程/);
  assert.match(reason({ platform: "darwin/x64" }), /Apple 芯片/);
  const translocated = fakeApp(path.join(dir, "AppTranslocation/x/d/heyClaude.app"), { release: R1, version: "t1" });
  assert.match(reason({ app: translocated }), /App Translocation/);
  assert.equal(controller().status().available, true);
});

test("restart confirms active work and launches the replaced executable only after quit", { skip: macOnly }, async () => {
  publish(R2, "t2");
  const c = controller();
  assert.equal((await c.check(true)).pending?.release, R2);
  const calls: string[] = [];
  await c.requestRestart(true, () => { calls.push("cancel"); return false; }, () => assert.fail("cancelled"));
  assert.equal(marker(app), String(R1));
  await c.requestRestart(true, () => { calls.push("confirm"); return true; }, () => {
    calls.push("quit");
    assert.equal(marker(app), String(R1));
    c.applyAtQuit(exe => {
      calls.push("relaunch");
      assert.equal(exe, path.join(app, "Contents/MacOS/heyClaude"));
      assert.match(execFileSync(exe, ["--heyclaude-update-self-check"], { encoding: "utf8" }), /^release=2026111702 version=t2 /);
    });
  });
  assert.deepEqual(calls, ["cancel", "confirm", "quit", "relaunch"]);
});

test("failed restart swap keeps the old version and reports the reason once", { skip: macOnly }, async () => {
  publish(R2, "t2");
  const c = controller();
  await c.check(true);
  chmodSync(apps, 0o555);
  try {
    await c.requestRestart(false, () => assert.fail("idle"), () => c.applyAtQuit(() => assert.fail("swap failed")));
  } finally { chmodSync(apps, 0o755); }
  assert.equal(marker(app), String(R1));
  assert.match(controller().status().notices.join(" "), /上次退出时无法替换应用.*t1/);
  assert.deepEqual(controller().status().notices, []);
});

// Issue #71: taking a release back after clients have staged it.
test("issue #71: latest pointed back at an older release, or release.json gone, after staging: dropped, and quitting keeps the app", { skip: macOnly }, async () => {
  publish(R2, "t2");
  const c = controller();
  assert.equal((await c.check(true)).pending?.release, R2);
  publish(R1, "t1"); // the old way of withdrawing: latest points at the previous release again
  const stale = await c.check(true);
  assert.equal(stale.lastCheck?.result, "stale");
  assert.equal(stale.pending, undefined, "the update icon goes away");
  assert.deepEqual(besideApp(), ["heyClaude.app"], "the staged copy is removed");
  c.applyAtQuit();
  assert.equal(marker(app), String(R1));
  // The release removed altogether (release.json answers 404).
  publish(R2, "t2");
  assert.equal((await c.check(true)).pending?.release, R2);
  source.routes.delete("/hc/release.json");
  const gone = await c.check(true);
  assert.equal(gone.lastCheck?.result, "http");
  assert.equal(gone.pending, undefined);
  c.applyAtQuit();
  assert.equal(marker(app), String(R1));
  assert.deepEqual(besideApp(), ["heyClaude.app"]);
});

test("issue #71: quitting refuses a staged release when the last check did not confirm it", { skip: macOnly }, async () => {
  publish(R2, "t2");
  await controller().check(true);
  // A state where the staged release survived a stale answer (an older client's state file, or a hand edit).
  const file = path.join(data, "state.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), lastResult: "stale" }));
  const c = controller();
  assert.equal(c.status().pending?.release, R2);
  c.applyAtQuit();
  assert.equal(marker(app), String(R1));
  assert.equal(c.lastCode, "install");
});

test("issue #71: 立即重启更新 asks the source first; a release withdrawn since staging is not restarted into", { skip: macOnly }, async () => {
  const m = publish(R2, "t2");
  const c = controller();
  assert.equal((await c.check(true)).pending?.release, R2);
  // The maintainer re-signs the same release for nobody (release-app.sh sign --withdraw, then republish).
  source.serve("release.json", envelope({ ...m, rollout: ["withdrawn"] }, key.privateKey));
  await assert.rejects(c.requestRestart(false, () => assert.fail("idle"), () => assert.fail("must not quit")), /没有重启/);
  assert.equal(c.status().pending, undefined);
  assert.equal(c.status().lastCheck?.result, "rollout");
  c.applyAtQuit();
  assert.equal(marker(app), String(R1));
  // Still offered: the restart goes ahead after the check, without downloading again.
  publish(R2, "t2");
  assert.equal((await c.check(true)).pending?.release, R2);
  const downloads = fileRequests();
  let quit = false;
  await c.requestRestart(false, () => assert.fail("idle"), () => { quit = true; });
  assert.ok(quit);
  assert.equal(fileRequests(), downloads);
});

// Issue #72 G: the smaller update problems.
test("issue #72 G: a lock not refreshed for 30 minutes is taken over even when its pid belongs to a live process", { skip: macOnly }, async () => {
  publish(R1, "t1");
  let now = Date.now();
  const c = controller({ now: () => now });
  const lock = path.join(data, "lock");
  writeFileSync(lock, String(process.ppid)); // a live process that is not a heyClaude (a reused pid)
  assert.equal((await c.check(false)).lastCheck?.result, "locked", "a blocked automatic check leaves a result");
  assert.equal(source.requests.length, 0);
  const old = new Date(Date.now() - 31 * 60_000);
  utimesSync(lock, old, old);
  now += 10 * 60_000;
  assert.equal((await c.check(false)).lastCheck?.result, "ok");
  assert.equal(source.requests.length, 1);
  assert.equal(existsSync(lock), false);
});

test("issue #72 G: a download that cannot be installed is not fetched again for a day (立即检查 does); a new offer is", { skip: macOnly }, async () => {
  let now = Date.now();
  const c = controller({ now: () => now });
  publish(R2, "t2", { line: selfCheckFor(R2, "t2-other", source.url, [key.fingerprint]) });
  assert.equal((await c.check(false)).lastCheck?.result, "selfcheck");
  assert.equal(fileRequests(), 1);
  now += 4 * 3600_000;
  const again = await c.check(false);
  assert.equal(again.lastCheck?.result, "selfcheck");
  assert.match(again.lastCheck?.error ?? "", /not downloaded again/);
  assert.equal(fileRequests(), 1, "the same signed offer is not downloaded again by an automatic check");
  assert.equal((await c.check(true)).lastCheck?.result, "selfcheck");
  assert.equal(fileRequests(), 2, "立即检查 downloads again");
  now += 25 * 3600_000;
  await c.check(false);
  assert.equal(fileRequests(), 3, "a day later, automatic checks try again");
  publish(R2, "t2");
  now += 10 * 60_000;
  assert.equal((await c.check(false)).lastCheck?.result, "staged", "a re-signed offer is downloaded at once");
  assert.equal(fileRequests(), 4);
  assert.equal(c.debugState.noRetry, undefined);
});

test("issue #72 G: 不换这一版 and putting the old release back by hand keep that release out until 立即检查", { skip: macOnly }, async () => {
  let now = Date.now();
  publish(R2, "t2");
  const c = controller({ now: () => now });
  assert.equal((await c.check(true)).pending?.release, R2);
  assert.equal(c.cancelPending().lastCheck?.result, "skipped");
  now += 10 * 60_000;
  const skipped = await c.check(false);
  assert.equal(skipped.lastCheck?.result, "skipped");
  assert.equal(skipped.pending, undefined);
  assert.equal(fileRequests(), 1);
  assert.equal((await c.check(true)).pending?.release, R2, "立即检查 takes the choice back");
  // Installed, then the user puts R1 back by hand: R2 is not staged again by automatic checks.
  c.applyAtQuit();
  assert.equal(marker(app), `new ${R2}`);
  rmSync(app, { recursive: true });
  cleanupBesideApp(app);
  fakeApp(app, { release: R1, version: "t1", selfCheck: selfCheckFor(R1, "t1", source.url, [key.fingerprint]) });
  const downgraded = controller({ now: () => now });
  now += 10 * 60_000;
  assert.equal((await downgraded.check(false)).lastCheck?.result, "skipped");
  assert.equal(fileRequests(), 2);
  // A newer release than the one refused is staged as usual.
  publish(R3, "t3");
  now += 10 * 60_000;
  assert.equal((await downgraded.check(false)).pending?.release, R3);
});

test("issue #72 G: switching automatic updates off while one downloads stops it; nothing is staged", { skip: macOnly }, async () => {
  const m = publish(R2, "t2");
  const route = `/hc/files/${m.files["darwin/arm64"]!.name}`;
  const full = source.routes.get(route)!;
  let arrived = false, release = () => {};
  source.routes.set(route, (res, req) => { arrived = true; release = () => full(res, req); });
  const c = controller();
  const running = c.check(false);
  while (!arrived) await new Promise(resolve => setTimeout(resolve, 10));
  c.setEnabled(false);
  release();
  const status = await running;
  assert.equal(status.pending, undefined);
  assert.deepEqual(besideApp(), ["heyClaude.app"]);
});

test("issue #72 G: a release staged before the app ended without will-quit is kept, confirmed without a new download and put in place", { skip: macOnly }, async () => {
  publish(R2, "t2");
  await controller().check(true);
  assert.equal(fileRequests(), 1);
  // No applyAtQuit (a crash, or Windows shutting down or logging off).
  const next = controller();
  assert.equal(next.status().pending?.release, R2);
  next.confirmStartup();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(besideApp().filter((x) => x.includes(".update-")).length, 1, "startup cleanup keeps the staged copy");
  assert.equal((await next.check(true)).lastCheck?.result, "staged");
  assert.equal(fileRequests(), 1, "not downloaded again");
  next.applyAtQuit();
  assert.equal(marker(app), `new ${R2}`);
});

test("issue #72 G: a start that fails after the controller was made still fetches and installs a fix before exiting", { skip: macOnly }, async () => {
  publish(R2, "t2");
  const c = controller();
  await c.checkBeforeExit();
  assert.equal(marker(app), `new ${R2}`);
  assert.equal(c.lastCode, "installed");
});
