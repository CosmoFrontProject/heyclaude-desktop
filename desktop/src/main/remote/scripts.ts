import { authWorker } from "./auth-worker";
import { DEFAULT_PREINSTALLED_ROOT, DEFAULT_SERVER_API_BASE_URL, validPreinstalledRoot } from "../../shared/connections";
import { newerServer } from "./server-release";
import { createHash } from "node:crypto";
import type { Isolation, SshConnection } from "../../shared/types";
import { containerPrelude } from "./container";
import { relayPrelude, relayPaths, validateSocketPath } from "./relay";
export { validateSocketPath } from "./relay";

export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export interface RunFile { pid: number; port?: number; socket?: string; version: string; startedAt: string; egress?: "direct" | "relay"; relayNonce?: string }
export interface RemoteStatus extends RunFile { sessions: number; authMode?: string; configHash?: string; isolation?: Isolation; runtime?: "podman" | "docker"; egressIp?: string | null }
export function parseRunFile(value: unknown): RunFile | undefined {
  const x = value as RunFile;
  if (!x || !Number.isInteger(x.pid) || x.pid < 1 || typeof x.version !== "string" || !/^[A-Za-z0-9][\w.+-]{0,127}$/.test(x.version)
    || typeof x.startedAt !== "string" || !Number.isFinite(Date.parse(x.startedAt)) || x.egress !== undefined && x.egress !== "direct" && x.egress !== "relay") return;
  if (x.socket !== undefined) { try { validateSocketPath(x.socket); } catch { return; } }
  else if (!Number.isInteger(x.port) || x.port! < 1 || x.port! > 65535) return;
  return { pid: x.pid, ...(x.socket ? {socket:x.socket} : {port:x.port}), version:x.version, startedAt:x.startedAt, ...(x.egress ? {egress:x.egress} : {}) };
}
export function restartDecision(current: RemoteStatus | undefined, version: string, configHash: string, forceOwn = false): "start" | "keep" | "restart" | "busy" {
  if (!current) return "start";
  if (current.version === version && current.configHash === configHash) return "keep";
  // Issue #15 item 6: a newer release with the same configuration is kept, never swapped back to an older one.
  if (!forceOwn && current.configHash === configHash && newerServer(current.version, version)) return "keep";
  return current.sessions > 0 ? "busy" : "restart";
}
/** A preinstalled connection's data root on the server (validated); see docs/preinstalled-server.md. */
export function preinstalledRoot(config: Pick<SshConnection, "preinstalledRoot">): string {
  return validPreinstalledRoot(config.preinstalledRoot ?? DEFAULT_PREINSTALLED_ROOT);
}
/**
 * The run mode the server itself reports in /status and run/server.json. A preinstalled server runs with
 * HEYCLAUDE_IN_CONTAINER=1 (deploy/preinstalled/app/launcher.mjs), so it says "container".
 */
export function serverIsolation(config: Pick<SshConnection, "isolation">): "container" | "none" {
  return config.isolation === "none" ? "none" : "container";
}
export function envContent(config: SshConnection): string {
  const base = config.apiBaseUrl || DEFAULT_SERVER_API_BASE_URL;
  // A preinstalled server never uses the relay egress: the platform owns its network.
  if (config.isolation === "preinstalled") config = { ...config, egress: "direct" };
  const url = new URL(base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || /[\r\n\x00]/.test(base)) throw new Error("网关地址必须是无用户名和密码的 HTTP(S) URL");
  const values: Record<string, string> = {
    HEYCLAUDE_MANAGED: "1", PORT: "0", HOST: "127.0.0.1", HEYCLAUDE_AUTH_MODE: config.authMode,
    HEYCLAUDE_EGRESS: config.egress ?? "direct",
    HEYCLAUDE_NATIVE_AUTO: config.nativeAuto && !config.stripBetas ? "1" : "0",
  };
  if (config.egress === "relay") { const relay=relayPaths(config.relay); values.HEYCLAUDE_RELAY_CLIENT=relay.client; values.HEYCLAUDE_RELAY_CONFIG=relay.config; }
  if (config.isolation === "container" || config.isolation === "preinstalled") values.HEYCLAUDE_IN_CONTAINER = "1";
  // Not read by the server or the image's launcher (it only takes a fixed list of keys): it makes the configuration hash,
  // the connection signature and the host-conflict check tell a preinstalled server and its data root apart.
  if (config.isolation === "preinstalled") values.HEYCLAUDE_PREINSTALLED_ROOT = preinstalledRoot(config);
  if (config.stripBetas) values.HEYCLAUDE_STRIP_BETAS = "1";
  if (config.authMode === "api-key") values.ANTHROPIC_BASE_URL = base;
  return Object.entries(values).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join("\n") + "\n";
}

// Every write checks each existing path component before following it.
const prelude = `
process.umask(0o077);
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), http = require('node:http');
const root = path.join(require('node:os').homedir(), '.heyclaude');
// create=false (issue #69 item 2): look up an existing path without creating anything; a missing piece is bundle_missing.
// Version directories are only ever looked up this way: creating them made empty directories that deploys took for installs.
function safe(rel, directory = false, create = true) {
  const target = path.resolve(root, rel || '.');
  if (target !== root && !target.startsWith(root + path.sep)) throw Error('unsafe_path');
  const pieces = path.relative(path.dirname(root), target).split(path.sep);
  let current = path.dirname(root);
  for (let i = 0; i < pieces.length; i++) {
    current = path.join(current, pieces[i]);
    const dir = i < pieces.length - 1 || directory;
    let st; try { st = fs.lstatSync(current); } catch(e) { if(e.code !== 'ENOENT') throw e; }
    if (!st && !create) throw Error('bundle_missing');
    // Concurrent starts may create the same directory; re-check whatever won the race.
    if (!st && dir) try { fs.mkdirSync(current, {mode: 0o700}); } catch(e) { if(e.code !== 'EEXIST') throw e; st = fs.lstatSync(current); }
    if (st && (st.isSymbolicLink() || dir && !st.isDirectory())) throw Error('unsafe_path');
    if(dir && create) fs.chmodSync(current, 0o700);
  }
  return target;
}
// Issue #72 F (broken version directories): the bundle files plus each runtime dependency named by its package.json.
function bundleIntact(rel, expected) {
  try {
    const dir=safe(rel,true,false), hashes={};
    for(const name of ['server.mjs','package.json','package-lock.json']) {
      const file=safe(rel+'/'+name,false,false);if(!fs.lstatSync(file).isFile())return {intact:false,hashes:null};
      hashes[name]=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      if(expected && expected[name]!==hashes[name])return {intact:false,hashes};
    }
    const pkg=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
    for(const dep of Object.keys(pkg.dependencies||{})) {
      if(!/^(@[A-Za-z0-9._-]+[/])?[A-Za-z0-9._-]+$/.test(dep))return {intact:false,hashes};
      // node_modules may legitimately be a link (fixtures); statSync follows it only to read.
      if(!fs.statSync(path.join(dir,'node_modules',dep,'package.json')).isFile())return {intact:false,hashes};
    }
    return {intact:true,hashes};
  } catch(e) { if(e.message==='unsafe_path')throw e; return {intact:false,hashes:null}; }
}
function runningDir(run) { return run && typeof run.version==='string' ? run.version+(run.isolation==='container'?'-c':'') : null; }
function atomic(rel, data) {
  const dest = safe(rel), temp = safe(rel + '.tmp-' + crypto.randomBytes(8).toString('hex'));
  // A failed write (full disk) must not leave its temp file behind (issue #72 F).
  try { fs.writeFileSync(temp, data, {mode: 0o600, flag:'wx'}); fs.renameSync(temp, dest); } catch(e) { try { fs.unlinkSync(temp); } catch {} throw e; }
  fs.chmodSync(dest,0o600);
}
function readRun() {
  try { const r = JSON.parse(fs.readFileSync(safe('run/server.json'),'utf8'));
    if (!Number.isInteger(r.pid) || r.pid < 1 || typeof r.version !== 'string' || typeof r.startedAt !== 'string') return null;
    if(r.socket!==undefined)validateSocketPath(r.socket);else if(!Number.isInteger(r.port)||r.port<1||r.port>65535)return null;
    return r;
  } catch { return null; }
}
function statusAt(target, method = 'GET', expected) { return new Promise(resolve => {
  let token; try { token = fs.readFileSync(safe('token'),'utf8').trim(); } catch { return resolve(null); }
  const transport=typeof target==='number'?{hostname:'127.0.0.1',port:target}:target.socket?{socketPath:validateSocketPath(target.socket)}:{hostname:'127.0.0.1',port:target.port};
  const request = http.request({...transport, path:method === 'GET' ? '/status' : '/shutdown', method, headers:{Authorization:'Bearer ' + token}, timeout:2500}, response => {
    let text = ''; response.on('data', chunk => { text += chunk; if(text.length > 65536) request.destroy(); });
    response.on('end', () => { try { const s = JSON.parse(text); resolve(response.statusCode === 200 && (method !== 'GET' || Number.isInteger(s.pid) && s.pid>0 && typeof s.version==='string' && typeof s.startedAt==='string' && (!expected || s.pid === expected.pid && s.version === expected.version) && Number.isInteger(s.sessions) && s.sessions >= 0) ? s : null); } catch { resolve(null); } });
  }); request.on('timeout',()=>request.destroy()); request.on('error',()=>resolve(null)); request.end();
}); }
function relayLogTail() {
  try {const file=safe('logs/relay-client.log'),fd=fs.openSync(file,'r');try{const size=fs.fstatSync(fd).size,buf=Buffer.alloc(Math.min(size,131072));fs.readSync(fd,buf,0,buf.length,Math.max(0,size-buf.length));return buf.toString();}finally{fs.closeSync(fd);}}catch{return '';}
}
async function waitRelayExit(run, timeout=12000) {
  let nonce=run?.relayNonce;try{nonce=nonce||JSON.parse(fs.readFileSync(safe('run/relay-state.json'),'utf8')).nonce;}catch{}
  if(!nonce)return;
  const until=Date.now()+timeout;
  while(Date.now()<until){if(relayLogTail().includes('HEYCLAUDE_RELAY_EXIT '+nonce+' '))return;await new Promise(resolve=>setTimeout(resolve,100));}
  throw Error('relay_stop_timeout');
}
async function requestStatus(method = 'GET') {
  const r=readRun();
  if(r?.egress==='relay'){try{process.kill(r.pid,0);}catch(e){if(e.code==='ESRCH')return null;}}
  if(r && r.isolation!=='container') {
    const status=await statusAt(r,method,r);if(status)return {...status,...r,isolation:r.isolation||'none',egress:r.egress||status.egress||'direct'};
  }
  let runtime=r && (r.runtime==='podman' || r.runtime==='docker') ? {name:r.runtime} : await detectRuntime();
  let info=await inspectContainer(runtime,true);
  if(!info && r?.runtime) {runtime=await detectRuntime();info=await inspectContainer(runtime,true);}
  const status=await containerStatus(runtime,info);
  if(!status)return null;
  return method==='GET' ? status : statusAt(status,method);
}
async function withStartLock(start) {
  safe('run',true);const file=safe('run/start.lock'), nonce=crypto.randomBytes(16).toString('hex'), deadline=Date.now()+18000;
  let acquired=false;
  while(Date.now()<deadline) {
    try {fs.writeFileSync(file,JSON.stringify({pid:process.pid,nonce}),{mode:0o600,flag:'wx'});acquired=true;break;}
    catch(e) {
      if(e.code!=='EEXIST')throw e;
      try {
        const st=fs.lstatSync(safe('run/start.lock')), owner=JSON.parse(fs.readFileSync(file,'utf8'));
        if(Number.isInteger(owner.pid) && owner.pid>0) {
          let live=true;try{process.kill(owner.pid,0);}catch(error){if(error.code==='ESRCH')live=false;}
          if(!live && fs.lstatSync(file).ino===st.ino)fs.unlinkSync(file);
        }
      }catch(error){if(error.message==='unsafe_path')throw error;}
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  }
  if(!acquired)throw Error('start_lock_busy');
  try {
    if(await start()===false)return;
    // Keep cross-mode starters out until the detached process has published its state.
    const readyBy=Date.now()+9000;
    while(Date.now()<readyBy) {try{if(await requestStatus())break;}catch{} await new Promise(resolve=>setTimeout(resolve,100));}
  } finally {
    try {if(JSON.parse(fs.readFileSync(safe('run/start.lock'),'utf8')).nonce===nonce)fs.unlinkSync(file);}catch{}
  }
}
`;
// A remote script's root is ~/.heyclaude unless a preinstalled server's data root is given. Either way every path goes
// through safe() under it, and no symbolic link is followed.
const HOME_ROOT = "path.join(require('node:os').homedir(), '.heyclaude')";
/** The remote copy of validPreinstalledRoot's rules; a bad root is unsafe_path. */
const fixedRootSource = String.raw`
function fixedRoot(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value === '/' || value.length > 80 || value.endsWith('/')
    || /[\s:\\\x00-\x1f\x7f]/.test(value) || value.includes('//') || value.split('/').some(part => part === '.' || part === '..')) throw Error('unsafe_path');
  return value;
}`;
function preludeFor(root?: string): string {
  if (root === undefined) return prelude;
  validPreinstalledRoot(root);
  if (!prelude.includes(HOME_ROOT)) throw new Error("remote prelude changed");
  return prelude.replace(HOME_ROOT, `fixedRoot(${JSON.stringify(root)})`) + fixedRootSource;
}
const nodeCommand = (source: string, root?: string) => `node -e ${shellQuote(`${preludeFor(root)}\n${relayPrelude}\n${containerPrelude}\n${root === undefined ? "" : preinstalledPrelude}\n(async()=>{${source}\n})().catch(e=>{process.stdout.write(JSON.stringify({error: String(e.message).match(/^(unsafe_path|[a-z_]+)$/)?.[0] || 'remote_operation_failed'}));process.exitCode=1;});`)}`;

