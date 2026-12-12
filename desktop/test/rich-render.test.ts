// Formulas (KaTeX) and diagrams (mermaid) in replies: what can be checked without a browser. The Markdown pipeline
// runs for real (react-markdown, remark-math, rehype-katex, KaTeX); the diagram renderer runs against a fake mermaid,
// and mermaid's own handling of our settings is checked through its parser. Drawing an SVG needs a browser's layout:
// that is ui.e2e.ts (SCENARIO_RICH).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { Message } from "../src/renderer/src/Message";
import { loadMath, mayHaveMath } from "../src/renderer/src/math-loader";
import { KATEX_OPTIONS, renderedFormulas } from "../src/renderer/src/math";
import { DIAGRAM_ID, FIT_SCALE, LOCKED, MAX_DIAGRAM_CHARS, createDiagramRenderer, diagramSvg, diagramWidth, fenceClosed, mermaidConfig, nextDiagramId, type MermaidLike } from "../src/renderer/src/diagram";

const html = (text: string, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(Message, { text, tools: false, ...props }));
const count = (text: string, part: string) => text.split(part).length - 1;

test("a text without $$ or a math block never asks for the math plugins", () => {
  for (const text of ["价格 $5，路径 $HOME/bin，行内 $x$ 和 `$PATH`", "```bash\necho $1 $2\n```", "", "mathematics\n```mathematica\nx\n```"]) assert.equal(mayHaveMath(text), false, text);
  for (const text of ["设 $$x$$", "```math\nx\n```", "> ```math\n> x\n> ```", "~~~ math\nx\n~~~", "1. 步骤\n   ```math\n   x\n   ```"]) assert.equal(mayHaveMath(text), true, text);
  // Before the plugins are loaded the source is what is shown (the same as when they fail to load).
  const before = html("设 $$a^2$$。");
  assert.ok(before.includes("$$a^2$$") && !before.includes("katex"));
});

test("$$…$$ renders with KaTeX, inline and display; a single $ is left alone", async () => {
  await loadMath();
  const inline = html("勾股定理 $$a^2+b^2=c^2$$ 成立。");
  assert.equal(count(inline, 'class="katex"'), 1);
  assert.ok(!inline.includes("katex-display"), "inside a sentence it stays inline");
  assert.ok(inline.includes('<annotation encoding="application/x-tex">a^2+b^2=c^2</annotation>'), "the source is kept for assistive technology");
  assert.ok(inline.startsWith('<div class="assistant-msg message-shell"><p>勾股定理 <span class="katex">') && inline.includes("</span> 成立。</p>"));
  assert.ok(!inline.includes("$$"));

  for (const display of ["$$\n\\frac{1}{2}\n$$", "$$E=mc^2$$", "前文\n\n$$ E=mc^2 $$\n\n后文", "```math\n\\frac{1}{2}\n```", "- 列表里\n\n  $$x^2$$"]) {
    const out = html(display);
    assert.equal(count(out, 'class="katex-display"'), 1, display);
    assert.ok(out.includes('display="block"'), display);
    assert.ok(!out.includes("<pre") && !out.includes("$$"), display);
  }

  const dollars = html("价格 $5 到 $10，变量 $HOME 和 $x$ 都照原样；只有 $$y$$ 是公式。");
  assert.equal(count(dollars, 'class="katex"'), 1);
  assert.ok(dollars.includes("价格 $5 到 $10，变量 $HOME 和 $x$ 都照原样；只有 "));
  const none = html("运行 `echo $PATH`，花了 $3.50，$a$ 不变。");
  assert.ok(!none.includes("katex") && none.includes("花了 $3.50，$a$ 不变。"));
});

test("$$ inside code stays code; other blocks keep their renderer", async () => {
  await loadMath();
  const out = html("行内 `$$x$$` 和\n\n```bash\necho $$\n```\n\n| 列 |\n| --- |\n| $$z$$ |");
  assert.ok(out.includes("<code>$$x$$</code>"));
  assert.ok(out.includes("<code>echo $$</code>") && out.includes('<div class="code-toolbar"><span>bash</span>'));
  assert.ok(out.includes("<table>") && count(out, 'class="katex"') === 1, "GFM tables still work, with a formula in a cell");
});

