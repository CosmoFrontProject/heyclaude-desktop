// Issue #15: release.json and manifest rules, build values, self-check lines, and the managed server's
// "only forward" release rule.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { MAX_ENVELOPE_BYTES, openEnvelope, offered, parseBaseUrl, parseManifest, UpdateError, validateManifest } from "../src/main/update/manifest";
import { parseSelfCheck, sameSource, selfCheckLine, sourceId, sourceOf } from "../src/main/update/build-info";
import { releaseUrl, fileUrl } from "../src/main/update/updater";
import { normalizeState, recordResult, sanitizeText, takeNotices } from "../src/main/update/state";
import { chooseServerVersion, newerServer, serverRelease } from "../src/main/remote/server-release";
import { restartDecision, type RemoteStatus } from "../src/main/remote/scripts";
import { updateBuildFromEnv } from "../scripts/update-build-env.mjs";
import { envelope, makeKey, manifest } from "./fixtures/update-fixtures";

const file = { name: "heyClaude-2026111702-darwin-arm64.zip", size: 10, sha256: "a".repeat(64) };
const code = (fn: () => unknown) => { try { fn(); } catch (error) { return (error as UpdateError).code; } return "none"; };

test("release.json: signature first, then a strictly checked manifest; unknown fields are ignored", () => {
  const k = makeKey(), other = makeKey();
  const m = manifest({ release: 2026111702, version: "t2-20261117", file });
  const { manifest: parsed } = openEnvelope(envelope({ ...m, futureField: { x: 1 } }, k.privateKey), [k.pub]);
  assert.equal(parsed.release, 2026111702);
  assert.equal("futureField" in parsed, false);
  assert.equal(code(() => openEnvelope(envelope(m, other.privateKey), [k.pub])), "signature");
  assert.equal(code(() => openEnvelope(envelope(m, k.privateKey, { namespace: "gamerelay-release" }), [k.pub])), "signature");
  assert.equal(code(() => openEnvelope(envelope(m, k.privateKey), [])), "signature");
  assert.equal(code(() => openEnvelope(Buffer.from("{"), [k.pub])), "format");
  assert.equal(code(() => openEnvelope(Buffer.from(JSON.stringify({ format: "gamerelay-release-1", manifest: "", signature: "" })), [k.pub])), "format");
  assert.equal(code(() => openEnvelope(Buffer.alloc(MAX_ENVELOPE_BYTES + 1, 32), [k.pub])), "format");
  // A signed but invalid manifest is a manifest failure (the signature is checked before parsing).
  assert.equal(code(() => openEnvelope(envelope({ ...m, release: 0 }, k.privateKey), [k.pub])), "manifest");
  // The signature covers the exact bytes: re-serialising the same JSON with other whitespace breaks it.
  const raw = Buffer.from(JSON.stringify(m));
  const env = JSON.parse(envelope(m, k.privateKey, { raw }).toString());
  env.manifest = Buffer.from(JSON.stringify(m, null, 1)).toString("base64");
  assert.equal(code(() => openEnvelope(Buffer.from(JSON.stringify(env)), [k.pub])), "signature");
});

test("manifest field rules", () => {
  const base = manifest({ release: 2026111702, version: "t2", file });
  assert.deepEqual(validateManifest(base), []);
  const bad = (patch: Record<string, unknown>) => validateManifest({ ...base, ...patch }).length > 0;
  assert.ok(bad({ release: 1.5 }) && bad({ release: 10_000_000_000 }) && bad({ release: "2026111702" }));
  assert.ok(bad({ version: "-x" }) && bad({ version: "a b" }) && bad({ version: "x".repeat(65) }));
  assert.ok(bad({ expires: base.published }) && bad({ published: "yesterday" }));
  assert.ok(bad({ rollout: [] }) && bad({ rollout: ["a/b"] }) && bad({ rollout: ["*", ""] }));
  assert.ok(bad({ files: {} }) && bad({ files: { "darwin/arm64": { ...file, sha256: "A".repeat(64) } } }) && bad({ files: { "darwin/arm64": { ...file, name: "../x" } } }));
  assert.ok(bad({ files: { "darwin/arm64": { ...file, size: 0 } } }) && bad({ files: { mac: file } }));
  assert.ok(bad({ source: { url: "http://example.com/", keys: [makeKey().fingerprint] } }) && bad({ source: { url: "https://example.com/u/", keys: [] } }));
  assert.ok(!bad({ source: { url: "https://example.com/u/", keys: [makeKey().fingerprint] } }));
  assert.equal(parseManifest(Buffer.from(JSON.stringify(base))).files["darwin/arm64"].sha256, file.sha256);
  assert.ok(offered({ ...base, rollout: ["*"] }, "hc-0123456789"));
  assert.ok(offered({ ...base, rollout: ["hc-0123456789"] }, "hc-0123456789"));
  assert.ok(!offered({ ...base, rollout: ["hc-aaaaaaaaaa"] }, "hc-0123456789"));
});

