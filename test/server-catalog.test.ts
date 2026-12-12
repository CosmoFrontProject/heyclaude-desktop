import { test } from "node:test";
import assert from "node:assert/strict";
import { serverCatalog } from "../src/server/server-catalog.js";
import { cleanModelChoices, modelChoicesFromSdk } from "../src/protocol.js";

const commands = [{ name: "compact", description: "Clear history but keep a summary" }, { name: "bad name!" }, { name: "review", argumentHint: "<pr>" }];
const models = [{ id: "default", name: "Default", efforts: ["high", "bogus"] }, { id: "claude-opus-5-5", name: "Opus" }, { id: "has space" }];

test("the start page catalog probes once for both lists, cleans them, and shares one probe between concurrent requests", async () => {
  let probes = 0;
  const catalog = serverCatalog(async () => { probes++; await new Promise(r => setTimeout(r, 10)); return { commands, models }; });
  const [a, b] = await Promise.all([catalog.get(), catalog.get()]);
  assert.equal(probes, 1);
  assert.deepEqual(a?.commands.map(c => c.name), ["compact", "review"]);
  assert.deepEqual(a?.models, [{ id: "default", name: "Default", efforts: ["high"] }, { id: "claude-opus-5-5", name: "Opus" }]);
  assert.deepEqual(a, b);
  await catalog.get();
  assert.equal(probes, 1);
});

test("a session's own lists fill the catalog and make a probe unnecessary; empty lists are ignored", async () => {
  let probes = 0;
  const catalog = serverCatalog(async () => { probes++; return { commands, models }; });
  catalog.noteCommands([]);
  catalog.noteCommands("not a list");
  catalog.noteModels([]);
  assert.equal(catalog.commands, undefined);
  assert.equal(catalog.models, undefined);
  catalog.noteCommands([{ name: "init" }]);
  catalog.noteModels([{ id: "claude-sonnet-5-5", name: "Sonnet" }]);
  const found = await catalog.get();
  assert.deepEqual(found?.commands.map(c => c.name), ["init"]);
  assert.deepEqual(found?.models.map(m => m.id), ["claude-sonnet-5-5"]);
  assert.equal(probes, 0);
});

test("with only one list known, a probe fills in the other; a probe with no models still serves the commands", async () => {
  let probes = 0;
  const catalog = serverCatalog(async () => { probes++; return { commands, models: [] }; }, { retryMs: 1000, now: () => 0 });
  catalog.noteCommands([{ name: "init" }]);
  const found = await catalog.get();
  assert.equal(probes, 1);
  assert.deepEqual(found?.commands.map(c => c.name), ["compact", "review"]);
  assert.deepEqual(found?.models, []);
  await catalog.get();
  assert.equal(probes, 1, "models still missing: backing off");
});

test("a failed, empty or slow probe gives no list and backs off before the next CLI is started", async () => {
  let clock = 0, probes = 0;
  const outcomes: Array<() => Promise<{ commands?: unknown; models?: unknown }>> = [
    () => Promise.reject(new Error("cli failed")),
    () => Promise.resolve({ commands: [], models: [] }),
    () => new Promise(() => {}),
    () => Promise.resolve({ commands, models }),
  ];
  const signals: AbortSignal[] = [];
  const catalog = serverCatalog((signal) => { signals.push(signal); return outcomes[probes++](); }, { timeoutMs: 20, retryMs: 1000, now: () => clock });
  assert.equal(await catalog.get(), undefined);
  assert.equal(await catalog.get(), undefined, "backing off: no second probe yet");
  assert.equal(probes, 1);
  clock = 1000; assert.equal(await catalog.get(), undefined); assert.equal(probes, 2);
  clock = 2000; assert.equal(await catalog.get(), undefined, "a probe that never answers times out"); assert.equal(probes, 3);
  assert.deepEqual(signals.map(s => s.aborted), [false, false, true], "the timed-out probe is told to stop its CLI");
  clock = 3000; assert.deepEqual((await catalog.get())?.commands.map(c => c.name), ["compact", "review"]); assert.equal(probes, 4);
});

test("Claude Code's model list becomes ModelChoice entries; peers keep only well-formed ones", () => {
  assert.deepEqual(modelChoicesFromSdk([
    { value: "default", displayName: "Default (recommended)", description: "Opus\n5.5", resolvedModel: "claude-opus-5-5", supportedEffortLevels: ["low", "max", "turbo"] },
    { value: "bad id" }, { value: "claude-haiku-5-5" }, "junk",
  ]), [
    { id: "default", name: "Default (recommended)", description: "Opus 5.5", resolved: "claude-opus-5-5", efforts: ["low", "max"] },
    { id: "claude-haiku-5-5", name: "claude-haiku-5-5" },
  ]);
  assert.deepEqual(cleanModelChoices("x"), []);
  assert.equal(cleanModelChoices(Array.from({ length: 80 }, (_, i) => ({ id: `m${i}`, name: "n" }))).length, 50);
  assert.deepEqual(cleanModelChoices([{ id: "a", name: "A", resolved: "with space" }, { id: "a", name: "dup" }]), [{ id: "a", name: "A" }]);
});
