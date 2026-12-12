import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify, parseEnv } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseHost, sshAliases, sshEnvironment, configWords, terminalSshCommand } from "../src/main/remote/ssh-config";
import { allowedLoginUrl as loginUrl } from "../src/main/remote/auth-worker";
import { loadBundle } from "../src/main/remote";
import { deployScript, envContent, parseRunFile, probeScript, restartDecision, sha256, shellQuote, tokenScript, configureScript, startScript, type RemoteStatus } from "../src/main/remote/scripts";
import { nativeAutoAvailable } from "../../src/server/permissions";
import type { SshConnection } from "../src/shared/types";
const exec = promisify(execFile);
const profile: SshConnection = { id:"example",name:"测试",kind:"ssh",isolation:"none",host:"user@host:2222",authMode:"api-key",apiBaseUrl:"https://api.example.test",stripBetas:true,nativeAuto:false,hasApiKey:false,hasToken:false };

test("SSH destinations reject options, shell injection, whitespace and malformed ports", () => {
  assert.deepEqual(parseHost("my-server"),{destination:"my-server",port:undefined});
  assert.deepEqual(parseHost("user@host:2222"),{destination:"user@host",port:2222});
  assert.equal(terminalSshCommand("user@host:2222"),"ssh -p 2222 user@host");
  assert.deepEqual(parseHost("user@[::1]:22"),{destination:"user@::1",port:22});
  for(const host of ["", "-oProxyCommand=id", "host ProxyCommand=id", "ProxyCommand=id", "host\nwhoami", "user@host;id", "$(id)", "`id`", "a|id", "a&b", "host:0", "host:65536", "host:22:23", "ssh://host", "user/-x@host", "@host", "a\x7fb"]) assert.throws(()=>parseHost(host),host);
});

test("SSH alias suggestions follow quoted Includes and globs, prevent cycles, skip patterns", async () => {
  const home=await mkdtemp(path.join(os.tmpdir(),"hc-ssh-config-"));
  try {
    await mkdir(path.join(home,".ssh","conf.d"),{recursive:true});
    await writeFile(path.join(home,".ssh","config"),'Host first *.internal !excluded\nInclude conf.d/*.conf "~/extra ssh.conf" broken[\nHost second # comment\n');
    await writeFile(path.join(home,".ssh","conf.d","one.conf"),'Host included alias-two\nInclude config\n');
    await writeFile(path.join(home,"extra ssh.conf"),'Host=quoted\n');
    assert.deepEqual(await sshAliases(path.join(home,".ssh","config"),home),["alias-two","first","included","quoted","second"]);
    assert.deepEqual(configWords('Include "a b" c # no'),["Include","a b","c"]);
  } finally { await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:100}); }
});

// 2026-11-27, measured on Win11 Arm64: Git's ssh takes ~ from HOME, else HOMEDRIVE+HOMEPATH; with a home elsewhere it
// did not see the host key a terminal login (Windows' own ssh, profile folder) had stored.
test("on Windows ssh runs with HOME set to the profile folder, whatever the environment says; elsewhere nothing changes", () => {
  const profileDir = "C:\\Users\\someone";
  const elsewhere = { Path: "C:\\Windows", HOMEDRIVE: "H:", HOMEPATH: "\\", Home: "D:\\msys-home", USERPROFILE: profileDir };
  const env = sshEnvironment(elsewhere, "win32", profileDir);
  assert.equal(env.HOME, profileDir);
  assert.deepEqual(Object.keys(env).filter((key) => key.toUpperCase() === "HOME"), ["HOME"], "one HOME, in whatever case it came");
  assert.equal(env.Path, "C:\\Windows");
  assert.equal(env.HOMEDRIVE, "H:", "only HOME is set; the rest is passed on");
  assert.equal(elsewhere.Home, "D:\\msys-home", "the caller's environment is not modified");
  assert.equal(sshEnvironment({ Path: "x" }, "win32", profileDir).HOME, profileDir);
  const unix = { HOME: "/home/someone", PATH: "/usr/bin" };
  assert.equal(sshEnvironment(unix, "darwin", "/Users/other"), unix);
  assert.equal(sshEnvironment(unix, "linux", "/Users/other"), unix);
});

test("managed env files contain options but no secrets or shell expansion", () => {
  const env=parseEnv(envContent(profile));
  assert.equal(env.PORT,"0"); assert.equal(env.HOST,"127.0.0.1"); assert.equal(env.HEYCLAUDE_STRIP_BETAS,"1");
  assert.equal(env.ANTHROPIC_BASE_URL,profile.apiBaseUrl); assert.ok(!("ANTHROPIC_API_KEY" in env));
  const login=parseEnv(envContent({...profile,authMode:"claude-login",stripBetas:false,nativeAuto:true}));
  assert.equal(login.HEYCLAUDE_NATIVE_AUTO,"1"); assert.equal(login.ANTHROPIC_BASE_URL,undefined);
  assert.equal(login.HEYCLAUDE_STRIP_BETAS,undefined); assert.equal(nativeAutoAvailable(login),true);
  assert.throws(()=>envContent({...profile,apiBaseUrl:"https://user:secret@host/"}));
  assert.throws(()=>envContent({...profile,apiBaseUrl:"https://host/\nPORT=1234"}));
  const hostile="literal'$HOME`id`\""; assert.ok(shellQuote(hostile).startsWith("'"));
});