test("update URL and build values", () => {
  assert.equal(parseBaseUrl("https://updates.example.com/hc/").href, "https://updates.example.com/hc/");
  for (const raw of ["http://updates.example.com/hc/", "https://u@x.com/hc/", "https://x.com/hc", "https://x.com/hc/?a=1", "http://127.0.0.1:9/hc/"]) assert.throws(() => parseBaseUrl(raw), raw);
  assert.equal(parseBaseUrl("http://127.0.0.1:9/hc/", true).port, "9");
  assert.throws(() => parseBaseUrl("http://localhost:9/hc/", true));
  const k = makeKey();
  assert.equal(updateBuildFromEnv({}), null, "no release values: a build that never updates");
  assert.throws(() => updateBuildFromEnv({ HEYCLAUDE_UPDATE_URL: "https://x.com/hc/" }), /need HEYCLAUDE_RELEASE/);
  assert.throws(() => updateBuildFromEnv({ HEYCLAUDE_RELEASE: "20261117", HEYCLAUDE_RELEASE_VERSION: "v", HEYCLAUDE_UPDATE_URL: "https://x.com/hc/" }), /go together/);
  assert.throws(() => updateBuildFromEnv({ HEYCLAUDE_RELEASE: "0", HEYCLAUDE_RELEASE_VERSION: "v" }), /1\.\.9999999999/);
  assert.throws(() => updateBuildFromEnv({ HEYCLAUDE_RELEASE: "1", HEYCLAUDE_RELEASE_VERSION: "v", HEYCLAUDE_UPDATE_URL: "http://127.0.0.1:9/hc/", HEYCLAUDE_UPDATE_KEYS: k.blob }), /https/);
  const build = updateBuildFromEnv({ HEYCLAUDE_RELEASE: "2026111701", HEYCLAUDE_RELEASE_VERSION: "t1", HEYCLAUDE_UPDATE_URL: "http://127.0.0.1:9/hc/", HEYCLAUDE_UPDATE_KEYS: `ssh-ed25519 ${k.blob} comment`, HEYCLAUDE_UPDATE_TEST_LOOPBACK: "1" });
  assert.deepEqual(build, { release: 2026111701, version: "t1", url: "http://127.0.0.1:9/hc/", keys: k.blob, testLoopback: true });
  const line = selfCheckLine(build!);
  assert.equal(line, `release=2026111701 version=t1 source=yes url=http://127.0.0.1:9/hc/ keys=${k.fingerprint}`);
  const parsed = parseSelfCheck(line + "\n");
  assert.ok(parsed.source && sameSource(parsed.source, sourceId(sourceOf(build!))));
  assert.deepEqual(parseSelfCheck(selfCheckLine({ release: 0, version: "dev", url: "", keys: "" })), { release: 0, version: "dev" });
  for (const out of ["", "release=1 version=x", "release=1 version=x source=yes", "release=x version=y source=no", "release=1 version=x source=no\nrelease=2 version=y source=no"]) assert.throws(() => parseSelfCheck(out), JSON.stringify(out));
  assert.throws(() => sourceOf({ release: 0, version: "dev", url: "", keys: "" }), /没有更新源/);
});

