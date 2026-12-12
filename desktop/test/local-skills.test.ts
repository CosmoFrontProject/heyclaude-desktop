// Local skills on the desktop: what is listed from ~/.claude/skills (a temporary folder stands in for the home
// folder; the real one is never read), what a session sends, and what its read tools may read there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Socket } from "./session-socket";
import { LiveSession, type SessionConfig, type SessionSocket } from "../src/main/session";
import { discoverLocalSkills, LocalSkillsCatalog, LOCAL_SKILLS_CACHE_MS, MAX_SKILL_FILE_BYTES, parseSkillFrontmatter, readableSkillsRoot } from "../src/main/local-skills";
import { MAX_LOCAL_SKILLS, MAX_LOCAL_SKILLS_BYTES } from "../../src/local-skills";
import { Workspace } from "../../src/client/tools";
import { readStoredSettings } from "../src/main/settings-state";
import type { ClientMsg } from "../../src/protocol";
import type { ToolItem } from "../src/shared/types";

const links = process.platform !== "win32";

/** A fake home with `.claude/skills`; `skill()` writes one SKILL.md. */
async function home() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "hc-skills-")));
  const dir = path.join(base, "home"), skills = path.join(dir, ".claude", "skills");
  await mkdir(skills, { recursive: true });
  const skill = async (folder: string, content: string, at = skills) => {
    await mkdir(path.join(at, folder), { recursive: true });
    await writeFile(path.join(at, folder, "SKILL.md"), content);
  };
  return { base, dir, skills, skill, cleanup: () => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}
const frontmatter = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

test("frontmatter: only name and description, single-line, quoted and folded values, bounded", () => {
  assert.deepEqual(parseSkillFrontmatter("---\nname: pdf\ndescription: Fill in PDF forms # not part of it\nallowed-tools: Bash\n---\nbody\nname: body"),
    { name: "pdf", description: "Fill in PDF forms" });
  assert.deepEqual(parseSkillFrontmatter('﻿---\r\nname: "quoted \\"name\\""\r\ndescription: \'it\'\'s fine: really\'\r\n---\r\n'),
    { name: 'quoted "name"', description: "it's fine: really" });
  assert.deepEqual(parseSkillFrontmatter("---\ndescription: >-\n  Writes the weekly\n  report.\n\n  Use it on Fridays.\nname: weekly\n---\n"),
    { name: "weekly", description: "Writes the weekly report. Use it on Fridays." });
  assert.deepEqual(parseSkillFrontmatter("---\ndescription: |\n  line one\n  line two\nmetadata:\n  name: nested\n  description: nested\n---\n"),
    { description: "line one line two" }, "nested keys are not the skill's");
  assert.deepEqual(parseSkillFrontmatter("---\ndescription: starts here\n  and goes on\nname:\n  late\n---\n"), { description: "starts here and goes on", name: "late" });
  assert.deepEqual(parseSkillFrontmatter("---\nname: first\nname: second\n---\n"), { name: "first" });
  assert.deepEqual(parseSkillFrontmatter("# No frontmatter\nname: x\n"), {});
  assert.deepEqual(parseSkillFrontmatter("---\nname: never closed\n"), {}, "an unclosed block is not frontmatter");
  assert.deepEqual(parseSkillFrontmatter(`---\n${"filler: x\n".repeat(400)}name: far\n---\n`), {}, "nothing is read past the line bound");
  assert.deepEqual(parseSkillFrontmatter(""), {});
});