/**
 * Where the preinstalled image puts its own server package (deploy/preinstalled/Dockerfile), read-only to the SSH user:
 * /opt/cruntime/server, or /opt/heyclaude/server in images before 2026-11-24. The first that exists is used.
 */
export const PREINSTALLED_SERVER_DIRS: readonly string[] = ["/opt/cruntime/server", "/opt/heyclaude/server"];
export const PREINSTALLED_SERVER_DIR = PREINSTALLED_SERVER_DIRS[0];
/**
 * Which of the candidate data roots the server uses (the image defaults, newest first): the one whose run/server.sock is a
 * socket, else the first that is a directory, else "none". Plain shell, no node needed; the candidates are fixed paths
 * (IMAGE_PREINSTALLED_ROOTS), never user input. A symbolic link is never taken.
 */
export function preinstalledResolveScript(candidates: readonly string[]): string {
  for (const c of candidates) validPreinstalledRoot(c);
  const list = candidates.map((c) => `'${c}'`).join(" ");
  return `for d in ${list}; do if [ ! -L "$d" ] && [ -S "$d/run/server.sock" ]; then printf '%s' "$d"; exit 0; fi; done; `
    + `for d in ${list}; do if [ ! -L "$d" ] && [ -d "$d" ]; then printf '%s' "$d"; exit 0; fi; done; printf none`;
}
/** The one socket a preinstalled server listens on, relative to its data root (the image's launcher sets HEYCLAUDE_SOCKET). */
export const PREINSTALLED_SOCKET = "run/server.sock";
/**
 * Helpers of the preinstalled scripts. Nothing here creates the data root (the image's launcher does), starts or stops a
 * process, or runs a container command: the platform owns the container and the service in it. HEYCLAUDE_PREINSTALLED_SERVER
 * (the SSH account's own environment; tests) may move the server package, never the socket.
 */
const preinstalledPrelude = String.raw`
const serverDir=validateSocketPath(process.env.HEYCLAUDE_PREINSTALLED_SERVER||${JSON.stringify(PREINSTALLED_SERVER_DIRS)}.find(d=>{try{return fs.statSync(d).isDirectory();}catch{return false;}})||${JSON.stringify(PREINSTALLED_SERVER_DIR)});
function rootReady(){
  let st;try{st=fs.lstatSync(root);}catch(e){if(e.code==='ENOENT')return false;throw e;}
  if(st.isSymbolicLink()||!st.isDirectory())throw Error('unsafe_path');
  return true;
}
function preinstalledSocket(){return validateSocketPath(path.join(root,${JSON.stringify(PREINSTALLED_SOCKET)}));}
// Only the fixed socket under the data root is asked; run/server.json is not trusted for an address.
async function preinstalledStatus(method='GET'){
  if(!rootReady())return null;
  try{safe('run',true,false);safe('token',false,false);}catch(e){if(e.message==='unsafe_path')throw e;return null;}
  const socket=preinstalledSocket();
  const status=await statusAt({socket},method);
  if(!status||method!=='GET')return status;
  if(status.socket!==socket)return null;
  return {...status,isolation:status.isolation||'none',egress:status.egress||'direct'};
}
const versionName=v=>typeof v==='string'&&/^[A-Za-z0-9][\w.+-]{0,127}$/.test(v)?v:null;
// The version <root>/server/current names (a bare name, so always under <root>/server/), or null: none, or not safe to use.
function dataCurrent(){
  try{const parent=safe('server',true,false),link=path.join(parent,'current');if(!fs.lstatSync(link).isSymbolicLink())return null;return versionName(fs.readlinkSync(link));}
  catch{return null;}
}
// What the image's launcher wrote to run/launcher.json (deploy/preinstalled/app/launcher.mjs): fixed fields only.
function launcherState(){
  try{
    const file=safe('run/launcher.json',false,false);if(!fs.lstatSync(file).isFile())return null;
    const s=JSON.parse(fs.readFileSync(file,'utf8')),reasons=['quick_exits','unsafe','incomplete','unreadable'];
    return {using:s.using==='data'?'data':'image',version:versionName(s.version),rejected:s.rejected&&reasons.includes(s.rejected.reason)?{current:versionName(s.rejected.current),reason:s.rejected.reason}:null};
  }catch{return null;}
}
`;

export function probeScript(config?: SshConnection): string {
  const relay = config?.egress === "relay" ? relayPaths(config.relay) : undefined;
  return `if ! command -v node >/dev/null 2>&1; then printf '%s' '{"error":"node_missing"}'; elif ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then printf '%s' '{"error":"node_old"}'; else ${nodeCommand(`
    const socketPath=validateSocketPath(path.join(root,'sock/server.sock')), nodePath=validateSocketPath(process.execPath), account=require('node:os').userInfo();
    ${relay ? `
    const relay=${JSON.stringify(relay)};
    if(process.platform!=='linux')throw Error('relay_requires_linux');
    try{fs.accessSync(relay.client,fs.constants.X_OK);if(!fs.statSync(relay.client).isFile())throw Error();}catch{throw Error('relay_client_missing');}
    const sudo=require('node:child_process').spawnSync('sudo',['-n','true'],{stdio:'ignore'});
    if(sudo.status!==0)throw Error('relay_sudo_refused');
    if(!hasBinary('ip'))throw Error('relay_ip_missing');if(!hasBinary('nft'))throw Error('relay_nft_missing');
    ` : ""}
    let installedVersion = null;
    try { const link = fs.readlinkSync(safe('server') + '/current'); if (/^[A-Za-z0-9][\\w.+-]{0,127}$/.test(link)) installedVersion = link; } catch {}
    const runtime=await detectRuntime(), container=await inspectContainer(runtime);
    ${relay && config?.isolation === "container" ? "if(runtime?.name!=='podman')throw Error('relay_requires_podman');" : ""}
    const running=container?.managed && container.running ? await containerStatus(runtime,container) : await requestStatus();
    const activeRuntime=running?.runtime ? await detectRuntime(false,running.runtime) : null;
    // Issue #72 F: whether the version current points to is complete, so the client reinstalls a broken one.
    const installed=installedVersion ? {...bundleIntact('server/'+installedVersion),running:!!running && runningDir(running)===installedVersion} : null;
    process.stdout.write(JSON.stringify({socketPath,nodePath,username:account.username,uid:account.uid,platform:process.platform,arch:process.arch,node:process.versions.node,installedVersion,installed,runtime,activeRuntime,runtimeError:runtimeProbeError,container,running}));
  `)}; fi`;
}
export function statusScript(): string { return nodeCommand(`process.stdout.write(JSON.stringify(await requestStatus()));`); }
export function tokenScript(): string { return nodeCommand(`
  const dest = safe('token');
  let existing=null; try { existing=fs.readFileSync(dest,'utf8'); } catch(e) { if(e.code!=='ENOENT') throw e; }
  // Issue #72 F: written in full to a private temp file first, then linked into place only if still absent. Creating the
  // token in place left an empty file when the disk was full, and every later connection failed on it. Such an empty
  // file (no server can have started with it) is replaced.
  if(existing===null || existing.trim()==='') {
    const temp=safe('token.tmp-'+crypto.randomBytes(8).toString('hex'));
    try {
      fs.writeFileSync(temp,crypto.randomBytes(32).toString('hex')+'\\n',{mode:0o600,flag:'wx'});
      if(existing!==null) fs.renameSync(temp,dest);
      // A file system without hard links falls back to a rename, which a concurrent first connection could race.
      else try { fs.linkSync(temp,dest); } catch(e) { if(e.code!=='EEXIST' && !fs.existsSync(dest)) fs.renameSync(temp,dest); }
    } finally { fs.rmSync(temp,{force:true}); }
  }
  fs.chmodSync(dest,0o600); const token=fs.readFileSync(dest,'utf8').trim(); if(!/^[a-f0-9]{64}$/.test(token)) throw Error('invalid_managed_token');
  process.stdout.write(JSON.stringify({token}));
`); }