test("0.4.x rollback state is silently discarded while ordinary update fields survive", () => {
  const at = Date.UTC(2026, 10, 20);
  const app = path.resolve("heyClaude");
  const change = { fromRelease: 2, fromVersion: "b", toRelease: 1, toVersion: "a", at, shown: false };
  const keep = { deviceId: "hc-0123456789", disabled: true, lastRun: at, latestSeen: 2 };
  const state = normalizeState({ ...keep, held: 2, rolledBack: change, lastResult: "held",
    pending: { kind: "rollback", release: 1, version: "a", at },
    windowsHandoff: { id: "000000000001", kind: "rollback", app, change },
  });
  assert.deepEqual(state, keep);
  assert.deepEqual(takeNotices(state, at, 1, "a", app), []);
});

test("state: notices once, failure and expiry lines at most daily, sanitized error text", () => {
  const day = 86400_000, t0 = Date.UTC(2026, 10, 17);
  const s = normalizeState({ deviceId: "bad id", lastResult: "nonsense", installed: { fromRelease: 1, fromVersion: "a", toRelease: 2, toVersion: "b", at: t0, shown: false } });
  assert.match(s.deviceId, /^hc-[0-9a-f]{10}$/);
  assert.equal(s.lastResult, undefined);
  assert.deepEqual(takeNotices(s, t0, 1, "a"), [], "the install notice waits until the new release runs");
  assert.equal(takeNotices(s, t0, 2, "b")[0], "已更新至 b");
  assert.deepEqual(takeNotices(s, t0, 2, "b"), []);
  recordResult(s, t0, "net", new Error("boom\x1b[31m\nred"));
  assert.equal(s.lastError, "boom?[31m?red");
  assert.deepEqual(takeNotices(s, t0 + day - 1, 2, "b"), [], "not before 24 hours of failures");
  assert.match(takeNotices(s, t0 + day, 2, "b")[0], /一直没成功（连不上更新源），仍在用 b/);
  recordResult(s, t0 + day + 5, "http");
  assert.deepEqual(takeNotices(s, t0 + day + 10, 2, "b"), [], "at most once a day");
  assert.equal(takeNotices(s, t0 + 2 * day, 2, "b").length, 1);
  recordResult(s, t0 + 2 * day, "ok");
  assert.equal(s.failSince, undefined);
  s.manifestExpires = t0 + 2 * day;
  assert.match(takeNotices(s, t0 + 3 * day, 2, "b")[0], /更新信息已于 .* 过期/);
  assert.deepEqual(takeNotices(s, t0 + 3 * day + 1, 2, "b"), []);
  // A failure time in the future (the clock went back) restarts the count instead of silencing notices.
  s.failSince = t0 + 10 * day; recordResult(s, t0 + 4 * day, "net");
  assert.equal(s.failSince, t0 + 4 * day);
  assert.equal(sanitizeText("é".repeat(300), 200).length, 200);
});

test("managed server versions only move forward (issue #15 item 6)", () => {
  assert.equal(serverRelease("r2026111702-1.0.0-0123456789ab"), 2026111702);
  assert.equal(serverRelease("1.0.0-0123456789ab"), 0);
  assert.equal(serverRelease("r0-1.0.0-x"), 0);
  assert.ok(newerServer("r2026111702-1.0.0-a", "r2026111701-1.0.0-b"));
  assert.ok(!newerServer("r2026111701-1.0.0-a", "r2026111702-1.0.0-b"));
  assert.ok(newerServer("r2026111701-1.0.0-a", "1.0.0-dev"), "a dev build keeps a released server");
  const older = "r2026111701-1.0.0-aaaaaaaaaaaa", newer = "r2026111702-1.0.0-bbbbbbbbbbbb";
  assert.deepEqual(chooseServerVersion(older, newer, "none"), { version: newer, deploy: false });
  assert.deepEqual(chooseServerVersion(older, `${newer}-c`, "container"), { version: newer, deploy: false });
  assert.deepEqual(chooseServerVersion(older, `${newer}-c`, "none"), { version: older, deploy: true }, "another run mode: deploy ours");
  assert.deepEqual(chooseServerVersion(newer, older, "none"), { version: newer, deploy: true });
  assert.deepEqual(chooseServerVersion(newer, newer, "none"), { version: newer, deploy: false });
  assert.deepEqual(chooseServerVersion(older, newer, "none", true), { version: older, deploy: true }, "forced dev deploy");
  const status: RemoteStatus = { pid: 1, socket: "/tmp/s", version: newer, startedAt: new Date().toISOString(), sessions: 0, configHash: "h" };
  assert.equal(restartDecision(status, older, "h"), "keep", "an older client keeps a newer server");
  assert.equal(restartDecision({ ...status, sessions: 2 }, older, "h"), "keep");
  assert.equal(restartDecision(status, older, "other"), "restart", "a configuration change still restarts (with the chosen version)");
  assert.equal(restartDecision(status, older, "h", true), "restart");
  assert.equal(restartDecision({ ...status, version: older }, newer, "h"), "restart", "a newer client upgrades the server");
  assert.equal(restartDecision({ ...status, version: "1.0.0-aaaaaaaaaaaa" }, "1.0.0-bbbbbbbbbbbb", "h"), "restart", "unnumbered builds: as before");
});

