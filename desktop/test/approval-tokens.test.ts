import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../src/renderer/src/styles.css", import.meta.url), "utf8");

function declarations(selector: string) {
  const rule = css.match(new RegExp(`^${selector}\\s*\\{([^}]*)\\}`, "m"));
  assert.ok(rule, `missing rule for ${selector}`);
  return new Map([...rule[1].matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
}

test("the approval dock declares every built-in token with its original value", () => {
  const root = declarations(":root");
  const dock = declarations("\\.approval-dock");
  for (const [name, value] of root) {
    if (name.startsWith("--")) assert.equal(dock.get(name), value, `missing or changed approval token ${name}`);
  }
  for (const name of dock.keys()) {
    if (name.startsWith("--")) assert.ok(root.has(name), `unknown approval token ${name}`);
  }
});

test("the approval dock resolves the body's text styles against its own tokens", () => {
  const body = declarations("body");
  const dock = declarations("\\.approval-dock");
  for (const name of ["font", "color"]) {
    const value = dock.get(name);
    assert.ok(value?.includes("var(--"), `approval ${name} must use local tokens`);
    assert.equal(value, body.get(name), `approval ${name} must match body`);
  }
});
