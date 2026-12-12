import type { AuthMode, ContainerRuntime } from "../../shared/types";

export const CONTAINER_IMAGE = "docker.io/library/node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
export const CONTAINER_MEMORY = "2g";
export const CONTAINER_NAME = "heyclaude-server";

export function parseRuntimeInfo(name: "podman" | "docker", output: string, linger?: string): ContainerRuntime {
  if (name !== "podman" && name !== "docker") throw new Error("invalid_runtime");
  if (name === "podman" && !/^(true|false)$/.test(output.trim())) throw new Error("runtime_info_failed");
  const rootless = name === "podman" ? output.trim() === "true" : /rootless/.test(output);
  const result: ContainerRuntime = { name, rootless };
  if (name === "podman" && rootless && /^Linger=(yes|no)\s*$/.test(linger ?? "")) result.linger = linger!.trim() === "Linger=yes";
  return result;
}

export interface ContainerArgs {
  runtime: "podman" | "docker";
  purpose: "server" | "install" | "auth";
  uid: number;
  gid: number;
  bundle: string;
  home?: string;
  sessions?: string;
  claudeConfig?: string;
  npmCache?: string;
  envFile?: string;
  version?: string;
  configHash?: string;
  authMode?: AuthMode;
  authWorker?: string;
  action?: "login" | "logout" | "status";
  arch?: string;
  socketDir?: string;
  egress?: "direct" | "relay";
}

// This function is also embedded in the remote Node script; keep it self-contained.
export function containerRunArgs(o: ContainerArgs): string[] {
  if (o.runtime !== "podman" && o.runtime !== "docker") throw new Error("invalid_runtime");
  if (!Number.isInteger(o.uid) || o.uid < 0 || !Number.isInteger(o.gid) || o.gid < 0) throw new Error("invalid_user");
  for (const value of [o.bundle, o.home, o.sessions, o.claudeConfig, o.npmCache, o.envFile, o.socketDir]) {
    if (value !== undefined && (!value.startsWith("/") || /[:\r\n\x00]/.test(value))) throw new Error("unsafe_path");
  }
  if (o.egress === "relay" && o.runtime !== "podman") throw new Error("relay_requires_podman");
  const args = ["run"];
  if (o.purpose === "server") args.push(...(o.egress === "relay" ? [] : ["--detach"]), "--name", CONTAINER_NAME);
  else args.push("--rm", ...(o.purpose === "auth" ? ["-i"] : []));
  if (o.egress === "relay") args.push("--network=host");
  args.push("--init", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=512", "--memory=" + CONTAINER_MEMORY,
    "--tmpfs", "/tmp:rw,size=256m,mode=1777");
  if (o.runtime === "podman") args.push("--userns=keep-id");
  else args.push("--user", o.uid + ":" + o.gid);
  args.push("--restart=no", "--log-driver", o.runtime === "podman" ? "k8s-file" : "json-file", "--log-opt", "max-size=5mb", "--workdir", "/opt/heyclaude",
    "--volume", o.bundle + ":/opt/heyclaude:" + (o.purpose === "install" ? "rw" : "ro"));
  if (o.purpose === "install") {
    if (!o.npmCache) throw new Error("invalid_container_config");
    args.push("--volume", o.npmCache + ":/data/npm-cache:rw", "--env", "HOME=/tmp", "--env", "npm_config_cache=/data/npm-cache",
      CONTAINER_IMAGE, "npm", "ci", "--omit=dev", "--no-audit", "--no-fund");
    return args;
  }
  if (!o.home || !o.envFile) throw new Error("invalid_container_config");
  args.push("--volume", o.home + ":/data/home:rw", "--env-file", o.envFile);
  if (o.purpose === "auth" || o.authMode === "claude-login") {
    if (!o.claudeConfig) throw new Error("invalid_container_config");
    args.push("--volume", o.claudeConfig + ":/data/claude-config:rw");
  }
  if (o.purpose === "server") {
    if (!o.sessions || !o.version || !o.configHash || !o.socketDir) throw new Error("invalid_container_config");
    // Same path inside as on the host: Claude Code keys its transcripts by the absolute working directory, so a
    // session started in "direct" mode can be resumed in a container and vice versa.
    args.push("--volume", o.sessions + ":" + o.sessions + ":rw", "--label", "heyclaude.managed=1", "--label", "heyclaude.version=" + o.version,
      "--label", "heyclaude.configHash=" + o.configHash, "--label", "heyclaude.egress=" + (o.egress ?? "direct"),
      "--volume", o.socketDir + ":" + o.socketDir + ":rw", CONTAINER_IMAGE, "node", "server.mjs");
  } else {
    if (!o.authWorker || !o.action || (o.arch !== "x64" && o.arch !== "arm64")) throw new Error("invalid_container_config");
    args.push(CONTAINER_IMAGE, "node", "--input-type=commonjs", "-e", o.authWorker, o.action,
      "/opt/heyclaude/node_modules/@anthropic-ai/claude-agent-sdk-linux-" + o.arch + "/claude");
  }
  return args;
}

