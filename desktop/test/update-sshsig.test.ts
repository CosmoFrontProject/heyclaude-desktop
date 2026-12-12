// Issue #15: SSHSIG verification against ssh-keygen itself, with throwaway keys made in a temporary directory (a
// temporary HOME, no ssh-agent: the user's ~/.ssh and agent are never used).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { keyFingerprint, marshalPublicKey, parsePublicKey, signSshSig, verifySshSig } from "../src/main/update/sshsig";
import { NAMESPACE } from "../src/main/update/manifest";
import { makeKey } from "./fixtures/update-fixtures";

const dir = mkdtempSync(path.join(os.tmpdir(), "hc-sshsig-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const env = { PATH: "/usr/bin:/bin", HOME: dir } as NodeJS.ProcessEnv; // no SSH_AUTH_SOCK
const sshKeygen = (args: string[], input?: string) => execFileSync("ssh-keygen", args, { env, cwd: dir, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });

function keygen(name: string) {
  const file = path.join(dir, name);
  sshKeygen(["-q", "-t", "ed25519", "-N", "", "-C", "hc-test", "-f", file]);
  return { file, pubLine: readFileSync(`${file}.pub`, "utf8").trim() };
}

test("ssh-keygen -Y sign signatures verify; key parsing and fingerprints match ssh-keygen", () => {
  const k = keygen("release");
  const pub = parsePublicKey(k.pubLine);
  assert.equal(marshalPublicKey(pub), k.pubLine.split(" ").slice(0, 2).join(" "));
  assert.deepEqual(parsePublicKey(k.pubLine.split(" ")[1]), pub, "the base64 blob alone is accepted");
  assert.equal(keyFingerprint(pub), sshKeygen(["-l", "-E", "sha256", "-f", `${k.file}.pub`]).split(" ")[1]);
  const msg = path.join(dir, "manifest.json");
  writeFileSync(msg, '{"release":1}');
  sshKeygen(["-Y", "sign", "-f", k.file, "-n", NAMESPACE, msg]);
  const sig = readFileSync(`${msg}.sig`, "utf8");
  assert.deepEqual(verifySshSig(sig, readFileSync(msg), NAMESPACE, [pub]), pub);
  assert.throws(() => verifySshSig(sig, Buffer.from('{"release":2}'), NAMESPACE, [pub]), /does not match/);
  assert.throws(() => verifySshSig(sig, readFileSync(msg), "file", [pub]), /namespace/);
  assert.throws(() => verifySshSig(sig, readFileSync(msg), NAMESPACE, [makeKey().pub]), /not trusted/);
  // Another namespace signed by ssh-keygen is refused even with the right key.
  const other = path.join(dir, "other.json");
  writeFileSync(other, '{"release":1}');
  sshKeygen(["-Y", "sign", "-f", k.file, "-n", "git", other]);
  assert.throws(() => verifySshSig(readFileSync(`${other}.sig`, "utf8"), readFileSync(other), NAMESPACE, [pub]), /namespace "git"/);
});

test("our signatures pass ssh-keygen -Y verify (sha512 and sha256)", () => {
  const k = makeKey();
  const allowed = path.join(dir, "allowed_signers");
  writeFileSync(allowed, `release namespaces="${NAMESPACE}" ${marshalPublicKey(k.pub)}\n`);
  for (const alg of ["sha512", "sha256"] as const) {
    const msg = Buffer.from(`manifest ${alg}`);
    const sigFile = path.join(dir, `ours-${alg}.sig`);
    writeFileSync(sigFile, signSshSig(k.privateKey, msg, NAMESPACE, alg));
    const out = sshKeygen(["-Y", "verify", "-f", allowed, "-I", "release", "-n", NAMESPACE, "-s", sigFile], msg.toString());
    assert.match(out, /Good "heyclaude-release" signature for release/);
    assert.deepEqual(verifySshSig(readFileSync(sigFile, "utf8"), msg, NAMESPACE, [k.pub]), k.pub);
  }
});

test("malformed signatures are refused with our own messages", () => {
  const k = makeKey();
  const msg = Buffer.from("m");
  const good = signSshSig(k.privateKey, msg, NAMESPACE);
  const body = good.split("\n").slice(1, -2).join("");
  const blob = Buffer.from(body, "base64");
  const armor = (b: Buffer) => `-----BEGIN SSH SIGNATURE-----\n${b.toString("base64")}\n-----END SSH SIGNATURE-----\n`;
  assert.throws(() => verifySshSig("not armored", msg, NAMESPACE, [k.pub]), /not an armored/);
  assert.throws(() => verifySshSig(armor(Buffer.from("SSHSIX")), msg, NAMESPACE, [k.pub]), /not an SSHSIG blob/);
  assert.throws(() => verifySshSig(armor(blob.subarray(0, blob.length - 3)), msg, NAMESPACE, [k.pub]), /malformed/);
  assert.throws(() => verifySshSig(armor(Buffer.concat([blob, Buffer.from([0])])), msg, NAMESPACE, [k.pub]), /malformed/);
  assert.throws(() => verifySshSig(good.replace("-----END", "x".repeat(9000) + "-----END"), msg, NAMESPACE, [k.pub]), /larger than 8 KiB/);
  // Version 2 and a non-empty reserved field: rebuild the blob by hand.
  const v2 = Buffer.from(blob); v2.writeUInt32BE(2, 6);
  assert.throws(() => verifySshSig(armor(v2), msg, NAMESPACE, [k.pub]), /unsupported SSHSIG version/);
  // Flip one byte of the Ed25519 signature (the last 64 bytes).
  const flipped = Buffer.from(blob); flipped[flipped.length - 1] ^= 1;
  assert.throws(() => verifySshSig(armor(flipped), msg, NAMESPACE, [k.pub]), /does not match/);
  assert.throws(() => parsePublicKey("ssh-rsa AAAAB3NzaC1yc2E"), /not an ssh-ed25519/);
});
