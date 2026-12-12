import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { request } from "node:http";
import { createHash } from "node:crypto";
import WebSocket from "ws";
import { authMode, authorized, measuredEgressIp, parseRunInfo, prepareSocketPath, removeRunInfo, serverHost, sessionEnvironment, validPort, validateSocketPath, writeRunInfo } from "../src/server/managed.js";

const run = promisify(execFile);

test("managed hosts stay loopback unless explicitly inside a container", () => {
  for (const marker of [undefined, "0", "true"]) {
    assert.equal(serverHost({ HOST: "0.0.0.0", HEYCLAUDE_MANAGED: "1", HEYCLAUDE_IN_CONTAINER: marker }, 8787), "127.0.0.1");
    assert.equal(serverHost({ HOST: "::", HEYCLAUDE_IN_CONTAINER: marker }, 0), "127.0.0.1");
  }
  assert.equal(serverHost({ HOST: "0.0.0.0", HEYCLAUDE_MANAGED: "1", HEYCLAUDE_IN_CONTAINER: "1" }, 8787), "0.0.0.0");
  assert.equal(serverHost({ HOST: "0.0.0.0", HEYCLAUDE_MANAGED: "1", HEYCLAUDE_IN_CONTAINER: "1" }, 0), "0.0.0.0");
  assert.equal(serverHost({}, 8787), "127.0.0.1");
  assert.equal(serverHost({ HOST: "::" }, 8787), "::", "hand-run deployments retain their HOST setting");
});