export function imageScript(): string { return nodeCommand(`
  const runtime=await detectRuntime(true);await inspectContainer(runtime,true);
  const exists=await runtimeCommand(runtime.name,['image',runtime.name==='podman'?'exists':'inspect',CONTAINER_IMAGE]);
  if(exists.code!==0) {
    const result=await runtimeCommand(runtime.name,['pull',CONTAINER_IMAGE],true);
    if(result.code!==0)throw Error('image_pull_failed');
  }
  process.stdout.write(JSON.stringify({prepared:true})+'\\n');
`); }

/**
 * root: a preinstalled server's data root (docs/preinstalled-server.md). The same direct-run install under `<root>/server/`
 * (the image's node and npm), which the image's launcher prefers over its own copy. The root must already exist.
 */
export function deployScript(isolation: Isolation = "none", root?: string): string {
  if (root !== undefined && isolation === "container") throw new Error("preinstalled deploys run directly");
  return nodeCommand(`
  ${root === undefined ? "" : "if(!rootReady())throw Error('preinstalled_root_missing');"}
  let input=''; for await(const chunk of process.stdin) { input+=chunk; if(input.length > 64*1024*1024) throw Error('bundle_too_large'); }
  const bundle = JSON.parse(input); if(!/^[A-Za-z0-9][\\w.+-]{0,127}$/.test(bundle.version)) throw Error('invalid_version');
  const versionDir=bundle.version+${JSON.stringify(isolation === "container" ? "-c" : "")};
  const parent=safe('server',true), final=safe('server/'+versionDir), names=['server.mjs','package.json','package-lock.json'];
  const bytes={}; for (const name of names) {
    const file=bundle.files[name]; if(!file || !/^[a-f0-9]{64}$/.test(file.sha256)) throw Error('invalid_bundle');
    bytes[name]=Buffer.from(file.content,'base64'); if(crypto.createHash('sha256').update(bytes[name]).digest('hex') !== file.sha256) throw Error('checksum_failed');
  }
  const expected=Object.fromEntries(names.map(name=>[name,bundle.files[name].sha256]));
  let reuse=fs.existsSync(final) && bundleIntact('server/'+versionDir,expected).intact;
  if(fs.existsSync(final) && !reuse) {
    // Issue #69 item 2 / #72 F: an empty directory, missing or changed files, or missing dependencies are a broken install,
    // moved aside (pruneScript deletes it) and installed again. Never the directory the server runs from right now.
    if(${root === undefined ? "runningDir(readRun())" : "readRun()?.version"}===versionDir) throw Error('checksum_failed');
    fs.renameSync(final,safe('server/.broken-'+crypto.randomBytes(12).toString('hex')));
  }
  if(!reuse) {
    const relative='server/.install-'+crypto.randomBytes(12).toString('hex'), dir=safe(relative,true);
    try {
      for (const name of names) atomic(relative+'/'+name,bytes[name]);
      process.stdout.write(JSON.stringify({uploaded:true})+'\\n');
      ${isolation === "container" ? `const runtime=await detectRuntime(true), options=containerOptions(runtime,'install',dir);options.npmCache=safe('npm-cache',true);
      const child=require('node:child_process').spawn(runtime.name,containerRunArgs(options),{cwd:dir,stdio:['ignore','pipe','pipe']});` : `const child=require('node:child_process').spawn('npm',['ci','--omit=dev','--no-audit','--no-fund'],{cwd:dir,env:{PATH:process.env.PATH,HOME:root,LANG:'C.UTF-8',TMPDIR:safe('tmp',true),XDG_CACHE_HOME:safe('cache',true),npm_config_cache:safe('npm-cache',true),npm_config_update_notifier:'false'},stdio:['ignore','pipe','pipe']});`}
      // npm output may contain registry credentials: expose activity only.
      let count=0; child.stdout.on('data',()=>process.stdout.write(JSON.stringify({progress:++count})+'\\n')); child.stderr.on('data',()=>process.stdout.write(JSON.stringify({progress:++count})+'\\n'));
      const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);}); if(code !== 0) throw Error('npm_install_failed');
      try { fs.renameSync(dir,final); } catch(e) {
        if(e.code !== 'EEXIST' && e.code !== 'ENOTEMPTY') throw e;
        for(const name of names) if(crypto.createHash('sha256').update(fs.readFileSync(safe('server/'+versionDir+'/'+name))).digest('hex') !== bundle.files[name].sha256) throw Error('checksum_failed');
      }
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  }
  const dest=path.join(parent,'current');
  try { if(!fs.lstatSync(dest).isSymbolicLink()) throw Error('unsafe_path'); } catch(e) { if(e.code !== 'ENOENT') throw e; }
  const link=path.join(parent,'current-'+crypto.randomBytes(8).toString('hex')); fs.symlinkSync(versionDir,link); fs.renameSync(link,dest);
  process.stdout.write(JSON.stringify({deployed:true})+'\\n');
`, root);
}

/**
 * Issue #22: server versions kept besides the one `current` points to and the one `run/server.json` (or the managed
 * container) runs. One spare keeps a switch back to the other run mode (direct / container), or back by one build,
 * from reinstalling the SDK's native package (hundreds of MB).
 */
export const KEEP_SPARE_VERSIONS = 1;
/** `.install-*` (and `current-*` link) leftovers older than this belong to an install that was killed. */
export const STALE_INSTALL_MS = 60 * 60_000;

/**
 * Issue #22: delete old version directories under `~/.heyclaude/server/` after a deploy. Only while the server has no
 * sessions (the same gate as a restart); keeps `current`, the running version (both run modes) and the newest
 * KEEP_SPARE_VERSIONS others. Only entries that look like ours are touched: a version-named directory holding
 * `server.mjs`, a stale `.install-<24 hex>` directory, a stale `current-<16 hex>` link. Every path goes through
 * `safe()`; symlinks are never followed. `managed-sessions/`, the rest of `~/.heyclaude` and a hand-deployed
 * `~/heyclaude` are outside `server/` and never read.
 */
export function pruneScript(root?: string): string { return nodeCommand(`
  ${root === undefined ? "" : `
  // A preinstalled data root: only <root>/server/ (the image's own server package is never looked at), only while the
  // server answers with no sessions; nothing is created.
  if(!rootReady() || !fs.existsSync(path.join(root,'server'))) { process.stdout.write(JSON.stringify({removed:[],kept:[],failed:0})); return; }`}
  const parent=safe('server',true), version=/^[A-Za-z0-9][\\w.+-]{0,129}$/, now=Date.now();
  // scripts/build-server.mjs: [r<release>-]<package version>-<12 hex>, plus -c for the container mode.
  const build=/^(r[1-9][0-9]{0,9}-)?[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.]+)?-[0-9a-f]{12}(-c)?$/;
  const run=readRun();
  let status=null;
  try { status=await ${root === undefined ? "requestStatus()" : "preinstalledStatus()"}; } catch { process.stdout.write(JSON.stringify({skipped:'status_unavailable'})); return; }
  if(status && status.sessions!==0) { process.stdout.write(JSON.stringify({skipped:'sessions_active'})); return; }
  ${root === undefined ? `// A direct-mode server that is alive but did not answer: its session count is unknown.
  if(!status && run && run.isolation!=='container') { let live=true; try{process.kill(run.pid,0);}catch(e){if(e.code==='ESRCH')live=false;} if(live){process.stdout.write(JSON.stringify({skipped:'status_unavailable'}));return;} }`
  : `// The launcher may be between two servers: which version it starts next is not known for sure.
  if(!status) { process.stdout.write(JSON.stringify({skipped:'status_unavailable'})); return; }`}
  const keep=new Set();
  try { const link=fs.readlinkSync(path.join(parent,'current')); if(version.test(link)) keep.add(link); } catch {}
  for(const v of [run?.version, status?.version]) if(typeof v==='string' && version.test(v)) { keep.add(v); keep.add(v+'-c'); }
  const removed=[], kept=[...keep].filter(name=>fs.existsSync(path.join(parent,name))), versions=[];
  let failed=0;
  const remove=name=>{ try { fs.rmSync(safe('server/'+name),{recursive:true,force:true}); removed.push(name); } catch { failed++; } };
  for(const item of fs.readdirSync(parent)) {
    let st; try { st=fs.lstatSync(path.join(parent,item)); } catch { continue; }
    if(/^\\.install-[0-9a-f]{24}$/.test(item)) { if(st.isDirectory() && now-st.mtimeMs>${STALE_INSTALL_MS}) remove(item); continue; }
    // Issue #72 F: broken installs a deploy moved aside; never the running server's directory (deployScript checks).
    if(/^\\.broken-[0-9a-f]{24}$/.test(item)) { if(st.isDirectory() && !st.isSymbolicLink()) remove(item); continue; }
    if(/^current-[0-9a-f]{16}$/.test(item)) { if(st.isSymbolicLink() && now-st.mtimeMs>${STALE_INSTALL_MS}) { try { safe('server'); fs.unlinkSync(path.join(parent,item)); removed.push(item); } catch { failed++; } } continue; }
    if(item==='current' || keep.has(item) || !version.test(item) || !st.isDirectory() || st.isSymbolicLink()) continue;
    // Issue #69 item 2: an empty directory named like a build version (older clients' lookups created them) is removed too.
    try { if(build.test(item) && fs.readdirSync(path.join(parent,item)).length===0) { remove(item); continue; } } catch { continue; }
    try { if(!fs.lstatSync(path.join(parent,item,'server.mjs')).isFile()) continue; } catch { continue; }
    versions.push({name:item,mtime:st.mtimeMs});
  }
  versions.sort((a,b)=>b.mtime-a.mtime);
  versions.forEach((entry,index)=>{ if(index<${KEEP_SPARE_VERSIONS}) kept.push(entry.name); else remove(entry.name); });
  process.stdout.write(JSON.stringify({removed,kept,failed}));
`, root); }

