import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertAllowedPath, assertWorkspaceAllowed, canonicalPath, isPathWithin, workspaceProblems } from "../src/client/workspace-safety.js";

function fixture(t: any) {
  const base = mkdtempSync(path.join(os.tmpdir(), "hc-boundary-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = path.join(base, "users", "owner"), userData = path.join(base, "app-data");
  mkdirSync(path.join(home, "project"), { recursive: true });
  mkdirSync(userData);
  return { base, home, userData };
}

test("workspace boundary rejects /, home and ancestors, including protected folders not created yet", (t) => {
  const options = fixture(t);
  for (const root of ["/", options.home, path.dirname(options.home), path.join(options.home, "project", "..")]) {
    assert.ok(workspaceProblems(root, options).some((p) => p.kind === "broad"), root);
    assert.throws(() => assertWorkspaceAllowed(root, options), /家目录.*配置目录/);
    assert.throws(() => assertWorkspaceAllowed(root, { ...options, allowBroadWorkspace: true }), /也不能开放/);
  }
  assert.doesNotThrow(() => assertWorkspaceAllowed(path.join(options.home, "project"), options));
});

test("application data, containing folders and descendants remain blocked with the override", (t) => {
  const options = fixture(t);
  for (const root of [options.base, options.userData, path.join(options.userData, "sessions")]) {
    for (const allowBroadWorkspace of [false, true]) {
      assert.throws(() => assertWorkspaceAllowed(root, { ...options, allowBroadWorkspace }), /应用数据目录/);
    }
  }
  assert.throws(() => assertAllowedPath(path.join(options.userData, "sessions", "new.json"), options), /拒绝访问应用数据目录/);
  assert.throws(() => assertAllowedPath(path.join(options.home, ".config", "heyclaude", "token"), options), /配置目录/);
  assert.doesNotThrow(() => assertAllowedPath(`${options.userData}-other/file`, options));
});

test("symlinked roots and protected paths compare real ancestors, including new files", (t) => {
  const options = fixture(t);
  const homeAlias = path.join(options.base, "home-alias"), dataAlias = path.join(options.home, "project", "state");
  symlinkSync(options.home, homeAlias);
  symlinkSync(options.userData, dataAlias);
  assert.throws(() => assertWorkspaceAllowed(homeAlias, options), /家目录/);
  assert.throws(() => assertWorkspaceAllowed(dataAlias, options), /应用数据目录/);
  assert.throws(() => assertAllowedPath(path.join(dataAlias, "missing", "secret"), options), /应用数据目录/);
  assert.equal(canonicalPath(path.join(dataAlias, "new")), path.join(canonicalPath(options.userData), "new"));
});

test("broad override only applies when the protected directories are genuinely outside", (t) => {
  const options = fixture(t);
  // Move the test configuration by symlink; no real user configuration is touched.
  const relocated = path.join(options.base, "relocated-config");
  mkdirSync(relocated);
  mkdirSync(path.join(options.home, ".config"));
  symlinkSync(relocated, path.join(options.home, ".config", "heyclaude"));
  assert.throws(() => assertWorkspaceAllowed(options.home, options), /allow-broad-workspace/);
  assert.doesNotThrow(() => assertWorkspaceAllowed(options.home, { ...options, allowBroadWorkspace: true }));
  assert.throws(() => assertAllowedPath(path.join(options.home, ".config", "heyclaude", "apikey"), options), /配置目录/);
});

test("dangling configuration symlinks protect their future target before it can be created", (t) => {
  const options = fixture(t);
  const target = path.join(options.home, "project", "future-state");
  mkdirSync(path.join(options.home, ".config"));
  symlinkSync(target, path.join(options.home, ".config", "heyclaude"));
  assert.equal(canonicalPath(path.join(options.home, ".config", "heyclaude", "apikey")), path.join(canonicalPath(options.home), "project", "future-state", "apikey"));
  assert.throws(() => assertWorkspaceAllowed(path.dirname(target), options), /配置目录/);
  assert.throws(() => assertAllowedPath(path.join(target, "apikey"), options), /配置目录/);
  assert.throws(() => assertAllowedPath(path.join(options.home, ".config", "heyclaude", "new"), options), /配置目录/);
});

test("macOS data-volume aliases cannot bypass home and configuration restrictions", { skip: process.platform !== "darwin" || !existsSync("/System/Volumes/Data/private") ? "requires macOS APFS data-volume aliases" : false }, (t) => {
  const options = fixture(t);
  const home = canonicalPath(options.home), data = "/System/Volumes/Data";
  const homeAlias = path.join(data, home), stateAlias = path.join(data, canonicalPath(options.userData));
  assert.equal(isPathWithin(homeAlias, home), true);
  assert.equal(isPathWithin(home, homeAlias), true);
  for (const root of [homeAlias, path.dirname(homeAlias), "/System", "/System/Volumes", data]) {
    assert.throws(() => assertWorkspaceAllowed(root, options), /家目录/);
    assert.throws(() => assertWorkspaceAllowed(root, { ...options, allowBroadWorkspace: true }), /配置目录/);
  }
  assert.throws(() => assertAllowedPath(path.join(stateAlias, "sessions", "future.json"), options), /应用数据目录/);
  assert.doesNotThrow(() => assertWorkspaceAllowed(path.join(homeAlias, "project"), options));
  assert.doesNotThrow(() => assertWorkspaceAllowed("/System/Library", options));
});