export interface ContainerInfo { exists: true; running: boolean; state: string; managed: boolean; id: string; version?: string; configHash?: string; egress?: string; created?: string }
export function parseContainerInfo(output: string): ContainerInfo {
  const values = JSON.parse(output);
  const value = Array.isArray(values) ? values[0] : values;
  if (!value || typeof value.Id !== "string" || !value.State || !value.Config) throw new Error("container_inspect_failed");
  const labels = value.Config.Labels ?? {};
  return { exists: true, id: value.Id, running: value.State.Running === true, state: value.State.Status, managed: labels["heyclaude.managed"] === "1",
    version: labels["heyclaude.version"], configHash: labels["heyclaude.configHash"], egress: labels["heyclaude.egress"],
    created: typeof value.Created === "string" ? value.Created : undefined };
}

/** Issue #69 item 1: a stopped container this old that is still not exited belongs to no start in progress. */
export const STALE_CONTAINER_MS = 120_000;
/**
 * Issue #69 item 1: a fixed code for a `run` that failed, from the runtime's stderr. The text itself stays on the server
 * (it can quote paths, image registries or environment). Embedded in the remote script; keep it self-contained.
 */
export function runFailure(stderr: string): string {
  if (/no space left on device|disk quota exceeded/i.test(stderr)) return "container_no_space";
  if (/cannot allocate memory|out of memory/i.test(stderr)) return "container_no_memory";
  return "container_run_failed";
}