/** root: a preinstalled server's data root, which must already exist (its launcher creates it; this never does). */
export function configureScript(root?: string): string { return nodeCommand(`
  ${root === undefined ? "" : "if(!rootReady())throw Error('preinstalled_root_missing');"}
  let input=''; for await(const chunk of process.stdin) {input+=chunk; if(input.length>65536) throw Error('invalid_config');}
  const config=JSON.parse(input); if(typeof config.env !== 'string' || !/^[a-f0-9]{64}$/.test(config.hash)) throw Error('invalid_config');
  atomic('server.env',config.env+'HEYCLAUDE_CONFIG_HASH='+config.hash+'\\n'); safe('claude-config',true);
  process.stdout.write(JSON.stringify({configured:true}));
`, root); }

/**
 * Preinstalled servers (platform-managed containers, docs/preinstalled-server.md): what is there, read-only. Node 22+,
 * whether the data root exists (never created here), the image's server package version and the running server.
 * No container runtime is looked for or run.
 */
export function preinstalledProbeScript(root: string): string {
  return `if ! command -v node >/dev/null 2>&1; then printf '%s' '{"error":"node_missing"}'; elif ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then printf '%s' '{"error":"node_old"}'; else ${nodeCommand(`
    const account=require('node:os').userInfo(), exists=rootReady();
    let serverVersion=null;
    try { const manifest=JSON.parse(fs.readFileSync(path.join(serverDir,'manifest.json'),'utf8')); if(/^[A-Za-z0-9][\\w.+-]{0,127}$/.test(manifest.version)) serverVersion=manifest.version; } catch {}
    const running=exists ? await preinstalledStatus() : null;
    // For automatic upgrades: the image's npm, the deployed version and what the launcher refused.
    const current=exists ? dataCurrent() : null, launcher=exists ? launcherState() : null;
    process.stdout.write(JSON.stringify({socketPath:preinstalledSocket(),uid:account.uid,platform:process.platform,arch:process.arch,node:process.versions.node,root:exists,serverVersion,running,npm:hasBinary('npm'),current,launcher}));
  `, root)}; fi`;
}
/** The token the image's launcher created; a missing one is reported, never created (the service is not set up or not running). */
export function preinstalledTokenScript(root: string): string { return nodeCommand(`
  if(!rootReady())throw Error('preinstalled_root_missing');
  let file; try { file=safe('token',false,false); } catch(e) { if(e.message==='unsafe_path')throw e; throw Error('preinstalled_token_missing'); }
  if(!fs.lstatSync(file).isFile())throw Error('unsafe_path');
  const token=fs.readFileSync(file,'utf8').trim();
  if(!token)throw Error('preinstalled_token_missing');
  if(!/^[a-f0-9]{64}$/.test(token))throw Error('invalid_managed_token');
  process.stdout.write(JSON.stringify({token}));
`, root); }
export function preinstalledStatusScript(root: string): string { return nodeCommand(`process.stdout.write(JSON.stringify(await preinstalledStatus()));`, root); }
/**
 * Asks the preinstalled server to exit so the image's launcher starts it again with the new server.env: only the very
 * process the client checked (pid and start time) and only with no sessions. The server refuses /shutdown (409) when a
 * session opened in between. Prints true when the server accepted.
 */
export function preinstalledShutdownScript(root: string, expected: { pid: number; startedAt: string }): string {
  if (!Number.isSafeInteger(expected.pid) || expected.pid < 1 || typeof expected.startedAt !== "string" || !Number.isFinite(Date.parse(expected.startedAt))) throw new Error("服务器状态无效");
  return nodeCommand(`
    const status=await preinstalledStatus();
    if(!status || status.sessions!==0 || status.pid!==${expected.pid} || status.startedAt!==${JSON.stringify(expected.startedAt)}) { process.stdout.write('false'); return; }
    process.stdout.write(JSON.stringify(!!await preinstalledStatus('POST')));
  `, root);
}

/**
 * The program the client runs over SSH for each local connection to a preinstalled server (no port forwarding: the
 * platform's sshd and jump host allow none). It connects to the one socket under the data root, `<root>/run/server.sock`,
 * and joins it with stdin/stdout byte for byte. It takes no arguments and reads no address from the server, so nothing can
 * point it elsewhere. Refuses (exit 3) when the root or `run` is a symbolic link or not a directory, or the socket is not
 * a socket owned by this user; exit 4 when nothing listens. Never writes anything but the socket's bytes to stdout.
 */
export function bridgeCommand(root: string): string {
  const source = `${preludeFor(root)}\n${relayPrelude}\n${preinstalledPrelude}\n` + String.raw`
const net=require('node:net');
const fail=(code,status)=>{try{process.stderr.write('HEYCLAUDE_BRIDGE '+code+'\n');}catch{}process.exit(status);};
let socket;
try {
  if(!rootReady())fail('no_root',4);
  safe('run',true,false);
  socket=preinstalledSocket();
  const st=fs.lstatSync(socket);
  if(!st.isSocket()||st.uid!==process.getuid())fail('unsafe_socket',3);
} catch(e) { if(e.message==='unsafe_path')fail('unsafe_path',3); fail('no_listener',4); }
const conn=net.connect(socket);
let opened=false;
conn.on('connect',()=>{opened=true;process.stdin.pipe(conn);conn.pipe(process.stdout);});
conn.on('error',()=>{if(!opened)fail('no_listener',4);});
conn.on('close',()=>{process.stdin.destroy();});
process.stdout.on('error',()=>{conn.destroy();process.exit(0);});
`;
  return `node -e ${shellQuote(source)}`;
}

export function shutdownScript(isolation: Isolation = "none"): string { return nodeCommand(`
  const run=readRun();
  if(run?.egress==='relay') {
    const status=await requestStatus();if(status?.sessions>0){process.stdout.write('false');return;}
    if(status){
      // Atomically reject a newly opened session and stop accepting new hellos before signalling
      // our runner. A GET followed only by kill would race with another client opening a session.
      if(!await statusAt(run,'POST')){process.stdout.write('false');return;}
      try{process.kill(run.pid,'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}
    }
    const until=Date.now()+12000;
    while(Date.now()<until) {
      const current=readRun();if((!current||current.pid!==run.pid)&&!fs.existsSync(run.socket))break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    if(fs.existsSync(run.socket))throw Error('relay_stop_timeout');
    await waitRelayExit(run);
    if(run.isolation==='container') {const runtime={name:'podman'};if(!await removeContainer(runtime)){process.stdout.write('false');return;}}
    process.stdout.write('true');return;
  }
  ${isolation === "container" ? `const runtime=run?.isolation==='container' && (run.runtime==='podman' || run.runtime==='docker') ? {name:run.runtime} : await detectRuntime(true);process.stdout.write(JSON.stringify(await removeContainer(runtime)));`
    : `process.stdout.write(JSON.stringify(await requestStatus('POST')));`}
`); }

/**
 * Issue #62: the user's "重启服务" for a managed container that runs but whose server does not answer /status (stuck,
 * not exited; an exited one is restarted by the health check). Only the labelled heyclaude-server container
 * (inspectContainer refuses a foreign one), only while it still does not answer on its socket or legacy port, and
 * behind the start lock so no concurrent start is cut short. The server's sessions end with it, so it is never automatic.
 */
export function restartUnresponsiveScript(): string { return nodeCommand(`
  await withStartLock(async()=>{
    const run=readRun();
    const runtime=run?.isolation==='container' && (run.runtime==='podman' || run.runtime==='docker') ? {name:run.runtime} : await detectRuntime(true);
    const info=await inspectContainer(runtime,true);
    if(!info || !info.running){process.stdout.write(JSON.stringify({removed:false,reason:'not_running'}));return false;}
    let status=await statusAt({socket:validateSocketPath(path.join(root,'sock/server.sock'))});
    if(!status){try{status=await statusAt({port:await containerPort(runtime,info.id)});}catch{}}
    if(status){process.stdout.write(JSON.stringify({removed:false,reason:'responding'}));return false;}
    const stop=await runtimeCommand(runtime.name,['stop','-t','5',info.id]);if(stop.code!==0)throw Error('container_stop_failed');
    const latest=await inspectContainer(runtime,true,info.id);
    if(latest) {
      if(latest.id!==info.id || latest.running)throw Error('container_changed');
      const removed=await runtimeCommand(runtime.name,['rm',info.id]);if(removed.code!==0)throw Error('container_remove_failed');
    }
    process.stdout.write(JSON.stringify({removed:true}));return false;
  });
`); }

