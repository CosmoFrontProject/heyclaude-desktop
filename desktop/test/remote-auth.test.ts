import { relayBinaries } from "./fixtures/managed-fixtures";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink, readlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RemoteManager, sha256 } from "../src/main/remote";
import { authScript } from "../src/main/remote/scripts";
import type { RemoteState, SshConnection } from "../src/shared/types";
const repo=fileURLToPath(new URL("../../",import.meta.url));
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test:()=>boolean,label:string) { for(let i=0;i<500;i++){if(test())return;await pause(20);}assert.fail(label); }
const server=`
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
const status={pid:Number(process.env.HEYCLAUDE_RUNNER_PID)||process.pid,serverPid:process.pid,egress:process.env.HEYCLAUDE_EGRESS,isolation:process.env.HEYCLAUDE_IN_CONTAINER==='1'?'container':'none',version:process.env.HEYCLAUDE_VERSION,startedAt:new Date().toISOString(),sessions:0,authMode:process.env.HEYCLAUDE_AUTH_MODE,configHash:process.env.HEYCLAUDE_CONFIG_HASH};
const server=http.createServer((req,res)=>{if(req.headers.authorization!=='Bearer '+process.env.HEYCLAUDE_TOKEN){res.writeHead(401);res.end();return;}res.end(JSON.stringify(status));if(req.url==='/shutdown')server.close(()=>process.exit());});
server.listen(process.env.HEYCLAUDE_SOCKET,()=>{status.socket=process.env.HEYCLAUDE_SOCKET;fs.mkdirSync(path.dirname(process.env.HEYCLAUDE_RUN_FILE),{recursive:true});fs.writeFileSync(process.env.HEYCLAUDE_RUN_FILE,JSON.stringify(status),{mode:0o600});});
process.on('SIGTERM',()=>server.close(()=>process.exit()));
`;
for(const [runtime,egress] of [['none','direct'],['podman','direct'],['docker','direct'],['none','relay'],['podman','relay']] as const) {
test(`headless login (${runtime}, ${egress}) accepts split URL and stdin code, preserves state during status, and keeps credentials remote`,{timeout:45000},async()=>{
  const root=await mkdtemp('/tmp/hc-auth-'),home=path.join(root,'home'),bundle=path.join(root,'bundle'),bin=path.join(root,'bin');
  let manager:RemoteManager|undefined;
  try {
    await Promise.all([mkdir(home),mkdir(bundle),mkdir(bin)]);
    const relay=egress==="relay" ? await relayBinaries(bin) : undefined;
    const files:Record<string,string>={};
    for(const [name,content] of Object.entries({'server.mjs':server,'package.json':'{"type":"module"}','package-lock.json':'{}'})){await writeFile(path.join(bundle,name),content);files[name]=sha256(content);}
    await writeFile(path.join(bundle,'manifest.json'),JSON.stringify({version:'1.0.0',files}));
    const cli = await readFile(path.join(repo,"desktop/test/fixtures/fake-auth-cli.cjs"),"utf8");
    if (process.platform === "darwin") await symlink(path.join(repo, "desktop/test/fixtures/fake-linux-script.py"), path.join(bin, "script"));
    const npm=`#!/usr/bin/env node\nconst fs=require('node:fs'),path=require('node:path');for(const platform of new Set([process.platform,'linux'])){const dir=path.join('node_modules','@anthropic-ai','claude-agent-sdk-'+platform+'-'+process.arch);fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'claude'),${JSON.stringify(cli)},{mode:0o755});}console.log('ready');\n`;
    await writeFile(path.join(bin,'npm'),npm,{mode:0o755});
    if(runtime!=='none') await symlink(path.join(repo,`desktop/test/fixtures/fake-${runtime}.mjs`),path.join(bin,runtime));
    await writeFile(path.join(bin,'loginctl'),"#!/bin/sh\nprintf 'Linger=yes\\n'\n",{mode:0o755});
    const states:RemoteState[]=[];
    manager=new RemoteManager({dataDir:path.join(root,'app'),bundleDir:bundle,sshBinary:path.join(repo,'desktop/test/fixtures/fake-ssh.mjs'),pollIntervalMs:30000,
      sshEnv:{PATH:`${bin}:${process.env.PATH}`,HOME:root,FAKE_SSH_HOME:home},onState:s=>states.push(s)});
    const cfg:SshConnection={egress,relay,id:'auth',kind:'ssh',isolation:runtime==='none'?'none':'container',name:'登录测试',host:'fake',authMode:'claude-login',apiBaseUrl:'https://api.anthropic.com',stripBetas:false,nativeAuto:true,hasApiKey:false,hasToken:false};
    assert.equal((await manager.connectWithAuth(cfg)).authStatus,'logged-out');
    assert.equal(manager.getState(cfg.id).message,'未登录');
    if (runtime === "podman" && egress === "direct") {
      const broken = path.join(home, ".heyclaude/claude-config/broken-status");
      await writeFile(broken, "");
      assert.equal(await manager.authStatus(cfg), "unknown");
      assert.match(manager.getState(cfg.id).message, /无法确认登录状态/);
      await rm(broken);
      assert.equal(await manager.authStatus(cfg), "logged-out");
    }
    if (egress === "relay") {
      await manager.authLogin(cfg);
      await until(() => manager!.getState(cfg.id).step === "error", "relay login refused");
      assert.match(manager.getState(cfg.id).message, /中转出口不支持/);
      return;
    }
    await manager.authLogin(cfg);
    await until(()=>!!manager!.getState(cfg.id).needsCode,'login code prompt');
    assert.equal(manager.getState(cfg.id).loginUrl,'https://claude.com/cai/oauth/authorize?state=test-state');
    await manager.authStatus(cfg);
    assert.equal(manager.getState(cfg.id).needsCode,true,'status polling must not hide login prompt');
    await assert.rejects(manager.authCode(cfg.id,'bad\ncode'),/单行/);
    await manager.authCode(cfg.id,'test-code#test-state');
    await until(()=>manager!.getState(cfg.id).authStatus==='logged-in','login completed');
    assert.equal(await manager.authStatus(cfg),'logged-in');
    // Observe both SSH payload streams before the desktop parser has a chance to discard anything.
    const wire = await new Promise<boolean>(resolve => {
      const script = authScript("login", cfg.isolation, "1.0.0", cfg);
      const urlFrame = "HEYCLAUDE_LOGIN_URL https://claude.com/cai/oauth/authorize?state=test-state\n";
      const child = execFile("/bin/sh", ["-c", script], {env:{HOME:home, PATH:bin + ":" + process.env.PATH}, timeout:10000},
        (error, stdout, stderr) => resolve(!error && stdout === urlFrame + "HEYCLAUDE_LOGIN_DONE\n" && stderr === ""));
      let pending = "", sent = false;
      child.stdout!.on("data", chunk => {
        pending += chunk;
        if (!sent && pending.includes(urlFrame)) { sent = true; child.stdin!.end("test-code#test-state\n"); }
      });
    });
    assert.ok(wire, "only one URL frame and the completion frame may leave the server");
    if (runtime === "podman" && egress === "direct") {
      assert.equal(await manager.authStatus({ ...cfg, id: "another-profile" }), "logged-in", "profiles for the same user reuse server login");
    }
    // A pending deployment may move current to the other mode while this server is occupied.
    const current=path.join(home,'.heyclaude/server/current'), previous=await readlink(current);
    await rm(current);await symlink(runtime==='none'?'1.0.0-c':'1.0.0',current);
    try {
      const status=await new Promise<string>((resolve,reject)=>{
        const child=execFile('/bin/sh',['-c',authScript('status',cfg.isolation,'1.0.0',cfg)],{env:{HOME:home,PATH:`${bin}:${process.env.PATH}`}},(error,stdout)=>error?reject(error):resolve(stdout));child.stdin!.end();
      });
      assert.ok(status === JSON.stringify({loggedIn:true}),'explicit auth version must not follow the opposite-mode current link');
    } finally {await rm(current);await symlink(previous,current);}
    const credentials=path.join(home,'.heyclaude','claude-config','heyclaude-oauth-token');
    assert.equal((await stat(credentials)).mode&0o777,0o600);
    const token = (await readFile(credentials, "utf8")).trimEnd();
    assert.ok(sha256(token) === await readFile(path.join(path.dirname(credentials), "expected-hash"), "utf8"));
    assert.equal((await stat(path.dirname(credentials))).mode & 0o777, 0o700);
    const log = await readFile(path.join(root, "app/servers/auth/logs/connection.log"), "utf8");
    assert.ok(!log.includes("sk-ant-oat01-") && !log.includes("test-code"));
    assert.ok(!(await readFile(path.join(home,'.heyclaude','server.env'),'utf8')).includes(token));
    assert.ok(!JSON.stringify(states).includes("sk-ant-oat01-"));assert.ok(!JSON.stringify(states).includes('test-code'));
    const authEnv=JSON.parse(await readFile(path.join(home,'.heyclaude','claude-config','auth-env.json'),'utf8'));
    assert.ok(authEnv.home.startsWith(path.join(home,'.heyclaude')+path.sep));
    assert.notEqual(authEnv.home,home);assert.equal(authEnv.config,path.dirname(credentials));
    if(runtime!=='none') {
      const raw=await readFile(path.join(home,'.fake-container-runtime','argv.jsonl'),'utf8');
      assert.ok(!raw.includes('test-code'));assert.ok(!raw.includes(token));
      const calls=raw.trim().split('\n').map(line=>JSON.parse(line).args as string[]);
      const auth=calls.find(args=>args.includes('login'))!;
      for(const flag of ['--rm','-i','--init','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges']) assert.ok(auth.includes(flag),flag);
      assert.ok(auth.some(arg=>arg.endsWith(':/opt/heyclaude:ro')));
      assert.ok(auth.some(arg=>arg.endsWith(':/data/claude-config:rw')));
      assert.ok(!auth.some(arg=>arg.includes('managed-sessions')));
      assert.ok(!auth.includes('--env'));
    }
    const legacy = path.join(path.dirname(credentials), ".credentials.json");
    await writeFile(legacy, "fixture", {mode:0o600});
    await rm(credentials);
    assert.equal(await manager.authStatus(cfg), "logged-in", "legacy credentials remain usable");
    await symlink(legacy, credentials);
    await manager.authLogin(cfg); await until(()=>!!manager!.getState(cfg.id).needsCode,'unsafe destination prompt');
    await manager.authCode(cfg.id,'test-code#test-state');
    await until(()=>manager!.getState(cfg.id).step === 'error','unsafe destination rejected');
    assert.match(manager.getState(cfg.id).message,/无法保存/);
    assert.ok(await readFile(legacy, "utf8") === "fixture");
    await manager.authLogout(cfg);assert.equal(manager.getState(cfg.id).authStatus,'logged-out');
    await assert.rejects(stat(credentials),{code:'ENOENT'});
    await manager.authLogin(cfg); await until(()=>!!manager!.getState(cfg.id).needsCode,'second login prompt');
    await manager.authCode(cfg.id, 'no-token');
    await until(() => manager!.getState(cfg.id).step === "error", "missing token classified");
    assert.match(manager.getState(cfg.id).message, /未取得/);
    await manager.authLogin(cfg); await until(()=>!!manager!.getState(cfg.id).needsCode,'rejected code prompt');
    await manager.authCode(cfg.id, 'rejected-code');
    await until(() => manager!.getState(cfg.id).step === "error", "rejected code reported instead of hanging");
    assert.match(manager.getState(cfg.id).message, /没有被接受/);
    await manager.authLogin(cfg); await until(()=>!!manager!.getState(cfg.id).needsCode,'disconnect prompt');
    const loginPid=Number(await readFile(path.join(home,'.heyclaude','claude-config','auth-pid'),'utf8'));
    await manager.dispose();
    await until(()=>{try{process.kill(loginPid,0);return false;}catch{return true;}},'remote CLI cleaned up on disconnect');
  } finally {
    await manager?.dispose();try{const run=JSON.parse(await readFile(path.join(home,'.heyclaude','run','server.json'),'utf8'));process.kill(run.pid,'SIGTERM');}catch{}
    await pause(150);await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
});
}
