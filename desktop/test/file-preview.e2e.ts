// File preview through the real Electron app: image, PDF, HTML (no script, no requests), Markdown, CSV and JSON in
// the side pane, and the switch to the source.
//   npx electron-vite build && npx tsx test/file-preview.e2e.ts
// Starts its own mock API and local server; temporary HOME and data folder; the window is shown inactive.
import { _electron as electron } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { startE2EStack } from "./fixtures/e2e-stack";

const require = createRequire(import.meta.url);
const stack = await startE2EStack();
const userData = path.join(stack.root, "userData"), home = path.join(stack.root, "home"), ws = path.join(stack.root, "ws");
for (const dir of [userData, home, ws]) mkdirSync(dir, { recursive: true, mode: 0o700 });

/** A one-page PDF with the text "PDF PREVIEW OK" (offsets computed, so the xref table is valid). */
function pdf(): Buffer {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const stream = "BT /F1 18 Tf 40 100 Td (PDF PREVIEW OK) Tj ET";
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
// A loopback server that records any request a previewed page manages to make.
const hits: string[] = [];
const spy = http.createServer((req, res) => { hits.push(req.url ?? ""); res.end("x"); });
spy.listen(0, "127.0.0.1");
await once(spy, "listening");
const spyUrl = `http://127.0.0.1:${(spy.address() as { port: number }).port}`;

writeFileSync(path.join(ws, "dot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
writeFileSync(path.join(ws, "doc.pdf"), pdf());
writeFileSync(path.join(ws, "page.html"), `<h1 id="title">HTML PREVIEW</h1><img src="${spyUrl}/img"><link rel="stylesheet" href="${spyUrl}/css">
<script>document.getElementById("title").textContent = "SCRIPT RAN"; fetch("${spyUrl}/fetch");</script><a id="link" href="${spyUrl}/nav">go</a>`);
writeFileSync(path.join(ws, "notes.md"), "# Notes heading\n\n- item **bold**\n");
writeFileSync(path.join(ws, "data.csv"), "name,score\nalice,90\nbob,85\n");
writeFileSync(path.join(ws, "conf.json"), JSON.stringify({ service: { port: 8080, debug: true } }));
writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ connections: [{ id: "first", name: "测试", testLoopback: true, kind: "direct", authMode: "api-key",
  apiBaseUrl: stack.mockUrl, serverUrl: stack.serverUrl }], selectedConnectionId: "first", mode: "auto", lastWorkspace: ws }));
const env = { ...process.env, HOME: home, HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_TEST_LOOPBACK: "1", HEYCLAUDE_TEST_SECRETS: "memory" } as Record<string, string>;
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "HEYCLAUDE_SERVER", "HEYCLAUDE_TOKEN", "ELECTRON_RENDERER_URL"]) delete env[name];
const app = await electron.launch({ executablePath: require("electron"), args: [path.resolve("."), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])], env });
const results: Array<[string, boolean]> = [];
const check = (name: string, ok: boolean) => { results.push([name, ok]); console.log(`${ok ? "PASS" : "FAIL"} ${name}`); };
try {
  const page = await app.firstWindow({ timeout: 20_000 });
  page.setDefaultTimeout(20_000);
  const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
  const waitFor = async (what: string, cond: () => Promise<boolean>, ms = 20_000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await page.waitForTimeout(200)) if (await cond().catch(() => false)) return;
    throw new Error(`timed out waiting for ${what}`);
  };
  await page.waitForFunction(() => !!window.heyclaude);
  await page.evaluate(async (server) => {
    await window.heyclaude.saveSettings({ connections: [{ id: "first", name: "测试", testLoopback: true, kind: "direct", authMode: "api-key",
      apiKey: "mock-api-key", apiBaseUrl: server.mockUrl, serverUrl: server.serverUrl, token: server.token }], selectedConnectionId: "first" });
  }, { mockUrl: stack.mockUrl, serverUrl: stack.serverUrl, token: stack.token });
  await page.evaluate((folder) => window.heyclaude.newSession(folder, "first", { text: "你好", mode: "auto", model: "", effort: "high" }), ws);
  await tid("composer-input").waitFor();
  await tid("files-toggle").click();
  const open = async (file: string) => {
    await page.locator(".file-search").fill(file);
    await page.locator(".file-list button", { hasText: file }).first().click();
  };

  await open("dot.png");
  await tid("image-preview").waitFor();
  await waitFor("the image to load", async () => await page.locator('[data-testid="image-preview"] img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 1));
  check("an image shows as an image", true);

  await open("doc.pdf");
  await tid("pdf-preview").waitFor();
  await waitFor("the PDF viewer", async () => page.frames().some((f) => f.url().startsWith("chrome-extension://") || f.url().startsWith("heyclaude-preview://")));
  await page.waitForTimeout(1500);
  const shot = path.join(stack.root, "pdf.png");
  await page.locator('[data-testid="pdf-preview"]').screenshot({ path: shot });
  check("a PDF opens in the built-in viewer inside the pane", page.frames().some((f) => f.url().startsWith("chrome-extension://")));
  if (process.env.HC_SHOTS_DIR) await page.locator('[data-testid="pdf-preview"]').screenshot({ path: path.join(process.env.HC_SHOTS_DIR, "preview-pdf.png") });

  await open("page.html");
  await tid("html-preview").waitFor();
  const frame = async () => page.frames().find((f) => f.url().startsWith("heyclaude-preview://"));
  await waitFor("the HTML page", async () => (await (await frame())?.locator("#title").textContent()) === "HTML PREVIEW");
  await page.waitForTimeout(1000);
  check("an HTML page renders without running its script", (await (await frame())!.locator("#title").textContent()) === "HTML PREVIEW");
  await (await frame())!.locator("#link").click().catch(() => {});
  await page.waitForTimeout(1000);
  check("the page made no request (images, styles, fetch) and its link did not navigate", hits.length === 0 && !!page.frames().find((f) => f.url().startsWith("heyclaude-preview://")));
  await tid("file-mode-source").click();
  await waitFor("the HTML source", async () => (await page.locator(".files-pane .code-scroll").textContent())!.includes("<script>"));
  check("the source button shows the HTML source", true);

  await open("notes.md");
  await waitFor("rendered Markdown", async () => (await page.locator('[data-testid="markdown-preview"] h1').textContent()) === "Notes heading");
  check("Markdown renders, bold included", (await page.locator('[data-testid="markdown-preview"] strong').textContent()) === "bold");

  await open("data.csv");
  await waitFor("the CSV table", async () => (await page.locator('[data-testid="csv-preview"] tbody tr').count()) === 2);
  check("CSV shows as a table with a header", (await page.locator('[data-testid="csv-preview"] th').first().textContent()) === "name");

  await open("conf.json");
  await waitFor("the JSON tree", async () => (await page.locator('[data-testid="json-preview"]').textContent())!.includes("8080"));
  check("JSON shows as a tree", true);
  if (process.env.HC_SHOTS_DIR) await page.screenshot({ path: path.join(process.env.HC_SHOTS_DIR, "preview-json.png") });
} catch (error) {
  check(`no error (${(error as Error).message})`, false);
} finally {
  await app.close().catch(() => {});
  spy.close();
  await stack.stop();
}
const failed = results.filter(([, ok]) => !ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
