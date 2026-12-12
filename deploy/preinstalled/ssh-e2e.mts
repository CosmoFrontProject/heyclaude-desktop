// 本机端到端检查（不连任何服务器）：真实 OpenSSH → 本机按平台参数起的镜像容器里的 sshd（AllowTcpForwarding no，
// 与平台模板一字不差）→ 桌面端 RemoteManager 的预装模式 → SSH 桥接 → 镜像里真实的服务端。
//   cd desktop && npx tsx ../deploy/preinstalled/ssh-e2e.mts <镜像>
// 用一次性的密钥和 known_hosts（在临时目录里），不读 ~/.ssh（-F /dev/null）；不登录 Claude、不发消息、不调用模型。
// 依次核对：普通 ssh -L 到服务的 socket 被容器的 sshd 拒绝；预装模式连接成功（首次连接写配置并经 /shutdown 让启动器重启服务）；
// 经桥接的 /status；经桥接的 WebSocket 收到服务器自己的拒绝帧（错误 token）；杀掉服务后启动器拉起、健康检查换新桥接；
// 自动升级：镜像里是版本 A（build.sh 不带发布号构建），桌面端附带的服务包 B 是同一份代码带上测试用发布号
// （HEYCLAUDE_RELEASE=1，只改版本号前缀，不改发布规则）重新生成的，所以 B 比 A 新：桌面端把 B 装进数据目录
// （容器里用镜像的 npm 真实 npm ci，要联网）、切换 current、/shutdown，启动器换成 B；镜像里的 /opt/cruntime/server 不变。
import { execFileSync, execFile } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import WebSocket from "../../desktop/node_modules/ws/wrapper.mjs";
import { RemoteManager } from "../../desktop/src/main/remote/index.ts";
import { mkdtempSync } from "node:fs";
import os from "node:os";

