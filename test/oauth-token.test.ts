import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeOAuthToken } from "../src/server/oauth-token.js";
import { sessionEnvironment } from "../src/server/managed.js";

test("each CLI launch reads only a private regular token file, and atomic renewal preserves open readers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-token-"));
  const file = path.join(dir, "heyclaude-oauth-token");
  const token = () => "sk-ant-oat01-" + randomBytes(40).toString("hex");
  const first = token(), next = token();
  const env = (mode = "claude-login") => sessionEnvironment({
    HEYCLAUDE_AUTH_MODE: mode, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: "inherited",
  }, "/fixture-session", "fixture-key", undefined).CLAUDE_CODE_OAUTH_TOKEN;
  try {
    fs.chmodSync(dir, 0o750);
    assert.ok(env() === undefined);
    writeOAuthToken(fs, dir, first, randomUUID());
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(env() === first && env("api-key") === undefined);
    const fd = fs.openSync(file, "r");
    try {
      writeOAuthToken(fs, dir, next, randomUUID());
      assert.ok(fs.readFileSync(fd, "utf8") === first + "\n");
      assert.ok(env() === next);
    } finally { fs.closeSync(fd); }
    fs.chmodSync(file, 0o640);
    assert.ok(env() === undefined);
    fs.renameSync(file, file + ".old");
    fs.symlinkSync(file + ".old", file);
    assert.ok(env() === undefined);
    assert.throws(() => writeOAuthToken(fs, dir, next, randomUUID()), /unsafe_path/);
    assert.ok(fs.readFileSync(file + ".old", "utf8") === next + "\n");
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    assert.ok(env() === undefined);
    fs.rmdirSync(file);
    fs.writeFileSync(file, next + "\ninvalid", {mode:0o600});
    assert.ok(env() === undefined);
    fs.unlinkSync(file);
    assert.ok(env() === undefined);
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});