// Separate parent retains pipes to rotate output while the server is detached from SSH.
const supervisor = `
import fs from 'node:fs'; import path from 'node:path'; import {spawn} from 'node:child_process';
import net from 'node:net'; import {createHash} from 'node:crypto';
const root=path.join(process.env.HOME,'.heyclaude'), logs=path.join(root,'logs'), lock=path.join(root,'run','server.lock');
const nonce=process.env.HEYCLAUDE_START_NONCE;
try{fs.unlinkSync(new URL(import.meta.url));}catch{}
let lockFd, child, stopping=false;
function ownsLock() {
  try { return JSON.parse(fs.readFileSync(lock,'utf8')).nonce === nonce; } catch { return false; }
}
function release() { if(ownsLock()) {try{fs.unlinkSync(lock);}catch{}} if(lockFd!==undefined) {try{fs.closeSync(lockFd);}catch{} lockFd=undefined;} }
function live(pid) { try {process.kill(pid,0);return true;}catch(e){return e.code !== 'ESRCH';} }
function acquire() {
  for(let attempt=0;attempt<8;attempt++) {
    try {
      lockFd=fs.openSync(lock,'wx',0o600);
      fs.writeFileSync(lockFd,JSON.stringify({pid:process.pid,supervisorPid:process.pid,nonce}));return true;
    } catch(e) {
      if(e.code !== 'EEXIST') throw e;
      let previous, st;
      try {
        st=fs.lstatSync(lock);if(!st.isFile()||st.isSymbolicLink())return false;
        previous=JSON.parse(fs.readFileSync(lock,'utf8'));
      }catch{return false;}
      if(!Number.isInteger(previous.pid)||previous.pid<1||live(previous.pid))return false;
      const current=fs.lstatSync(lock);
      if(current.ino!==st.ino||current.mtimeMs!==st.mtimeMs)continue;
      try{fs.unlinkSync(lock);}catch(e){if(e.code!=='ENOENT')throw e;}
    }
  }
  return false;
}
function append(chunk) {
  const dest=path.join(logs,'server.log');
  try {
    for (const item of ['server.log','server.log.1','server.log.2','server.log.3']) { try { if(fs.lstatSync(path.join(logs,item)).isSymbolicLink()) return; } catch {} }
    if(fs.existsSync(dest) && fs.statSync(dest).size + chunk.length > 5*1024*1024) {
      fs.rmSync(path.join(logs,'server.log.3'),{force:true});
      for(let i=2;i>=0;i--) {const from=path.join(logs,i?'server.log.'+i:'server.log'); if(fs.existsSync(from)) fs.renameSync(from,path.join(logs,'server.log.'+(i+1)));}
    }
    fs.appendFileSync(dest,chunk,{mode:0o600});
  } catch {}
}
// Linux releases abstract sockets on process death, serializing even stale-file recovery.
if(process.platform==='linux') {
  const guard=net.createServer();
  await new Promise(resolve=>{guard.once('error',()=>process.exit(0));guard.listen('\\0heyclaude-'+createHash('sha256').update(root).digest('hex'),resolve);});
  guard.unref();
}
if(!acquire())process.exit(0);
process.on('exit',release);
function stop() {
  if(stopping)return;stopping=true;
  if(!child?.pid)process.exit(0);
  child.kill('SIGTERM');setTimeout(()=>child.kill('SIGKILL'),3000).unref();
}
for(const signal of ['SIGHUP','SIGINT','SIGTERM'])process.on(signal,stop);
child=spawn(process.execPath,[process.env.HEYCLAUDE_SERVER_ENTRY],{env:process.env,stdio:['ignore','pipe','pipe']});
child.on('spawn',()=>{
  // The server owns the claim even if its log supervisor is killed during startup.
  const data=JSON.stringify({pid:child.pid,supervisorPid:process.pid,nonce});fs.ftruncateSync(lockFd,0);fs.writeSync(lockFd,data,0,'utf8');
});
child.stdout.on('data',append); child.stderr.on('data',append);
child.on('error',()=>process.exit(1)); child.on('exit',code=>process.exit(code||0));
`;
// The logger remains outside app exec: its final marker proves the root supervisor has exited.
// Neither raw relay output nor runner output is returned over the SSH control protocol.
const relayLogWriter = String.raw`
function appendRelay(chunk) {
  try {
    for(const name of ['relay-client.log','relay-client.log.1','relay-client.log.2','relay-client.log.3']) {
      try {const st=fs.lstatSync(path.join(logs,name));if(!st.isFile()||st.isSymbolicLink())return;}catch(e){if(e.code!=='ENOENT')return;}
    }
    const dest=path.join(logs,'relay-client.log');
    if(fs.existsSync(dest)&&fs.statSync(dest).size+chunk.length>5*1024*1024) {
      fs.rmSync(path.join(logs,'relay-client.log.3'),{force:true});
      for(let i=2;i>=0;i--){const from=path.join(logs,i?'relay-client.log.'+i:'relay-client.log');if(fs.existsSync(from))fs.renameSync(from,path.join(logs,'relay-client.log.'+(i+1)));}
    }
    fs.appendFileSync(dest,chunk,{mode:0o600});
  }catch{}
}
`;
const relayLogger = String.raw`
import fs from 'node:fs';import path from 'node:path';import http from 'node:http';import {spawn} from 'node:child_process';
const logs=path.join(settings.root,'logs');
` + relayLogWriter + String.raw`
appendRelay(Buffer.from('\nHEYCLAUDE_RELAY_START '+settings.nonce+'\n'));
const child=spawn('setsid',['nohup','sudo','-n',settings.client,...settings.args],{stdio:['ignore','pipe','pipe'],cwd:settings.root});
child.stdout.on('data',appendRelay);child.stderr.on('data',appendRelay);
let completed=false;
async function finish(code){
  if(completed)return;completed=true;
  const runFile=path.join(settings.root,'run/server.json'),socket=path.join(settings.root,'sock/server.sock');
  let run,owner;try{run=JSON.parse(fs.readFileSync(runFile,'utf8'));}catch{}
  const ownerFile=path.join(settings.root,'run/relay-owner.json');
  try{owner=JSON.parse(fs.readFileSync(ownerFile,'utf8'));}catch{}
  if(owner?.nonce===settings.nonce&&run?.relayNonce!==settings.nonce)run={pid:owner.pid,egress:'relay',relayNonce:settings.nonce};
  // Reap only this invocation's app before publishing the marker that permits another start.
  if(run?.egress==='relay'&&run.relayNonce===settings.nonce){
    try{process.kill(run.pid,'SIGTERM');}catch{}
    let token;try{token=fs.readFileSync(path.join(settings.root,'token'),'utf8').trim();}catch{}
    const request=method=>new Promise(resolve=>{
      const req=http.request({socketPath:socket,path:method==='GET'?'/status':'/shutdown',method,headers:{Authorization:'Bearer '+token},timeout:1500},res=>{let out='';res.on('data',c=>{out+=c;if(out.length>65536)req.destroy();});res.on('end',()=>{try{resolve(res.statusCode===200?JSON.parse(out):null);}catch{resolve(null);}});});
      req.on('timeout',()=>req.destroy());req.on('error',()=>resolve(null));req.end();
    });
    const status=await request('GET');
    if(status?.pid===run.pid&&status.configHash===settings.hash){await request('POST');if(settings.isolation!=='container'&&Number.isInteger(status.serverPid)&&status.serverPid>1&&status.serverPid!==run.pid){try{process.kill(status.serverPid,'SIGTERM');}catch{}}}
    if(settings.isolation!=='container'&&owner?.nonce===settings.nonce&&Number.isInteger(owner.childPid)&&owner.childPid>1){try{process.kill(owner.childPid,'SIGTERM');}catch{}}
    if(settings.isolation==='container'&&settings.runtimePath){
      const inspect=spawn(settings.runtimePath,['inspect','heyclaude-server'],{stdio:['ignore','pipe','ignore']});let out='';inspect.stdout.on('data',c=>out+=c);
      await new Promise(resolve=>{inspect.on('error',resolve);inspect.on('close',resolve);});
      try{const info=JSON.parse(out)[0];if(info.Config.Labels['heyclaude.managed']==='1'&&info.Config.Labels['heyclaude.configHash']===settings.hash){
        const stop=spawn(settings.runtimePath,['stop','-t','5',info.Id],{stdio:'ignore'});await new Promise(resolve=>{stop.on('error',resolve);stop.on('close',resolve);});
      }}catch{}
    }
    const until=Date.now()+6000;while(fs.existsSync(socket)&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,100));
    try{const current=JSON.parse(fs.readFileSync(runFile,'utf8'));if(current.relayNonce===settings.nonce)fs.unlinkSync(runFile);}catch{}
  }
  try{if(JSON.parse(fs.readFileSync(ownerFile,'utf8')).nonce===settings.nonce)fs.unlinkSync(ownerFile);}catch{}
  appendRelay(Buffer.from('\nHEYCLAUDE_RELAY_EXIT '+settings.nonce+' '+code+'\n'));process.exit(code===0?0:1);
}
child.on('error',()=>void finish(1));child.on('close',code=>void finish(code??1));
`;