test("discovery: one level, sanitised, sorted, without oversized files and without links that leave the skills folder", async () => {
  const h = await home();
  try {
    await h.skill("weekly-report", frontmatter("weekly-report", "Write the weekly report"));
    await h.skill("Zeta", frontmatter("zeta", "last"));
    await h.skill("alpha", "---\nname: 中文 名字\ndescription: \"第一行\\n第二行\"\n---\n");
    await h.skill("ctl", `---\nname: ctl\ndescription: a\u0007b‮c d\te   f\n---\n`);
    await h.skill("long", frontmatter("long", "字".repeat(400)));
    await h.skill("plain", "# Just instructions, no frontmatter\n");
    await h.skill("bad folder!", "---\nname: also bad!\n---\n");
    await h.skill("has-dir-name", frontmatter("x".repeat(80), "the name is clipped"));
    await h.skill("huge", frontmatter("huge", "too big") + "x".repeat(MAX_SKILL_FILE_BYTES));
    await h.skill(".hidden", frontmatter("hidden", "dot folders are skipped"));
    await mkdir(path.join(h.skills, "empty"));
    await mkdir(path.join(h.skills, "nested", "deeper"), { recursive: true });
    await h.skill("deeper", frontmatter("deeper", "two levels down: not listed"), path.join(h.skills, "nested"));
    await writeFile(path.join(h.skills, "README.md"), "not a skill");
    // Outside the skills folder: a real skill, and a credential-like file.
    const elsewhere = path.join(h.dir, "elsewhere");
    await h.skill("outside-skill", frontmatter("outside-skill", "must not be listed"), elsewhere);
    await writeFile(path.join(h.dir, ".claude", ".credentials.json"), '{"synthetic":"fixture"}');
    if (links) {
      await symlink(path.join(elsewhere, "outside-skill"), path.join(h.skills, "escape"));
      await symlink(path.join("nested", "deeper"), path.join(h.skills, "inner-link"));
      await mkdir(path.join(h.skills, "linked-file"));
      await symlink(path.join(elsewhere, "outside-skill", "SKILL.md"), path.join(h.skills, "linked-file", "SKILL.md"));
      await symlink(path.join(h.dir, ".claude"), path.join(h.skills, "up"));
    }
    const found = discoverLocalSkills(h.dir);
    const names = found.map((s) => s.name);
    assert.deepEqual(names, ["alpha", "ctl", ...(links ? ["deeper"] : []), "long", "plain", "weekly-report", "x".repeat(64), "zeta"].sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1));
    const by = (name: string) => found.find((s) => s.name === name)!;
    assert.deepEqual(by("weekly-report"), { name: "weekly-report", description: "Write the weekly report", path: path.join(h.skills, "weekly-report") });
    assert.equal(by("alpha").description, "第一行 第二行", "an invalid name falls back to the folder's; the description is one line");
    assert.equal(by("ctl").description, "a bc d e f", "control and format characters are removed");
    assert.equal([...by("long").description].length, 300);
    assert.equal(by("plain").description, "");
    assert.equal(by("zeta").path, path.join(h.skills, "Zeta"));
    if (links) assert.equal(by("deeper").path, path.join(h.skills, "nested", "deeper"), "a link that stays inside is followed to its real path");
    for (const absent of ["huge", "hidden", "outside-skill", "empty", "escape", "linked-file", "up", "nested"]) assert.ok(!names.includes(absent), `${absent} is not listed`);
    assert.ok(!JSON.stringify(found).includes("synthetic"));
  } finally { await h.cleanup(); }
});

test("discovery limits: at most 50 skills and 8 KiB, in name order", async () => {
  const h = await home();
  try {
    for (let i = 0; i < 70; i++) await h.skill(`skill-${String(i).padStart(2, "0")}`, frontmatter(`skill-${String(i).padStart(2, "0")}`, "short"));
    let found = discoverLocalSkills(h.dir);
    assert.equal(found.length, MAX_LOCAL_SKILLS);
    assert.equal(found[0].name, "skill-00");
    assert.equal(found.at(-1)!.name, "skill-49");
    for (let i = 0; i < 70; i++) await h.skill(`skill-${String(i).padStart(2, "0")}`, frontmatter(`skill-${String(i).padStart(2, "0")}`, "长".repeat(300)));
    found = discoverLocalSkills(h.dir);
    const bytes = found.reduce((total, s) => total + Buffer.byteLength(s.name) + Buffer.byteLength(s.description) + Buffer.byteLength(s.path), 0);
    assert.ok(found.length > 0 && found.length < MAX_LOCAL_SKILLS);
    assert.ok(bytes <= MAX_LOCAL_SKILLS_BYTES);
    assert.deepEqual(found.map((s) => s.name), Array.from({ length: found.length }, (_, i) => `skill-${String(i).padStart(2, "0")}`), "cut at the limit, not picked over");
  } finally { await h.cleanup(); }
});

