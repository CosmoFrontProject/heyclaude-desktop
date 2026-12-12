// Offline search-worker smoke: run from desktop with `npx tsx test/search-bundle.smoke.ts`.
// Uses the real terminal CLI and electron-vite's dev/build main-process transforms.
// The Electron entry is an isolated Workspace harness, so no UI, saved accounts,
// API calls, or existing development process are touched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { send, type ClientMsg, type ServerMsg } from "../../src/protocol.js";

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL("..", import.meta.url));
const repo = path.dirname(desktop);
const root = await mkdtemp(path.join(os.tmpdir(), "hc-search-bundle-"));
const fixture = path.join(root, "workspace");
const home = path.join(root, "home");
const cleanEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home };

async function run(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (data) => { output += String(data); });
  child.stderr.on("data", (data) => { output += String(data); });
  const timer = setTimeout(() => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already exited */ }
  }, 45_000);
  try {
    const [code, signal] = await once(child, "close");
    assert.equal(code, 0, `${path.basename(executable)} exited (${signal ?? code}):\n${output}`);
    return output;
  } finally { clearTimeout(timer); }
}

async function cliSmoke() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const calls: ServerMsg[] = [
    { type: "tool_call", id: "glob", name: "glob", input: { pattern: "**/*.yml" } },
    { type: "tool_call", id: "grep", name: "grep", input: { pattern: "worker-smoke", glob: "**/*.yml" } },
    { type: "tool_call", id: "files", name: "grep", input: { pattern: "worker-smoke", files_only: true, max_results: 1 } },
  ];
  const replies = new Map<string, Extract<ClientMsg, { type: "tool_result" }>>();
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw)) as ClientMsg;
      if (message.type === "hello") {
        send(socket, { type: "ready", sessionId: "worker-smoke", model: "offline-fixture", nativeAuto: false, secret: "smoke-fixture", resumed: false, busy: true });
        for (const call of calls) send(socket, call);
      }
      if (message.type === "tool_result") replies.set(message.id, message);
    });
  });
  const child = spawn(process.execPath, ["--import", "tsx", "src/client/cli.ts", "--workspace", fixture, "--server", `ws://127.0.0.1:${port}`], {
    cwd: repo, env: { ...cleanEnv, ANTHROPIC_API_KEY: "offline-fixture", HEYCLAUDE_TOKEN: "offline-fixture" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let errors = "";
  child.stdout.resume();
  child.stderr.on("data", (data) => { errors += String(data); });
  const exited = once(child, "exit");
  try {
    const deadline = Date.now() + 15_000;
    while (replies.size < calls.length && Date.now() < deadline && child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(replies.size, calls.length, `CLI search replies missing: ${errors}`);
    for (const reply of replies.values()) assert.ok(!reply.isError, reply.text);
    assert.equal(replies.get("glob")!.text, ".github/workflows/ci.yml");
    assert.match(replies.get("grep")!.text, /^\.github\/workflows\/ci\.yml:1:worker-smoke$/m);
    assert.match(replies.get("files")!.text, /^\.github\/workflows\/ci\.yml$/m);
    console.log("PASS tsx src/client/cli.ts: glob, grep, files_only through local fake WebSocket");
  } finally {
    child.kill("SIGKILL");
    await exited;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function bundleSmoke() {
  const app = path.join(root, "app");
  await mkdir(app);
  await symlink(path.join(desktop, "node_modules"), path.join(app, "node_modules"), "dir");
  const electronVersion = require("electron/package.json").version as string;
  await writeFile(path.join(app, "package.json"), JSON.stringify({ name: "search-worker-smoke", version: "1.0.0", type: "module", main: "out/main/index.mjs", devDependencies: { electron: electronVersion } }));
  const entry = path.join(app, "entry.ts");
  await writeFile(entry, `
import assert from "node:assert/strict";
import { Workspace } from ${JSON.stringify(path.join(repo, "src/client/tools.ts"))};
const workspace = new Workspace(${JSON.stringify(fixture)});
try {
  const found = await workspace.run("glob", { pattern: "**/*.yml" });
  assert.ok(!found.isError, found.text);
  assert.equal(found.text, ".github/workflows/ci.yml");
  const matches = await workspace.run("grep", { pattern: "worker-smoke", glob: "**/*.yml" });
  assert.ok(!matches.isError, matches.text);
  assert.equal(matches.text, ".github/workflows/ci.yml:1:worker-smoke");
  console.log("SEARCH_WORKER_SMOKE_OK electron=" + process.versions.electron);
} finally { await workspace.close(); }
`);
  const config = path.join(app, "electron.vite.config.mjs");
  await writeFile(config, `
import original from ${JSON.stringify(path.join(desktop, "electron.vite.config.ts"))};
// Reuse main-process transforms; the managed-server close hook is exercised by
// the normal desktop build, not this isolated search fixture.
export default {
  main: { ...original.main, root: ${JSON.stringify(app)}, envDir: ${JSON.stringify(app)}, plugins: [],
    build: { ...original.main.build, outDir: ${JSON.stringify(path.join(app, "out/main"))},
      rollupOptions: { ...original.main.build.rollupOptions, input: ${JSON.stringify(entry)}, output: { entryFileNames: "index.mjs" } } } }
};
`);
  const vite = path.join(path.dirname(require.resolve("electron-vite/package.json")), "bin/electron-vite.js");
  const electron = require("electron") as string;
  const outputFile = path.join(app, "out/main/index.mjs");
  const env = { ...cleanEnv, ELECTRON_RUN_AS_NODE: "1", ELECTRON_EXEC_PATH: electron, ELECTRON_ENTRY: outputFile };
  const dev = await run(process.execPath, [vite, "dev", "--config", config], app, env);
  assert.match(dev, /SEARCH_WORKER_SMOKE_OK electron=\d/);
  console.log("PASS electron-vite dev: bundled Workspace starts inline worker in Electron Node runtime");
  await run(process.execPath, [vite, "build", "--config", config], app, env);
  const built = await run(electron, [outputFile], app, env);
  assert.match(built, /SEARCH_WORKER_SMOKE_OK electron=\d/);
  console.log("PASS electron-vite build: production Workspace bundle starts inline worker in Electron Node runtime");
}

try {
  await mkdir(home);
  await mkdir(path.join(fixture, ".github/workflows"), { recursive: true });
  await writeFile(path.join(fixture, ".github/workflows/ci.yml"), "worker-smoke\n");
  await cliSmoke();
  await bundleSmoke();
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