test("a formula KaTeX cannot parse shows its source and never throws; the rest of the reply is unaffected", async () => {
  await loadMath();
  const warnings: unknown[][] = [];
  const original = { warn: console.warn, error: console.error };
  console.warn = (...args) => { warnings.push(args); };
  console.error = (...args) => { warnings.push(args); };
  try {
    const out = html("前文 $$\\frac{1$$ 后文\n\n$$\n\\begin{nosuchenv} x\n$$\n\n$$\\sqrt{2}$$ 和中文 $$速度 = \\frac{路程}{时间}$$");
    assert.equal(count(out, 'class="katex-error"'), 2);
    assert.ok(out.includes(">\\frac{1</span> 后文"), "the source of the broken inline formula");
    assert.ok(out.includes("\\begin{nosuchenv} x</span>"), "the source of the broken display formula");
    assert.ok(out.includes('title="ParseError: KaTeX parse error:'));
    assert.equal(count(out, 'class="katex"'), 2, "the good formulas after it still render");
    // An unknown command is drawn as its own name, not as an error for the whole formula.
    assert.ok(html("$$\\nosuchcommand{1} + 2$$").includes("\\nosuchcommand"));
    for (const hostile of ["$$\\def\\a{\\a\\a}\\a$$", "$$" + "{".repeat(3000) + "$$", "$$\\rule{9999em}{9999em}$$", "$$$$", "$$ $$", "$$\\$$"]) assert.doesNotThrow(() => html(hostile), hostile.slice(0, 30));
  } finally { Object.assign(console, original); }
  assert.deepEqual(warnings, [], "nothing is written to the console (strict: ignore)");
});

test("while a reply arrives, a formula already rendered is not put through KaTeX again", async () => {
  await loadMath();
  const katex = (await import("katex")).default;
  const original = katex.renderToString;
  const sources: string[] = [];
  katex.renderToString = (tex, options) => { sources.push(tex); return original(tex, options); };
  try {
    const text = "第一步 $$u_1 = \\alpha$$，第二步 $$u_2 = \\beta$$。\n\n$$\nu_1 + u_2 = \\gamma\n$$\n\n接着";
    const first = html(text);
    assert.deepEqual(sources, ["u_1 = \\alpha", "u_2 = \\beta", "u_1 + u_2 = \\gamma"]);
    const kept = renderedFormulas();
    // The same reply, a few pieces later: every formula comes from what was kept, with the same markup.
    const later = html(text + "写下去，再出现一次 $$u_1 = \\alpha$$。");
    assert.deepEqual(sources.slice(3), []);
    assert.equal(renderedFormulas(), kept);
    assert.equal(count(later, 'class="katex"'), 4);
    assert.ok(later.startsWith(first.slice(0, first.indexOf("接着"))));
    // The same source as a display formula is a different rendering.
    html("$$\nu_1 = \\alpha\n$$");
    assert.deepEqual(sources.slice(3), ["u_1 = \\alpha"]);
    // A broken formula is remembered too (KaTeX is asked twice for it: once strictly, once to draw the source).
    sources.length = 0;
    const broken = html("坏的 $$\\frac{9$$");
    assert.equal(sources.length, 2);
    assert.equal(html("坏的 $$\\frac{9$$"), broken);
    assert.equal(sources.length, 2);
  } finally { katex.renderToString = original; }
});

test("KaTeX runs without trust: no links, images, classes or attributes from a formula", async () => {
  await loadMath();
  assert.equal(KATEX_OPTIONS.trust, false);
  assert.equal(KATEX_OPTIONS.strict, "ignore");
  const out = html(["$$\\href{https://example.com/x}{点我}$$", "$$\\url{https://example.com/y}$$", "$$\\includegraphics{https://example.com/a.png}$$",
    "$$\\htmlClass{user-msg}{x}$$", "$$\\htmlId{root}{x}$$", "$$\\htmlStyle{position:fixed}{x}$$", "$$\\htmlData{testid=send}{x}$$"].join("\n\n"));
  // (The TeX source itself is still there as text, in the MathML annotation.)
  for (const refused of ["<a ", "href=", "<img", "src=", 'class="user-msg', 'id="root"', "data-testid"]) assert.ok(!out.includes(refused), refused);
  assert.ok(!/style="[^"]*position/.test(out));
  // \rule sizes are capped (maxSize), so one formula cannot cover the window.
  const rule = html("$$\\rule{9999em}{9999em}$$");
  assert.ok(!/(width|height):9999em/.test(rule) && rule.includes(`border-right-width:${KATEX_OPTIONS.maxSize}em;border-top-width:${KATEX_OPTIONS.maxSize}em`));
});

