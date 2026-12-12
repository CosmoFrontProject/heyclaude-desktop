// Issue #15: the release tool's offline steps with a throwaway key made by ssh-keygen in a temporary directory
// (temporary HOME, no ssh-agent). Nothing here is a real release or a real release key.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { compareAppCode, compareBuilds, ledgerLine, makeEnvelope, makeManifest, parseBuildTxt, republishProblem, verifyRelease, WITHDRAWN } from "../scripts/release-tool";
import { createPackage } from "@electron/asar";
import { offered, openEnvelope } from "../src/main/update/manifest";
import { parsePublicKey } from "../src/main/update/sshsig";
import { envelope, fakeApp, makeKey } from "./fixtures/update-fixtures";

const desktop = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(path.join(os.tmpdir(), "hc-release-tool-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const env = { PATH: "/usr/bin:/bin", HOME: dir } as NodeJS.ProcessEnv;
const key = path.join(dir, "release_ed25519");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "hc-test", "-f", key], { env });
const pubLine = readFileSync(`${key}.pub`, "utf8");
const fp = execFileSync("ssh-keygen", ["-l", "-E", "sha256", "-f", `${key}.pub`], { env, encoding: "utf8" }).split(" ")[1];

function buildTxt(file: Buffer, first = `commit ${"a".repeat(40)}`) {
  return [first, "release 2026111701", "version d1-20261117", "url https://updates.example.com/hc/", `keys ${pubLine.split(" ")[1]}`,
    `selfcheck release=2026111701 version=d1-20261117 source=yes url=https://updates.example.com/hc/ keys=${fp}`,
    `file darwin/arm64 heyClaude-2026111701-darwin-arm64.zip ${file.length} ${createHash("sha256").update(file).digest("hex")}`, ""].join("\n");
}

test("manifest from BUILD.txt, signed by ssh-keygen, assembled and verified like the client does", () => {
  const files = path.join(dir, "files");
  mkdirSync(files);
  const zip = Buffer.from("not really a zip");
  writeFileSync(path.join(files, "heyClaude-2026111701-darwin-arm64.zip"), zip);
  const build = parseBuildTxt(buildTxt(zip));
  const now = new Date("2026-11-17T03:00:00.500Z");
  const raw = makeManifest(build, { rollout: ["hc-0123456789"], expiresDays: 60, announceSource: false, now });
  const m = JSON.parse(raw.toString());
  assert.equal(m.published, "2026-11-17T03:00:00Z");
  assert.equal(m.expires, "2027-01-16T03:00:00Z");
  assert.equal(m.source, undefined);
  const manifestFile = path.join(dir, "manifest.json");
  writeFileSync(manifestFile, raw);
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", key, "-n", "heyclaude-release", manifestFile], { env, stdio: "pipe" });
  const envelope = makeEnvelope(raw, readFileSync(`${manifestFile}.sig`, "ascii"));
  assert.equal(openEnvelope(envelope, [parsePublicKey(pubLine)]).manifest.release, 2026111701);
  const out = verifyRelease(envelope, pubLine, files);
  assert.match(out[0], /^ok: release 2026111701 \(d1-20261117\)/);
  assert.match(out.at(-1)!, /\(checked\)$/);
  writeFileSync(path.join(files, "heyClaude-2026111701-darwin-arm64.zip"), Buffer.from("tampered"));
  assert.throws(() => verifyRelease(envelope, pubLine, files), /size or sha256/);
  assert.deepEqual(JSON.parse(ledgerLine(raw)).manifest_sha256, createHash("sha256").update(raw).digest("hex"));
  const announced = JSON.parse(makeManifest(build, { rollout: ["*"], expiresDays: 60, announceSource: true, now }).toString());
  assert.deepEqual(announced.source, { url: "https://updates.example.com/hc/", keys: [fp] });
  assert.throws(() => makeManifest(build, { rollout: ["a/b"], expiresDays: 60, announceSource: false }), /rollout/);
});