test("the skills folder may be the user's link, but not one that opens the home folder, ~/.claude or a credential folder", { skip: !links }, async () => {
  const h = await home();
  try {
    assert.equal(readableSkillsRoot(h.dir), h.skills);
    await rm(h.skills, { recursive: true });
    assert.equal(readableSkillsRoot(h.dir), undefined, "no folder: nothing to read");
    assert.deepEqual(discoverLocalSkills(h.dir), []);
    const dotfiles = path.join(h.dir, "dotfiles", "skills");
    await h.skill("linked", frontmatter("linked", "from the dotfiles checkout"), dotfiles);
    await symlink(dotfiles, h.skills);
    assert.equal(readableSkillsRoot(h.dir), dotfiles);
    assert.deepEqual(discoverLocalSkills(h.dir), [{ name: "linked", description: "from the dotfiles checkout", path: path.join(dotfiles, "linked") }]);
    await mkdir(path.join(h.dir, ".ssh"));
    for (const target of [h.dir, path.join(h.dir, ".claude"), path.dirname(h.dir), path.parse(h.dir).root, path.join(h.dir, ".ssh")]) {
      await rm(h.skills, { force: true });
      await symlink(target, h.skills);
      assert.equal(readableSkillsRoot(h.dir), undefined, `${target} is too broad or holds credentials`);
      assert.deepEqual(discoverLocalSkills(h.dir), []);
      assert.deepEqual(new LocalSkillsCatalog({ enabled: () => true, home: h.dir }).readRoots(), []);
    }
    await rm(h.skills, { force: true });
    await writeFile(h.skills, "a file, not a folder");
    assert.equal(readableSkillsRoot(h.dir), undefined);
  } finally { await h.cleanup(); }
});

test("the catalogue is cached briefly, read again for a starting session, and empty while the switch is off", async () => {
  const h = await home();
  try {
    let now = 1_000_000, enabled = true;
    const catalog = new LocalSkillsCatalog({ enabled: () => enabled, home: h.dir, now: () => now });
    await h.skill("one", frontmatter("one", "first"));
    assert.deepEqual(catalog.list().map((s) => s.name), ["one"]);
    await h.skill("two", frontmatter("two", "second"));
    now += LOCAL_SKILLS_CACHE_MS - 1;
    assert.deepEqual(catalog.list().map((s) => s.name), ["one"], "within the cache time");
    assert.deepEqual(catalog.list(true).map((s) => s.name), ["one", "two"], "a starting session reads again");
    await h.skill("three", frontmatter("three", "third"));
    now += LOCAL_SKILLS_CACHE_MS;
    assert.deepEqual(catalog.list().map((s) => s.name), ["one", "three", "two"]);
    assert.deepEqual(catalog.readRoots(), [h.skills]);
    enabled = false;
    assert.deepEqual(catalog.list(), []);
    assert.deepEqual(catalog.list(true), []);
    assert.deepEqual(catalog.readRoots(), [], "switch off: nothing outside the workspace is readable");
    enabled = true;
    assert.deepEqual(catalog.list().map((s) => s.name), ["one", "three", "two"]);
  } finally { await h.cleanup(); }
});