test("GitHub build, source change, identity and self-check use the same source spelling", () => {
  const k = makeKey();
  const url = "github:Team-1/My.App_2";
  const env = { HEYCLAUDE_RELEASE: "42", HEYCLAUDE_RELEASE_VERSION: "v", HEYCLAUDE_UPDATE_URL: url, HEYCLAUDE_UPDATE_KEYS: k.blob };
  const build = updateBuildFromEnv(env)!;
  const id = sourceId(sourceOf(build));
  assert.deepEqual(id, { url, keys: [k.fingerprint] });
  assert.ok(sameSource(id, parseSelfCheck(selfCheckLine(build)).source!));
  assert.ok(sameSource(id, { ...id, url: url.toLowerCase() }));
  assert.ok(!sameSource(id, { ...id, url: "github:Team-2/My.App_2" }));
  assert.ok(!sameSource(id, { ...id, url: "https://github.com/Team-1/My.App_2/" }));
  const m = manifest({ release: 42, version: "v", source: id, file });
  assert.deepEqual(openEnvelope(envelope(m, k.privateKey), [k.pub]).manifest.source, id);
  const base = parseBaseUrl(url);
  assert.equal(releaseUrl(base, 41, "ok").href, "https://github.com/Team-1/My.App_2/releases/latest/download/release.json");
  assert.equal(fileUrl(base, 42, file.name).href, `https://github.com/Team-1/My.App_2/releases/download/r42/${file.name}`);
  for (const invalid of ["u", "u/", "-u/r", "u-/r", "u_s/r", "u/r?", "u/a/b", "//u/r", "u/r#x", "u/%2e%2e", "u/..", "u/.", "u/r\n", "u/r:444"]) {
    const raw = "github:" + invalid;
    assert.throws(() => updateBuildFromEnv({ ...env, HEYCLAUDE_UPDATE_URL: raw }), raw);
    assert.throws(() => sourceOf({ ...build, url: raw }), raw);
    assert.ok(validateManifest({ ...m, source: { ...id, url: raw } }).length, raw);
  }
});

test("issue #72 G: state keeps a well-formed skipped release and no-retry record, drops bad ones; a lasting lock is a failure", () => {
  const hash = "a".repeat(64), t0 = Date.UTC(2026, 10, 21);
  const s = normalizeState({ skipRelease: 2026112101, noRetry: { manifestHash: hash, at: t0, code: "selfcheck", error: "bad\x1b" }, lastResult: "locked" });
  assert.equal(s.skipRelease, 2026112101);
  assert.deepEqual(s.noRetry, { manifestHash: hash, at: t0, code: "selfcheck", error: "bad?" });
  assert.equal(s.lastResult, "locked");
  for (const noRetry of [{ manifestHash: "x", at: t0, code: "hash" }, { manifestHash: hash, at: t0, code: "net" }, { manifestHash: hash, code: "hash" }]) {
    assert.equal(normalizeState({ noRetry }).noRetry, undefined);
  }
  assert.equal(normalizeState({ skipRelease: -1 }).skipRelease, undefined);
  recordResult(s, t0, "locked");
  assert.equal(s.failSince, t0, "a lock that never goes away leads to the daily failure notice");
  assert.match(takeNotices(s, t0 + 86400_000, 1, "a")[0], /另一个 heyClaude 进程正在检查更新/);
});
