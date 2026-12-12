// Issue #23 item 6: guards for what this server relies on in the Agent SDK and its bundled Claude Code CLI beyond
// (or against) the published types. Each test names the dependency and its paragraph in docs/details.md. When the SDK
// is upgraded these fail here first, with the integration tests to re-run, instead of relying on someone to remember.
//
// Offline and fast: no CLI or SDK subprocess is started and no API is called. SDK behaviour is exercised through a fake
// Claude Code process (`spawnClaudeCodeProcess`) that answers the SDK's control requests in memory; the native CLI
// binary is only read once, as bytes, for identifiers (hits are never printed, only the missing ones).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_TOOL_NAMES, LEGACY_TOOL_NAME_ALIASES, createSdkMcpServer, getSessionMessages, query, tool,
  type CanUseTool, type Options, type Query, type SDKMessage, type SdkMcpToolDefinition, type SpawnOptions, type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { SDK_RESULT_CHARS } from "../src/limits.js";
import { sessionEnvironment } from "../src/server/managed.js";
import { TranscriptStore } from "../src/server/session-state.js";
import { nativeSideQuestion, syntheticFailure } from "../src/server/side-question.js";
import { INTERACTION_TOOLS, SERVER_TOOLS } from "../src/server/subagents.js";
import { contextSummary } from "../src/server/usage.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromRoot = createRequire(path.join(ROOT, "package.json"));
const SDK_DIR = path.dirname(requireFromRoot.resolve("@anthropic-ai/claude-agent-sdk")); // sdk.mjs; package.json is not exported

/** The versions every guard below was checked against. Change them only after re-running the listed tests. */
const VERIFIED_SDK = "0.3.322";
const VERIFIED_CLI = "2.1.322";

const read = (file: string) => readFileSync(file, "utf8");
const SDK_PKG = JSON.parse(read(path.join(SDK_DIR, "package.json"))) as { version: string; claudeCodeVersion?: string };
const MANIFEST = JSON.parse(read(path.join(SDK_DIR, "manifest.json"))) as { version: string; platforms: Record<string, { checksum: string; size: number }> };
const SDK_DTS = read(path.join(SDK_DIR, "sdk.d.ts"));
const SRC = (file: string) => read(path.join(ROOT, "src", file));
const SERVER_TS = SRC("server/server.ts");

type Guard = { doc: string; tests: string[] };
const GUARD = {
  secureStorage: { doc: "“SDK 兼容性”中的“认证和审批”", tests: ["test/managed-server.test.ts（the bundled CLI finds a dedicated login …）"] },
  autoModeVerdict: { doc: "“SDK 兼容性”中的“认证和审批”",
    tests: ["（没有用真实 SDK 打开 HEYCLAUDE_NATIVE_AUTO 的集成测试）test/server-permissions.test.ts 的 SCENARIO_NATIVE_PROBE，并在 HEYCLAUDE_NATIVE_AUTO=1 下手工核对 tool_call.autoModeVerdict"] },
  toolUseId: { doc: "“SDK 兼容性”中的“子任务和输出”",
    tests: ["test/server-agent.test.ts", "test/server-cancel.test.ts", "test/server-permissions.test.ts", "test/subagents.test.ts"] },
  resultSize: { doc: "“SDK 兼容性”中的“子任务和输出”", tests: ["test/server-agent.test.ts（大文件分页、没有 <persisted-output>）"] },
  layout: { doc: "“SDK 兼容性”中的“会话恢复”",
    tests: ["test/server-resume.test.ts", "test/server-fork.test.ts", "test/server-lifecycle.test.ts", "test/session-state.test.ts"] },
  queue: { doc: "“SDK 兼容性”中的“会话恢复”", tests: ["test/server-agent.test.ts（第二个测试：user message IDs, appended messages, interrupts …）"] },
  display: { doc: "“SDK 兼容性”中的“会话恢复”", tests: ["test/server-display.test.ts", "test/usage.test.ts"] },
  fork: { doc: "“SDK 兼容性”中的“会话恢复”", tests: ["test/server-fork.test.ts", "test/server-resume.test.ts"] },
  agentTools: { doc: "“SDK 兼容性”中的“子任务和输出”", tests: ["test/server-agent.test.ts", "test/subagents.test.ts", "test/server-permissions.test.ts"] },
  classifier: { doc: "“SDK 兼容性”中的“认证和审批”", tests: ["test/permissions.test.ts", "desktop/test/session.test.ts"] },
  skippable: { doc: "“SDK 兼容性”中的“子任务和输出”", tests: ["test/server-agent.test.ts（第二个测试的 skipped questions）"] },
  sideQuestion: { doc: "“SDK 兼容性”中的“旁路问题”",
    tests: ["test/server-side-question.test.ts（真实 SDK 和 CLI：请求形状、不执行工具、记录不变、取消、费用归属）", "test/side-question.test.ts", "desktop/test/side-question.test.ts"] },
} satisfies Record<string, Guard>;

const rerun = (g: Guard) => `升级 SDK 后须重跑 ${g.tests.join("、")}，并按 docs/details.md ${g.doc} 重新核对；核对通过再改本文件的 VERIFIED_SDK / VERIFIED_CLI。`;
const gone = (what: string, g: Guard) => `${what}。这是我们依赖的非公开或类型外行为，SDK/CLI 可能已改掉它。${rerun(g)}`;
const official = (what: string, g: Guard) =>
  `好消息：${what}。SDK 可能把它正式化了——去把 src/server/ 的代码改用正式接口，更新 docs/details.md ${g.doc}，再改这里的断言。`;

