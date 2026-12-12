import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { FORK_FAILED_CLOSE_CODE, send, type ClientMsg, type ServerMsg, type UserImageBlock } from "../src/protocol.js";
import { MAX_IMAGE_BYTES, MAX_USER_IMAGES } from "../src/limits.js";
import { checkUserImages, userImageFromBytes } from "../src/user-images.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
const files = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]);

test("user images: the client builds them from bytes and the server's check refuses anything else", () => {
  const image = userImageFromBytes(PNG);
  assert.deepEqual({ ...image, data: undefined }, { type: "image", data: undefined, mimeType: "image/png", width: 1, height: 1 });
  assert.deepEqual(checkUserImages([image]), [{ data: image.data, mimeType: "image/png" }]);
  assert.throws(() => userImageFromBytes(Buffer.from("not an image")), /PNG、JPEG、GIF 或 WebP/);
  assert.throws(() => userImageFromBytes(new Uint8Array(0)), /空/);
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]);
  assert.throws(() => userImageFromBytes(big), /图片太大/);
  assert.equal(checkUserImages([{ ...image, mimeType: "image/jpeg" }]), undefined, "the header decides the type, not the claim");
  assert.equal(checkUserImages([{ ...image, data: image.data + "=" }]), undefined, "non-canonical base64");
  assert.equal(checkUserImages([{ ...image, data: big.toString("base64") }]), undefined, "too large");
  assert.equal(checkUserImages(Array(MAX_USER_IMAGES + 1).fill(image)), undefined, "too many");
  const almost = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES - PNG.length - 10)]).toString("base64");
  assert.equal(checkUserImages([{ ...image, data: almost }, { ...image, data: almost }])?.length, 2, "two full-size images fit");
  assert.equal(checkUserImages([{ ...image, data: almost }, { ...image, data: almost }, image]), undefined, "the total is capped");
  assert.equal(checkUserImages([{ type: "text", text: "x" }]), undefined);
  assert.equal(checkUserImages("x"), undefined);
});

