// Real-host check for SSH-managed servers (costs a little API money; needs a real SSH host).
//   HC_HOST=my-server HC_ISOLATION=container HC_EGRESS=relay HC_BASE_URL=https://api.example.com HC_STRIP=1 npx tsx test/remote.live.ts
// HC_RELAY_CLIENT overrides the relay-client path (e.g. a test shim). Set HC_ISOLATION=none to check the direct managed process instead. HC_SAVE=<file> keeps the session's resume
// credentials (0600); HC_RESUME=<file> continues that session from Claude Code's transcript; HC_PROMPT overrides the prompt.
// The API key is read from ~/.config/heyclaude/apikey. Prints steps and the model's reply only, never secrets.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { RemoteManager } from "../src/main/remote";
import { Workspace } from "../../src/client/tools";
import type { ClientMsg, ServerMsg } from "../../src/protocol";
import type { SshConnection } from "../src/shared/types";

const host = process.env.HC_HOST;
if (!host) throw new Error("HC_HOST is required");
const isolation = process.env.HC_ISOLATION ?? "container";
if (isolation !== "container" && isolation !== "none") throw new Error("HC_ISOLATION must be container or none");
const egress = process.env.HC_EGRESS ?? "direct";
if (egress !== "direct" && egress !== "relay") throw new Error("HC_EGRESS must be direct or relay");
const resume = process.env.HC_RESUME ? JSON.parse(await readFile(process.env.HC_RESUME, "utf8")) as { sessionId: string; secret: string; workspace: string } : undefined;
const prompt = process.env.HC_PROMPT ?? "用 bash 运行 uname -s，然后只回复它的输出。";
const repo = path.resolve(import.meta.dirname, "../..");
const data = await mkdtemp(path.join("/tmp", "hc-live-"));
// A resumed session must use the same local workspace as before, so keep it while a session is saved.
const work = resume?.workspace ?? await mkdtemp(path.join(os.tmpdir(), "hc-live-ws-"));
const keepWork = !!(process.env.HC_SAVE || resume);
const apiKey = (await readFile(path.join(os.homedir(), ".config/heyclaude/apikey"), "utf8")).trim();
const manager = new RemoteManager({ dataDir: data, bundleDir: path.join(repo, "dist/server"), onState: (s) => console.log(`[${s.step}] ${s.message ?? ""}`) });
const profile: SshConnection = {
  id: "live", name: "live", kind: "ssh", host, isolation, egress, ...(process.env.HC_RELAY_CLIENT ? { relay: { client: process.env.HC_RELAY_CLIENT, config: "/etc/relay-client/client.yaml" } } : {}), authMode: "api-key", apiBaseUrl: process.env.HC_BASE_URL ?? "https://api.anthropic.com",
  stripBetas: process.env.HC_STRIP === "1", nativeAuto: false, hasApiKey: true, hasToken: false,
};
try {
  const endpoint = await manager.connect(profile);
  console.log(`[egress] ${egress} ip=${manager.getState(profile.id).egressIp ?? "unknown"}`);
  const ws = new Workspace(work);
  const socket = new WebSocket(endpoint.getUrl());
  const sendMsg = (m: ClientMsg) => socket.send(JSON.stringify(m));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("turn timed out")), 180_000);
    socket.on("open", () => sendMsg({ type: "hello", token: endpoint.token, apiKey, mode: "default", workspace: { root: work, platform: process.platform, shell: "/bin/zsh", home: os.homedir() }, ...(resume ? { resumeTranscript: { sessionId: resume.sessionId, secret: resume.secret } } : {}) }));
    socket.on("message", async (raw) => {
      const msg = JSON.parse(String(raw)) as ServerMsg;
      switch (msg.type) {
        case "ready":
          console.log(`[ready] model=${msg.model} nativeAuto=${msg.nativeAuto} resumed=${msg.resumed}`);
          if (process.env.HC_SAVE) await writeFile(process.env.HC_SAVE, JSON.stringify({ sessionId: msg.sessionId, secret: msg.secret, workspace: work }), { mode: 0o600 });
          sendMsg({ type: "user_message", text: prompt }); break;
        case "permission_request": console.log(`[permission] ${msg.tool}`); sendMsg({ type: "permission_response", id: msg.id, decision: "allow" }); break;
        case "tool_call": { console.log(`[tool] ${msg.name} ${JSON.stringify(msg.input)}`); const out = await ws.run(msg.name, msg.input); sendMsg({ type: "tool_result", id: msg.id, text: out.text, isError: out.isError }); break; }
        case "text_delta": process.stdout.write(msg.text); break;
        case "error": console.log(`\n[error] ${msg.message}`); break;
        case "turn_end": console.log(`\n[turn_end] ${msg.subtype} cost=${msg.costUsd}`); clearTimeout(timer); resolve(); break;
      }
    });
    socket.on("error", reject);
    socket.on("close", (code, reason) => { clearTimeout(timer); reject(new Error(`socket closed ${code} ${reason}`)); });
  });
  // The server closes the socket once the session has ended; only then tear down the tunnel.
  const closed = new Promise((resolve) => socket.once("close", resolve));
  sendMsg({ type: "close_session" });
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5000))]);
} finally {
  await manager.dispose();
  await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); if (!keepWork) await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