/** Last step of every guard: the versions are the ones the paragraph was checked against. */
function pinVersions(g: Guard) {
  assert.equal(SDK_PKG.version, VERIFIED_SDK, `@anthropic-ai/claude-agent-sdk 现在是 ${SDK_PKG.version}，核对时是 ${VERIFIED_SDK}。${rerun(g)}`);
  assert.equal(SDK_PKG.claudeCodeVersion, VERIFIED_CLI, `SDK 自带的 Claude Code 现在是 ${SDK_PKG.claudeCodeVersion}，核对时是 ${VERIFIED_CLI}。${rerun(g)}`);
  assert.equal(MANIFEST.version, VERIFIED_CLI, `SDK manifest.json 的 CLI 版本是 ${MANIFEST.version}，核对时是 ${VERIFIED_CLI}。${rerun(g)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The native CLI: found the way the SDK finds it (per platform/arch, glibc or musl on Linux), read once for everything.

/** Every identifier any guard looks for in the binary, so the ~300 MB file is streamed a single time. */
const CLI_NEEDLES = {
  secureStorage: ["CLAUDE_SECURESTORAGE_CONFIG_DIR", "process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR"],
  autoModeVerdict: ["autoModeVerdictTools", "claudecode/autoModeVerdict"],
  toolUseId: ['"claudecode/toolUseId"', "notifications/cancelled", '"remote-cancel"'],
  resultSize: ['"anthropic/maxResultSizeChars"'],
  layout: ['replace(/[^a-zA-Z0-9]/g,"-")'],
  queue: ['"command_lifecycle"', '"msg_lifecycle_v1"', '"interrupt_cancel_queued_v1"', "cancel_queued", "queued_turn_count", "user_message_uuids"],
  display: ["get_context_usage", '"autocompact_buffer"', "set_model", "apply_flag_settings", "effortLevel"],
  fork: ["resume-session-at", "fork-session", "can only be used with --continue or --resume if --fork-session is also specified", "No message found with message.uuid of", "CLAUDE_CODE_TMPDIR", "process.env.CLAUDE_CODE_TMPDIR"],
  agentTools: ["perTaskStopAffordance", "CLAUDE_CODE_ENABLE_TASKS"],
  classifier: ["classifier_approvable"],
  skippable: ['"ask_user_question_unanswered_v1"'],
  // The control request, its progress message, the reminder Claude Code puts before the question, the placeholder that
  // closes an unfinished tool call in the side request, the two fixed openings of a `synthetic` reply, and the refusal
  // Claude Code gives every tool call of a side question (its own permission check for that request: always deny).
  sideQuestion: ['"side_question"', "control_request_progress", "This is a side question from the user", "You have NO tools available",
    "No result yet", "The model tried to call ", "(API error: ", "Side questions cannot use tools", 'querySource:"side_question"'],
} satisfies Partial<Record<keyof typeof GUARD, string[]>>;

type NativeCli = { key: string; binary: string; version: string };
function findNativeCli(): NativeCli | undefined {
  const requireFromSdk = createRequire(path.join(SDK_DIR, "package.json"));
  const keys = process.platform === "linux" ? [`linux-${process.arch}`, `linux-${process.arch}-musl`] : [`${process.platform}-${process.arch}`];
  for (const key of keys) {
    let pkg: string;
    try { pkg = requireFromSdk.resolve(`@anthropic-ai/claude-agent-sdk-${key}/package.json`); } catch { continue; }
    const binary = path.join(path.dirname(pkg), process.platform === "win32" ? "claude.exe" : "claude");
    if (existsSync(binary)) return { key, binary, version: (JSON.parse(read(pkg)) as { version: string }).version };
  }
  return undefined;
}
const NATIVE = findNativeCli();
const NO_NATIVE = `没有找到本平台（${process.platform}-${process.arch}）的 @anthropic-ai/claude-agent-sdk-* 原生包，跳过 CLI 二进制检查；sdk.mjs / sdk.d.ts 的检查照常运行`;

let scan: Promise<{ missing: Set<string>; sha256: string }> | undefined;
/** Streams the binary once: SHA-256 plus every needle, with an overlap so a needle split across chunks is found. */
function scanCli(binary: string) {
  scan ??= (async () => {
    const needles = [...new Set(Object.values(CLI_NEEDLES).flat())];
    const bytes = new Map(needles.map((n) => [n, Buffer.from(n, "utf8")]));
    const missing = new Set(needles);
    const overlap = Math.max(...[...bytes.values()].map((b) => b.length)) - 1;
    const hash = createHash("sha256");
    let tail = Buffer.alloc(0);
    for await (const chunk of createReadStream(binary, { highWaterMark: 8 << 20 }) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      if (!missing.size) continue;
      const window = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      for (const n of missing) if (window.includes(bytes.get(n)!)) missing.delete(n);
      tail = Buffer.from(window.subarray(Math.max(0, window.length - overlap)));
    }
    return { missing, sha256: hash.digest("hex") };
  })();
  return scan;
}

/**
 * The CLI binary still contains these identifiers. A subtest, so that without a native package only this part is
 * reported as skipped (with the reason) while the sdk.mjs / sdk.d.ts checks of the parent still count.
 */
async function cliHas(t: TestContext, item: keyof typeof CLI_NEEDLES, g: Guard) {
  await t.test(`原生 CLI 二进制里仍有 ${CLI_NEEDLES[item].join("、")}`, async (st) => {
    if (!NATIVE) { st.skip(NO_NATIVE); return; }
    const { missing } = await scanCli(NATIVE.binary);
    const absent = CLI_NEEDLES[item].filter((n) => missing.has(n));
    assert.deepEqual(absent, [], gone(`原生 CLI（${NATIVE.key}）里找不到 ${absent.map((n) => JSON.stringify(n)).join("、")}`, g));
  });
}

/** Our own code still uses the dependency; if someone removes the use, update this guard and docs/details.md too. */
function weUse(source: string, file: string, patterns: Array<string | RegExp>, g: Guard) {
  for (const p of patterns) {
    const ok = typeof p === "string" ? source.includes(p) : p.test(source);
    assert.ok(ok, `src/${file} 里已经没有 ${String(p)}：用法删了的话，同时删掉这条守卫，并更新 docs/details.md ${g.doc}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// A fake Claude Code process: the SDK writes NDJSON control requests to its stdin, we answer on its stdout.

type Frame = { type: string; request_id?: string; request?: { subtype: string; [k: string]: unknown }; response?: any; [k: string]: unknown };
/** Returned by a FakeCli answer to leave the control request unanswered (a request still being worked on). */
const HOLD = Symbol("no response yet");
class FakeCli {
  spawned?: SpawnOptions;
  readonly frames: Frame[] = [];
  private waiters: Array<{ match: (f: Frame) => boolean; resolve: (f: Frame) => void }> = [];
  private stdout = new PassThrough();
  /** Answers per control-request subtype; anything else gets an empty success. */
  constructor(private answers: Record<string, (request: Record<string, unknown>) => unknown> = {}) {}

  spawn = (options: SpawnOptions): SpawnedProcess => {
    this.spawned = options;
    const stdin = new PassThrough();
    let buffered = "";
    stdin.on("data", (data: Buffer) => {
      buffered += data.toString("utf8");
      for (let i = buffered.indexOf("\n"); i >= 0; i = buffered.indexOf("\n")) {
        const line = buffered.slice(0, i).trim();
        buffered = buffered.slice(i + 1);
        if (line) this.receive(JSON.parse(line) as Frame);
      }
    });
    const events = new EventEmitter();
    const exit = () => {
      if (child.exitCode !== null) return;
      child.exitCode = 0;
      this.stdout.end();
      setImmediate(() => events.emit("exit", 0, null));
    };
    const child = Object.assign(events, {
      stdin, stdout: this.stdout, killed: false, exitCode: null as number | null,
      kill: () => { child.killed = true; exit(); return true; },
    });
    stdin.on("finish", exit); // like the CLI: input closed, so it exits (close() then needs no grace period)
    return child as unknown as SpawnedProcess;
  };

  private receive(frame: Frame) {
    this.frames.push(frame);
    for (const w of [...this.waiters]) if (w.match(frame)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(frame); }
    if (frame.type === "control_request" && frame.request) {
      const answer = this.answers[frame.request.subtype]?.(frame.request) ?? {};
      if (answer === HOLD) return;
      this.send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: answer } });
    }
  }

  send(frame: Record<string, unknown>) { this.stdout.write(`${JSON.stringify(frame)}\n`); }

  /** The first frame (already received or still to come) that matches. */
  next(match: (f: Frame) => boolean, what: string, timeoutMs = 3000): Promise<Frame> {
    const seen = this.frames.find(match);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fake CLI: no ${what} within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.push({ match, resolve: (f) => { clearTimeout(timer); resolve(f); } });
    });
  }
  request(subtype: string) { return this.next((f) => f.type === "control_request" && f.request?.subtype === subtype, `control_request ${subtype}`); }
  reply(requestId: string) { return this.next((f) => f.type === "control_response" && f.response?.request_id === requestId, `control_response ${requestId}`); }
}

