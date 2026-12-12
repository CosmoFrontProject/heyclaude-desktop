// Test fixture (`node --import`): makes this process's Agent SDK look like one whose Query has no askSideQuestion()
// (an older SDK, or a later one that dropped the internal method). The method is on the class behind query(), which the
// SDK does not export, so one throwaway query on a process that is never started gives us its prototype.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { query } from "@anthropic-ai/claude-agent-sdk";

async function* never() { await new Promise(() => {}); }
const fakeProcess = () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), killed: false, exitCode: null,
    kill() { if (child.exitCode === null) { child.killed = true; child.exitCode = 0; child.stdout.end(); setImmediate(() => child.emit("exit", 0, null)); } return true; } });
  child.stdin.on("finish", () => child.kill());
  return child;
};
const q = query({ prompt: never(), options: { pathToClaudeCodeExecutable: "/nonexistent/heyclaude-fixture-never-run", settingSources: [], stderr() {}, env: {}, spawnClaudeCodeProcess: fakeProcess } });
let removed = false;
for (let proto = Object.getPrototypeOf(q); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
  if (Object.hasOwn(proto, "askSideQuestion")) { delete proto.askSideQuestion; removed = true; }
}
q.close();
if (!removed) throw new Error("sdk-without-side-question: askSideQuestion is not on the query object's prototype chain");
