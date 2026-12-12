import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Deliberately no isolation: execute the real command locally after mapping the declared mounts.
export async function runRuntime(runtime) {
  const args = process.argv.slice(2), root = path.join(os.homedir(), ".fake-container-runtime");
  fs.mkdirSync(root, { recursive: true });
  const envFileModes = args.flatMap((arg, index) => arg === "--env-file" ? [fs.statSync(args[index + 1]).mode & 0o777] : []);
  fs.appendFileSync(path.join(root, "argv.jsonl"), JSON.stringify({ runtime, args, envFileModes }) + "\n");
  const file = path.join(root, "heyclaude-server.json"), image = path.join(root, "image");
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const read = (target = "heyclaude-server") => {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (target !== "heyclaude-server" && target !== value.Id) throw Error("unknown container");
    if (value.State.Pid && !alive(value.State.Pid)) value.State = { ...value.State, Running: false, Status: "exited" };
    return value;
  };
  const save = (value) => fs.writeFileSync(file, JSON.stringify(value));
  // Like a real runtime, a late update about one container never touches another container that has since taken
  // the name: a crashed container's foreground `run` (or a slow `stop`) only updates its own record, and only if
  // that record still exists. Writing unconditionally let a slow exit overwrite a replacement with "exited".
  const update = (value) => {
    try { if (JSON.parse(fs.readFileSync(file, "utf8")).Id !== value.Id) return; } catch { return; }
    save(value);
  };
  const output = (value) => process.stdout.write(value + "\n");
  const fail = (code = 1) => { process.exitCode = code; };
  const command = args[0];
  if (command === "info") {
    output(runtime === "podman" ? "true" : '["name=seccomp,profile=builtin","name=rootless"]'); return;
  }
  if (command === "image") {
    if (!fs.existsSync(image)) return fail();
    if (args[1] === "inspect") output("[{}]");
    return;
  }
  if (command === "pull") {
    fs.writeFileSync(image, args[1]);
    output("registry fixture output must stay private"); return;
  }
  if (command === "inspect") {
    try { output(JSON.stringify([read(args.at(-1))])); } catch { fail(); } return;
  }
  if (command === "port") {
    try { const value = read(args[1]); output(`127.0.0.1:${value.port}`); } catch { fail(); } return;
  }
  if (command === "logs") {
    try { output(fs.readFileSync(path.join(root, "server.log"), "utf8")); } catch {} return;
  }
  if (command === "stop" || command === "kill" || command === "rm") {
    let value; try { value = read(args.at(-1)); } catch { return fail(); }
    if (command !== "rm" || args.includes("-f")) {
      try { process.kill(value.State.Pid, command === "kill" || args.includes("-f") ? "SIGKILL" : "SIGTERM"); } catch {}
      for (let i = 0; i < 100 && alive(value.State.Pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      value.State = { ...value.State, Running: false, Status: "exited" }; update(value);
    }
    if (command === "rm") fs.rmSync(file, { force: true });
    output(value.Id); return;
  }
  if (command !== "run") return fail(2);
  const options = {}, volumes = [], labels = {}, env = {};
  const boolean = new Set(["--detach", "-d", "--rm", "--init", "--read-only", "-i", "--interactive"]);
  let at = 1;
  while (at < args.length && args[at].startsWith("-")) {
    const flag = args[at++], eq = flag.indexOf("=");
    const key = eq < 0 ? flag : flag.slice(0, eq);
    const value = eq >= 0 ? flag.slice(eq + 1) : boolean.has(key) ? true : args[at++];
    options[key] = value;
    if (key === "--volume" || key === "-v") {
      const [source, destination] = value.split(":"); volumes.push({ source, destination });
    } else if (key === "--label") {
      const separator = value.indexOf("="); labels[value.slice(0, separator)] = value.slice(separator + 1);
    } else if (key === "--env-file") {
      for (const line of fs.readFileSync(value, "utf8").split("\n")) {
        const separator = line.indexOf("="); if (separator > 0) env[line.slice(0, separator)] = line.slice(separator + 1);
      }
    } else if (key === "--env" || key === "-e") {
      const separator = value.indexOf("="); env[value.slice(0, separator)] = value.slice(separator + 1);
    }
  }
  at++; // image
  const scratch = fs.mkdtempSync(path.join(root, "scratch-"));
  volumes.push({ source: scratch, destination: "/tmp" });
  volumes.sort((a, b) => b.destination.length - a.destination.length);
  const mapped = (value) => {
    const match = volumes.find(({ destination }) => value === destination || value.startsWith(destination + "/"));
    return match ? match.source + value.slice(match.destination.length) : value;
  };
  for (const [key, value] of Object.entries(env)) env[key] = mapped(value);
  const cwd = mapped(options["--workdir"] ?? options["-w"] ?? "/tmp");
  fs.mkdirSync(cwd, { recursive: true });
  let program = mapped(args[at++]), commandArgs = args.slice(at).map(mapped);
  const detached = options["--detach"] || options["-d"];
  const server = options["--name"] === "heyclaude-server";
  let port;
  if (detached && !env.HEYCLAUDE_SOCKET) {
    const listener = net.createServer(); listener.listen(0, "127.0.0.1"); await once(listener, "listening");
    port = listener.address().port; await new Promise((resolve) => listener.close(resolve));
    env.PORT = String(port); env.HOST = "127.0.0.1";
  }
  const value = { Id: randomUUID(), Name: options["--name"], Created: new Date().toISOString(), Config: { Labels: labels }, State: { Running: false, Status: "created", Pid: 0 }, port };
  if (server) {
    try { fs.writeFileSync(file, JSON.stringify(value), { flag: "wx" }); } catch { fs.rmSync(scratch, { recursive: true, force: true }); return fail(125); }
  }
  // Issue #69 item 1: while `fail-run` exists, a server run fails like a real one that created its container and could
  // not start it (full disk, no memory, a reboot during run): the record stays in "created", the file's text goes to stderr.
  const failRun = path.join(root, "fail-run");
  if (server && fs.existsSync(failRun)) {
    process.stderr.write(fs.readFileSync(failRun, "utf8")); fs.rmSync(scratch, { recursive: true, force: true }); return fail(126);
  }
  const log = detached ? fs.openSync(path.join(root, "server.log"), "a") : undefined;
  const child = spawn(program, commandArgs, {
    cwd, env: { PATH: process.env.PATH, LANG: "C.UTF-8", ...env }, detached: !!detached,
    stdio: detached ? ["ignore", log, log] : ["pipe", "pipe", "pipe"],
  });
  child.once("error", () => { if (server) fs.rmSync(file, { force: true }); fail(126); });
  if (server) {
    await once(child, "spawn");
    value.State = { Running: true, Status: "running", Pid: child.pid }; save(value);
  }
  if (detached) {
    fs.closeSync(log);
    child.unref(); output(value.Id); return;
  }
  process.stdin.pipe(child.stdin); child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
  child.stdin.on("error", () => {});
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  const [code] = await once(child, "exit"); fs.rmSync(scratch, { recursive: true, force: true });
  if (server) { value.State = { ...value.State, Running: false, Status: "exited" }; update(value); }
  process.exitCode = code ?? 1;
}
