// Real-host boundary checks for an SSH-managed server, without sending any user message or calling a model (issue #12).
//   HC_HOST=<host> HC_ISOLATION=container npx tsx test/remote-checks.live.ts
// Needs a real SSH host and the built bundle (`npm run build:server` at the repo root). It deploys/starts the managed server
// like the app does, then asserts: socket and state file permissions, no TCP listener or published port, the container's
// isolation flags (container mode), a wrong token is rejected while the right one answers, and the manual deployment
// directory (HC_MANUAL_DIR, default ~/heyclaude; empty to skip) has the same content hash before and after.
// Prints check names and pass/fail only: never the token, file contents or the hashed files' names.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { RemoteManager } from "../src/main/remote";
import { parseHost } from "../src/main/remote/ssh-config";
import { probeTunnel } from "../src/main/remote/ssh-failures";
import type { SshConnection } from "../src/shared/types";

const exec = promisify(execFile);
const host = process.env.HC_HOST;
if (!host) throw new Error("HC_HOST is required");
const isolation = process.env.HC_ISOLATION ?? "container";
if (isolation !== "container" && isolation !== "none") throw new Error("HC_ISOLATION must be container or none");
const manualDir = process.env.HC_MANUAL_DIR ?? "heyclaude";
if (manualDir && !/^[\w./-]+$/.test(manualDir)) throw new Error("HC_MANUAL_DIR must be a plain relative path");
const repo = path.resolve(import.meta.dirname, "../..");
const data = await mkdtemp(path.join("/tmp", "hc-checks-"));
const results: Array<[string, boolean]> = [];
const check = (name: string, ok: boolean) => { results.push([name, ok]); console.log(`${ok ? "PASS" : "FAIL"} ${name}`); };

// One-off remote command with the app's hardening (no agent/X11, no config forwards or RemoteCommand), outside any master.
async function remote(command: string): Promise<string> {
  const target = parseHost(host!);
  const args = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
    "-o", "RemoteCommand=none", "-o", "RequestTTY=no", "-o", "ClearAllForwardings=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none",
    ...(target.port ? ["-p", String(target.port)] : []), "--", target.destination, command];
  const { stdout } = await exec("ssh", args, { timeout: 60_000, maxBuffer: 1024 * 1024 });
  return stdout.trim();
}
// Content hash of the manual deployment, excluding secrets and dependencies; compared, never printed per file.
const manualHash = () => remote(`cd ~/${manualDir} 2>/dev/null || { echo absent; exit 0; }; find . -path ./node_modules -prune -o -type f ! -name '.env*' -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 2>/dev/null | shasum -a 256 | cut -c1-64`);

const manager = new RemoteManager({ dataDir: data, bundleDir: path.join(repo, "dist/server"), onState: (s) => console.log(`[${s.step}] ${s.message ?? ""}`) });
const profile: SshConnection = { id: "checks", name: "checks", kind: "ssh", host, isolation, egress: "direct", authMode: "api-key",
  apiBaseUrl: process.env.HC_BASE_URL ?? "https://api.anthropic.com", stripBetas: process.env.HC_STRIP === "1", nativeAuto: false, hasApiKey: false, hasToken: false };
try {
  const before = manualDir ? await manualHash() : undefined;
  const endpoint = await manager.connect(profile);
  check("tunnel verified and connected", manager.getState(profile.id).step === "ready");

  const modes = JSON.parse(await remote(`node -e "const fs=require('fs'),p=require('path'),h=p.join(require('os').homedir(),'.heyclaude');const o={};for(const f of ['.','sock','sock/server.sock','token','run','run/server.json'])try{o[f]=(fs.lstatSync(p.join(h,f)).mode&0o777).toString(8)}catch{o[f]=null}console.log(JSON.stringify(o))"`));
  check("~/.heyclaude is 0700", modes["."] === "700");
  check("socket directory is 0700", modes.sock === "700");
  check("server socket is 0600", modes["sock/server.sock"] === "600");
  check("token file is 0600", modes.token === "600");
  check("run file is 0600", modes["run/server.json"] === "600");
  const run = JSON.parse(await remote("cat ~/.heyclaude/run/server.json"));
  check("run file names a socket, not a TCP port", typeof run.socket === "string" && run.port === undefined);

  const port = Number(new URL(endpoint.getUrl()).port);
  check("right token answers through the tunnel", (await probeTunnel(port, endpoint.token, run)).kind === "ok");
  const wrong = await probeTunnel(port, "0".repeat(64), run);
  check("wrong token is rejected", wrong.kind === "unexpected" && wrong.detail === "status");

  if (isolation === "container") {
    const runtime = run.runtime === "docker" ? "docker" : "podman";
    const inspect = JSON.parse(await remote(`${runtime} inspect heyclaude-server`))[0];
    const hc = inspect?.HostConfig ?? {};
    check("container root filesystem is read-only", hc.ReadonlyRootfs === true);
    check("container drops all capabilities", (hc.CapDrop ?? []).some((c: string) => /^(CAP_)?ALL$/i.test(c)) || (inspect?.EffectiveCaps ?? null)?.length === 0);
    check("container has no-new-privileges", (hc.SecurityOpt ?? []).some((o: string) => /no-new-privileges/.test(o)));
    check("container pids limit is 512", hc.PidsLimit === 512);
    check("container memory limit is 2 GiB", hc.Memory === 2 * 1024 ** 3);
    check("container publishes no ports", !hc.PortBindings || Object.keys(hc.PortBindings).length === 0);
    check("container does not restart itself", (hc.RestartPolicy?.Name ?? "no") === "no" || hc.RestartPolicy?.Name === "");
  } else {
    // Every process running the managed bundle; the manual deployment under ~/heyclaude is not matched.
    const listeners = await remote(`n=0; for p in $(pgrep -f '/[.]heyclaude/server/'); do n=$((n + $(ss -Hltnp 2>/dev/null | grep -c "pid=$p,"))); done; echo $n`);
    check("managed processes have no TCP listener", listeners === "0");
  }

  if (manualDir) check("manual deployment unchanged", before === await manualHash());
} finally {
  await manager.dispose();
  await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exitCode = failed ? 1 : 0;