test("executor: the skills folder is readable and searchable, never writable; the rest of ~/.claude and links out of it stay refused", async () => {
  const h = await home();
  const root = path.join(h.base, "project");
  await mkdir(root);
  let enabled = true;
  const catalog = new LocalSkillsCatalog({ enabled: () => enabled, home: h.dir });
  const workspace = new Workspace(root, { readOnlyRoots: () => catalog.readRoots() });
  const plain = new Workspace(root);
  try {
    await h.skill("pdf", frontmatter("pdf", "Fill in forms") + "Run scripts/fill.py with the form.\n");
    await mkdir(path.join(h.skills, "pdf", "scripts"));
    await writeFile(path.join(h.skills, "pdf", "scripts", "fill.py"), "print('MARKER_IN_SCRIPT')\n");
    await writeFile(path.join(h.skills, "pdf", ".env"), "SYNTHETIC=fixture\n");
    await writeFile(path.join(h.dir, ".claude", ".credentials.json"), '{"synthetic":"credential fixture"}');
    await writeFile(path.join(h.dir, ".claude", "settings.json"), '{"synthetic":"settings fixture"}');
    await writeFile(path.join(h.dir, "notes.txt"), "outside everything\n");
    const skill = path.join(h.skills, "pdf");

    let out = await workspace.run("read_file", { path: path.join(skill, "SKILL.md") });
    assert.ok(!out.isError, out.text);
    assert.match(out.text, /Run scripts\/fill\.py/);
    out = await workspace.run("read_file", { path: skill });
    assert.match(out.text, /SKILL\.md/);
    assert.match(out.text, /scripts\//);
    out = await workspace.run("read_file", { path: h.skills });
    assert.match(out.text, /pdf\//);
    out = await workspace.run("grep", { pattern: "MARKER_IN_SCRIPT|SYNTHETIC", path: skill });
    assert.ok(!out.isError, out.text);
    assert.match(out.text, /fill\.py:1:/);
    assert.match(out.text, /Skipped credential files/);
    assert.ok(!out.text.includes("SYNTHETIC=fixture"), "credential files are not searched there either");
    out = await workspace.run("glob", { pattern: "**/*.py", path: skill });
    assert.match(out.text, /scripts\/fill\.py/);
    // A relative path that climbs out of the workspace into the skills folder is the same file.
    out = await workspace.run("read_file", { path: path.relative(root, path.join(skill, "SKILL.md")) });
    assert.ok(!out.isError, out.text);

    // Nothing else under ~/.claude, and nothing else outside the workspace.
    for (const file of [path.join(h.dir, ".claude", ".credentials.json"), path.join(h.dir, ".claude", "settings.json"), path.join(h.dir, ".claude"),
      path.join(h.dir, "notes.txt"), path.join(h.skills, "..", ".credentials.json"), path.join(skill, "..", "..", "settings.json")]) {
      out = await workspace.run("read_file", { path: file });
      assert.equal(out.isError, true, file);
      assert.match(out.text, /outside the workspace/);
      assert.ok(!out.text.includes("fixture"));
    }
    for (const tool of ["grep", "glob"] as const) {
      out = await workspace.run(tool, { pattern: tool === "grep" ? "synthetic" : "**/*", path: path.join(h.dir, ".claude") });
      assert.equal(out.isError, true);
      assert.ok(!out.text.includes("credentials"));
    }
    // A search that starts in the workspace does not wander into the skills folder, and the other way round.
    out = await workspace.run("grep", { pattern: "MARKER_IN_SCRIPT" });
    assert.match(out.text, /No matches/);

    // Read-only: every writing tool is refused there, existing file or new.
    for (const [tool, input] of [
      ["write_file", { path: path.join(skill, "new.md"), content: "x" }],
      ["write_file", { path: path.join(skill, "SKILL.md"), content: "x" }],
      ["edit_file", { path: path.join(skill, "SKILL.md"), old_string: "Run", new_string: "Do not run" }],
      ["notebook_edit", { path: path.join(skill, "nb.ipynb"), edit_mode: "insert", new_source: "x" }],
      ["lsp", { operation: "diagnostics", path: path.join(skill, "scripts", "fill.py") }],
    ] as const) {
      out = await workspace.run(tool, input);
      assert.equal(out.isError, true, tool);
      assert.match(out.text, /outside the workspace/, tool);
    }
    assert.throws(() => workspace.resolve(path.join(skill, "SKILL.md")), /outside the workspace/, "resolve() itself is unchanged");
    assert.throws(() => workspace.assertWritablePath(path.join(skill, "SKILL.md")), /outside the workspace/);
    assert.match(await readFile(path.join(skill, "SKILL.md"), "utf8"), /Run scripts/);

    if (links) {
      // Links inside a skill: one that leaves the skills folder is refused, by either spelling.
      await symlink(path.join(h.dir, ".claude", ".credentials.json"), path.join(skill, "creds.json"));
      await symlink(path.join(h.dir, ".claude"), path.join(skill, "up"));
      await symlink(path.join("scripts", "fill.py"), path.join(skill, "same.py"));
      for (const file of [path.join(skill, "creds.json"), path.join(skill, "up", "settings.json"), path.join(skill, "up", ".credentials.json")]) {
        out = await workspace.run("read_file", { path: file });
        assert.equal(out.isError, true, file);
        assert.ok(!out.text.includes("fixture"));
      }
      out = await workspace.run("read_file", { path: path.join(skill, "same.py") });
      assert.match(out.text, /MARKER_IN_SCRIPT/, "a link that stays inside is read");
      out = await workspace.run("grep", { pattern: "synthetic", path: skill });
      assert.ok(!out.text.includes("fixture"), "the search follows no link");
      out = await workspace.run("glob", { pattern: "**/*", path: path.join(skill, "up") });
      assert.equal(out.isError, true);
    }

    // Without the option (the terminal client), and with the switch off, the folder is outside like any other.
    assert.equal((await plain.run("read_file", { path: path.join(skill, "SKILL.md") })).isError, true);
    enabled = false;
    for (const tool of ["read_file", "grep", "glob"] as const) {
      out = await workspace.run(tool, { path: tool === "read_file" ? path.join(skill, "SKILL.md") : skill, pattern: tool === "grep" ? "Run" : "*" });
      assert.equal(out.isError, true, `${tool} with the switch off`);
      assert.match(out.text, /outside the workspace/);
    }
  } finally { await workspace.close(); await plain.close(); await h.cleanup(); }
});

test("the setting is on unless the settings file says false", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hc-skills-setting-"));
  try {
    const file = path.join(dir, "settings.json");
    assert.equal(readStoredSettings(file).localSkills, true, "a new install");
    for (const [stored, expected] of [[{}, true], [{ localSkills: false }, false], [{ localSkills: true }, true], [{ localSkills: "no" }, true], [{ localSkills: 0 }, true]] as const) {
      await writeFile(file, JSON.stringify({ mode: "ask", ...stored }));
      assert.equal(readStoredSettings(file).localSkills, expected, JSON.stringify(stored));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

async function settle(predicate: () => boolean) {
  for (let i = 0; i < 400 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(predicate(), "session did not settle");
}

test("session: hello names the catalogue behind a capability; in 每次询问 reads there run like workspace reads; credential rules and write refusals still win", async () => {
  const h = await home();
  const root = path.join(h.base, "project");
  await mkdir(root);
  await h.skill("pdf", frontmatter("pdf", "Fill in forms"));
  await writeFile(path.join(h.skills, "pdf", ".env"), "SYNTHETIC=fixture\n");
  await writeFile(path.join(h.dir, ".claude", ".credentials.json"), '{"synthetic":"credential fixture"}');
  await writeFile(path.join(h.dir, ".claude", "settings.json"), '{"synthetic":"settings fixture"}');
  let enabled = true;
  const catalog = new LocalSkillsCatalog({ enabled: () => enabled, home: h.dir });
  const sockets: Socket[] = [];
  const auxes: Array<{ localSkills?: unknown }> = [];
  const config: SessionConfig = { serverUrl: "ws://unused.invalid", token: "test-placeholder", apiKey: "test-placeholder", model: "test", mode: "ask", localSkills: catalog };
  const session = new LiveSession(config, root, { item() {}, status() {}, saved() {}, aux: (aux) => auxes.push(aux) },
    () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as SessionSocket; });
  const socket = () => sockets.at(-1)!;
  const hello = (s: Socket) => s.sent.find((m): m is Extract<ClientMsg, { type: "hello" }> => m.type === "hello")!;
  const item = (id: string) => session.items.find((entry): entry is ToolItem => entry.kind === "tool" && entry.id === id);
  const skill = path.join(h.skills, "pdf");
  try {
    socket().emit("open");
    assert.equal(hello(socket()).capabilities?.localSkills, true);
    assert.deepEqual(hello(socket()).localSkills, [{ name: "pdf", description: "Fill in forms", path: skill }]);
    assert.ok(Buffer.byteLength(JSON.stringify(hello(socket()))) < 16 * 1024);
    // A server that does not declare the capability: the / menu lists nothing.
    socket().receive({ type: "ready", sessionId: "test-session", model: "test", nativeAuto: false, secret: "test-secret", resumed: false });
    assert.equal(session.aux().localSkills, undefined);
    session.sendUser("用技能");

    // 每次询问: reading inside the skills folder runs without a card, like a read inside the workspace.
    socket().request({ type: "tool_call", id: "read-skill", name: "read_file", input: { path: path.join(skill, "SKILL.md") } });
    await settle(() => !!socket().result("read-skill"));
    assert.equal(socket().result("read-skill")?.isError, undefined);
    assert.match(socket().result("read-skill")?.text ?? "", /name: pdf/);
    assert.equal(item("read-skill")?.decidedBy, "readonly");
    assert.equal(session.needsInput, false);
    socket().request({ type: "tool_call", id: "grep-skill", name: "grep", input: { pattern: "Fill", path: skill } });
    await settle(() => !!socket().result("grep-skill"));
    assert.match(socket().result("grep-skill")?.text ?? "", /SKILL\.md:3:/);

    // The credential rule still asks, every time, for a credential file inside a skill.
    socket().request({ type: "tool_call", id: "env", name: "read_file", input: { path: path.join(skill, ".env") } });
    await settle(() => session.needsInput);
    assert.equal(item("env")?.hardAsk, true);
    session.decide("env", "deny");
    await settle(() => !!socket().result("env"));
    assert.equal(socket().result("env")?.isError, true);

    // The rest of ~/.claude is refused outright: no card, nothing read.
    for (const [id, file] of [["creds", ".credentials.json"], ["settings", "settings.json"]] as const) {
      socket().request({ type: "tool_call", id, name: "read_file", input: { path: path.join(h.dir, ".claude", file) } });
      await settle(() => !!socket().result(id));
      assert.equal(socket().result(id)?.isError, true);
      assert.match(socket().result(id)?.text ?? "", /outside the workspace/);
      assert.ok(!(socket().result(id)?.text ?? "").includes("fixture"));
      assert.equal(session.needsInput, false);
    }
    // Writing there is refused before any approval card or preview, whatever the user would have answered.
    for (const [id, name] of [["write", "write_file"], ["edit", "edit_file"]] as const) {
      socket().request({ type: "tool_call", id, name, input: { path: path.join(skill, "SKILL.md"), content: "x", old_string: "pdf", new_string: "x" } });
      await settle(() => !!socket().result(id));
      assert.equal(socket().result(id)?.isError, true);
      assert.match(socket().result(id)?.text ?? "", /outside the workspace/);
      assert.equal(item(id)?.diff, undefined);
      assert.equal(session.needsInput, false);
    }
    assert.match(await readFile(path.join(skill, "SKILL.md"), "utf8"), /^---\nname: pdf/);

    // A server that declares it: the menu lists what was sent (names and descriptions only).
    socket().receive({ type: "turn_end", subtype: "success" });
    socket().close(1006);
    await settle(() => sockets.length === 2);
    await h.skill("later", frontmatter("later", "added while connected"));
    socket().emit("open");
    assert.equal(hello(socket()).resume?.sessionId, "test-session");
    assert.equal(hello(socket()).capabilities?.localSkills, true);
    assert.equal(hello(socket()).localSkills, undefined, "a live reattach keeps the run's list: nothing is sent again");
    socket().receive({ type: "ready", sessionId: "test-session", model: "test", nativeAuto: false, secret: "test-secret", resumed: "live", capabilities: { localSkills: true } });
    assert.deepEqual(session.aux().localSkills, [{ name: "pdf", description: "Fill in forms" }]);

    // The server lost the run: the continuation from the transcript reads the folder again and sends the list.
    socket().receive({ type: "resync", sessionId: "test-session", transcriptKept: true, reason: "session_ended" });
    await settle(() => sockets.length === 3);
    socket().emit("open");
    assert.ok(hello(socket()).resumeTranscript);
    assert.deepEqual(hello(socket()).localSkills?.map((s) => s.name), ["later", "pdf"]);
    socket().receive({ type: "ready", sessionId: "test-session", model: "test", nativeAuto: false, secret: "test-secret", resumed: "transcript", capabilities: { localSkills: true } });
    assert.deepEqual(session.aux().localSkills?.map((s) => s.name), ["later", "pdf"]);

    // Switch off: reads there are refused at once, the menu is empty, and the next hello sends neither flag nor list.
    enabled = false;
    session.sendUser("再读一次");
    socket().request({ type: "tool_call", id: "read-off", name: "read_file", input: { path: path.join(skill, "SKILL.md") } });
    await settle(() => !!socket().result("read-off"));
    assert.equal(socket().result("read-off")?.isError, true);
    assert.match(socket().result("read-off")?.text ?? "", /outside the workspace/);
    assert.equal(session.aux().localSkills, undefined);
    socket().receive({ type: "turn_end", subtype: "success" });
    socket().receive({ type: "resync", sessionId: "test-session", transcriptKept: true, reason: "session_ended" });
    await settle(() => sockets.length === 4);
    socket().emit("open");
    assert.equal(hello(socket()).capabilities?.localSkills, undefined);
    assert.equal(hello(socket()).localSkills, undefined);
  } finally { await session.close(); await h.cleanup(); }
});