const INIT_ANSWER = { commands: [], agents: [], output_style: "default", available_output_styles: [], account: {},
  models: [{ value: "default", displayName: "Default", description: "guard model", supportedEffortLevels: ["low", "high"] }] };

/** A query() wired to a fake CLI. The prompt never yields: nothing is sent to any model. */
function fakeQuery(options: Partial<Options>, answers: ConstructorParameters<typeof FakeCli>[0] = {}) {
  const cli = new FakeCli({ initialize: () => INIT_ANSWER, ...answers });
  async function* prompt(): AsyncGenerator<never> { await new Promise(() => {}); }
  const q = query({ prompt: prompt(), options: {
    // A path, not a lookup: the fake spawner never runs it, so CI without a native package works the same.
    pathToClaudeCodeExecutable: path.join(os.tmpdir(), "heyclaude-sdk-guard-never-run", "claude"),
    settingSources: [], stderr: () => {}, env: { PATH: process.env.PATH }, ...options, spawnClaudeCodeProcess: cli.spawn,
  } });
  return { q, cli };
}
async function closeQuery(q: Query) { q.close(); await new Promise((resolve) => setImmediate(resolve)); }

const SESSION = "5e0f1c2a-7b3d-4e5f-8a9b-0c1d2e3f4a5b";
const FORK_ID = "6f1a2b3c-8c4d-4f60-9bac-1d2e3f4a5b6c";
const AT = "7a2b3c4d-9d5e-4a71-8cbd-2e3f4a5b6c7d";

// ---------------------------------------------------------------------------------------------------------------

test("版本钉：SDK 0.3.322 / 自带 CLI 2.1.322，原生二进制就是 manifest 里那一份（docs/details.md 各段“升级 SDK 时须重新核对”）", async (t) => {
  const lock = JSON.parse(read(path.join(ROOT, "package-lock.json"))) as { packages: Record<string, { version?: string }> };
  const all = [...new Set(Object.values(GUARD).flatMap((g) => g.tests))];
  const everything: Guard = { doc: "里所有写着 SDK 0.3.322 / CLI 2.1.322 的段落", tests: all };
  assert.equal(lock.packages["node_modules/@anthropic-ai/claude-agent-sdk"]?.version, VERIFIED_SDK, `package-lock.json 锁定的 SDK 不是 ${VERIFIED_SDK}。${rerun(everything)}`);
  pinVersions(everything);
  await t.test("原生包版本与 SHA-256 和 SDK manifest 一致", async (st) => {
    if (!NATIVE) { st.skip(NO_NATIVE); return; }
    assert.equal(NATIVE.version, VERIFIED_SDK, `原生包 claude-agent-sdk-${NATIVE.key} 是 ${NATIVE.version}，和 SDK ${VERIFIED_SDK} 不配套。${rerun(everything)}`);
    const expected = MANIFEST.platforms[NATIVE.key];
    assert.ok(expected, `manifest.json 里没有平台 ${NATIVE.key}`);
    const { sha256 } = await scanCli(NATIVE.binary);
    assert.equal(sha256, expected.checksum, `原生 CLI（${NATIVE.key}）的 SHA-256 与 SDK manifest（CLI ${MANIFEST.version}）不符：装的不是核对过的那份二进制。${rerun(everything)}`);
  });
});

