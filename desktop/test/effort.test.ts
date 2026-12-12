import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_EFFORT, concreteEffort, effortName } from "../src/shared/effort";

test("an effort is always a real level: the default is medium, moved to the nearest level the model offers", () => {
  assert.equal(DEFAULT_EFFORT, "medium");
  assert.equal(effortName(null), "中", "never “默认”");
  assert.equal(effortName("xhigh"), "很高");
  assert.equal(concreteEffort(null), "medium");
  assert.equal(concreteEffort(undefined, ["low", "medium", "high", "xhigh", "max"]), "medium");
  assert.equal(concreteEffort(null, ["high", "max"]), "high", "medium not offered, nothing below: the lowest above");
  assert.equal(concreteEffort("max", ["low", "medium", "high"]), "high", "the closest offered level below");
  assert.equal(concreteEffort(null, ["low", "medium"]), "medium");
  assert.equal(concreteEffort("low", ["high", "max"]), "high", "nothing below: the lowest above");
  assert.equal(concreteEffort("xhigh", []), "xhigh", "an unknown list allows every level");
  assert.equal(concreteEffort("turbo" as never), "medium");
});

test("the settings file keeps a valid effort for new conversations and drops anything else", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { readStoredSettings } = await import("../src/main/settings-state");
  const dir = mkdtempSync(path.join(os.tmpdir(), "hc-effort-"));
  try {
    const file = path.join(dir, "settings.json");
    writeFileSync(file, JSON.stringify({ mode: "ask", model: "fable", effort: "xhigh" }));
    assert.equal(readStoredSettings(file).effort, "xhigh");
    assert.equal(readStoredSettings(file).model, "fable");
    writeFileSync(file, JSON.stringify({ mode: "ask", effort: "turbo" }));
    assert.equal(readStoredSettings(file).effort, undefined);
    // The old default high, stored before 2026-12-07, is dropped once; a high picked afterwards is kept.
    writeFileSync(file, JSON.stringify({ mode: "ask", effort: "high" }));
    const upgraded = readStoredSettings(file);
    assert.equal(upgraded.effort, undefined);
    assert.equal(upgraded.effortReset, true);
    writeFileSync(file, JSON.stringify({ ...upgraded, effort: "high" }));
    assert.equal(readStoredSettings(file).effort, "high");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