test("Windows packages ride along in the same signed manifest; macOS stays required; a repeated platform is refused", () => {
  const files = path.join(dir, "files-win");
  mkdirSync(files);
  const mac = Buffer.from("mac zip"), x64 = Buffer.from("windows x64 zip"), arm = Buffer.from("windows arm64 zip");
  const line = (platform: string, data: Buffer) => `file ${platform} heyClaude-2026111701-${platform.replace("/", "-")}.zip ${data.length} ${createHash("sha256").update(data).digest("hex")}`;
  for (const [platform, data] of [["darwin/arm64", mac], ["win32/x64", x64], ["win32/arm64", arm]] as const) writeFileSync(path.join(files, `heyClaude-2026111701-${platform.replace("/", "-")}.zip`), data);
  const text = buildTxt(mac) + [line("win32/x64", x64), line("win32/arm64", arm), ""].join("\n");
  const build = parseBuildTxt(text);
  assert.deepEqual(Object.keys(build.files).sort(), ["darwin/arm64", "win32/arm64", "win32/x64"]);
  const raw = makeManifest(build, { rollout: ["*"], expiresDays: 60, announceSource: false });
  assert.deepEqual(Object.keys(JSON.parse(raw.toString()).files).sort(), ["darwin/arm64", "win32/arm64", "win32/x64"]);
  const manifestFile = path.join(dir, "manifest-win.json");
  writeFileSync(manifestFile, raw);
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", key, "-n", "heyclaude-release", manifestFile], { env, stdio: "pipe" });
  const out = verifyRelease(makeEnvelope(raw, readFileSync(`${manifestFile}.sig`, "ascii")), pubLine, files);
  assert.equal(out.filter((l) => l.endsWith("(checked)")).length, 3, "every platform's zip is checked");
  assert.throws(() => parseBuildTxt(text.replace(/^file darwin\/arm64 .*$/m, "")), /darwin\/arm64/);
  assert.throws(() => parseBuildTxt(text + line("win32/x64", x64) + "\n"), /repeated/);
});

test("same-code: the app code in two packages must match file by file; other files do not count", async () => {
  const pack = async (name: string, files: Record<string, string>) => {
    const src = path.join(dir, `asar-${name}`);
    for (const [f, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(src, f)), { recursive: true }); writeFileSync(path.join(src, f), text); }
    const out = path.join(dir, `${name}.asar`);
    await createPackage(src, out);
    return out;
  };
  const mac = await pack("mac", { "out/main/index.js": "main", "out/server/server.mjs": "server", "node_modules/x/native.node": "darwin" });
  const win = await pack("win", { "out/main/index.js": "main", "out/server/server.mjs": "server", "node_modules/x/native.node": "win32" });
  assert.deepEqual(compareAppCode(mac, win), { files: 2, differences: [] }, "platform-specific dependencies are not app code");
  const changed = await pack("changed", { "out/main/index.js": "other main", "out/server/server.mjs": "server" });
  assert.deepEqual(compareAppCode(mac, changed).differences, ["out/main/index.js: content differs"]);
  const missing = await pack("missing", { "out/main/index.js": "main" });
  assert.deepEqual(compareAppCode(mac, missing).differences, ["out/server/server.mjs: only in the first"]);
});

test("compare: identical builds pass, any other difference fails", () => {
  const a = fakeApp(path.join(dir, "b1/heyClaude.app"), { release: 1, version: "x" });
  const b = fakeApp(path.join(dir, "b2/heyClaude.app"), { release: 1, version: "x" });
  assert.deepEqual(compareBuilds(a, b).differences, []);
  writeFileSync(path.join(b, "Contents/marker"), "other");
  assert.deepEqual(compareBuilds(a, b).differences, ["Contents/marker: content differs"]);
});