test("1. CLAUDE_SECURESTORAGE_CONFIG_DIR 只选凭据目录（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.secureStorage;
  // Our side: login mode points only the secure store at the dedicated login; transcripts stay per session.
  const login = sessionEnvironment({ HEYCLAUDE_AUTH_MODE: "claude-login", CLAUDE_CONFIG_DIR: "/login", PATH: "/bin" }, "/s", "k", undefined);
  assert.equal(login.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/login", gone("sessionEnvironment 不再把凭据目录设为登录目录", g));
  assert.equal(login.CLAUDE_CONFIG_DIR, path.join("/s", ".claude"));
  // The SDK passes options.env through to the CLI process unchanged (it only fills the variable itself on win32).
  const { q, cli } = fakeQuery({ env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: "/s/.claude", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/login" } });
  try {
    await q.supportedModels();
    assert.equal(cli.spawned?.env.CLAUDE_SECURESTORAGE_CONFIG_DIR, "/login", gone("SDK 不再把 env.CLAUDE_SECURESTORAGE_CONFIG_DIR 原样交给 CLI", g));
    assert.equal(cli.spawned?.env.CLAUDE_CONFIG_DIR, "/s/.claude");
  } finally { await closeQuery(q); }
  assert.ok(!SDK_DTS.includes("CLAUDE_SECURESTORAGE_CONFIG_DIR"), official("sdk.d.ts 里出现了 CLAUDE_SECURESTORAGE_CONFIG_DIR", g));
  weUse(SRC("server/managed.ts"), "server/managed.ts", ["CLAUDE_SECURESTORAGE_CONFIG_DIR: login ? env.CLAUDE_CONFIG_DIR"], g);
  await cliHas(t, "secureStorage", g);
  pinVersions(g);
});

test("2. MCP server 配置上的非公开字段 autoModeVerdictTools（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.autoModeVerdict;
  const local = createSdkMcpServer({ name: "local", version: "0.1.0", tools: [] });
  Object.assign(local, { autoModeVerdictTools: ["mcp__local__bash", "mcp__local__read_file"] }); // as server.ts does
  const { q, cli } = fakeQuery({ mcpServers: { local } });
  try {
    const init = await cli.request("initialize");
    const configs = init.request!.sdkMcpServerConfigs as Record<string, { autoModeVerdictTools?: unknown }> | undefined;
    assert.deepEqual(configs?.local?.autoModeVerdictTools, ["mcp__local__bash", "mcp__local__read_file"],
      gone("SDK 不再把 server 配置上的 autoModeVerdictTools 放进 initialize 的 sdkMcpServerConfigs", g));
  } finally { await closeQuery(q); }
  assert.ok(!/autoModeVerdictTools\??:/.test(SDK_DTS), official("sdk.d.ts 声明了 autoModeVerdictTools 字段", g));
  weUse(SERVER_TS, "server/server.ts", [/Object\.assign\(local, \{ autoModeVerdictTools:/, '"claudecode/autoModeVerdict"'], g);
  await cliHas(t, "autoModeVerdict", g);
  pinVersions(g);
});

test("3. MCP 回调的 extra._meta[\"claudecode/toolUseId\"] 和 extra.signal（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.toolUseId;
  let extra: { _meta?: Record<string, unknown>; signal?: unknown } | undefined;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const local = createSdkMcpServer({ name: "local", version: "0.1.0", tools: [
    tool("probe", "guard", { a: z.string() }, async (_args, e) => { extra = e as typeof extra; await held; return { content: [{ type: "text", text: "ok" }] }; }),
  ] });
  const { q, cli } = fakeQuery({ mcpServers: { local } });
  try {
    await cli.request("initialize");
    cli.send({ type: "control_request", request_id: "call-1", request: { subtype: "mcp_message", server_name: "local",
      message: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "probe", arguments: { a: "x" }, _meta: { "claudecode/toolUseId": "toolu_guard" } } } } });
    for (let i = 0; i < 200 && !extra; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(extra, "工具处理函数没有被调用");
    assert.equal(extra._meta?.["claudecode/toolUseId"], "toolu_guard", gone("SDK 的 MCP 回调里 extra._meta 不再带 params._meta 的 claudecode/toolUseId", g));
    assert.ok(extra.signal instanceof AbortSignal, gone("SDK 的 MCP 回调里 extra.signal 不再是 AbortSignal", g));
    const signal = extra.signal as AbortSignal;
    assert.equal(signal.aborted, false);
    // How the CLI cancels a running MCP call: an MCP cancellation notification for that request ID.
    cli.send({ type: "control_request", request_id: "cancel-1", request: { subtype: "mcp_message", server_name: "local",
      message: { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "remote-cancel" } } } });
    for (let i = 0; i < 200 && !signal.aborted; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(signal.aborted, true, gone("notifications/cancelled 不再中止 extra.signal", g));
    assert.equal(String(signal.reason), "remote-cancel");
  } finally { release(); await closeQuery(q); }
  assert.match(SDK_DTS, /handler: \(args: InferShape<Schema>, extra: unknown\) => Promise<CallToolResult>/,
    official("sdk.d.ts 不再把工具处理函数的 extra 声明为 unknown", g));
  weUse(SRC("server/subagents.ts"), "server/subagents.ts", ['_meta?.["claudecode/toolUseId"]'], g);
  weUse(SERVER_TS, "server/server.ts", [/\(extra as \{ signal\?: AbortSignal \} \| undefined\)\?\.signal/, 'signal?.addEventListener("abort"'], g);
  await cliHas(t, "toolUseId", g);
  pinVersions(g);
});

test("4. 工具定义上的 _meta[\"anthropic/maxResultSizeChars\"]（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.resultSize;
  const definitions: SdkMcpToolDefinition<any>[] = [tool("probe", "guard", { a: z.string() }, async () => ({ content: [] }))];
  const local = createSdkMcpServer({ name: "local", version: "0.1.0", // the same spread server.ts applies to localTools
    tools: definitions.map((definition) => ({ ...definition, _meta: { ...definition._meta, "anthropic/maxResultSizeChars": SDK_RESULT_CHARS } })) });
  const { q, cli } = fakeQuery({ mcpServers: { local } });
  try {
    const init = await cli.request("initialize");
    const manifests = init.request!.sdkMcpServerManifests as Record<string, { toolsListResult?: { tools?: Array<{ _meta?: Record<string, unknown> }> } }> | undefined;
    assert.equal(manifests?.local?.toolsListResult?.tools?.[0]?._meta?.["anthropic/maxResultSizeChars"], SDK_RESULT_CHARS,
      gone("initialize 的工具清单不再带工具定义的 _meta", g));
    cli.send({ type: "control_request", request_id: "list-1", request: { subtype: "mcp_message", server_name: "local", message: { jsonrpc: "2.0", id: 1, method: "tools/list" } } });
    const reply = await cli.reply("list-1");
    assert.equal(reply.response.response.mcp_response.result.tools[0]._meta["anthropic/maxResultSizeChars"], SDK_RESULT_CHARS,
      gone("tools/list 不再带工具定义的 _meta", g));
  } finally { await closeQuery(q); }
  assert.ok(!SDK_DTS.includes("maxResultSizeChars"), official("sdk.d.ts 里出现了 maxResultSizeChars", g));
  weUse(SERVER_TS, "server/server.ts", ['"anthropic/maxResultSizeChars": SDK_RESULT_CHARS'], g);
  await cliHas(t, "resultSize", g);
  pinVersions(g);
});