const img = process.argv[2];
if (!img) { console.log("usage: npx tsx ../deploy/preinstalled/ssh-e2e.mts <image>"); process.exit(2); }
// Short: the ControlMaster socket path must fit; mkdtemp makes it private (0700).
const dir = mkdtempSync(path.join(os.platform() === "darwin" ? "/tmp" : os.tmpdir(), "hc-e2e-"));
const p = `slot-e2e-${process.pid}`;
const sh = (cmd: string) => execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8" }).trim();
const cleanup = () => { try { sh(`docker stop -t 2 ${p} ${p}-ssh ${p}-data >/dev/null 2>&1`); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); };
process.on("exit", cleanup);
const step = (s: string) => console.log("== " + s);
let manager: RemoteManager | undefined;
try {
  sh(`ssh-keygen -q -t ed25519 -N '' -f ${dir}/id -C e2e`);
  const pub = sh(`cat ${dir}/id.pub`);
  sh(`docker run -d --rm --platform linux/amd64 --name ${p}-ssh --user 0 --entrypoint /bin/sh -v /srv/slot/ssh ${img} -c 'ssh-keygen -q -t ed25519 -N "" -f /srv/slot/ssh/ssh_host_ed25519_key && printf "%s\\n" "${pub}" > /srv/slot/ssh/authorized_keys && chown -R 2000:2000 /srv/slot/ssh && chmod 700 /srv/slot/ssh && chmod 600 /srv/slot/ssh/authorized_keys && touch /tmp/ready && exec sleep 3600' >/dev/null`);
  sh(`docker run -d --rm --platform linux/amd64 --name ${p}-data --user 0 --entrypoint /bin/sh -v /srv/slot/data ${img} -c 'chown 2000:2000 /srv/slot/data && touch /tmp/ready && exec sleep 3600' >/dev/null`);
  for (const c of [`${p}-ssh`, `${p}-data`]) sh(`for i in $(seq 1 60); do docker exec ${c} test -f /tmp/ready && break; sleep 1; done; docker exec ${c} test -f /tmp/ready`);
  sh(`docker run -d --rm --platform linux/amd64 --name ${p} -p 127.0.0.1::22 --user 2000:2000 --cap-drop ALL --security-opt no-new-privileges --memory 2g --pids-limit 4096 --volumes-from ${p}-ssh:ro --volumes-from ${p}-data ${img} >/dev/null`);
  const port = Number(sh(`docker port ${p} 22/tcp | head -n1`).split(":").pop());
  const hostKey = sh(`docker exec ${p}-ssh cat /srv/slot/ssh/ssh_host_ed25519_key.pub`).split(" ").slice(0, 2).join(" ");
  writeFileSync(`${dir}/known_hosts`, `[127.0.0.1]:${port} ${hostKey}\n`);
  // The wrapper pins the throwaway key and known_hosts; options given first win over the app's own.
  writeFileSync(`${dir}/ssh`, `#!/bin/sh\nexec /usr/bin/ssh -F /dev/null -o IdentityFile=${dir}/id -o IdentitiesOnly=yes -o IdentityAgent=none -o UserKnownHostsFile=${dir}/known_hosts -o GlobalKnownHostsFile=/dev/null "$@"\n`, { mode: 0o755 });
  step(`container sshd on 127.0.0.1:${port}; waiting for HeyClaude`);
  // The image's layout: /opt/cruntime/server and /srv/slot/data/cruntime, or an image before 2026-11-24 with the old names.
  // The app's connection stays set to the new default either way: it must find the old root by itself (resolveRoot).
  const legacy = sh(`docker exec ${p} sh -c 'test -d /opt/cruntime/server && echo new || echo old'`) === "old";
  const root = legacy ? "/srv/slot/data/heyclaude" : "/srv/slot/data/cruntime", imageServer = legacy ? "/opt/heyclaude/server" : "/opt/cruntime/server";
  step(`image layout: ${legacy ? "before 2026-11-24 (heyclaude)" : "cruntime"}`);
  sh(`for i in $(seq 1 90); do docker exec ${p} test -S ${root}/run/server.sock && break; sleep 1; done`);
  // The platform's sshd refuses forwarding: shown with plain OpenSSH (the reason the app bridges instead).
  const forward = await new Promise<string>((resolve) => {
    const child = execFile(`${dir}/ssh`, ["-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-N", "-L", `127.0.0.1:47999:${root}/run/server.sock`, "-p", String(port), "slot@127.0.0.1"], { timeout: 15000 }, (error, _out, err) => resolve(`${error ? "exited" : "ok"}: ${String(err).trim().split("\n").pop()}`));
    setTimeout(async () => {
      const probe = await fetch("http://127.0.0.1:47999/status").then((r) => `answered ${r.status}`, (e: Error) => `refused (${(e.cause as { code?: string })?.code ?? e.message})`);
      console.log("   request through plain ssh -L:", probe);
      child.kill();
    }, 4000);
  });
  console.log("plain ssh -L to the socket:", forward);

  const states: string[] = [];
  manager = new RemoteManager({ dataDir: `${dir}/app`, bundleDir: `${dir}/no-bundle`, sshBinary: `${dir}/ssh`, sshEnv: { PATH: process.env.PATH, HOME: dir }, pollIntervalMs: 2000,
    onState: (s) => { const line = `${s.step}: ${s.message}`; if (states.at(-1) !== line) { states.push(line); console.log("   state", line.replace(/\n/g, " / ")); } } });
  const config = { id: "e2e", name: "e2e", kind: "ssh" as const, host: `slot@127.0.0.1:${port}`, isolation: "preinstalled" as const, preinstalledRoot: "/srv/slot/data/cruntime",
    egress: "direct" as const, authMode: "claude-login" as const, apiBaseUrl: "", stripBetas: false, nativeAuto: true, hasApiKey: false, hasToken: false };
  step("RemoteManager.connect (preinstalled)");
  const t0 = Date.now();
  const endpoint = await manager!.connect(config);
  console.log(`connected in ${Date.now() - t0} ms: ${endpoint.getUrl()}`);
  const httpPort = Number(endpoint.getUrl().split(":").pop());
  const status = await fetch(`http://127.0.0.1:${httpPort}/status`, { headers: { Authorization: `Bearer ${endpoint.token}` } }).then((r) => r.json()) as Record<string, unknown>;
  console.log("status through the bridge:", JSON.stringify({ pid: status.pid, version: status.version, isolation: status.isolation, sessions: status.sessions, configHash: String(status.configHash).slice(0, 12) }));
  step("WebSocket through the bridge (wrong token: the server's own refusal frame comes back)");
  const frame = await new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(endpoint.getUrl()); ws.on("error", reject);
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token: "0".repeat(64), mode: "default", workspace: { root: "/tmp", platform: "darwin", shell: "/bin/sh" } })));
    ws.on("message", (raw) => { const m = JSON.parse(raw.toString()); resolve(`${m.type}/${m.code}`); ws.terminate(); });
  });
  console.log("frame:", frame);
  console.log("server.env mode in the container:", sh(`docker exec ${p} stat -c %a ${root}/server.env`));
  console.log("launcher log:\n" + sh(`docker logs ${p} 2>&1 | grep -E " (cruntime|heyclaude-launcher): " | tail -n 6`));
  step("platform restarts the service (kill the server): the health check follows");
  const before = endpoint.getUrl();
  sh(`docker exec ${p} pkill -f '${imageServer.slice(1)}/server.mjs'`);
  const end = Date.now() + 90000;
  while (Date.now() < end && (endpoint.getUrl() === before || manager!.getState("e2e").step !== "ready")) await new Promise((r) => setTimeout(r, 500));
  console.log("after restart:", manager!.getState("e2e").step, endpoint.getUrl() !== before ? "new bridge" : "same bridge");
  const again = await fetch(`http://127.0.0.1:${Number(endpoint.getUrl().split(":").pop())}/status`, { headers: { Authorization: `Bearer ${endpoint.token}` } }).then((r) => r.status);
  console.log("status after restart:", again);
  console.log("token in states:", states.join("\n").includes(endpoint.token));
  await manager!.dispose();
  const basics = again === 200 && frame === "error/unauthorized";

  step("automatic upgrade: the desktop carries a newer server (B) than the image's (A)");
  const repo = path.resolve(import.meta.dirname, "../..");
  const bundleB = `${dir}/bundle-b`;
  execFileSync(process.execPath, [path.join(repo, "scripts/build-server.mjs"), bundleB], { cwd: repo, env: { ...process.env, HEYCLAUDE_RELEASE: "1" }, stdio: "ignore" });
  const versionB = JSON.parse(readFileSync(`${bundleB}/manifest.json`, "utf8")).version as string;
  const versionA = String(status.version);
  console.log(`image (A): ${versionA}; desktop bundle (B): ${versionB}`);
  const imageBefore = sh(`docker exec ${p} sh -c 'find ${imageServer} -maxdepth 1 -type f -exec sha256sum {} + | sort'`);
  let upgraded: Record<string, unknown> | undefined, upgradeState = "";
  for (let attempt = 1; attempt <= 3 && !upgraded; attempt++) {
    // A fresh manager per attempt: npm ci under amd64 emulation now and then crashes (a failed upgrade keeps A and says so).
    const up = new RemoteManager({ dataDir: `${dir}/app-up-${attempt}`, bundleDir: bundleB, sshBinary: `${dir}/ssh`, sshEnv: { PATH: process.env.PATH, HOME: dir }, pollIntervalMs: 2000,
      onState: (s) => { const line = `${s.step}: ${s.message}`; if (states.at(-1) !== line) { states.push(line); console.log("   state", line.replace(/\n/g, " / ")); } } });
    try {
      const t1 = Date.now();
      const ep = await up.connect(config);
      upgradeState = up.getState("e2e").message;
      const now = await fetch(`http://127.0.0.1:${Number(ep.getUrl().split(":").pop())}/status`, { headers: { Authorization: `Bearer ${ep.token}` } }).then((r) => r.json()) as Record<string, unknown>;
      console.log(`attempt ${attempt} in ${Date.now() - t1} ms: running ${String(now.version)}; state: ${upgradeState}`);
      if (now.version === versionB) upgraded = now;
    } finally { await up.dispose(); }
  }
  const current = sh(`docker exec ${p} readlink ${root}/server/current`);
  const launcherState = sh(`docker exec ${p} cat ${root}/run/launcher.json`);
  const processes = sh(`docker top ${p} -eo uid,pid,args`);
  const cli = sh(`docker exec ${p} ${root}/server/${versionB}/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude --version`);
  const imageAfter = sh(`docker exec ${p} sh -c 'find ${imageServer} -maxdepth 1 -type f -exec sha256sum {} + | sort'`);
  console.log("current ->", current);
  console.log("launcher.json:", launcherState);
  console.log("processes:\n" + processes);
  console.log("deployed CLI:", cli);
  console.log("launcher log:\n" + sh(`docker logs ${p} 2>&1 | grep -E " (cruntime|heyclaude-launcher): " | tail -n 4`));
  const nonSlot = processes.split("\n").slice(1).filter((line) => line.trim().split(/\s+/)[0] !== "2000");
  const upgradeOk = !!upgraded && current === versionB && launcherState.includes('"using":"data"') && processes.includes(`${root}/server/${versionB}/server.mjs`)
    && nonSlot.length === 0 && imageBefore === imageAfter && upgradeState === "服务器已连接";
  console.log("upgrade:", upgradeOk ? "ok" : "CHECK OUTPUT", `(image package unchanged: ${imageBefore === imageAfter})`);
  console.log(basics && upgradeOk ? "E2E PASS" : "E2E CHECK OUTPUT");
  if (!(basics && upgradeOk)) process.exitCode = 1;
} catch (error) {
  console.log("E2E FAIL:", (error as Error).message);
  try { console.log(sh(`docker logs ${p} 2>&1 | tail -n 20`)); } catch { /* gone */ }
  process.exitCode = 1;
}
// The bridge listener and fetch keep-alive sockets would keep the process (and the containers) around otherwise.
await manager?.dispose();
process.exit();