// Issue #21 against the real SDK and CLI with the loopback mock: forking with resume + forkSession + resumeSessionAt
// from a copy of the source's native transcript, and images in a user message.
test("forks start from a copy of the source transcript cut before a message, and user images reach the model", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-fork-"));
  const children: ChildProcess[] = [];
  const sockets: WebSocket[] = [];
  let proxy: http.Server | undefined;
  const start = (args: string[], env: NodeJS.ProcessEnv, pattern: RegExp) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: root, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr!.on("data", (data) => { stderr += data.toString(); });
    return new Promise<RegExpExecArray>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Test process did not start: ${stderr}`)), 10_000);
      let output = "";
      child.stdout!.on("data", (data) => {
        output += data.toString();
        const match = pattern.exec(output);
        if (match) { clearTimeout(timer); resolve(match); }
      });
      child.once("exit", () => { clearTimeout(timer); reject(new Error(`Test process exited: ${stderr}`)); });
    });
  };
  try {
    const mock = await start(["desktop/test/mock-api.mjs"], { MOCK_PORT: "0" }, /mock api on (\d+)/);
    // The user turns of each main-loop request, flattened: text blocks as text, images as "[image/png:<base64 length>]".
    const requests: string[][] = [];
    proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (req.url?.startsWith("/v1/messages") && !req.url.includes("count_tokens")) {
          const parsed = JSON.parse(body.toString());
          if ((parsed.tools ?? []).some((t: { name?: string }) => String(t.name).startsWith("mcp__local__"))) {
            requests.push((parsed.messages ?? []).filter((m: any) => m.role === "user").map((m: any) => typeof m.content === "string" ? m.content
              : m.content.map((b: any) => b.type === "text" ? b.text : b.type === "image" ? `[${b.source?.media_type}:${b.source?.data?.length}]` : `[${b.type}]`).join("|")));
          }
        }
        const upstream = http.request({ hostname: "127.0.0.1", port: Number(mock[1]), path: req.url, method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${mock[1]}` } }, (reply) => { res.writeHead(reply.statusCode ?? 500, reply.headers); reply.pipe(res); });
        upstream.on("error", () => { res.writeHead(502); res.end(); });
        upstream.end(body);
      });
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const reservation = net.createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const dataDir = path.join(root, "sessions");
    await start(["--import", "tsx", "src/server/server.ts"], {
      PORT: String(port), HEYCLAUDE_TOKEN: "test-placeholder", HEYCLAUDE_DATA_DIR: dataDir,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`,
    }, /heyClaude server on/);

    type Client = { socket: WebSocket; messages: ServerMsg[]; closed: Promise<[number, Buffer]> };
    const connect = (extra: Partial<Extract<ClientMsg, { type: "hello" }>> = {}): Client => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.push(socket);
      const messages: ServerMsg[] = [];
      const closed = once(socket, "close") as Promise<[number, Buffer]>;
      socket.on("error", () => {});
      socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
      socket.once("open", () => send(socket, { type: "hello", token: "test-placeholder", apiKey: "test-placeholder", model: "claude-sonnet-4-6",
        workspace: { root, platform: process.platform, shell: "/bin/sh" }, capabilities: { userMessageStatus: true }, ...extra }));
      return { socket, messages, closed };
    };
    const waitFor = async (client: Client, predicate: () => boolean, what: string) => {
      for (let i = 0; i < 3000 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(predicate(), `${what}: ${client.messages.map((m) => m.type === "error" ? `error(${m.message})` : m.type).join(", ")}`);
    };
    const ready = async (client: Client) => {
      await waitFor(client, () => client.messages.some((m) => m.type === "ready"), "ready");
      return client.messages.find((m): m is Extract<ServerMsg, { type: "ready" }> => m.type === "ready")!;
    };
    const turns = (client: Client) => client.messages.filter((m) => m.type === "turn_end").length;
    const say = async (client: Client, text: string, content?: UserImageBlock[]) => {
      const id = randomUUID();
      const before = turns(client);
      const sent = requests.length;
      send(client.socket, { type: "user_message", id, text, ...(content ? { content } : {}) });
      await waitFor(client, () => turns(client) > before, `turn for ${text}`);
      return { id, requests: requests.slice(sent) };
    };
    const lastRequest = (r: string[][]) => r.at(-1)!.join("\n");

    // The source: three plain messages and one with an image.
    const source = connect();
    const sourceReady = await ready(source);
    assert.equal(sourceReady.capabilities?.fork, true);
    assert.equal(sourceReady.capabilities?.userImages, true);
    const first = await say(source, "第一条消息");
    const second = await say(source, "第二条消息");
    const third = await say(source, "第三条消息");
    const image = userImageFromBytes(PNG);
    const withImage = await say(source, "看这张图", [image]);
    const seen = lastRequest(withImage.requests);
    assert.match(seen, new RegExp(`\\[image/png:${image.data.length}\\]\\|看这张图`), "the image reaches the model before the text");
    // Claude Code keeps its copy of the image in the session's own directory, not in a shared /tmp directory.
    const sourceDir = path.join(dataDir, sourceReady.sessionId);
    assert.ok(files(path.join(sourceDir, "tmp")).some((file) => file.endsWith(".png")), "image cache inside the session directory");
    // Images that fail the check are refused whole: an error, the message cancelled, nothing sent to the model.
    const badId = randomUUID();
    const sentBefore = requests.length;
    send(source.socket, { type: "user_message", id: badId, text: "这条不该发出", content: [{ ...image, mimeType: "image/gif" }] });
    // The status and the error are two frames; wait for both (issue #22: the error now carries a code).
    await waitFor(source, () => source.messages.some((m) => m.type === "user_message_status" && m.id === badId && m.state === "cancelled")
      && source.messages.some((m) => m.type === "error"), "refused images");
    assert.ok(source.messages.some((m) => m.type === "error" && m.code === "images_refused" && /images were refused/.test(m.message)));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(requests.length, sentBefore);

    const forkHello = (beforeMessageId?: string, secret = sourceReady.secret) =>
      ({ fork: { sessionId: sourceReady.sessionId, secret, ...(beforeMessageId ? { beforeMessageId } : {}) } });

    // 1. "Edit and resend" the second message: the fork keeps only what came before it.
    const edit = connect(forkHello(second.id));
    const editReady = await ready(edit);
    assert.notEqual(editReady.sessionId, sourceReady.sessionId);
    assert.notEqual(editReady.secret, sourceReady.secret, "the fork has a secret of its own");
    assert.equal(editReady.resumed, false);
    const edited = await say(edit, "改过的第二条");
    const editSeen = lastRequest(edited.requests);
    assert.match(editSeen, /第一条消息/);
    assert.doesNotMatch(editSeen, /第二条消息|第三条消息|看这张图/);
    assert.match(edited.requests.at(-1)!.at(-1)!, /改过的第二条$/);
    const editState = JSON.parse(readFileSync(path.join(dataDir, editReady.sessionId, "state.json"), "utf8"));
    assert.equal(editState.fork.source, sourceReady.sessionId);
    assert.equal(editState.fork.resume, sourceReady.sessionId);
    assert.ok(!JSON.stringify(editState).includes(sourceReady.secret) && !JSON.stringify(editState).includes(editReady.secret));
    assert.ok(existsSync(path.join(dataDir, editReady.sessionId, editState.fork.transcript)), "the source transcript was copied into the fork");
    // The source goes on unchanged, with all of its history.
    const after = await say(source, "源会话继续");
    assert.match(lastRequest(after.requests), /第三条消息[\s\S]*源会话继续/);
    assert.doesNotMatch(lastRequest(after.requests), /改过的第二条/);

    // 2. A whole-session fork keeps everything, the image included.
    const whole = connect(forkHello());
    await ready(whole);
    const wholeSeen = lastRequest((await say(whole, "整段分叉")).requests);
    assert.match(wholeSeen, /第三条消息[\s\S]*image\/png[\s\S]*源会话继续[\s\S]*整段分叉/);

    // 3. Before the first message there is nothing to keep: a plain new session.
    const empty = connect(forkHello(first.id));
    await ready(empty);
    const emptySeen = (await say(empty, "从头再来")).requests.at(-1)!;
    assert.equal(emptySeen.length, 1);
    assert.doesNotMatch(emptySeen[0], /第一条消息/);

    // 4. Refusals: an unknown message, a wrong secret, a second resume field.
    const unknown = connect(forkHello(randomUUID()));
    const [code, reason] = await unknown.closed;
    assert.equal(code, FORK_FAILED_CLOSE_CODE);
    assert.equal(reason.toString(), "fork point not found");
    const wrong = connect(forkHello(second.id, "not-the-secret"));
    assert.equal((await wrong.closed)[0], 4001);
    const both = connect({ ...forkHello(), resumeTranscript: { sessionId: sourceReady.sessionId, secret: sourceReady.secret } });
    assert.equal((await both.closed)[0], 4001);

    // 5. A fork closed before its first message has no transcript of its own: continuing it forks again from its
    // copy, even after the source's directory is gone.
    const idle = connect(forkHello(third.id));
    const idleReady = await ready(idle);
    send(idle.socket, { type: "close_session" });
    await idle.closed;
    send(source.socket, { type: "close_session" });
    await source.closed;
    await rm(sourceDir, { recursive: true, force: true }); // only this test's temporary data
    const info = connect({});
    info.socket.removeAllListeners("open");
    info.socket.once("open", () => send(info.socket, { type: "transcript_info", token: "test-placeholder", sessionId: idleReady.sessionId, secret: idleReady.secret }));
    await waitFor(info, () => info.messages.some((m) => m.type === "transcript_info"), "transcript info");
    assert.equal((info.messages.find((m) => m.type === "transcript_info") as { available: boolean }).available, true);
    const continued = connect({ resumeTranscript: { sessionId: idleReady.sessionId, secret: idleReady.secret } });
    assert.equal((await ready(continued)).resumed, "transcript");
    const continuedSeen = lastRequest((await say(continued, "继续分叉")).requests);
    assert.match(continuedSeen, /第一条消息[\s\S]*第二条消息[\s\S]*继续分叉/);
    assert.doesNotMatch(continuedSeen, /第三条消息/);
    // Its own transcript now exists, next to the copy.
    assert.ok(statSync(path.join(dataDir, idleReady.sessionId)).isDirectory());
    assert.ok(files(path.join(dataDir, idleReady.sessionId, ".claude", "projects")).some((f) => f.endsWith(`${idleReady.sessionId}.jsonl`)));
    // A fork whose source is gone still forks its own descendants from its transcript.
    const grand = connect({ fork: { sessionId: idleReady.sessionId, secret: idleReady.secret } });
    await ready(grand);
    assert.match(lastRequest((await say(grand, "孙分叉")).requests), /第二条消息[\s\S]*继续分叉[\s\S]*孙分叉/);

    // The event log names forks, and holds no message text or secrets.
    const log = readFileSync(path.join(root, ".heyclaude", "logs", "server-events.log"), "utf8");
    assert.match(log, /"resumed":"fork"/);
    assert.match(log, /fork_point_not_found/);
    for (const secret of ["第一条消息", "看这张图", image.data.slice(0, 40), sourceReady.secret]) assert.ok(!log.includes(secret));
  } finally {
    for (const socket of sockets) socket.close();
    await Promise.all(children.map((child) => child.exitCode !== null ? undefined : new Promise((resolve) => { child.once("exit", resolve); child.kill(); })));
    proxy?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
