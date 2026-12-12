import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Socket } from "./session-socket";
import { LiveSession, type SessionConfig, type SessionSocket } from "../src/main/session";
import { judgeBash, judgeFilePath } from "../src/main/policy";
import { HOME_CREDENTIAL_PATHS, PRIVATE_KEY_NAMES, WINDOWS_CREDENTIAL_PATHS } from "../../src/client/credential-paths";
import type { ToolItem } from "../src/shared/types";

async function settle(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(predicate(), "session did not settle");
}

async function fixture(mode: SessionConfig["mode"], config: Partial<SessionConfig> | ((root: string) => Partial<SessionConfig>) = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-file-policy-"));
  const socket = new Socket();
  const attention: boolean[] = [];
  const session = new LiveSession({
    serverUrl: "ws://unused.invalid", token: "test-placeholder", apiKey: "test-placeholder",
    model: "test", mode, ...(typeof config === "function" ? config(root) : config),
  }, root, { item() {}, status() {}, saved() {}, attention: (value) => attention.push(value) },
  () => socket as unknown as SessionSocket);
  socket.receive({ type: "ready", sessionId: "test-session", model: "test", nativeAuto: false, secret: "test-secret", resumed: false });
  session.sendUser("检查项目");
  const state = session as any;
  let executed = 0, previews = 0, snapshots = 0;
  const run = state.workspace.run.bind(state.workspace);
  state.workspace.run = (...args: any[]) => { executed++; return run(...args); };
  const preview = state.previewDiff.bind(session), snapshot = state.snapshot.bind(session);
  state.previewDiff = (...args: any[]) => { previews++; return preview(...args); };
  state.snapshot = (...args: any[]) => { snapshots++; return snapshot(...args); };
  return { root, socket, session, attention,
    counts: () => ({ executed, previews, snapshots }),
    item: (id: string) => session.items.find((item): item is ToolItem => item.kind === "tool" && item.id === id),
    async cleanup() { await session.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); },
  };
}

for (const mode of ["acceptEdits", "auto"] as const) {
  test(`${mode}: Git edits are denied before preview, snapshot, approval or execution`, async () => {
    const f = await fixture(mode);
    try {
      await mkdir(path.join(f.root, ".git"));
      await writeFile(path.join(f.root, ".git/config"), "[core]\n");
      for (const viaPermission of [true, false]) {
        for (const name of ["write_file", "edit_file", "notebook_edit"] as const) {
          const id = `${name}-${viaPermission}`;
          const call = { type: "tool_call" as const, id, name, input: { path: ".git/config", old_string: "[core]", new_string: "changed", content: "changed" } };
          if (viaPermission) f.socket.request(call);
          else f.socket.receive(call);
          await settle(() => !!f.socket.result(id));
          assert.equal(f.socket.result(id)?.isError, true);
          assert.match(f.socket.result(id)?.text ?? "", /[Gg]it|\.git/);
          assert.match(f.socket.result(id)?.text ?? "", /bash/);
          assert.equal(f.item(id)?.status, "denied");
          assert.equal(f.item(id)?.diff, undefined);
        }
      }
      assert.deepEqual(f.counts(), { executed: 0, previews: 0, snapshots: 0 });
      assert.equal(f.attention.includes(true), false);
      assert.equal(f.session.listChanges().length, 0);
      assert.equal(await readFile(path.join(f.root, ".git/config"), "utf8"), "[core]\n");
    } finally { await f.cleanup(); }
  });
}

for (const mode of ["ask", "auto"] as const) {
  test(`${mode}: .env reads always need one-off confirmation; examples and glob names do not`, async () => {
    const f = await fixture(mode);
    try {
      await writeFile(path.join(f.root, ".env"), "TEST_FIXTURE=synthetic\n");
      await writeFile(path.join(f.root, ".env.example"), "TEST_FIXTURE=example\n");
      for (const decision of ["always", "allow", "deny"] as const) {
        const id = `read-${decision}`;
        f.socket.request({ type: "tool_call", id, name: "read_file", input: { path: ".env" } });
        await settle(() => f.session.needsInput);
        assert.equal(f.item(id)?.hardAsk, true);
        assert.equal(f.socket.result(id), undefined);
        f.session.decide(id, decision);
        await settle(() => !!f.socket.result(id));
        assert.equal(!!f.socket.result(id)?.isError, decision !== "allow");
      }
      f.socket.request({ type: "tool_call", id: "example", name: "read_file", input: { path: ".env.example" } });
      await settle(() => !!f.socket.result("example"));
      assert.equal(f.socket.result("example")?.isError, undefined);
      f.socket.request({ type: "tool_call", id: "names", name: "glob", input: { pattern: ".env*" } });
      await settle(() => !!f.socket.result("names"));
      assert.match(f.socket.result("names")?.text ?? "", /\.env/);
      assert.equal(f.session.needsInput, false);
      assert.equal(f.counts().executed, 3);
    } finally { await f.cleanup(); }
  });
}

