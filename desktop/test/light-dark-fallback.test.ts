// The stylesheet writes each colour once as light-dark(light, dark); the phone page imports it too, and iOS Safari before
// 17.5 has no light-dark(), so an @supports block repeats the colours behind a media query. This keeps the two equal.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../src/renderer/src/styles.css", import.meta.url), "utf8");

/** value with every light-dark(a, b) replaced by a (light) and by b (dark). */
function split(value: string): [string, string] {
  let light = "", dark = "", i = 0;
  for (;;) {
    const j = value.indexOf("light-dark(", i);
    if (j < 0) return [light + value.slice(i), dark + value.slice(i)];
    light += value.slice(i, j); dark += value.slice(i, j);
    let k = j + "light-dark(".length, depth = 1, comma = -1;
    const start = k;
    while (depth) {
      const c = value[k];
      if (c === "(") depth++;
      else if (c === ")") depth--;
      else if (c === "," && depth === 1 && comma < 0) comma = k;
      k++;
    }
    light += value.slice(start, comma).trim(); dark += value.slice(comma + 1, k - 1).trim();
    i = k;
  }
}

const declarations = (block: string) => new Map([...block.matchAll(/(--[\w-]+):\s*([^;]*);/g)].map((m) => [m[1], m[2].trim()]));

test("every light-dark() colour has the same light and dark value in the @supports fallback", () => {
  const rootStart = css.indexOf(":root {");
  const root = css.slice(rootStart, css.indexOf("}", rootStart));
  const sources = [...declarations(root)].filter(([, value]) => value.includes("light-dark("));
  assert.ok(sources.length >= 20, "the colours are written with light-dark()");

  const fallbackStart = css.indexOf("@supports not (color: light-dark(#000, #fff)) {");
  assert.ok(fallbackStart > 0, "the fallback exists");
  const fallback = css.slice(fallbackStart, css.indexOf("\n}\n", fallbackStart));
  const darkStart = fallback.indexOf("@media (prefers-color-scheme: dark)");
  const light = declarations(fallback.slice(0, darkStart));
  const dark = declarations(fallback.slice(darkStart));
  for (const [name, value] of sources) {
    const [l, d] = split(value);
    assert.equal(light.get(name), l, `${name} (light)`);
    assert.equal(dark.get(name), d, `${name} (dark)`);
  }
  assert.equal(light.size, sources.length, "nothing extra in the light fallback");
  assert.equal(dark.size, sources.length, "nothing extra in the dark fallback");
  assert.ok(!css.slice(css.indexOf("\n}\n", fallbackStart)).includes("light-dark("), "light-dark() only in the :root block (the fallback covers nothing else)");
});