const relayRunner = `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);\n`
  + prelude.replace("path.join(require('node:os').homedir(), '.heyclaude')", "settings.root")
  + relayPrelude + containerPrelude + String.raw`
const {spawn}=require('node:child_process');
if(fs.existsSync(safe('run/relay-cancel-'+settings.nonce)))process.exit(1);
atomic('run/relay-owner.json',JSON.stringify({nonce:settings.nonce,pid:process.pid}));
const config=require('node:util').parseEnv(fs.readFileSync(safe('server.env'),'utf8'));
if(config.HEYCLAUDE_EGRESS!=='relay'||config.HEYCLAUDE_CONFIG_HASH!==settings.hash)throw Error('config_changed');
const base={PATH:settings.path,HOME:settings.home,LANG:'C.UTF-8',TMPDIR:safe('tmp',true),XDG_CACHE_HOME:safe('cache',true)};
const socket=validateSocketPath(path.join(safe('sock',true),'server.sock'));
let env,command,args,envRel,child,stopping=false,published=false,publishedSocket;
const runFile=safe('run/server.json');
if(settings.isolation==='container') {
  if(settings.runtime!=='podman')throw Error('relay_requires_podman');
  const home=safe('container-home/server',true);for(const name of ['cache','config','data'])safe('container-home/server/'+name,true);
  const values={...config,HEYCLAUDE_MANAGED:'1',HEYCLAUDE_IN_CONTAINER:'1',HEYCLAUDE_SOCKET:socket,HEYCLAUDE_EGRESS:'relay',
    HEYCLAUDE_TOKEN:fs.readFileSync(safe('token'),'utf8').trim(),HEYCLAUDE_VERSION:settings.version,HEYCLAUDE_RUNNER_PID:String(process.pid),
    HOME:'/data/home',TMPDIR:'/tmp',LANG:'C.UTF-8',XDG_CACHE_HOME:'/data/home/cache',XDG_CONFIG_HOME:'/data/home/config',XDG_DATA_HOME:'/data/home/data',
    HEYCLAUDE_RUN_FILE:'/tmp/heyclaude/server.json',HEYCLAUDE_DATA_DIR:safe('managed-sessions',true)};
  if(config.HEYCLAUDE_AUTH_MODE==='claude-login')values.CLAUDE_CONFIG_DIR='/data/claude-config';else delete values.CLAUDE_CONFIG_DIR;
  envRel='run/relay-container-'+settings.nonce+'.env';atomic(envRel,rawEnv(values));
  const options={runtime:'podman',purpose:'server',uid:settings.uid,gid:settings.gid,bundle:settings.bundle,home,sessions:safe('managed-sessions',true),
    socketDir:safe('sock',true),envFile:safe(envRel),version:settings.version,configHash:settings.hash,authMode:config.HEYCLAUDE_AUTH_MODE,egress:'relay'};
  if(options.authMode==='claude-login')options.claudeConfig=safe('claude-config',true);
  command=settings.runtimePath;args=containerRunArgs(options);env={...base,XDG_RUNTIME_DIR:'/run/user/'+settings.uid};
} else {
  command=settings.node;args=[path.join(settings.bundle,'server.mjs')];env={...base,...config,
    HEYCLAUDE_MANAGED:'1',HEYCLAUDE_IN_CONTAINER:'0',HEYCLAUDE_EGRESS:'relay',HEYCLAUDE_SOCKET:socket,HEYCLAUDE_RUNNER_PID:String(process.pid),
    HEYCLAUDE_TOKEN:fs.readFileSync(safe('token'),'utf8').trim(),HEYCLAUDE_VERSION:settings.version,HEYCLAUDE_RUN_FILE:runFile,
    HEYCLAUDE_DATA_DIR:safe('managed-sessions',true),CLAUDE_CONFIG_DIR:safe('claude-config',true)};
}
function append(chunk) {
  try {
    for(const name of ['server.log','server.log.1','server.log.2','server.log.3']){try{const st=fs.lstatSync(safe('logs/'+name));if(!st.isFile())return;}catch(e){if(e.code!=='ENOENT')return;}}
    const dest=safe('logs/server.log');
    if(fs.existsSync(dest)&&fs.statSync(dest).size+chunk.length>5*1024*1024){fs.rmSync(safe('logs/server.log.3'),{force:true});for(let i=2;i>=0;i--){const from=safe('logs/'+(i?'server.log.'+i:'server.log'));if(fs.existsSync(from))fs.renameSync(from,safe('logs/server.log.'+(i+1)));}}
    fs.appendFileSync(dest,chunk,{mode:0o600});
  }catch{}
}
function cleanup() {
  try{const current=readRun();if(current?.pid===process.pid)fs.unlinkSync(runFile);}catch{}
  // Server normally unlinks this itself. Check type and owner before stale cleanup.
  try{const st=fs.lstatSync(socket);if(publishedSocket&&st.ino===publishedSocket.ino&&st.dev===publishedSocket.dev&&st.isSocket()&&st.uid===settings.uid)fs.unlinkSync(socket);}catch{}
  if(envRel)try{fs.unlinkSync(safe(envRel));}catch{}
}
process.on('exit',cleanup);
function stop(){
  if(stopping)return;stopping=true;
  if(settings.isolation==='container'){
    const stop=spawn(settings.runtimePath,['stop','-t','5','heyclaude-server'],{env,stdio:'ignore'});stop.on('error',()=>{});
  }else child?.kill('SIGTERM');
  setTimeout(()=>{child?.kill('SIGKILL');process.exit(1);},8000).unref();
}
for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.on(signal,stop);
if(fs.existsSync(safe('run/relay-cancel-'+settings.nonce)))process.exit(1);
child=spawn(command,args,{env,stdio:['ignore','pipe','pipe'],cwd:root});
child.on('spawn',()=>atomic('run/relay-owner.json',JSON.stringify({nonce:settings.nonce,pid:process.pid,childPid:child.pid})));
child.stdout.on('data',append);child.stderr.on('data',append);
child.on('error',()=>process.exit(1));child.on('close',(code,signal)=>process.exit(code??(signal?1:0)));
const publish=setInterval(async()=>{
  if(published)return;
  const status=await statusAt({socket});if(!status||status.pid!==process.pid||status.configHash!==settings.hash)return;
  published=true;publishedSocket=fs.lstatSync(socket);clearInterval(publish);
  atomic('run/server.json',JSON.stringify({pid:process.pid,socket,version:status.version,startedAt:status.startedAt,isolation:settings.isolation,egress:'relay',
    ...(settings.isolation==='container'?{runtime:'podman'}:{}),relayNonce:settings.nonce})+'\n');
  // A status reader (containerStatus) rewrites this file with its own fields; one that read it just before this publish
  // can still drop the nonce, which the start waits for and the logger stops by. Put it back, keeping the rest.
  setInterval(()=>{
    if(stopping)return;
    try{const current=readRun();if(current?.pid===process.pid&&current.relayNonce!==settings.nonce)atomic('run/server.json',JSON.stringify({...current,relayNonce:settings.nonce})+'\n');}catch{}
  },500).unref();
},50);publish.unref();
`;

function relayStartScript(version: string, isolation: Isolation, expectedHash: string | undefined, config: SshConnection): string {
  const relay=relayPaths(config.relay);
  return nodeCommand(`
    await withStartLock(async()=>{
      const current=await requestStatus();if(current){process.stdout.write(JSON.stringify({started:false}));return false;}
      const previous=readRun();
      await waitRelayExit(previous);
      const runtime=await detectRuntime(${isolation === "container"});
      ${isolation === "container" ? "if(runtime?.name!=='podman')throw Error('relay_requires_podman');" : ""}
      const container=await inspectContainer(runtime,true);if(container && !await removeContainer(runtime,true))throw Error('container_busy');
      try{const lock=JSON.parse(fs.readFileSync(safe('run/server.lock'),'utf8'));if(Number.isInteger(lock.pid)&&lock.pid>0){let live=true;try{process.kill(lock.pid,0);}catch(e){if(e.code==='ESRCH')live=false;}if(live)throw Error('other_mode_running');}}catch(e){if(['unsafe_path','other_mode_running'].includes(e.message))throw e;}
      safe('run',true);safe('logs',true);safe('sock',true);safe('managed-sessions',true);
      const parsed=require('node:util').parseEnv(fs.readFileSync(safe('server.env'),'utf8'));
      if(parsed.HEYCLAUDE_EGRESS!=='relay'${expectedHash ? `||parsed.HEYCLAUDE_CONFIG_HASH!==${JSON.stringify(expectedHash)}` : ""})throw Error('config_changed');
      const account=require('node:os').userInfo(), bundle=safe('server/'+${JSON.stringify(version + (isolation === "container" ? "-c" : ""))},true,false);
      if(!fs.existsSync(path.join(bundle,'server.mjs')))throw Error('bundle_missing');
      const resolveBinary=name=>{for(const dir of (process.env.PATH||'').split(path.delimiter)){const file=path.resolve(dir,name);try{fs.accessSync(file,fs.constants.X_OK);return validateSocketPath(file);}catch{}}throw Error('runtime_missing');};
      const settings={root,home:require('node:os').homedir(),path:process.env.PATH,node:validateSocketPath(process.execPath),uid:account.uid,gid:account.gid,
        version:${JSON.stringify(version)},isolation:${JSON.stringify(isolation)},bundle,hash:parsed.HEYCLAUDE_CONFIG_HASH,runtime:runtime?.name,
        runtimePath:${isolation === "container" ? "resolveBinary('podman')" : "null"}};
      const relay=${JSON.stringify(relay)}, args=relayAppArgs({relay,user:account.username,workdir:root,command:settings.node,args:[safe('run/relay-runner.mjs')]});
      for(let attempt=0;attempt<2;attempt++){
        const nonce=crypto.randomBytes(16).toString('hex');settings.nonce=nonce;
        atomic('run/relay-runner.mjs','const settings='+JSON.stringify(settings)+';\\n'+${JSON.stringify(relayRunner)});
        const logger='run/relay-logger-'+nonce+'.mjs';
        atomic(logger,'const settings='+JSON.stringify({root,client:relay.client,args,nonce,hash:settings.hash,isolation:settings.isolation,runtimePath:settings.runtimePath})+';\\n'+${JSON.stringify(relayLogger)});
        atomic('run/relay-state.json',JSON.stringify({nonce}));
        const child=require('node:child_process').spawn(process.execPath,[safe(logger)],{detached:true,stdio:'ignore',cwd:root});
        await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});child.unref();
        const deadline=Date.now()+42000;
        while(Date.now()<deadline){
          const status=await requestStatus();if(status?.egress==='relay'&&status.configHash===settings.hash&&readRun()?.relayNonce===nonce){process.stdout.write(JSON.stringify({started:true}));return;}
          const output=relayLogTail();if(output.includes('HEYCLAUDE_RELAY_EXIT '+nonce+' ')){
            const failure=relayFailureCode(output.slice(output.lastIndexOf('HEYCLAUDE_RELAY_START '+nonce)));
            if(failure==='relay_leftovers'&&attempt===0){
              const cleanup=require('node:child_process').spawnSync('sudo',['-n',relay.client,...relayCleanupArgs()],{stdio:'ignore',timeout:10000});
              if(cleanup.status!==0)throw Error('relay_leftovers');break;
            }
            throw Error(failure);
          }
          await new Promise(resolve=>setTimeout(resolve,100));
        }
        const output=relayLogTail();
        if(!output.includes('HEYCLAUDE_RELAY_EXIT '+nonce+' ')){
          atomic('run/relay-cancel-'+nonce,'cancelled');
          try{const owner=JSON.parse(fs.readFileSync(safe('run/relay-owner.json'),'utf8'));if(owner.nonce===nonce&&Number.isInteger(owner.pid)&&owner.pid>0)process.kill(owner.pid,'SIGTERM');}catch{}
          try{await waitRelayExit({relayNonce:nonce});}catch{}
          throw Error('relay_start_failed');
        }
        if(attempt===1)throw Error('relay_start_failed');
      }
    });
  `);
}