test("explicit grep targets and both spellings of a credential symlink require confirmation", async () => {
  const f = await fixture("auto");
  try {
    await writeFile(path.join(f.root, ".env"), "TEST_FIXTURE=synthetic\n");
    await symlink(".env", path.join(f.root, "plain.txt"));
    await writeFile(path.join(f.root, "ordinary.txt"), "ordinary\n");
    await symlink("ordinary.txt", path.join(f.root, ".env.local"));
    for (const [name, target] of [["read_file", "plain.txt"], ["read_file", ".env.local"], ["grep", ".env"], ["grep", "plain.txt"]] as const) {
      const id = `${name}-${target}`;
      f.socket.request({ type: "tool_call", id, name, input: { path: target, pattern: "TEST_FIXTURE" } });
      await settle(() => f.session.needsInput);
      assert.equal(f.item(id)?.hardAsk, true);
      f.session.decide(id, "deny");
      await settle(() => !!f.socket.result(id));
      assert.equal(f.socket.result(id)?.isError, true);
    }
    assert.equal(f.counts().executed, 0);
  } finally { await f.cleanup(); }
});

test("upstream read permission is not a session-wide credential grant, and a changed target invalidates approval", async () => {
  const f = await fixture("auto");
  try {
    await writeFile(path.join(f.root, ".env"), "TEST_FIXTURE=synthetic\n");
    await writeFile(path.join(f.root, "ordinary.txt"), "ordinary\n");
    await symlink("ordinary.txt", path.join(f.root, "alias.txt"));
    for (const [id, target, decision] of [["credential-always", ".env", "always"], ["credential-once", ".env", "allow"], ["changed", "alias.txt", "allow"]] as const) {
      const input = { path: target };
      f.socket.receive({ type: "permission_request", id: `p-${id}`, toolUseId: id, tool: "mcp__local__read_file", input,
        suggestions: [{ type: "addRules", rules: [{ toolName: "mcp__local__read_file" }], behavior: "allow", destination: "session" }] });
      await settle(() => f.session.needsInput || !!f.socket.permission(`p-${id}`));
      if (f.session.needsInput) f.session.decide(id, decision);
      await settle(() => !!f.socket.permission(`p-${id}`));
      if (id === "credential-always") {
        assert.equal(f.socket.permission(`p-${id}`)?.decision, "deny");
        continue;
      }
      if (id === "changed") {
        await unlink(path.join(f.root, "alias.txt"));
        await symlink(".env", path.join(f.root, "alias.txt"));
      }
      f.socket.receive({ type: "tool_call", id, name: "read_file", input });
      await settle(() => !!f.socket.result(id));
      assert.equal(!!f.socket.result(id)?.isError, id === "changed");
      assert.equal(f.session.needsInput, false);
    }
    assert.equal(f.counts().executed, 1);
  } finally { await f.cleanup(); }
});

test("file approval and bash share the credential inventory and example exceptions", () => {
  const home = "/Users/test-fixture", root = path.join(home, "project");
  for (const entry of [...HOME_CREDENTIAL_PATHS, ...WINDOWS_CREDENTIAL_PATHS]) {
    const file = path.join(home, entry, "fixture");
    assert.equal(judgeFilePath(file, root, home).verdict, "ask", entry);
    assert.equal(judgeBash(`cat ${file}`, root, home).verdict, "ask", entry);
  }
  // An entry that is a file is asked about as itself, also with the home folder as the workspace (2026-11-27:
  // Claude Code's own login, next to the local skills folder, which stays readable).
  for (const base of [root, home]) {
    assert.equal(judgeFilePath(path.join(home, ".claude/.credentials.json"), base, home).verdict, "ask");
    assert.equal(judgeBash("cat ~/.claude/.credentials.json", base, home).verdict, "ask");
    assert.equal(judgeFilePath(path.join(home, ".claude/skills/x/SKILL.md"), base, home).verdict, "allow");
  }
  for (const file of [...PRIVATE_KEY_NAMES, ".env", ".env.local", ".env.production.local", ".ENV"]) {
    assert.equal(judgeFilePath(file, root, home).verdict, "ask", file);
    assert.equal(judgeBash(`cat ${file}`, root, home).verdict, "ask", file);
  }
  for (const file of [".env.example", ".env.sample", ".env.template", "src/process.env.ts", "ordinary.txt"]) {
    assert.equal(judgeFilePath(file, root, home).verdict, "allow", file);
    assert.equal(judgeBash(`cat ${file}`, root, home).verdict, "allow", file);
  }
});

test("the configured desktop data folder is refused before preview or credential approval", async () => {
  const f = await fixture("auto", (root) => ({ userData: path.join(root, "app-data") }));
  try {
    await mkdir(path.join(f.root, "app-data"));
    await writeFile(path.join(f.root, "app-data/settings.json"), "{}\n");
    for (const name of ["read_file", "grep", "glob", "edit_file"] as const) {
      const id = `protected-${name}`;
      f.socket.request({ type: "tool_call", id, name, input: { path: "app-data/settings.json", old_string: "{}", new_string: "[]", pattern: ".*" } });
      await settle(() => !!f.socket.result(id));
      assert.equal(f.socket.result(id)?.isError, true);
      assert.match(f.socket.result(id)?.text ?? "", /应用数据|配置目录/);
      assert.equal(f.item(id)?.status, "denied");
    }
    assert.deepEqual(f.counts(), { executed: 0, previews: 0, snapshots: 0 });
    assert.equal(f.attention.includes(true), false);
    assert.equal(await readFile(path.join(f.root, "app-data/settings.json"), "utf8"), "{}\n");
  } finally { await f.cleanup(); }
});