export const containerPrelude = `
const CONTAINER_IMAGE=${JSON.stringify(CONTAINER_IMAGE)}, CONTAINER_NAME=${JSON.stringify(CONTAINER_NAME)}, CONTAINER_MEMORY=${JSON.stringify(CONTAINER_MEMORY)};
${parseRuntimeInfo.toString()}
${containerRunArgs.toString()}
${parseContainerInfo.toString()}
${runFailure.toString()}
const STALE_CONTAINER_MS=${STALE_CONTAINER_MS};
` + String.raw`
function runtimeCommand(name, args, progress = false) {
  if(name !== 'podman' && name !== 'docker' && name !== 'loginctl') throw Error('invalid_runtime');
  return new Promise(resolve => {
    const child=require('node:child_process').spawn(name,args,{stdio:['ignore','pipe','pipe']});
    // errors: the tail of stderr, only ever classified on the server (runFailure), never printed (issue #72 F).
    let output='', errors='', count=0;
    child.stdout.on('data',chunk=>{if(output.length<65536)output+=chunk; if(progress)process.stdout.write(JSON.stringify({progress:++count})+'\n');});
    child.stderr.on('data',chunk=>{errors=(errors+chunk).slice(-8192);if(progress)process.stdout.write(JSON.stringify({progress:++count})+'\n');});
    child.on('error',()=>resolve({code:-1,output:'',errors:''}));child.on('close',code=>resolve({code,output,errors}));
  });
}
function hasBinary(name) {
  return (process.env.PATH || '').split(path.delimiter).some(dir=>{try{fs.accessSync(path.join(dir,name),fs.constants.X_OK);return true;}catch{return false;}});
}
let runtimeProbeError;
async function detectRuntime(required=false,requested) {
  if(requested!==undefined && requested!=='podman' && requested!=='docker')throw Error('invalid_runtime');
  const name=requested ? (hasBinary(requested)?requested:undefined) : hasBinary('podman')?'podman':hasBinary('docker')?'docker':undefined;
  if(!name){if(required)throw Error('runtime_missing');return null;}
  const info=await runtimeCommand(name,['info','--format',name==='podman'?'{{.Host.Security.Rootless}}':'{{.SecurityOptions}}']);
  if(info.code!==0){if(required)throw Error('runtime_info_failed');runtimeProbeError='runtime_info_failed';return null;}
  let linger;
  if(name==='podman' && info.output.trim()==='true') {
    const result=await runtimeCommand('loginctl',['show-user',process.env.USER || require('node:os').userInfo().username,'-p','Linger']);
    if(result.code===0)linger=result.output;
  }
  try{return parseRuntimeInfo(name,info.output,linger);}catch(error){if(required)throw error;runtimeProbeError='runtime_info_failed';return null;}
}
async function inspectContainer(runtime, owned=false, id=CONTAINER_NAME) {
  if(!runtime)return null;
  const result=await runtimeCommand(runtime.name,['inspect',id]);
  if(result.code!==0)return null;
  const info=parseContainerInfo(result.output);
  if(owned && !info.managed)throw Error('foreign_container');
  return info;
}
function containerOptions(runtime,purpose,bundle) {
  const user=require('node:os').userInfo();
  return {runtime:runtime.name,purpose,bundle,uid:user.uid,gid:user.gid};
}
async function containerPort(runtime,id) {
  const result=await runtimeCommand(runtime.name,['port',id,'8787/tcp']);
  const match=result.output.trim().match(/^127\.0\.0\.1:(\d+)$/);
  if(result.code!==0 || !match || Number(match[1])<1 || Number(match[1])>65535)throw Error('container_port_failed');
  return Number(match[1]);
}
function rawEnv(values) {
  let result='';
  for(const [key,value] of Object.entries(values)) {
    if(!/^[A-Z][A-Z0-9_]*$/.test(key) || /[\r\n\x00]/.test(value))throw Error('invalid_config');
    result+=key+'='+value+'\n';
  }
  return result;
}
async function containerStatus(runtime,info) {
  if(!info?.managed || !info.running)return null;
  const socket=validateSocketPath(path.join(root,'sock/server.sock'));
  let status=await statusAt({socket});
  let transport={socket};
  if(!status) {
    // Task 8/9 containers still expose a loopback port; keep their busy/upgrade state readable.
    let port;try{port=await containerPort(runtime,info.id);}catch{return null;}
    status=await statusAt({port});transport={port};
  }
  if(!status || status.version!==info.version || status.configHash!==info.configHash)return null;
  if(status.egress==='relay'||info.egress==='relay'){try{process.kill(status.pid,0);}catch(e){if(e.code==='ESRCH')return null;}}
  const owned={pid:status.pid,...transport,version:status.version,startedAt:status.startedAt,isolation:'container',egress:status.egress||info.egress||'direct',runtime:runtime.name,containerId:info.id};
  // Only the fields above are this function's; the rest (relayNonce, which the relay runner publishes) come from the run
  // file as it is now. A copy read before the status request could predate a runner's publish and drop its nonce, and
  // the relay start waits for that nonce. The runner also puts it back if a write still lands in between.
  const latest=readRun();
  const run={...(latest?.pid===status.pid?latest:{}),...owned};
  if(transport.socket)delete run.port;else delete run.socket;
  // Issue #72 F: a status check only writes when something changed, and a failed write (full disk) does not fail it.
  const text=JSON.stringify(run)+'\n';
  let previous;try{previous=fs.readFileSync(safe('run/server.json'),'utf8');}catch{}
  if(previous!==text){try{safe('run',true);atomic('run/server.json',text);}catch(e){if(e.message==='unsafe_path')throw e;}}
  return {...status,...run};
}
// locked: the caller holds the start lock (issue #69 item 1), so a stopped container in any state is no start in
// progress and is replaced. Without the lock only exited / dead ones, or ones created long ago, are.
async function removeContainer(runtime, locked=false) {
  const info=await inspectContainer(runtime,true);if(!info)return true;
  const stale=Date.now()-Date.parse(info.created||'')>STALE_CONTAINER_MS;
  if(!info.running && info.state!=='exited' && info.state!=='dead' && !locked && !stale)return false;
  if(info.running) {
    const status=await containerStatus(runtime,info);
    if(!status || status.sessions>0)return false;
    if(!await statusAt(status,'POST'))return false;
    const stop=await runtimeCommand(runtime.name,['stop','-t','5',info.id]);if(stop.code!==0)throw Error('container_stop_failed');
  }
  const latest=await inspectContainer(runtime,true,info.id);
  if(!latest)return true;
  if(latest.id!==info.id || latest.running)throw Error('container_changed');
  const removed=await runtimeCommand(runtime.name,['rm',info.id]);if(removed.code!==0)throw Error('container_remove_failed');
  return true;
}
`;
