// Non-interactive end-to-end check: one prompt, all tools auto-approved, prints every event.
//   HEYCLAUDE_TOKEN=... ANTHROPIC_API_KEY=... npx tsx test/e2e.ts <workspace> "<prompt>"
import WebSocket from "ws";
import { send, type ServerMsg } from "../src/protocol.js";
import { Workspace } from "../src/client/tools.js";

const [root = process.cwd(), prompt = "List the files in the workspace and tell me how many there are."] = process.argv.slice(2);
const ws = new Workspace(root);
const sock = new WebSocket(process.env.HEYCLAUDE_SERVER ?? "ws://127.0.0.1:8787");
const t0 = Date.now();
const log = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const timer = setTimeout(() => { log("TIMEOUT"); process.exit(2); }, 180_000);

sock.on("open", () => send(sock, {
  type: "hello", token: process.env.HEYCLAUDE_TOKEN ?? "", apiKey: process.env.ANTHROPIC_API_KEY ?? "",
  workspace: { root: ws.root, platform: process.platform, shell: process.env.SHELL ?? "/bin/sh" },
}));
let text = "";
sock.on("message", async (raw) => {
  const m = JSON.parse(raw.toString()) as ServerMsg;
  if (m.type === "text_delta") { text += m.text; return; }
  if (text) { log(`assistant: ${text.trim()}`); text = ""; }
  if (m.type === "ready") { log(`ready ${m.sessionId} ${m.model}`); send(sock, { type: "user_message", text: prompt }); }
  else if (m.type === "permission_request") {
    send(sock, { type: "permission_response", id: m.id, decision: "allow" });
  }
  else if (m.type === "tool_call") {
    const r = await ws.run(m.name, m.input);
    log(`tool ${m.name} ${JSON.stringify(m.input).slice(0, 120)} -> ${r.isError ? "ERROR " : ""}${r.text.split("\n").length} lines`);
    send(sock, { type: "tool_result", id: m.id, text: r.text, isError: r.isError });
  } else if (m.type === "turn_end") { log(`turn_end ${m.subtype} cost=$${m.costUsd} turns=${m.turns}`); clearTimeout(timer); sock.close(); }
  else if (m.type === "server_tool") log(`server tool ${m.name} ${JSON.stringify(m.input).slice(0, 120)}`);
  else if (m.type === "server_tool_result") log(`server tool result ${m.isError ? "ERROR " : ""}${m.text.length} chars`);
  else if (m.type === "error") log(`error: ${m.message}`);
});
sock.on("close", (code, reason) => { log(`closed ${code} ${reason}`); process.exit(0); });
sock.on("error", (e) => { log(`socket error ${e.message}`); process.exit(1); });