test("run files and restart decisions reject malformed state and preserve occupied servers", () => {
  const valid:RemoteStatus={pid:123,port:23456,version:"1.0.0",startedAt:new Date().toISOString(),sessions:0,configHash:"one"};
  assert.equal(parseRunFile(valid)?.pid,123);
  for(const value of [null,{}, {...valid,pid:0}, {...valid,port:0}, {...valid,version:"../outside"}, {...valid,startedAt:"not-a-date"}]) assert.equal(parseRunFile(value),undefined);
  assert.equal(restartDecision(undefined,"1.0.0","one"),"start");
  assert.equal(restartDecision(valid,"1.0.0","one"),"keep");
  assert.equal(restartDecision(valid,"2.0.0","one"),"restart");
  assert.equal(restartDecision({...valid,sessions:1},"2.0.0","one"),"busy");
  assert.equal(restartDecision({...valid,sessions:1},"1.0.0","two"),"busy");
});

test("bundle manifest verifies all uploaded bytes", async () => {
  const dir=await mkdtemp(path.join(os.tmpdir(),"hc-bundle-"));
  try {
    const files:Record<string,string>={};
    for(const name of ["server.mjs","package.json","package-lock.json"]) {const bytes=Buffer.from(name); await writeFile(path.join(dir,name),bytes); files[name]=sha256(bytes);}
    await writeFile(path.join(dir,"manifest.json"),JSON.stringify({version:"1.0.0",files}));
    assert.equal((await loadBundle(dir)).version,"1.0.0");
    await writeFile(path.join(dir,"server.mjs"),"tampered"); await assert.rejects(loadBundle(dir),/校验失败/);
    assert.equal(sha256("abc"),"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  } finally {await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});

test("remote scripts create private files only under managed home and refuse symlinks", async () => {
  const home=await mkdtemp(path.join(os.tmpdir(),"hc-scripts-"));
  const run=(script:string,input?:string)=>new Promise<string>((resolve,reject)=>{
    const child=execFile("/bin/sh",["-c",script],{env:{PATH:process.env.PATH,HOME:home}},(error,stdout)=>error?reject(error):resolve(stdout)); child.stdin!.end(input);
  });
  try {
    const probe=JSON.parse(await run(probeScript())); assert.ok(Number(probe.node.split(".")[0])>=22);
    const first=JSON.parse(await run(tokenScript())); const second=JSON.parse(await run(tokenScript())); assert.equal(first.token,second.token); assert.equal(first.token.length,64);
    const env=envContent(profile); await run(configureScript(),JSON.stringify({env,hash:sha256(env)}));
    assert.equal((await stat(path.join(home,".heyclaude","token"))).mode&0o777,0o600);
    assert.equal((await stat(path.join(home,".heyclaude","server.env"))).mode&0o777,0o600);
    assert.equal((await stat(path.join(home,".heyclaude","claude-config"))).mode&0o777,0o700);
    assert.ok(!(await readFile(path.join(home,".heyclaude","server.env"),"utf8")).includes(first.token));
    const outside=path.join(home,"outside"); await mkdir(outside); await rm(path.join(home,".heyclaude","run"),{recursive:true,force:true,maxRetries:10,retryDelay:100}); await symlink(outside,path.join(home,".heyclaude","run"));
    await assert.rejects(run(startScript("1.0.0")));
    assert.deepEqual((await exec("/bin/sh",["-c",`printf %s ${shellQuote("literal'$(id)$HOME")}`])).stdout,"literal'$(id)$HOME");
  } finally {await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});

test("only official HTTPS Claude authentication URLs leave the remote login pipe",()=>{
  assert.equal(loginUrl("https://claude.ai/oauth/authorize?state=test"),"https://claude.ai/oauth/authorize?state=test");
  // Current CLI (SDK 0.3.x) prints claude.com/cai/oauth/authorize.
  assert.equal(loginUrl("https://claude.com/cai/oauth/authorize?code=true&state=s"),"https://claude.com/cai/oauth/authorize?code=true&state=s");
  for(const value of ["https://claude.ai.attacker.test/token","https://claude.com.attacker.test/","https://claude.ai@attacker.test/","http://claude.ai/","https://claude.ai:444/"]) assert.equal(loginUrl(value),undefined);
});


test("probe reports missing and old Node before trying modern JavaScript", async () => {
  const home=await mkdtemp(path.join(os.tmpdir(),"hc-probe-"));
  try {
    const bin=path.join(home,"bin");await mkdir(bin);
    const run=()=>exec("/bin/sh",["-c",probeScript()],{env:{PATH:bin,HOME:home}});
    assert.equal(JSON.parse((await run()).stdout).error,"node_missing");
    await writeFile(path.join(bin,"node"),"#!/bin/sh\nexit 1\n",{mode:0o755});
    assert.equal(JSON.parse((await run()).stdout).error,"node_old");
  } finally {await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});

test("remote upload rejects a modified bundle before npm or activation", async () => {
  const home=await mkdtemp(path.join(os.tmpdir(),"hc-checksum-"));
  try {
    const payload={version:"1.0.0",files:Object.fromEntries(["server.mjs","package.json","package-lock.json"].map(name=>[name,{content:Buffer.from("tampered").toString("base64"),sha256:sha256("expected")}]))};
    const result=await new Promise<{error:unknown;stdout:string}>(resolve=>{
      const child=execFile("/bin/sh",["-c",deployScript()],{env:{PATH:process.env.PATH,HOME:home}},(error,stdout)=>resolve({error,stdout}));child.stdin!.end(JSON.stringify(payload));
    });
    assert.ok(result.error);assert.equal(JSON.parse(result.stdout).error,"checksum_failed");
    await assert.rejects(stat(path.join(home,".heyclaude","server","current")),{code:"ENOENT"});
  } finally {await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