test("5. 原生记录目录布局 CLAUDE_CONFIG_DIR/projects/<编码后的 cwd>/<sessionId>.jsonl（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.layout;
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "heyclaude-sdk-guard-")));
  const saved = process.env.CLAUDE_CONFIG_DIR;
  try {
    const store = new TranscriptStore(path.join(root, "sessions"));
    const { record } = store.create({ root: "/guard", platform: process.platform, shell: "/bin/sh" });
    const home = store.directory(record.sessionId);
    const env = sessionEnvironment({ PATH: "/bin" }, home, "k", undefined);
    const cwd = path.join(home, "work"); // server.ts start(): cwd: scratch = <home>/work
    // Where Claude Code writes it: replace every non-alphanumeric of the cwd with "-" (cwds this short are not hashed).
    const file = path.join(env.CLAUDE_CONFIG_DIR!, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${record.sessionId}.jsonl`);
    mkdirSync(path.dirname(file), { recursive: true });
    const at = new Date().toISOString();
    const entry = (type: string, uuid: string, parentUuid: string | null, message: unknown) =>
      JSON.stringify({ type, uuid, parentUuid, isSidechain: false, sessionId: record.sessionId, cwd, timestamp: at, message });
    writeFileSync(file, [entry("user", AT, null, { role: "user", content: "guard" }),
      entry("assistant", FORK_ID, AT, { role: "assistant", content: [{ type: "text", text: "ok" }] })].join("\n") + "\n");
    // Our side finds it.
    assert.equal(store.transcriptFile(record.sessionId), file, "TranscriptStore.transcriptFile 找不到 <home>/.claude/projects/*/<id>.jsonl");
    // The SDK's own reader, given the session's CLAUDE_CONFIG_DIR and cwd, looks in exactly that place (it shares the
    // CLI's path code); a different cwd is a different folder, so the encoding really is what is checked here.
    process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
    const messages = await getSessionMessages(record.sessionId, { dir: cwd });
    assert.equal(messages.length, 2, gone(`SDK 在 CLAUDE_CONFIG_DIR/projects/${path.basename(path.dirname(file))}/ 下找不到记录：目录编码或布局变了`, g));
    mkdirSync(path.join(home, "elsewhere"));
    assert.equal((await getSessionMessages(record.sessionId, { dir: path.join(home, "elsewhere") })).length, 0);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  }
  weUse(SRC("server/session-state.ts"), "server/session-state.ts", ['path.join(this.directory(sessionId), ".claude", "projects")', "`${native}.jsonl`"], g); // issue #65: native = the current Claude Code session ID
  weUse(SRC("server/managed.ts"), "server/managed.ts", ['CLAUDE_CONFIG_DIR: path.join(home, ".claude")'], g);
  weUse(SERVER_TS, "server/server.ts", ['const scratch = path.join(home, "work")'], g);
  // The CLI's resume search across every projects/ subdirectory (what a fork's copy relies on) is not checked here.
  await cliHas(t, "layout", g);
  pinVersions(g);
});

test("6. #17 排队：command_lifecycle、interrupt({ cancelQueued })、queued_turn_count、user_message_uuids（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.queue;
  // Types: interrupt() takes no argument and command_lifecycle is not a declared message. Both are relied on anyway.
  assert.match(SDK_DTS, /\binterrupt\(\): Promise<SDKControlInterruptResponse \| undefined>;/,
    official("sdk.d.ts 的 interrupt() 现在有参数了", g) + "（server.ts 的 stopTurn 强转可以去掉）");
  assert.ok(!/['"]command_lifecycle['"]/.test(SDK_DTS), official("sdk.d.ts 里有了 'command_lifecycle' 消息类型", g) + "（server.ts 的 raw 强转可以去掉）");
  assert.ok(!SDK_DTS.includes("msg_lifecycle_v1"), official("sdk.d.ts 文档里出现了 msg_lifecycle_v1", g));
  assert.match(SDK_DTS, /queued_turn_count\?: number;/, gone("sdk.d.ts 不再声明 result.queued_turn_count", g));
  assert.match(SDK_DTS, /user_message_uuids\?: string\[\];/, gone("sdk.d.ts 不再声明 user_message_uuids", g));
  assert.match(SDK_DTS, /'interrupt_cancel_queued_v1' = the interrupt control_request honors cancel_queued:true/, gone("sdk.d.ts 不再说明 interrupt_cancel_queued_v1", g));

  const { q, cli } = fakeQuery({}, { interrupt: () => ({ still_queued: [], cancelled: ["11111111-2222-4333-8444-555555555555"] }) });
  const seen: SDKMessage[] = [];
  const reading = (async () => { for await (const m of q) seen.push(m); })().catch(() => {});
  try {
    await cli.request("initialize");
    // Implementation: the undeclared argument is forwarded as the control request's cancel_queued.
    const stop = q.interrupt.bind(q) as (options?: { cancelQueued?: boolean }) => ReturnType<Query["interrupt"]>;
    const receipt = await stop({ cancelQueued: true });
    const request = cli.frames.find((f) => f.request?.subtype === "interrupt")!;
    assert.equal(request.request!.cancel_queued, true, gone("interrupt({ cancelQueued: true }) 不再转发为控制请求的 cancel_queued: true", g));
    assert.deepEqual(receipt?.cancelled, ["11111111-2222-4333-8444-555555555555"], gone("interrupt 的回执不再带 cancelled", g));
    await stop();
    const plain = cli.frames.filter((f) => f.request?.subtype === "interrupt")[1];
    assert.equal(plain?.request?.cancel_queued, undefined);
    // The SDK hands the CLI's undeclared command_lifecycle frames and the result's queue fields through unchanged.
    cli.send({ type: "system", subtype: "init", session_id: SESSION, uuid: AT, capabilities: ["msg_lifecycle_v1", "interrupt_cancel_queued_v1"],
      model: "default", tools: [], mcp_servers: [], permissionMode: "default", slash_commands: [], apiKeySource: "none", cwd: "/", output_style: "default" });
    cli.send({ type: "command_lifecycle", command_uuid: "11111111-2222-4333-8444-555555555555", state: "started", session_id: SESSION, uuid: FORK_ID });
    cli.send({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 1, duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0,
      usage: {}, modelUsage: {}, permission_denials: [], session_id: SESSION, uuid: "8b3c4d5e-ae6f-4b82-9dce-3f4a5b6c7d8e",
      queued_turn_count: 2, user_message_uuids: ["11111111-2222-4333-8444-555555555555"] });
    for (let i = 0; i < 200 && !seen.some((m) => m.type === "result"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    const raw = seen as unknown as Array<Record<string, unknown>>;
    const init = raw.find((m) => m.type === "system" && m.subtype === "init");
    assert.deepEqual(init?.capabilities, ["msg_lifecycle_v1", "interrupt_cancel_queued_v1"], gone("SDK 不再透传 system/init 的 capabilities", g));
    const lifecycle = raw.find((m) => m.type === "command_lifecycle");
    assert.ok(lifecycle, gone("SDK 不再把 CLI 的 command_lifecycle 消息交给 query() 的迭代器", g));
    assert.equal(lifecycle.command_uuid, "11111111-2222-4333-8444-555555555555");
    assert.equal(lifecycle.state, "started");
    const result = raw.find((m) => m.type === "result");
    assert.equal(result?.queued_turn_count, 2, gone("result 不再带 queued_turn_count", g));
    assert.deepEqual(result?.user_message_uuids, ["11111111-2222-4333-8444-555555555555"], gone("result 不再带 user_message_uuids", g));
  } finally { await closeQuery(q); await reading; }
  weUse(SERVER_TS, "server/server.ts", ['raw.type === "command_lifecycle"', 'cliCapabilities.has("msg_lifecycle_v1")', 'cliCapabilities.has("interrupt_cancel_queued_v1")',
    "{ cancelQueued: true }", "m.queued_turn_count", "raw.user_message_uuids"], g);
  await cliHas(t, "queue", g);
  pinVersions(g);
});

test("7. #18 getContextUsage({ detail: \"summary\" })、autocompact_buffer、setModel、applyFlagSettings({ effortLevel })、supportedModels（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.display;
  assert.match(SDK_DTS, /getContextUsage\(opts\?: \{\s*detail\?: 'summary' \| 'full';\s*\}\)/, gone("sdk.d.ts 的 getContextUsage 不再接受 detail: 'summary'", g));
  assert.match(SDK_DTS, /'autocompact_buffer'/, gone("sdk.d.ts 的上下文类别里没有 'autocompact_buffer' 了", g));
  assert.match(SDK_DTS, /setModel\(model\?: string\): Promise<void>;/, gone("sdk.d.ts 的 setModel 签名变了", g));
  assert.match(SDK_DTS, /applyFlagSettings\(settings: \{\s*\[K in keyof Settings\]\?: K extends 'effortLevel'/, gone("sdk.d.ts 的 applyFlagSettings 不再按 effortLevel 声明", g));
  assert.match(SDK_DTS, /supportedModels\(\): Promise<ModelInfo\[\]>;/, gone("sdk.d.ts 的 supportedModels 签名变了", g));

  const usage = { totalTokens: 50_000, maxTokens: 200_000, categories: [{ id: "messages", tokens: 40_000 }, { id: "autocompact_buffer", tokens: 33_000 }] };
  const { q, cli } = fakeQuery({}, { get_context_usage: () => usage });
  try {
    const models = await q.supportedModels();
    assert.deepEqual(models.map((m) => m.value), ["default"], gone("supportedModels() 不再取自 initialize 回执的 models", g));
    const got = await q.getContextUsage({ detail: "summary" });
    assert.equal((await cli.request("get_context_usage")).request!.detail, "summary", gone("getContextUsage 不再把 detail 发给 CLI", g));
    assert.deepEqual(contextSummary(got as Parameters<typeof contextSummary>[0]), { usedTokens: 50_000, maxTokens: 200_000, autoCompactTokens: 167_000 });
    await q.setModel("claude-guard-model");
    assert.equal((await cli.request("set_model")).request!.model, "claude-guard-model", gone("setModel 不再发 set_model 控制请求", g));
    await q.applyFlagSettings({ effortLevel: "high" });
    assert.deepEqual((await cli.request("apply_flag_settings")).request!.settings, { effortLevel: "high" }, gone("applyFlagSettings 不再原样发 settings", g));
  } finally { await closeQuery(q); }
  // setModel()'s probe request to the gateway (and its refusal) happens inside the CLI: only server-display.test.ts sees it.
  weUse(SERVER_TS, "server/server.ts", ['q.getContextUsage({ detail: "summary" })', "q.setModel(nextModel)", "q.applyFlagSettings({ effortLevel: nextEffort })", "q.supportedModels()"], g);
  weUse(SRC("server/usage.ts"), "server/usage.ts", ['c?.id === "autocompact_buffer"'], g);
  await cliHas(t, "display", g);
  pinVersions(g);
});

test("8. #21 resumeSessionAt（up to and including）、forkSession + 自定义 sessionId、CLAUDE_CODE_TMPDIR（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.fork;
  assert.match(SDK_DTS, /only resume messages up to and including the message with this UUID/, gone("sdk.d.ts 对 resumeSessionAt 的说明不再是 “up to and including”", g));
  assert.match(SDK_DTS, /Cannot be used with `continue` or `resume` unless\s*\*\s*`forkSession` is also set/, gone("sdk.d.ts 不再允许 forkSession 时自定义 sessionId", g));
  assert.ok(!SDK_DTS.includes("CLAUDE_CODE_TMPDIR"), official("sdk.d.ts 里出现了 CLAUDE_CODE_TMPDIR", g));
  // The fork's options reach the CLI as these flags, and the session environment is passed through unchanged.
  const env = sessionEnvironment({ PATH: "/bin" }, "/s", "k", undefined);
  assert.equal(env.CLAUDE_CODE_TMPDIR, path.join("/s", "tmp"));
  const { q, cli } = fakeQuery({ resume: SESSION, forkSession: true, sessionId: FORK_ID, resumeSessionAt: AT, env: { PATH: process.env.PATH, CLAUDE_CODE_TMPDIR: env.CLAUDE_CODE_TMPDIR } });
  try {
    await q.supportedModels();
    const args = cli.spawned!.args;
    for (const flag of [`--resume=${SESSION}`, "--fork-session", `--session-id=${FORK_ID}`, `--resume-session-at=${AT}`])
      assert.ok(args.includes(flag), gone(`SDK 不再给 CLI 传 ${flag.split("=")[0]}`, g));
    assert.equal(cli.spawned!.env.CLAUDE_CODE_TMPDIR, path.join("/s", "tmp"), gone("SDK 不再把 env.CLAUDE_CODE_TMPDIR 交给 CLI", g));
  } finally { await closeQuery(q); }
  // The rule server.ts follows (a custom sessionId with resume only together with forkSession) is enforced by the CLI,
  // not by sdk.mjs: its error text is among the CLI needles below.
  weUse(SERVER_TS, "server/server.ts", [/resume: forking\.resume, forkSession: true, sessionId, \.\.\.\(forking\.at \? \{ resumeSessionAt: forking\.at \}/, "{ resume: transcripts.nativeId(record) } : { sessionId }"], g);
  weUse(SRC("server/managed.ts"), "server/managed.ts", ['CLAUDE_CODE_TMPDIR: path.join(home, "tmp")'], g);
  await cliHas(t, "fork", g);
  pinVersions(g);
});

test("9a. 内置工具名 Agent（不是 Task）、TodoWrite、提问/计划工具，perTaskStopAffordance 与关闭 Task 系列开关（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.agentTools;
  const builtins = new Set<string>(BUILTIN_TOOL_NAMES);
  for (const name of [...SERVER_TOOLS, ...INTERACTION_TOOLS, "SubagentHandback"]) assert.ok(builtins.has(name), gone(`SDK 的 BUILTIN_TOOL_NAMES 里没有 ${name}`, g));
  assert.equal(LEGACY_TOOL_NAME_ALIASES.Task, "Agent", gone("SDK 不再把旧名 Task 当作 Agent 的别名", g));
  assert.ok(!builtins.has("Task"), "SDK 又有了叫 Task 的内置工具，核对子代理工具名");
  assert.match(SDK_DTS, /perTaskStopAffordance\?: boolean;/, gone("sdk.d.ts 不再有 perTaskStopAffordance 选项", g));
  const { q, cli } = fakeQuery({ perTaskStopAffordance: false });
  try {
    const init = await cli.request("initialize");
    assert.equal(init.request!.perTaskStopAffordance, false, gone("perTaskStopAffordance: false 不再进 initialize 请求", g));
  } finally { await closeQuery(q); }
  const env = sessionEnvironment({ PATH: "/bin" }, "/s", "k", undefined);
  assert.equal(env.CLAUDE_CODE_ENABLE_TASKS, "false");
  weUse(SERVER_TS, "server/server.ts", ["perTaskStopAffordance: false", "tools: [...SERVER_TOOLS, ...INTERACTION_TOOLS, HANDBACK_TOOL]"], g);
  weUse(SRC("server/managed.ts"), "server/managed.ts", ['CLAUDE_CODE_ENABLE_TASKS: "false"'], g);
  // Subagents not getting AskUserQuestion / ExitPlanMode, and ExitPlanMode dropping `plan`, happen inside the CLI:
  // only the version pin and the integration tests cover them.
  await cliHas(t, "agentTools", g);
  pinVersions(g);
});

test("9b. sdk.mjs 不把 CLI 的 classifier_approvable 交给 canUseTool（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.classifier;
  assert.match(SDK_DTS, /classifier_approvable\?: boolean;/, gone("sdk.d.ts 的权限请求不再声明 classifier_approvable", g));
  let seen: Record<string, unknown> | undefined;
  const canUseTool: CanUseTool = async (_name, input, options) => { seen = options as unknown as Record<string, unknown>; return { behavior: "allow", updatedInput: input }; };
  const { q, cli } = fakeQuery({ canUseTool });
  try {
    await cli.request("initialize");
    cli.send({ type: "control_request", request_id: "perm-1", request: { subtype: "can_use_tool", tool_name: "mcp__local__bash", input: { command: "true" },
      tool_use_id: "toolu_perm", decision_reason_type: "safetyCheck", classifier_approvable: true } });
    await cli.reply("perm-1");
    assert.ok(seen, "canUseTool 没有被调用");
    assert.equal(seen.decisionReasonType, "safetyCheck");
    assert.ok(!("classifier_approvable" in seen) && !("classifierApprovable" in seen),
      official("canUseTool 现在收到了 classifier_approvable / classifierApprovable", g) + "（src/server/permissions.ts 两种写法都读，核对字段名即可）");
  } finally { await closeQuery(q); }
  weUse(SRC("server/permissions.ts"), "server/permissions.ts", ["options.classifierApprovable ?? options.classifier_approvable"], g);
  await cliHas(t, "classifier", g);
  pinVersions(g);
});

test("9c. 提问可跳过的能力 ask_user_question_unanswered_v1（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.skippable;
  assert.match(SDK_DTS, /'ask_user_question_unanswered_v1' = an AskUserQuestion answer may set annotations\[question\]\.unanswered/,
    gone("sdk.d.ts 不再说明 ask_user_question_unanswered_v1", g));
  weUse(SERVER_TS, "server/server.ts", ['cliCapabilities.has("ask_user_question_unanswered_v1")'], g);
  await cliHas(t, "skippable", g);
  pinVersions(g);
});

test("10. 旁路问题 /btw：类型之外的 Query.askSideQuestion()、控制请求 side_question、control_cancel_request 与 control_request_progress（见 details.md 的 SDK 兼容性）", async (t) => {
  const g = GUARD.sideQuestion;
  // Not in the published types: an internal API. Its progress message is declared (and names the request).
  assert.ok(!SDK_DTS.includes("askSideQuestion"), official("sdk.d.ts 声明了 askSideQuestion()", g) + "（src/server/side-question.ts 的 nativeSideQuestion 和 NativeSideAnswer 可以换成正式类型；先核对返回值里有没有用量）");
  assert.match(SDK_DTS, /Progress for a long-running client-originated control_request \(currently only side_question\)/,
    gone("sdk.d.ts 对 control_request_progress 的说明不再是“目前只有 side_question”：别的控制请求也会发进度的话，SideQuestions.progress 不能再把每条进度都算作旁路问题的", g));
  assert.match(SDK_DTS, /subtype: 'control_request_progress';[\s\S]{0,300}status: 'started' \| 'api_retry';[\s\S]{0,200}error_status\?: number \| null;/,
    gone("sdk.d.ts 的 SDKControlRequestProgressMessage 不再有 status 'api_retry' / error_status", g));

  const ANSWER = "(guard) 回答";
  let mode: "answer" | "synthetic" | "none" | "hold" = "answer";
  const { q, cli } = fakeQuery({}, { side_question: () => mode === "hold" ? HOLD : mode === "none" ? { response: null }
    : mode === "synthetic" ? { response: "(The model tried to call mcp__local__bash instead of answering directly. Try rephrasing or ask in the main conversation.)", synthetic: true }
    : { response: ANSWER } });
  const seen: SDKMessage[] = [];
  const reading = (async () => { for await (const m of q) seen.push(m); })().catch(() => {});
  try {
    await cli.request("initialize");
    // Presence: what the server's feature detection (and so the `sideQuestion` capability) rests on.
    assert.equal(typeof (q as unknown as { askSideQuestion?: unknown }).askSideQuestion, "function",
      gone("query() 返回的对象上没有 askSideQuestion() 了：服务器不再声明 sideQuestion 能力，客户端的 /btw 会消失", g));
    const ask = nativeSideQuestion(q);
    assert.ok(ask, "nativeSideQuestion 没有认出 SDK 的 askSideQuestion");
    // The request: subtype side_question, the question as given, nothing else we did not ask for.
    assert.deepEqual(await ask("  问题 /clear  "), { response: ANSWER, synthetic: false }, gone("askSideQuestion() 的返回值不再是 { response, synthetic }", g));
    const request = cli.frames.find((f) => f.request?.subtype === "side_question")!;
    assert.deepEqual(request.request, { subtype: "side_question", question: "  问题 /clear  " }, gone("askSideQuestion(question) 不再原样发出控制请求 { subtype: \"side_question\", question }", g));
    // A reply Claude Code wrote itself is marked; the server never forwards its text (it can quote the upstream error).
    mode = "synthetic";
    const synthetic = await ask("问题");
    assert.equal(synthetic?.synthetic, true, gone("askSideQuestion() 不再把 CLI 自己写的回复标成 synthetic: true", g));
    assert.deepEqual(syntheticFailure(synthetic?.response), { error: "no_answer" });
    mode = "none";
    assert.equal(await ask("问题"), null, gone("CLI 回 response: null 时 askSideQuestion() 不再返回 null", g));
    // Cancel: an aborted signal rejects the call and tells the CLI, which then closes the model request (the closing
    // itself happens inside the CLI: test/server-side-question.test.ts sees it at the API).
    mode = "hold";
    const abort = new AbortController();
    const cancelled = ask("会被取消", { signal: abort.signal });
    const pendingRequest = await cli.next((f) => f.request?.subtype === "side_question" && f.request.question === "会被取消", "control_request side_question");
    abort.abort();
    await assert.rejects(cancelled, undefined, gone("中止 signal 后 askSideQuestion() 不再拒绝", g));
    const cancel = await cli.next((f) => f.type === "control_cancel_request" && f.request_id === pendingRequest.request_id, "control_cancel_request").catch(() => undefined);
    assert.ok(cancel, gone("中止 signal 后 SDK 不再给 CLI 发同一个 request_id 的 control_cancel_request（取消、超时、断线都靠它让 CLI 停掉请求）", g));
    // A signal already aborted sends nothing at all.
    const sent = cli.frames.length;
    await assert.rejects(ask("不会发出", { signal: abort.signal }));
    assert.equal(cli.frames.length, sent);
    // Retries of the side request arrive as system/control_request_progress on the session's own message stream.
    cli.send({ type: "system", subtype: "control_request_progress", request_id: pendingRequest.request_id, status: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1000,
      error_status: 401, uuid: "8b3c4d5e-ae6f-4b82-9dce-3f4a5b6c7d8e", session_id: SESSION });
    for (let i = 0; i < 200 && !seen.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    const progress = (seen as unknown as Array<Record<string, unknown>>).find((m) => m.type === "system" && m.subtype === "control_request_progress");
    assert.ok(progress, gone("SDK 不再把 CLI 的 control_request_progress 交给 query() 的迭代器", g));
    assert.deepEqual([progress.status, progress.error_status], ["api_retry", 401]);
    // The session ends (or the CLI exits) with a question in flight: the call rejects instead of hanging.
    const pending = ask("关闭时还没答完");
    await cli.next((f) => f.request?.subtype === "side_question" && f.request.question === "关闭时还没答完", "control_request side_question");
    q.close();
    await assert.rejects(pending, /Query closed before response received/, gone("query 关闭时，等待中的 askSideQuestion() 不再以 “Query closed before response received” 拒绝", g));
    await assert.rejects(ask("关闭之后"), undefined, gone("query 关闭后 askSideQuestion() 不再拒绝", g));
  } finally { await closeQuery(q); await reading; }
  weUse(SRC("server/side-question.ts"), "server/side-question.ts", ["askSideQuestion", 'text.startsWith("(The model tried to call ")', "/^\\(API error: (\\d{3})\\b/", 'm?.status !== "api_retry"'], g);
  weUse(SERVER_TS, "server/server.ts", ["native: () => nativeSideQuestion(q)", 'raw.subtype === "control_request_progress"', "...(side.available ? { sideQuestion: true } : {})"], g);
  // What only the CLI does (the request's tools, system prompt and cache markers; no tool execution in any permission
  // mode; nothing in the transcript; usage added to the session's totals) is not visible here: the integration test.
  await cliHas(t, "sideQuestion", g);
  pinVersions(g);
});