test("release-app.sh: sign refuses a TEST ONLY build before asking for a passphrase; build checks its arguments", () => {
  const script = path.join(desktop, "scripts/release-app.sh");
  const out = path.join(dir, "test-only");
  mkdirSync(out);
  writeFileSync(path.join(out, "BUILD.txt"), buildTxt(Buffer.from("z"), "commit (tree /x: TEST ONLY, NOT A RELEASE)"));
  const sign = spawnSync("bash", [script, "sign", "--dir", out, "--rollout", "*", "--key", key], { env, encoding: "utf8" });
  assert.equal(sign.status, 1);
  assert.match(sign.stderr, /sign only signs --commit builds/);
  // A commit build whose update source is not recorded is not signed either: every manifest announces it (2026-11-27).
  const unknown = path.join(dir, "no-selfcheck");
  mkdirSync(unknown);
  writeFileSync(path.join(unknown, "BUILD.txt"), buildTxt(Buffer.from("z")).split("\n").filter(line => !line.startsWith("selfcheck ")).join("\n"));
  const noSource = spawnSync("bash", [script, "sign", "--dir", unknown, "--rollout", "*", "--key", key],
    { env: { ...env, PATH: path.dirname(process.execPath) + ":" + env.PATH }, encoding: "utf8" });
  assert.equal(noSource.status, 1);
  assert.match(noSource.stderr, /the build's update source is unknown/);
  const http = spawnSync("bash", [script, "build", "--src", desktop, "--release", "2026111701", "--version", "x", "--url", "http://x/hc/", "--key", `${key}.pub`, "--out", path.join(dir, "o")], { env, encoding: "utf8" });
  assert.equal(http.status, 2);
  assert.match(http.stderr, /--url must be https/);
  const build = (source: string) => spawnSync("bash", [script, "build", "--commit", "HEAD", "--release", "42", "--version", "v1",
    "--update", source, "--key", `${key}.pub`, "--out", out], {
    env: { ...env, PATH: path.dirname(process.execPath) + ":" + env.PATH }, encoding: "utf8",
  });
  assert.match(build("github:Team/Updates").stderr, /already exists/);
  assert.match(build("github:Team/Updates?bad").stderr, /invalid --update source/);
  assert.equal(spawnSync("bash", [script, "nonsense"], { env }).status, 2);
});

test("publish verifies local assets, creates a draft, uploads each asset with retries, publishes it, then verifies the matching public release anonymously", async () => {
  const root = mkdtempSync(path.join(dir, "publish-test-"));
  const files = path.join(root, "files"), remote = path.join(root, "remote");
  for (const folder of [files, remote, path.join(root, "src1")]) mkdirSync(folder);
  symlinkSync(desktop, path.join(root, "src1/desktop"));
  const name = "heyClaude-42.zip";
  const bytes = Buffer.from("package bytes");
  writeFileSync(path.join(files, name), bytes);
  const hash = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(path.join(root, "BUILD.txt"), [
    `commit ${"a".repeat(40)}`, "release 42", "version v1",
    `selfcheck release=42 version=v1 source=yes url=github:CosmoFrontProject/heyclaude-releases keys=${fp}`,
    `file darwin/arm64 ${name} ${bytes.length} ${hash}`, "",
  ].join("\n"));
  const script = path.join(desktop, "scripts/release-app.sh");
  execFileSync("bash", [script, "sign", "--dir", root, "--rollout", "*", "--key", key], {
    env: { ...env, PATH: path.dirname(process.execPath) + ":" + env.PATH }, stdio: "pipe",
  });
  const signed = path.join(root, readdirSync(root).find(n => n.startsWith("publish-"))!);
  const { manifest: m } = openEnvelope(readFileSync(path.join(signed, "release.json")), [parsePublicKey(pubLine)]);
  const older = Buffer.from(JSON.stringify({ ...m, release: 41 }));
  const oldSignature = execFileSync("ssh-keygen", ["-Y", "sign", "-f", key, "-n", "heyclaude-release"], {
    input: older, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  });
  const stale = makeEnvelope(older, oldSignature);
  const log = path.join(root, "gh-args");
  // One line per gh call, arguments separated by \x1f. GH_FLAKY names an asset whose first upload fails (an HTTP 408).
  writeFileSync(path.join(root, "gh"), `#!/bin/bash
set -eu
{ printf '%s\\x1f' "$@"; echo; } >>"$GH_ARGS"
[ "$GH_FAIL" != yes ] || exit 1
case "$2" in
  create) while [ "$1" != --notes-file ]; do shift; done; [ -s "$2" ]; cp "$2" "$GH_REMOTE/notes.md" ;;
  upload) f="\${@: -1}"
    if [ -n "\${GH_FLAKY:-}" ] && [ "$(basename "$f")" = "$GH_FLAKY" ] && [ ! -e "$GH_REMOTE/.flaked" ]; then touch "$GH_REMOTE/.flaked"; exit 1; fi
    cp "$f" "$GH_REMOTE/" ;;
  edit) touch "$GH_REMOTE/.published" ;;
esac
`, { mode: 0o700 });

  let repo = "CosmoFrontProject/heyclaude-releases", bad = "";
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === `/${repo}/releases/latest/download/release.json`) {
      res.writeHead(302, { location: "https://release-assets.githubusercontent.com/manifest" }); res.end();
    } else if (req.url === "/manifest") {
      res.end(bad === "signature" ? envelope(m, makeKey().privateKey)
        : bad === "latest" ? stale : readFileSync(path.join(remote, "release.json")));
    } else if (req.url === `/${repo}/releases/download/r42/${name}`) {
      res.end(bad === "hash" ? Buffer.alloc(bytes.length) : readFileSync(path.join(remote, name)));
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const notes = path.join(root, "notes.md");
    writeFileSync(notes, "- 修复：抓网页时代理的 fake-ip 地址不再被当成内网\n");
    let flaky = "";
    const run = (args: string[], fail = false, withNotes = true) => promisify(execFile)("bash", [path.join(desktop, "scripts/release-app.sh"), "publish", ...(withNotes ? ["--notes", notes] : []), ...args, signed], {
      env: { HOME: root, PATH: [root, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
        NODE_OPTIONS: `--require="${path.join(desktop, "test/fixtures/github-release-loopback.cjs")}"`, HC_FIXTURE_PORT: String(port),
        GH_ARGS: log, GH_REMOTE: remote, GH_FAIL: fail ? "yes" : "", GH_FLAKY: flaky, HEYCLAUDE_RELEASE_RETRY_SECONDS: "0" }, encoding: "utf8",
    });
    // A draft with the notes, each asset uploaded on its own, then the draft published as the latest release.
    const checkArgs = (uploads = 2) => {
      const calls = readFileSync(log, "utf8").trimEnd().split("\n").map((line) => line.split("\x1f").slice(0, -1));
      rmSync(log);
      assert.deepEqual(calls[0].slice(0, 7), ["release", "create", "r42", "--repo", repo, "--title", "v1 (r42)"]);
      assert.deepEqual(calls[0].slice(7, 8).concat(calls[0].slice(9)), ["--notes-file", "--draft"]);
      const uploaded = calls.slice(1, -1);
      assert.equal(uploaded.length, uploads);
      for (const call of uploaded) assert.deepEqual(call.slice(0, 6), ["release", "upload", "r42", "--repo", repo, "--clobber"]);
      assert.deepEqual([...new Set(uploaded.map((call) => call[6]))], [path.join(signed, "release.json"), signed + "/../files/" + name]);
      assert.deepEqual(calls.at(-1), ["release", "edit", "r42", "--repo", repo, "--draft=false", "--latest"]);
    };
    // Owner's decision 2026-11-25: no notes, no release (refused before gh runs); notes with a key are refused too.
    await assert.rejects(run([], false, false), (e: Error & { code?: number; stderr?: string }) => e.code === 2 && /--notes/.test(e.stderr ?? ""));
    assert.ok(!existsSync(log), "gh was not called without notes");
    const leaky = path.join(root, "leaky.md");
    writeFileSync(leaky, "token sk-ant-oat01-" + "x".repeat(30) + "\n");
    await assert.rejects(promisify(execFile)("bash", [path.join(desktop, "scripts/release-app.sh"), "publish", "--notes", leaky, signed], { env: { HOME: root, PATH: [root, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":") }, encoding: "utf8" }),
      (e: Error & { stderr?: string }) => /key 或私钥/.test(e.stderr ?? ""));
    assert.ok(!existsSync(log), "gh was not called with a leaky notes file");
    assert.match((await run([])).stdout, /已发布并验证/);
    checkArgs();
    const page = readFileSync(path.join(remote, "notes.md"), "utf8");
    assert.match(page, /^heyClaude v1（发布 42）。/);
    assert.match(page, /## 更新内容\n\n- 修复：抓网页时代理的 fake-ip 地址不再被当成内网\n$/);
    repo = "Example-Team/Test.Release";
    const flags = ["--repo", repo];
    requests.length = 0;
    await run(flags);
    checkArgs();
    assert.deepEqual(requests, [`/${repo}/releases/latest/download/release.json`, "/manifest", `/${repo}/releases/download/r42/${name}`]);
    for (bad of ["signature", "latest", "hash"]) {
      await assert.rejects(run(flags), (e: Error & { stdout?: string; stderr?: string }) =>
        /公开下载核对失败/.test(e.stderr ?? "") && !e.stdout?.includes("已发布并验证"));
    }
    // An upload that stalls once is retried; the release is published after it.
    bad = "";
    if (existsSync(log)) rmSync(log);
    flaky = name;
    await run(flags);
    checkArgs(3);
    flaky = "";
    requests.length = 0;
    await assert.rejects(run(flags, true), /创建或上传失败/);
    assert.equal(requests.length, 0);
    rmSync(log);
    writeFileSync(path.join(files, name), Buffer.from("bad"));
    await assert.rejects(run(flags), /本地产物核对失败/);
    await assert.rejects(run(["--repo", "owner/repo?"]), /本地产物核对失败/);
    assert.equal(existsSync(log), false);
    assert.equal(requests.length, 0);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("issue #71: republish re-signs the release latest serves (withdraw) and replaces only its release.json", async () => {
  const root = mkdtempSync(path.join(dir, "republish-test-"));
  const files = path.join(root, "files"), remote = path.join(root, "remote");
  for (const folder of [files, remote, path.join(root, "src1")]) mkdirSync(folder);
  symlinkSync(desktop, path.join(root, "src1/desktop"));
  const name = "heyClaude-42.zip", bytes = Buffer.from("package bytes");
  writeFileSync(path.join(files, name), bytes);
  const source = "github:CosmoFrontProject/heyclaude-releases";
  writeFileSync(path.join(root, "BUILD.txt"), [`commit ${"a".repeat(40)}`, "release 42", "version v1",
    `selfcheck release=42 version=v1 source=yes url=${source} keys=${fp}`,
    `file darwin/arm64 ${name} ${bytes.length} ${createHash("sha256").update(bytes).digest("hex")}`, ""].join("\n"));
  const script = path.join(desktop, "scripts/release-app.sh");
  const toolEnv = { ...env, PATH: path.dirname(process.execPath) + ":" + env.PATH };
  const sign = (args: string[]) => spawnSync("bash", [script, "sign", "--dir", root, "--key", key, ...args], { env: toolEnv, encoding: "utf8" });
  const signed = () => path.join(root, readdirSync(root).find(n => n.startsWith("publish-"))!);
  const keys = [parsePublicKey(pubLine)];
  // 2026-11-27: a package whose update source is not the expected one is refused before anything is signed (a wrong
  // --update at build time would otherwise move every client there); --source-changed is the deliberate move.
  const elsewhere = sign(["--rollout", "*", "--source", "github:Other/Updates"]);
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /预期是 url=github:Other\/Updates/);
  assert.equal(readdirSync(root).some(n => n.startsWith("publish-")), false, "nothing was signed");
  assert.equal(sign(["--rollout", "*", "--source", "github:Other/Updates", "--source-changed"]).status, 0);
  assert.deepEqual(openEnvelope(readFileSync(path.join(signed(), "release.json")), keys).manifest.source, { url: source, keys: [fp] });
  rmSync(signed(), { recursive: true });
  // r42 as published for everyone: what latest serves now. No flag is needed for the manifest to name the source.
  assert.equal(sign(["--rollout", "*"]).status, 0);
  const first = path.join(root, "first");
  renameSync(signed(), first);
  copyFileSync(path.join(first, "release.json"), path.join(remote, "release.json"));
  copyFileSync(path.join(files, name), path.join(remote, name));
  // The withdrawal: the same build signed again, for nobody.
  assert.equal(sign(["--withdraw", "--rollout", "*"]).status, 2, "--withdraw and --rollout exclude each other");
  assert.equal(sign(["--withdraw"]).status, 0);
  const withdrawn = signed();
  const w = openEnvelope(readFileSync(path.join(withdrawn, "release.json")), keys).manifest;
  const published = openEnvelope(readFileSync(path.join(first, "release.json")), keys).manifest;
  assert.equal(w.release, 42);
  assert.deepEqual(w.rollout, [WITHDRAWN]);
  assert.deepEqual(w.files, published.files);
  assert.deepEqual(published.source, { url: source, keys: [fp] }, "every signed manifest announces the build's update source");
  assert.deepEqual(w.source, published.source);
  assert.equal(offered(w, "hc-0123456789"), false, "no client is offered a withdrawn release");

  const log = path.join(root, "gh-args");
  writeFileSync(path.join(root, "gh"), `#!/bin/bash
set -eu
printf '%s\\n' "$@" >"$GH_ARGS"
[ "$1 $2" = "release upload" ] || exit 9
for a in "$@"; do case $a in *.json) cp "$a" "$GH_REMOTE/release.json" ;; esac; done
`, { mode: 0o700 });
  const repo = "CosmoFrontProject/heyclaude-releases";
  const requests: string[] = [];
  // The download URL serves the replaced file a little longer: the first read after the upload still gets the old one.
  let manifestReads = 0;
  const server = http.createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === `/${repo}/releases/latest/download/release.json`) {
      res.writeHead(302, { location: "https://release-assets.githubusercontent.com/manifest" }); res.end();
    } else if (req.url === "/manifest") res.end(readFileSync(++manifestReads === 2 ? path.join(first, "release.json") : path.join(remote, "release.json")));
    else if (req.url === `/${repo}/releases/download/r42/${name}`) res.end(readFileSync(path.join(remote, name)));
    else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const run = (target: string) => promisify(execFile)("bash", [script, "republish", target], {
      env: { HOME: root, PATH: [root, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
        NODE_OPTIONS: `--require="${path.join(desktop, "test/fixtures/github-release-loopback.cjs")}"`, HC_FIXTURE_PORT: String(port),
        GH_ARGS: log, GH_REMOTE: remote, HEYCLAUDE_RELEASE_VERIFY_SECONDS: "0" }, encoding: "utf8",
    });
    const replaced = await run(withdrawn);
    assert.match(replaced.stdout, /公开地址还没有换成新清单.*第 1\/10 次/, "a stale read right after the upload is checked again, not reported as a failure");
    assert.match(replaced.stdout, /已替换并验证/);
    assert.deepEqual(readFileSync(log, "utf8").trimEnd().split("\n"),
      ["release", "upload", "r42", "--repo", repo, "--clobber", path.join(withdrawn, "release.json")], "only release.json is uploaded, over the old one");
    assert.ok(readFileSync(path.join(remote, "release.json")).equals(readFileSync(path.join(withdrawn, "release.json"))));
    // Latest already serves it: nothing to upload.
    rmSync(log);
    await assert.rejects(run(withdrawn), /核对失败，没有上传/);
    assert.equal(existsSync(log), false);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("issue #71: republish refuses another release, the same bytes, or different files", () => {
  const f = { "darwin/arm64": { name: "a.zip", size: 1, sha256: "0".repeat(64) } };
  const m = { release: 42, version: "v1", published: "2026-11-17T03:00:00Z", expires: "2027-01-16T03:00:00Z", rollout: ["*"], files: f };
  const raw = (x: object) => Buffer.from(JSON.stringify(x));
  const w = { ...m, rollout: [WITHDRAWN] };
  assert.doesNotThrow(() => republishProblem(m, raw(m), w, raw(w)));
  assert.throws(() => republishProblem({ ...m, release: 43 }, raw({ ...m, release: 43 }), w, raw(w)), /latest serves r43, not r42/);
  assert.throws(() => republishProblem(m, raw(m), m, raw(m)), /already serves/);
  const other = { ...w, files: { "darwin/arm64": { ...f["darwin/arm64"], sha256: "1".repeat(64) } } };
  assert.throws(() => republishProblem(m, raw(m), other, raw(other)), /files differ/);
});