test("managed run files validate ports, are private and only the owning process removes them", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-run-file-"));
  try {
    assert.equal(validPort("0"), 0);
    for (const port of ["NaN", "-1", "65536", "2.5"]) assert.throws(() => validPort(port));
    assert.equal(parseRunInfo({ pid: 1, port: 0, version: "1", startedAt: new Date().toISOString() }), undefined);
    const file = path.join(root, "run", "server.json");
    const info = { pid: 42, port: 1234, version: "1", startedAt: new Date().toISOString() };
    writeRunInfo(file, info);
    assert.deepEqual(parseRunInfo(JSON.parse(await readFile(file, "utf8"))), info);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(file))).mode & 0o777, 0o700);
    removeRunInfo(file, { ...info, pid: 43 });
    assert.ok(await stat(file));
    removeRunInfo(file, info);
    await assert.rejects(stat(file));
    const socketInfo = { pid: 42, socket: path.join(root, "sock", "server.sock"), version: "2", startedAt: info.startedAt,
      isolation: "none" as const, egress: "relay" as const };
    writeRunInfo(file, socketInfo);
    assert.deepEqual(parseRunInfo(JSON.parse(await readFile(file, "utf8"))), socketInfo);
    assert.equal(parseRunInfo({ ...socketInfo, socket: "relative.sock" }), undefined);
    assert.equal(parseRunInfo({ ...socketInfo, egress: "fallback" }), undefined);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("socket validation refuses unsafe and live paths, only replacing our stale socket", { timeout: 10_000 }, async () => {
  for (const value of ["relative.sock", "/tmp/with space", "/tmp/a:b", "/tmp/a\n", "/tmp/../socket", "/tmp/socket/"]) {
    assert.throws(() => validateSocketPath(value));
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-socket-")), socket = path.join(root, "sock", "server.sock");
  let listener: net.Server | undefined;
  let child: ChildProcess | undefined;
  try {
    await prepareSocketPath(socket);
    assert.equal((await stat(path.dirname(socket))).mode & 0o777, 0o700);
    await writeFile(socket, "keep me");
    await assert.rejects(prepareSocketPath(socket), /Unsafe existing socket/);
    assert.equal(await readFile(socket, "utf8"), "keep me");
    await rm(socket);
    await symlink(path.join(root, "untouched"), socket);
    await assert.rejects(prepareSocketPath(socket), /Unsafe existing socket/);
    await rm(socket);
    const outside = path.join(root, "outside"), redirected = path.join(root, "redirected");
    await mkdir(outside, { mode: 0o755 });
    await symlink(outside, redirected);
    const outsideMode = (await stat(outside)).mode;
    await assert.rejects(prepareSocketPath(path.join(redirected, "new-dir", "server.sock")), /Unsafe socket directory/);
    assert.equal((await stat(outside)).mode, outsideMode);
    await assert.rejects(stat(path.join(outside, "new-dir")));
    listener = net.createServer(); listener.listen(socket); await once(listener, "listening");
    await assert.rejects(prepareSocketPath(socket), /already in use/);
    await new Promise<void>((resolve) => listener!.close(() => resolve())); listener = undefined;
    child = spawn(process.execPath, ["-e", "require('node:net').createServer().listen(process.argv[1],()=>process.stdout.write('ready'))", socket], { stdio: ["ignore", "pipe", "ignore"] });
    await once(child.stdout!, "data");
    const died = once(child, "exit"); child.kill("SIGKILL"); await died;
    assert.ok((await stat(socket)).isSocket());
    await prepareSocketPath(socket);
    await assert.rejects(stat(socket));
  } finally {
    listener?.close();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("egress measurement makes one bounded request and treats invalid responses as unknown", async () => {
  let calls = 0;
  assert.equal(await measuredEgressIp(async (url, init) => {
    calls++; assert.equal(url, "https://api.ipify.org?format=json");
    assert.ok(init?.signal); assert.equal(init?.redirect, "error");
    return new Response('{"ip":"203.0.113.7"}');
  }), "203.0.113.7");
  assert.equal(calls, 1);
  for (const body of ['{"ip":"not-an-ip"}', '{}', 'invalid']) assert.equal(await measuredEgressIp(async () => new Response(body)), null);
  assert.equal(await measuredEgressIp(async () => { throw new Error("offline"); }), null);
  assert.equal(await measuredEgressIp(async () => new Response('{"ip":"203.0.113.7"}', { status: 503 })), null);
});

test("server refuses to replace a non-socket listen path", { timeout: 10_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-socket-refuse-")), socket = path.join(root, "server.sock");
  try {
    await writeFile(socket, "preserve");
    await assert.rejects(run(process.execPath, ["--import", "tsx", "src/server/server.ts"], {
      env: { PATH: process.env.PATH, HOME: root, HEYCLAUDE_TOKEN: "fixture-token", HEYCLAUDE_SOCKET: socket }, timeout: 5000,
    }), (error: unknown) => error instanceof Error && error.message.includes("Unsafe existing socket path"));
    assert.equal(await readFile(socket, "utf8"), "preserve");
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("login uses only the dedicated secure store while transcript and API key modes remain isolated", () => {
  assert.equal(authMode({}), "api-key");
  assert.throws(() => authMode({ HEYCLAUDE_AUTH_MODE: "guess" }));
  const env = { HEYCLAUDE_AUTH_MODE: "claude-login", CLAUDE_CONFIG_DIR: "/managed/claude-config", PATH: "/bin",
    ANTHROPIC_API_KEY: "ignored-server-key", ANTHROPIC_AUTH_TOKEN: "ignored-auth", CLAUDE_CODE_OAUTH_TOKEN: "ignored-oauth" };
  const login = sessionEnvironment(env, "/session", "ignored-client-key", undefined);
  assert.equal(login.ANTHROPIC_API_KEY, undefined);
  assert.equal(login.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(login.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(login.CLAUDE_CONFIG_DIR, "/session/.claude");
  assert.equal(login.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/managed/claude-config");
  const api = sessionEnvironment({ PATH: "/bin", CLAUDE_CONFIG_DIR: "/unrelated" }, "/other", "client-key", "http://127.0.0.1:1234");
  assert.equal(api.ANTHROPIC_API_KEY, "client-key");
  assert.equal(api.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/other/.claude");
  assert.equal(api.ANTHROPIC_BASE_URL, "http://127.0.0.1:1234");
  assert.ok(authorized("Bearer fixture", "fixture"));
  assert.ok(!authorized("Bearer wrong", "fixture"));
  assert.ok(!authorized(undefined, "fixture"));
});

test("SDK sessions disable nonessential traffic by default without inheriting server secrets or startup hooks", () => {
  for (const mode of ["api-key", "claude-login"]) {
    const env = sessionEnvironment({
      HEYCLAUDE_AUTH_MODE: mode, CLAUDE_CONFIG_DIR: "/managed/claude-config", PATH: "/bin",
      HEYCLAUDE_TOKEN: "fixture-server-token", NODE_OPTIONS: "--require /untrusted-hook",
      CLAUDE_CODE_UNRECOGNIZED_SETTING: "not-whitelisted",
    }, "/session", "fixture-client-key", "http://127.0.0.1:1234");
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.equal(env.HEYCLAUDE_TOKEN, undefined);
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.CLAUDE_CODE_UNRECOGNIZED_SETTING, undefined);
  }
  const empty = sessionEnvironment({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" }, "/session", "fixture-client-key", undefined);
  assert.equal(empty.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
});

test("the bundled CLI finds a dedicated login without copying credentials into a session", { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-login-config-"));
  try {
    const config = path.join(root, "claude-config"), home = path.join(root, "session");
    await mkdir(config); await mkdir(home);
    await writeFile(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
      accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: Date.now() + 86_400_000,
      scopes: ["user:inference", "user:profile"], subscriptionType: "max", rateLimitTier: "default_claude_max_5x",
    } }), { mode: 0o600 });
    const cli = path.resolve("node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, "claude");
    const env = sessionEnvironment({ PATH: process.env.PATH, HEYCLAUDE_AUTH_MODE: "claude-login", CLAUDE_CONFIG_DIR: config }, home, "must-not-be-used", undefined);
    const result = await run(cli, ["auth", "status", "--json"], { env: { ...env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, timeout: 10_000 });
    const status = JSON.parse(result.stdout);
    assert.equal(status.loggedIn, true);
    assert.equal(status.authMethod, "claude.ai");
    assert.equal(status.subscriptionType, "max");
    assert.ok(!result.stdout.includes("fixture-access"));
    assert.ok(!result.stdout.includes("fixture-refresh"));
    await assert.rejects(stat(path.join(home, ".claude", ".credentials.json")));
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("server bundle is deterministic, hashed and contains runtime dependencies only", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-bundle-"));
  try {
    await run(process.execPath, ["scripts/build-server.mjs", root]);
    const first = await readFile(path.join(root, "manifest.json"), "utf8");
    const manifest = JSON.parse(first);
    for (const [file, expected] of Object.entries(manifest.files)) {
      assert.equal(createHash("sha256").update(await readFile(path.join(root, file))).digest("hex"), expected);
    }
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
    assert.deepEqual(Object.keys(pkg.dependencies), ["@anthropic-ai/claude-agent-sdk", "ws", "zod"]);
    assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies);
    assert.equal(lock.packages["node_modules/tsx"], undefined);
    assert.equal(lock.packages["node_modules/typescript"], undefined);
    assert.ok(lock.packages["node_modules/@anthropic-ai/claude-agent-sdk-linux-x64"]);
    await run(process.execPath, ["scripts/build-server.mjs", root]);
    assert.equal(await readFile(path.join(root, "manifest.json"), "utf8"), first);
    await run(process.execPath, [path.resolve("scripts/build-server.mjs"), root], { cwd: path.resolve("desktop") });
    assert.equal(await readFile(path.join(root, "manifest.json"), "utf8"), first, "desktop and root builds have the same server identity");
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("managed socket is private, exposes authenticated status and refuses busy restart, including detached sessions", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hc-managed-server-"));
  let child: ChildProcess | undefined;
  let socket: WebSocket | undefined;
  const socketPath = path.join(root, ".heyclaude", "sock", "server.sock");
  const fetchSocket = (pathname: string, options: { headers?: Record<string, string>; method?: string } = {}) => new Promise<{ status: number; json(): Promise<any> }>((resolve, reject) => {
    const req = request({ socketPath, path: pathname, ...options }, (res) => {
      let body = ""; res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, json: async () => JSON.parse(body) }));
    });
    req.on("error", reject); req.end();
  });
  try {
    child = spawn(process.execPath, ["--import", "tsx", "test/fixtures/managed-offline.ts"], {
      env: { PATH: process.env.PATH, HOME: root, PORT: "0", HOST: "0.0.0.0", HEYCLAUDE_MANAGED: "1",
        HEYCLAUDE_SOCKET: socketPath, HEYCLAUDE_EGRESS: "relay", HEYCLAUDE_RUNNER_PID: String(process.pid),
        HEYCLAUDE_AUTH_MODE: "claude-login", CLAUDE_CONFIG_DIR: path.join(root, ".heyclaude", "claude-config"),
        HEYCLAUDE_TOKEN: "fixture-token", HEYCLAUDE_CONFIG_HASH: "fixture-hash", HEYCLAUDE_GRACE_SECONDS: "30",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ANTHROPIC_BASE_URL: "http://127.0.0.1:1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Managed test server startup timed out")), 10_000);
      child!.stdout!.on("data", (data) => { if (String(data).includes("heyClaude server on unix:")) { clearTimeout(timer); resolve(); } });
      child!.once("exit", () => { clearTimeout(timer); reject(new Error("Managed test server exited before startup")); });
      child!.once("error", reject);
    });
    const file = path.join(root, ".heyclaude", "run", "server.json");
    const info = parseRunInfo(JSON.parse(await readFile(file, "utf8")))!;
    assert.equal(info.port, undefined);
    assert.equal(info.socket, socketPath);
    assert.equal(info.egress, "relay");
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
    const headers = { authorization: "Bearer fixture-token" };
    assert.equal((await fetchSocket("/status")).status, 401);
    assert.equal((await fetchSocket("/netcheck")).status, 401);
    assert.equal((await fetchSocket("/netcheck", { headers: { authorization: "Bearer incorrect" } })).status, 401);
    const report = await fetchSocket("/netcheck", { headers });
    assert.equal(report.status, 200);
    assert.equal((await report.json()).level, "一致");
    const status = await (await fetchSocket("/status", { headers })).json() as any;
    assert.equal(status.sessions, 0);
    assert.equal(status.authMode, "claude-login");
    assert.equal(status.configHash, "fixture-hash");
    assert.equal(status.pid, process.pid);
    assert.equal(status.serverPid, child.pid);
    assert.equal(status.egressIp, "203.0.113.9");
    socket = new WebSocket("ws://localhost", { createConnection: () => net.createConnection(socketPath) });
    await once(socket, "open");
    const ready = once(socket, "message");
    socket.send(JSON.stringify({ type: "hello", token: "fixture-token", apiKey: "", workspace: { root, platform: "darwin", shell: "/bin/sh" } }));
    const initial = JSON.parse(String((await ready)[0]));
    assert.equal(initial.type, "ready");
    assert.equal((await fetchSocket("/shutdown", { method: "POST", headers })).status, 409);
    const closed = once(socket, "close");
    socket.terminate(); await closed;
    assert.equal((await fetchSocket("/shutdown", { method: "POST", headers })).status, 409);
    socket = new WebSocket("ws://localhost", { createConnection: () => net.createConnection(socketPath) });
    await once(socket, "open");
    const attached = once(socket, "message");
    socket.send(JSON.stringify({ type: "hello", token: "fixture-token", apiKey: "", workspace: { root, platform: "darwin", shell: "/bin/sh" },
      resume: { sessionId: initial.sessionId, secret: initial.secret, lastSeq: initial.seq } }));
    assert.equal(JSON.parse(String((await attached)[0])).type, "ready");
    const ended = once(socket, "close");
    socket.send(JSON.stringify({ type: "close_session" }));
    await ended;
    const exited = once(child, "exit");
    assert.equal((await fetchSocket("/shutdown", { method: "POST", headers })).status, 200);
    await exited;
    await assert.rejects(stat(file));
    await assert.rejects(stat(socketPath));
  } finally {
    socket?.terminate();
    if (child && child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
