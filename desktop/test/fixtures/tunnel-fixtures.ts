import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../../src/main/remote/scripts";

/** A tiny managed server: the real start scripts launch it, it answers /status like the real one. */
const server = `
import fs from 'node:fs';import path from 'node:path';import http from 'node:http';
const socket=process.env.HEYCLAUDE_SOCKET,runFile=process.env.HEYCLAUDE_RUN_FILE;
const info={pid:Number(process.env.HEYCLAUDE_RUNNER_PID)||process.pid,serverPid:process.pid,socket,
  version:process.env.HEYCLAUDE_VERSION,startedAt:new Date().toISOString(),sessions:0,authMode:'api-key',
  egress:process.env.HEYCLAUDE_EGRESS,isolation:process.env.HEYCLAUDE_IN_CONTAINER==='1'?'container':'none',
  configHash:process.env.HEYCLAUDE_CONFIG_HASH,egressIp:'203.0.113.42'};
fs.appendFileSync(path.join(process.env.HEYCLAUDE_DATA_DIR,'starts.jsonl'),JSON.stringify(info)+'\\n');
const listener=http.createServer((req,res)=>{
  if(req.headers.authorization!=='Bearer '+process.env.HEYCLAUDE_TOKEN){res.writeHead(401).end();return;}
  res.end(JSON.stringify(req.url==='/shutdown'?{ok:true}:info));
  if(req.url==='/shutdown')stop();
});
function stop(){try{fs.unlinkSync(runFile);}catch{}listener.close(()=>process.exit(0));}
listener.listen(socket,()=>{fs.chmodSync(socket,0o600);fs.mkdirSync(path.dirname(runFile),{recursive:true});fs.writeFileSync(runFile,JSON.stringify(info));});
process.on('SIGTERM',stop);process.on('SIGINT',stop);
`;

export async function lightBundle(directory: string, version = "tunnel-check-v1") {
  await mkdir(directory, { recursive: true });
  const files = { "server.mjs": server, "package.json": '{"type":"module"}', "package-lock.json": "{}" };
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(directory, name), content);
  await writeFile(path.join(directory, "manifest.json"), JSON.stringify({ version, files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, sha256(content)])) }));
}

/** Remote PATH for the managed scripts: node, nohup and a no-op npm. */
export async function remoteBin(bin: string) {
  await mkdir(bin, { recursive: true });
  await symlink(process.execPath, path.join(bin, "node"));
  await symlink("/usr/bin/nohup", path.join(bin, "nohup"));
  await writeFile(path.join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

export async function lines(file: string): Promise<any[]> {
  try { return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

/** Every light server and its supervisor that the managed scripts started under this remote HOME. */
export async function stopLightServers(home: string) {
  for (const info of await lines(path.join(home, ".heyclaude", "managed-sessions", "starts.jsonl"))) {
    for (const pid of [info.pid, info.serverPid]) try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
}