test("the app's stylesheet and build keep KaTeX's fonts local and out of the CSP's way", () => {
  const main = readFileSync(new URL("../src/renderer/src/main.tsx", import.meta.url), "utf8");
  assert.ok(main.includes('import "katex/dist/katex.min.css"'));
  const css = readFileSync(new URL("../node_modules/katex/dist/katex.min.css", import.meta.url), "utf8");
  assert.ok(!/url\((?!["']?fonts\/)/.test(css) && !css.includes("@import"), "KaTeX's stylesheet only refers to its own font files");
  const page = readFileSync(new URL("../src/renderer/index.html", import.meta.url), "utf8");
  assert.ok(page.includes(`content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: heyclaude-preview:; frame-src heyclaude-preview:; connect-src 'self'"`), "the CSP is unchanged");
  // What a reply draws stays in its own box (a formula can shift its ink with negative space or \llap).
  assert.match(readFileSync(new URL("../src/renderer/src/styles.css", import.meta.url), "utf8"), /\n\.assistant-msg \{ overflow: clip; /);
  // Fonts must stay files: an inlined data: font is refused by that CSP (no font-src, so default-src 'self').
  assert.ok(readFileSync(new URL("../electron.vite.config.ts", import.meta.url), "utf8").includes("assetsInlineLimit"));
});

// ---- diagrams ----

test("fenceClosed tells a finished fenced block from one still being written", () => {
  for (const closed of ["```mermaid\ngraph TD\nA-->B\n```", "```mermaid\n```", "~~~mermaid\nA\n~~~", "````mermaid\n```\nA\n````", "```mermaid\nA\n`````  ",
    "```mermaid\r\nA\r\n```", "```mermaid\n> A\n> ```", "```mermaid\n   A\n   ```"]) assert.equal(fenceClosed(closed), true, JSON.stringify(closed));
  for (const open of ["```mermaid", "```mermaid\n", "```mermaid\ngraph TD\nA-->B", "```mermaid\ngraph TD\nA-->B\n", "```mermaid\nA\n``", "```mermaid\nA\n~~~",
    "````mermaid\nA\n```", "```mermaid\nA\n``` x", "graph TD", ""]) assert.equal(fenceClosed(open), false, JSON.stringify(open));
});

function fakeMermaid(delayMs = 0) {
  const calls: Array<{ id: string; text: string; host: unknown }> = [];
  const configs: Array<Record<string, unknown>> = [];
  let active = 0, overlapped = false;
  const api: MermaidLike = {
    initialize(config) { configs.push(config); },
    async render(id, text, host) {
      calls.push({ id, text, host });
      if (++active > 1) overlapped = true;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      active--;
      if (text.includes("broken")) throw new Error("Parse error on line 2: broken");
      return { svg: `<svg id="${id}"><style>#${id} .node{fill:${String(configs.at(-1)?.theme)}}</style><g>${text}</g><path marker-end="url(#${id}_arrow)"/></svg>` };
    },
  };
  return { api, calls, configs, get overlapped() { return overlapped; } };
}
function fakeScratch() {
  const state = { opened: 0, closed: 0 };
  return { state, scratch: { open() { state.opened++; return { host: state.opened }; }, close() { state.closed++; } } };
}

test("the diagram renderer loads mermaid on first use, draws each text once per appearance and one at a time", async () => {
  const fake = fakeMermaid(5), { scratch, state } = fakeScratch();
  let loads = 0;
  const renderer = createDiagramRenderer(async () => { loads++; return fake.api; }, scratch, () => "Test Sans");
  assert.equal(loads, 0, "creating the renderer does not load mermaid");
  assert.equal(renderer.peek("graph TD\nA-->B", "light"), undefined);

  const [a, again, b] = await Promise.all([renderer.render("graph TD\nA-->B", "light"), renderer.render("graph TD\nA-->B", "light"), renderer.render("graph LR\nC-->D", "light")]);
  assert.equal(loads, 1);
  assert.equal(a, again, "the same text asked for twice at once is one drawing");
  assert.ok(a.ok && b.ok && a.svg.includes("A--&gt;B") === false && a.svg.includes("A-->B"));
  assert.deepEqual(fake.calls.map((c) => c.text), ["graph TD\nA-->B", "graph LR\nC-->D"]);
  assert.equal(fake.overlapped, false, "mermaid keeps one diagram's state at a time");
  assert.deepEqual(state, { opened: 2, closed: 2 }, "the off-screen element is removed after every diagram");
  assert.ok(fake.calls.every((c) => c.id === DIAGRAM_ID && c.host), "drawn inside our own element, never appended to the page by mermaid");

  // Memoised: peek and render answer from memory.
  assert.equal(renderer.peek("graph TD\nA-->B", "light"), a);
  assert.equal(await renderer.render("graph TD\nA-->B", "light"), a);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.configs.length, 1, "configured once per appearance");

  // The other appearance is another drawing, with the dark theme; switching back costs nothing.
  const dark = await renderer.render("graph TD\nA-->B", "dark");
  assert.ok(dark.ok && dark.svg.includes("fill:dark") && a.ok && a.svg.includes("fill:neutral"));
  assert.deepEqual(fake.configs.map((c) => [c.theme, c.fontFamily]), [["neutral", "Test Sans"], ["dark", "Test Sans"]]);
  assert.equal(await renderer.render("graph TD\nA-->B", "light"), a);
  assert.equal(fake.calls.length, 3);
});

test("a diagram mermaid refuses is remembered as a failure with its message; too long or empty is never tried", async () => {
  const fake = fakeMermaid(), { scratch, state } = fakeScratch();
  const renderer = createDiagramRenderer(async () => fake.api, scratch);
  const bad = await renderer.render("graph TD\nbroken", "light");
  assert.deepEqual(bad, { ok: false, reason: "syntax", message: "Parse error on line 2: broken" });
  assert.equal(await renderer.render("graph TD\nbroken", "light"), bad);
  assert.equal(fake.calls.length, 1, "not tried again for the same text");
  assert.deepEqual(state, { opened: 1, closed: 1 }, "the off-screen element is removed after a failure too");
  const good = await renderer.render("graph TD\nA-->B", "light");
  assert.ok(good.ok, "a failure does not block the next diagram");

  assert.deepEqual(await renderer.render("x".repeat(MAX_DIAGRAM_CHARS + 1), "light"), { ok: false, reason: "size" });
  assert.deepEqual(await renderer.render("  \n", "light"), { ok: false, reason: "empty" });
  assert.equal(fake.calls.length, 2);

  // Something that is not an SVG is not shown as one.
  const odd = createDiagramRenderer(async () => ({ initialize() {}, render: async () => ({ svg: "" }) }), scratch);
  assert.deepEqual(await odd.render("graph TD", "light"), { ok: false, reason: "syntax" });
});

test("when mermaid itself cannot be loaded the source stays, and the next diagram tries again", async () => {
  const fake = fakeMermaid(), { scratch } = fakeScratch();
  let loads = 0;
  const renderer = createDiagramRenderer(async () => { if (++loads === 1) throw new Error("chunk missing"); return fake.api; }, scratch);
  assert.deepEqual(await renderer.render("graph TD\nA-->B", "light"), { ok: false, reason: "unavailable" });
  assert.equal(renderer.peek("graph TD\nA-->B", "light"), undefined, "not remembered");
  assert.ok((await renderer.render("graph TD\nA-->B", "light")).ok);
  assert.equal(loads, 2);
});

test("only the most recent drawings are kept", async () => {
  const fake = fakeMermaid(), { scratch } = fakeScratch();
  const renderer = createDiagramRenderer(async () => fake.api, scratch);
  for (let i = 0; i < 70; i++) await renderer.render(`graph TD\nA-->N${i}`, "light");
  assert.equal(renderer.peek("graph TD\nA-->N0", "light"), undefined);
  assert.ok(renderer.peek("graph TD\nA-->N69", "light")?.ok);
});

test("each place a diagram is shown gets its own ids", () => {
  const one = nextDiagramId(), two = nextDiagramId();
  assert.notEqual(one, two);
  assert.match(one, /^[a-z][a-z0-9-]+$/, "usable in a CSS selector as it is");
  const svg = `<svg id="${DIAGRAM_ID}"><style>#${DIAGRAM_ID} .node{}</style><path marker-end="url(#${DIAGRAM_ID}_arrow)"/></svg>`;
  assert.equal(diagramSvg(svg, one), `<svg id="${one}"><style>#${one} .node{}</style><path marker-end="url(#${one}_arrow)"/></svg>`);
});

test("mermaid's settings: strict, no HTML labels, no error picture, nothing started on load", () => {
  const light = mermaidConfig("light", "Test Sans"), dark = mermaidConfig("dark");
  assert.deepEqual([light.securityLevel, light.htmlLabels, light.startOnLoad, light.suppressErrorRendering, light.logLevel, light.theme, light.fontFamily],
    ["strict", false, false, true, "fatal", "neutral", "Test Sans"]);
  assert.equal(dark.theme, "dark");
  assert.ok(!("fontFamily" in dark));
  assert.deepEqual(light.flowchart, { useMaxWidth: false });
  assert.deepEqual(light.sequence, { useMaxWidth: false });
  for (const key of ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "htmlLabels", "dompurifyConfig", "themeCSS", "logLevel", "theme", "themeVariables"]) assert.ok(LOCKED.includes(key), key);
  assert.equal(light.secure, LOCKED);
});

test("the real mermaid takes these settings, and a diagram's own init or front matter cannot undo them", async () => {
  const logged: unknown[][] = [];
  const original = { warn: console.warn, error: console.error };
  console.warn = (...args) => { logged.push(args); };
  console.error = (...args) => { logged.push(args); };
  try {
    // Node has no DOM, so mermaid's parser only gets diagrams without label text here (labels go through DOMPurify).
    const mermaid = (await import("mermaid")).default;
    mermaid.initialize(mermaidConfig("dark", "Test Sans") as Parameters<typeof mermaid.initialize>[0]);
    const site = mermaid.mermaidAPI.getConfig() as Record<string, any>;
    assert.deepEqual([site.securityLevel, site.htmlLabels, site.startOnLoad, site.suppressErrorRendering, site.theme, site.flowchart.useMaxWidth, site.fontFamily],
      ["strict", false, false, true, "dark", false, "Test Sans"]);
    assert.ok(site.maxEdges > 0 && site.maxTextSize === MAX_DIAGRAM_CHARS);

    const hostile = { htmlLabels: true, securityLevel: "loose", startOnLoad: true, suppressErrorRendering: false, logLevel: 1, theme: "forest", darkMode: false,
      themeCSS: "* { background: url(https://example.com/x) }", fontFamily: "x", themeVariables: { primaryColor: "#ff0000" }, maxTextSize: 9e9, maxEdges: 9e9,
      dompurifyConfig: { ADD_TAGS: ["script"] }, secure: [], flowchart: { htmlLabels: true, useMaxWidth: true } };
    const yaml = "---\nconfig:\n  htmlLabels: true\n  securityLevel: loose\n  theme: forest\n  themeCSS: 'g { fill: red }'\n  flowchart:\n    htmlLabels: true\n---\ngraph TD\nA-->B";
    for (const text of [`%%{init: ${JSON.stringify(hostile)}}%%\ngraph TD\nA-->B`, yaml]) {
      const parsed = await mermaid.parse(text);
      assert.ok(parsed && parsed.diagramType.startsWith("flowchart"));
      const now = mermaid.mermaidAPI.getConfig() as Record<string, any>;
      assert.deepEqual([now.securityLevel, now.htmlLabels, now.startOnLoad, now.suppressErrorRendering, now.logLevel, now.theme, now.themeCSS, now.dompurifyConfig, now.fontFamily, now.flowchart.htmlLabels ?? null],
        ["strict", false, false, true, "fatal", "dark", undefined, undefined, "Test Sans", null], text.slice(0, 20));
      assert.equal(now.maxTextSize, MAX_DIAGRAM_CHARS);
      assert.deepEqual(now.secure, LOCKED);
      assert.notEqual(now.themeVariables.primaryColor, "#ff0000");
    }
    // A syntax error is a rejection we catch, with nothing printed.
    await assert.rejects(mermaid.parse("graph TD\nA--"), /Parse error/);
    await assert.rejects(mermaid.parse("这不是图表"));
  } finally { Object.assign(console, original); }
  assert.deepEqual(logged, [], "mermaid prints nothing at logLevel fatal, even for a diagram that asks for debug output");
});

// Owner, 2026-11-27: a diagram wider than its column is shown smaller instead of losing its right side.
test("a diagram's drawn width is read from its root element, for fitting it to the column", () => {
  assert.equal(diagramWidth('<svg id="x" width="812.5" height="120" viewBox="0 0 812.5 120"><rect width="40"/></svg>'), 812.5);
  assert.equal(diagramWidth('<svg aria-roledescription="flowchart" class="flowchart" width="300px" xmlns="http://www.w3.org/2000/svg"></svg>'), 300);
  // Only the root's own width counts; without one (or with a percentage) the diagram is shown as drawn.
  assert.equal(diagramWidth('<svg id="x" viewBox="0 0 10 10"><rect width="40"/></svg>'), undefined);
  assert.equal(diagramWidth('<svg id="x" width="100%" viewBox="0 0 10 10"></svg>'), undefined);
  assert.equal(diagramWidth('<svg id="x" stroke-width="3" viewBox="0 0 10 10"></svg>'), undefined);
  assert.equal(diagramWidth("not a picture"), undefined);
  assert.ok(FIT_SCALE > 0.4 && FIT_SCALE < 1);
});