export function startScript(version: string, isolation: Isolation = "none", expectedHash?: string, config?: SshConnection): string {
  if (!/^[A-Za-z0-9][\w.+-]{0,127}$/.test(version)) throw new Error("服务器版本无效");
  if (expectedHash !== undefined && !/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error("服务器配置摘要无效");
  if (config?.egress === "relay") return relayStartScript(version, isolation, expectedHash, config);
  if (isolation === "container") return nodeCommand(`
    await withStartLock(async()=>{
    const runtime=await detectRuntime(true);
    const previous=readRun();
    if(!await requestStatus())await waitRelayExit(previous);
    if(previous?.isolation==='container' && previous.runtime!==runtime.name && (previous.runtime==='podman' || previous.runtime==='docker')) {
      if(!await removeContainer({name:previous.runtime},true))throw Error('container_busy');
    }
    // Issue #72 F: env files of starts killed before their own cleanup (they hold the server token). Inside the start
    // lock no other start is using one; relay runners use their own relay-container-* names.
    for(const item of fs.readdirSync(safe('run',true))) if(/^container-[0-9a-f]{24}\\.env$/.test(item)) { try { fs.rmSync(safe('run/'+item),{force:true}); } catch {} }
    let info=await inspectContainer(runtime,true);
    if(info?.running) {process.stdout.write(JSON.stringify({started:false,running:true}));return false;}
    // Issue #69 item 1: starts are serialized by this lock, so a managed container that is not running belongs to no
    // start in progress, whatever its state: created / configured / initialized / stopped (a failed run, or Podman < 5
    // resetting it after a host crash) never start by themselves. Replace it like an exited one.
    if(info && !await removeContainer(runtime,true))throw Error('container_busy');
    const current=await requestStatus();if(current?.isolation==='none')throw Error('other_mode_running');
    try {
      const owner=JSON.parse(fs.readFileSync(safe('run/server.lock'),'utf8'));
      if(Number.isInteger(owner.pid) && owner.pid>0) {
        let live=true;try{process.kill(owner.pid,0);}catch(error){if(error.code==='ESRCH')live=false;}
        if(live)throw Error('other_mode_running');
      }
    }catch(error){if(error.message==='unsafe_path' || error.message==='other_mode_running')throw error;}
    safe('run',true);safe('managed-sessions',true);
    const bundle=safe('server/'+${JSON.stringify(version + "-c")},true,false);
    safe('server/'+${JSON.stringify(version + "-c")}+'/server.mjs',false,false);
    const config=require('node:util').parseEnv(fs.readFileSync(safe('server.env'),'utf8'));
    if(config.HEYCLAUDE_EGRESS==='relay')throw Error('config_changed');
    ${expectedHash ? `if(config.HEYCLAUDE_CONFIG_HASH!==${JSON.stringify(expectedHash)})throw Error('config_changed');` : ""}
    const home=safe('container-home/server',true);for(const name of ['cache','config','data'])safe('container-home/server/'+name,true);
    const values={...config,HEYCLAUDE_MANAGED:'1',HEYCLAUDE_IN_CONTAINER:'1',HOST:'0.0.0.0',PORT:'8787',
      HEYCLAUDE_TOKEN:fs.readFileSync(safe('token'),'utf8').trim(),HEYCLAUDE_VERSION:${JSON.stringify(version)},
      HOME:'/data/home',TMPDIR:'/tmp',LANG:'C.UTF-8',XDG_CACHE_HOME:'/data/home/cache',XDG_CONFIG_HOME:'/data/home/config',XDG_DATA_HOME:'/data/home/data',
      HEYCLAUDE_SOCKET:validateSocketPath(path.join(safe('sock',true),'server.sock')),HEYCLAUDE_EGRESS:'direct',HEYCLAUDE_RUN_FILE:'/tmp/heyclaude/server.json',HEYCLAUDE_DATA_DIR:safe('managed-sessions',true)};
    if(config.HEYCLAUDE_AUTH_MODE==='claude-login')values.CLAUDE_CONFIG_DIR='/data/claude-config';else delete values.CLAUDE_CONFIG_DIR;
    // A unique env file prevents a concurrent start from replacing the winning run's input.
    const envRel='run/container-'+crypto.randomBytes(12).toString('hex')+'.env';atomic(envRel,rawEnv(values));
    const options={...containerOptions(runtime,'server',bundle),home,sessions:safe('managed-sessions',true),
      socketDir:safe('sock',true),envFile:safe(envRel),version:${JSON.stringify(version)},configHash:config.HEYCLAUDE_CONFIG_HASH,authMode:config.HEYCLAUDE_AUTH_MODE};
    if(options.authMode==='claude-login')options.claudeConfig=safe('claude-config',true);
    let result;
    try {result=await runtimeCommand(runtime.name,containerRunArgs(options));}finally{fs.rmSync(safe(envRel),{force:true});}
    info=await inspectContainer(runtime,true);
    if(result.code!==0) {
      // Someone else's running container under the name (another SSH user's Docker) is left alone.
      if(info?.running) {process.stdout.write(JSON.stringify({started:false}));return;}
      // Issue #69 item 1: a run that failed leaves its container in created; remove it so the next start can work, and
      // say why with a fixed code. The runtime's stderr itself never leaves the server.
      if(info) await removeContainer(runtime,true);
      throw Error(runFailure(result.errors));
    }
    process.stdout.write(JSON.stringify({started:true}));
    });
  `);
  return nodeCommand(`
    await withStartLock(async()=>{
    if(await requestStatus()) {process.stdout.write(JSON.stringify({started:false})); return false;}
    const previous=readRun();await waitRelayExit(previous);
    const runtime=await detectRuntime(), container=await inspectContainer(runtime,true);
    if(container && !await removeContainer(runtime,true))throw Error('container_busy');
    safe('run',true); safe('logs',true); safe('managed-sessions',true); safe('claude-config',true); safe('run/server.lock');
    const entry=safe('server/'+${JSON.stringify(version)}+'/server.mjs',false,false);
    const config=require('node:util').parseEnv(fs.readFileSync(safe('server.env'),'utf8'));
    if(config.HEYCLAUDE_EGRESS==='relay')throw Error('config_changed');
    ${expectedHash ? `if(config.HEYCLAUDE_CONFIG_HASH!==${JSON.stringify(expectedHash)})throw Error('config_changed');` : ""}
    const nonce=crypto.randomBytes(16).toString('hex'), runner='run/supervisor-'+nonce+'.mjs';
    atomic(runner,${JSON.stringify(supervisor)});
    const env={PATH:process.env.PATH,HOME:require('node:os').homedir(),LANG:'C.UTF-8',TMPDIR:safe('tmp',true),XDG_CACHE_HOME:safe('cache',true),...config,
      HEYCLAUDE_IN_CONTAINER:'0',HEYCLAUDE_MANAGED:'1',HOST:'127.0.0.1',PORT:'0',
      HEYCLAUDE_SOCKET:validateSocketPath(path.join(safe('sock',true),'server.sock')),HEYCLAUDE_EGRESS:'direct',HEYCLAUDE_TOKEN:fs.readFileSync(safe('token'),'utf8').trim(),HEYCLAUDE_RUN_FILE:safe('run/server.json'),HEYCLAUDE_DATA_DIR:safe('managed-sessions',true),
      CLAUDE_CONFIG_DIR:safe('claude-config',true),HEYCLAUDE_SERVER_ENTRY:entry,HEYCLAUDE_VERSION:${JSON.stringify(version)},HEYCLAUDE_START_NONCE:nonce};
    const child=require('node:child_process').spawn('nohup',[process.execPath,safe(runner)],{detached:true,env,stdio:'ignore',cwd:root});
    await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);}); child.unref(); process.stdout.write(JSON.stringify({started:true}));
    });
  `);
}

const relayAuthRunner = `import {createRequire} from 'node:module';const require=createRequire(import.meta.url);\n`
  + prelude.replace("path.join(require('node:os').homedir(), '.heyclaude')", "settings.root") + relayPrelude + containerPrelude + String.raw`
const {spawn}=require('node:child_process');
// Deliberately read our own configuration, never trust sudo's inherited environment.
const config=require('node:util').parseEnv(fs.readFileSync(safe('server.env'),'utf8'));
if(config.HEYCLAUDE_EGRESS!=='relay')throw Error('config_changed');
let env,command,args,envRel,homeRel;
const base={PATH:settings.path,LANG:'C.UTF-8',TMPDIR:safe('tmp',true)};
if(settings.isolation==='container'){
  if(settings.runtime!=='podman')throw Error('relay_requires_podman');
  homeRel='container-home/auth-'+settings.nonce;envRel='run/auth-'+settings.nonce+'.env';
  const home=safe(homeRel,true);for(const name of ['cache','config','data'])safe(homeRel+'/'+name,true);
  atomic(envRel,rawEnv({HOME:'/data/home',LANG:'C.UTF-8',TMPDIR:'/tmp',XDG_CACHE_HOME:'/data/home/cache',XDG_CONFIG_HOME:'/data/home/config',XDG_DATA_HOME:'/data/home/data',
    CLAUDE_CONFIG_DIR:'/data/claude-config',CLAUDE_SECURESTORAGE_CONFIG_DIR:'/data/claude-config',BROWSER:'/bin/true'}));
  command=settings.runtimePath;args=containerRunArgs({runtime:'podman',purpose:'auth',uid:settings.uid,gid:settings.gid,bundle:settings.bundle,
    home,envFile:safe(envRel),claudeConfig:safe('claude-config',true),action:settings.action,authWorker:settings.authWorker,arch:settings.arch,egress:'relay'});
  env={...base,HOME:settings.home,XDG_RUNTIME_DIR:'/run/user/'+settings.uid};
}else{
  const suffix=process.platform==='linux'&&!process.report.getReport().header.glibcVersionRuntime?'-musl':'';
  command=path.join(settings.bundle,'node_modules/@anthropic-ai/claude-agent-sdk-'+process.platform+'-'+process.arch+suffix+'/claude');
  args=['--input-type=commonjs','-e',settings.authWorker,settings.action,command];command=process.execPath;
  env={...base,HOME:safe('auth-home',true),XDG_CACHE_HOME:safe('auth-home/cache',true),XDG_CONFIG_HOME:safe('auth-home/config',true),XDG_DATA_HOME:safe('auth-home/data',true),
    CLAUDE_CONFIG_DIR:safe('claude-config',true),CLAUDE_SECURESTORAGE_CONFIG_DIR:safe('claude-config',true),BROWSER:'/bin/true'};
}
atomic(settings.pidRel,JSON.stringify({pid:process.pid}));
const child=spawn(command,args,{env,stdio:'pipe',cwd:root});
const frame=chunk=>process.stdout.write('HEYCLAUDE_AUTH_OUTPUT '+Buffer.from(chunk).toString('base64')+'\n');
child.stdout.on('data',frame);child.stderr.resume();process.stdin.pipe(child.stdin);child.stdin.on('error',()=>{});
let stopping=false;
function stop(){if(stopping)return;stopping=true;child.kill('SIGTERM');setTimeout(()=>{child.kill('SIGKILL');process.exit(1);},5000).unref();}
for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.on(signal,stop);
process.on('exit',()=>{try{fs.unlinkSync(safe(settings.pidRel));}catch{}if(envRel)try{fs.unlinkSync(safe(envRel));}catch{}if(homeRel)try{fs.rmSync(safe(homeRel),{recursive:true,force:true});}catch{}});
child.on('error',()=>process.exit(1));child.on('close',(code,signal)=>{const result=code??(signal?1:0);process.stdout.write('HEYCLAUDE_AUTH_EXIT '+result+'\n',()=>process.exit(result));});
`;
function relayAuthScript(action: "status" | "logout", isolation: Isolation, version: string | undefined, config: SshConnection): string {
  const relay=relayPaths(config.relay);
  return nodeCommand(`
    const parent=safe('server',true), link=${version ? JSON.stringify(version + (isolation === "container" ? "-c" : "")) : "fs.readlinkSync(path.join(parent,'current'))"};
    if(!/^[A-Za-z0-9][\\w.+-]{0,129}$/.test(link))throw Error('unsafe_path');
    safe('run',true);safe('logs',true);const account=require('node:os').userInfo(), nonce=crypto.randomBytes(16).toString('hex');
    const runtime=${isolation === "container" ? "await detectRuntime(true)" : "null"};
    ${isolation === "container" ? "if(runtime.name!=='podman')throw Error('relay_requires_podman');" : ""}
    const runtimePath=${isolation === "container" ? "(process.env.PATH||'').split(path.delimiter).map(dir=>path.resolve(dir,'podman')).find(file=>{try{fs.accessSync(file,fs.constants.X_OK);return true;}catch{return false;}})" : "null"};
    const pidRel='run/auth-'+nonce+'.pid', runner='run/auth-runner-'+nonce+'.mjs';
    const settings={root,home:require('node:os').homedir(),path:process.env.PATH,uid:account.uid,gid:account.gid,arch:process.arch,
      bundle:safe('server/'+link,true,false),nonce,pidRel,runtime:runtime?.name,runtimePath,isolation:${JSON.stringify(isolation)},action:${JSON.stringify(action)},authWorker:${JSON.stringify(authWorker)}};
    atomic(runner,'const settings='+JSON.stringify(settings)+';\\n'+${JSON.stringify(relayAuthRunner)});
    const relay=${JSON.stringify(relay)}, args=relayAppArgs({relay,purpose:'auth',user:account.username,workdir:root,command:validateSocketPath(process.execPath),args:[safe(runner)]});
    let child,stopping=false,timer,force;
    const stop=()=>{if(stopping)return;stopping=true;try{const own=JSON.parse(fs.readFileSync(safe(pidRel),'utf8'));if(Number.isInteger(own.pid)&&own.pid>0)process.kill(own.pid,'SIGTERM');}catch{}force=setTimeout(()=>process.exit(1),7000);};
    for(const signal of ['SIGTERM','SIGINT','SIGHUP'])process.on(signal,stop);
    process.on('exit',()=>{try{fs.unlinkSync(safe(runner));}catch{}});
    timer=setTimeout(stop,45000);
    for(let attempt=0;attempt<2;attempt++){
      if(stopping)break;
      child=require('node:child_process').spawn('sudo',['-n',relay.client,...args],{stdio:'pipe',cwd:root});
      let pending='',diagnostic='',authExit;
      child.stdout.on('data',chunk=>{
        pending+=chunk;let index;
        while((index=pending.indexOf('\\n'))>=0){const line=pending.slice(0,index);pending=pending.slice(index+1);if(/^HEYCLAUDE_AUTH_OUTPUT [A-Za-z0-9+/]*={0,2}$/.test(line))process.stdout.write(Buffer.from(line.slice(22),'base64'));else if(/^HEYCLAUDE_AUTH_EXIT [0-9]+$/.test(line))authExit=Number(line.slice(20));else diagnostic=(diagnostic+line+'\\n').slice(-32768);}
      });
      child.stderr.on('data',chunk=>{diagnostic=(diagnostic+chunk).slice(-32768);});
      process.stdin.pipe(child.stdin);child.stdin.on('error',()=>{});
      const code=await new Promise(resolve=>{child.once('error',()=>resolve(1));child.once('close',resolve);});process.stdin.unpipe(child.stdin);
      if(authExit!==undefined){clearTimeout(timer);clearTimeout(force);process.exitCode=authExit;return;}
      if(code===0){clearTimeout(timer);clearTimeout(force);return;}
      const failure=relayFailureCode(diagnostic);
      if(failure==='relay_leftovers'&&attempt===0&&!stopping){const cleanup=require('node:child_process').spawnSync('sudo',['-n',relay.client,...relayCleanupArgs('auth')],{stdio:'ignore',timeout:10000});if(cleanup.status===0)continue;}
      clearTimeout(timer);clearTimeout(force);throw Error(failure);
    }
    clearTimeout(timer);clearTimeout(force);throw Error('relay_start_failed');
  `);
}

export function authScript(action: "status" | "login" | "logout", isolation: Isolation = "none", version?: string, config?: SshConnection): string {
  if (version !== undefined && !/^[A-Za-z0-9][\w.+-]{0,127}$/.test(version)) throw new Error("服务器版本无效");
  if (config?.egress === "relay") {
    if (action === "login") return "printf 'HEYCLAUDE_LOGIN_FAILED relay_unsupported\\n'";
    return relayAuthScript(action, isolation, version, config);
  }
  const preinstalled = isolation === "preinstalled";
  return nodeCommand(`
    try {
      ${preinstalled ? `
      // Preinstalled: the CLI of the server package the desktop deployed (<root>/server/current), or else the image's own,
      // run as the SSH user in the container; credentials and the scratch HOME live under the data root (the home
      // directory does not survive the platform rebuilding the container). The deployed one is looked up through safe():
      // no symbolic link on the way, nothing created.
      if(!rootReady())throw Error('preinstalled_root_missing');
      const suffix=process.platform==='linux' && !process.report.getReport().header.glibcVersionRuntime ? '-musl' : '';
      const cli='node_modules/@anthropic-ai/claude-agent-sdk-'+process.platform+'-'+process.arch+suffix+'/claude';
      let entry=null;
      const current=dataCurrent();
      if(current) { try { const file=safe('server/'+current+'/'+cli,false,false); if(fs.lstatSync(file).isFile()) entry=file; } catch {} }
      if(!entry) { entry=path.join(serverDir,cli); try { if(!fs.statSync(entry).isFile())throw Error(); } catch { throw Error('preinstalled_cli_missing'); } }
      const env={PATH:process.env.PATH,HOME:safe('auth-home',true),LANG:'C.UTF-8',TMPDIR:safe('tmp',true),XDG_CACHE_HOME:safe('auth-home/cache',true),XDG_CONFIG_HOME:safe('auth-home/config',true),XDG_DATA_HOME:safe('auth-home/data',true),CLAUDE_CONFIG_DIR:safe('claude-config',true),CLAUDE_SECURESTORAGE_CONFIG_DIR:safe('claude-config',true),BROWSER:'/bin/true'};
      const child=require('node:child_process').spawn(process.execPath,['--input-type=commonjs','-e',${JSON.stringify(authWorker)},${JSON.stringify(action)},entry],{env,stdio:'pipe',cwd:root});
      ` : `
      const parent=safe('server',true), link=${version ? JSON.stringify(version + (isolation === "container" ? "-c" : "")) : "fs.readlinkSync(path.join(parent,'current'))"}; if(!/^[A-Za-z0-9][\\w.+-]{0,129}$/.test(link)) throw Error('unsafe_path');
      ${isolation === "container" ? `
      if(!link.endsWith('-c'))throw Error('bundle_missing');
      const bundleDir=safe('server/'+link,true,false);
      const runtime=await detectRuntime(true), nonce=crypto.randomBytes(12).toString('hex'), homeRel='container-home/auth-'+nonce, envRel='run/auth-'+nonce+'.env';
      safe('run',true);const home=safe(homeRel,true);
      for(const name of ['cache','config','data'])safe(homeRel+'/'+name,true);
      atomic(envRel,rawEnv({HOME:'/data/home',LANG:'C.UTF-8',TMPDIR:'/tmp',XDG_CACHE_HOME:'/data/home/cache',XDG_CONFIG_HOME:'/data/home/config',XDG_DATA_HOME:'/data/home/data',
        CLAUDE_CONFIG_DIR:'/data/claude-config',CLAUDE_SECURESTORAGE_CONFIG_DIR:'/data/claude-config',BROWSER:'/bin/true'}));
      const options={...containerOptions(runtime,'auth',bundleDir),home,envFile:safe(envRel),claudeConfig:safe('claude-config',true),action:${JSON.stringify(action)},authWorker:${JSON.stringify(authWorker)},arch:process.arch};
      const cleanup=()=>{fs.rmSync(safe(envRel),{force:true});fs.rmSync(safe(homeRel),{recursive:true,force:true});};
      process.on('exit',cleanup);
      const child=require('node:child_process').spawn(runtime.name,containerRunArgs(options),{stdio:'pipe',cwd:root});
      ` : `
      const suffix=process.platform==='linux' && !process.report.getReport().header.glibcVersionRuntime ? '-musl' : '';
      const entry=safe('server/'+link+'/node_modules/@anthropic-ai/claude-agent-sdk-'+process.platform+'-'+process.arch+suffix+'/claude',false,false);
      const env={PATH:process.env.PATH,HOME:safe('auth-home',true),LANG:'C.UTF-8',TMPDIR:safe('tmp',true),XDG_CACHE_HOME:safe('auth-home/cache',true),XDG_CONFIG_HOME:safe('auth-home/config',true),XDG_DATA_HOME:safe('auth-home/data',true),CLAUDE_CONFIG_DIR:safe('claude-config',true),CLAUDE_SECURESTORAGE_CONFIG_DIR:safe('claude-config',true),BROWSER:'/bin/true'};
      const child=require('node:child_process').spawn(process.execPath,['--input-type=commonjs','-e',${JSON.stringify(authWorker)},${JSON.stringify(action)},entry],{env,stdio:'pipe',cwd:root});
      `}`}
      let stopping=false, force;
      const stop=()=>{if(stopping)return;stopping=true;child.kill('SIGTERM');force=setTimeout(()=>{child.kill('SIGKILL');process.exit(1);},2000);};
      const timer=setTimeout(()=>{
        ${action === "login" ? "child.stdout.unpipe(process.stdout);child.stdout.resume();process.stdout.write('HEYCLAUDE_LOGIN_FAILED timeout\\n');" : ""}
        stop();
      },${action === "login" ? 600000 : 30000});
      for(const signal of ['SIGTERM','SIGINT','SIGHUP']) process.on(signal,stop);
      child.stdout.pipe(process.stdout);child.stderr.resume();process.stdin.pipe(child.stdin);
      child.stdin.on('error',()=>{});process.stdout.on('error',stop);process.stderr.on('error',stop);
      child.on('error',()=>{clearTimeout(timer);${action === "login" ? "process.stdout.write('HEYCLAUDE_LOGIN_FAILED cli_exit\\n');" : ""}process.exitCode=1;});
      child.on('close',code=>{clearTimeout(timer);clearTimeout(force);process.stdin.unpipe(child.stdin);process.stdin.pause();process.exitCode=code??1;});
    } catch (error) {
      ${action === "login" ? "process.stdout.write('HEYCLAUDE_LOGIN_FAILED cli_exit\\n');process.exitCode=1;" : "throw error;"}
    }
  `, preinstalled ? preinstalledRoot(config ?? {}) : undefined);
}
