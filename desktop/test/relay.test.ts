import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { DEFAULT_RELAY, RELAY_NETWORKS, relayAppArgs, relayCleanupArgs, relayFailureCode, validateSocketPath } from "../src/main/remote/relay";
import { containerRunArgs, type ContainerArgs } from "../src/main/remote/container";
import { envContent, parseRunFile, probeScript, shellQuote } from "../src/main/remote/scripts";
import type { SshConnection } from "../src/shared/types";
const profile: SshConnection = { id:"relay",name:"relay",kind:"ssh",host:"host",authMode:"api-key",apiBaseUrl:"https://api.anthropic.com",isolation:"none",egress:"relay",stripBetas:false,nativeAuto:false,hasApiKey:false,hasToken:false };
test("unix socket paths reject ambiguous arguments and run files support old ports",()=>{
  assert.equal(validateSocketPath("/home/alice/.heyclaude/sock/server.sock"),"/home/alice/.heyclaude/sock/server.sock");
  for(const value of ["relative","/", "/tmp/x y","/tmp/x:y","/tmp/x\n","/tmp/x\x7f", "/tmp/../x", "/tmp/./x", undefined])assert.throws(()=>validateSocketPath(value));
  const base={pid:12,version:"v1",startedAt:new Date().toISOString()};
  assert.equal(parseRunFile({...base,port:8787})?.port,8787);
  assert.equal(parseRunFile({...base,socket:"/tmp/hc.sock",egress:"relay"})?.socket,"/tmp/hc.sock");
  assert.equal(parseRunFile({...base,socket:"relative",port:8787}),undefined);
  assert.equal(parseRunFile({...base,socket:"/tmp/hc.sock",egress:"unknown"}),undefined);
});
test("relay app exec arguments are exact, fixed and separate for server and auth",()=>{
  for(const purpose of ["server","auth"] as const){
    const n=RELAY_NETWORKS[purpose];
    assert.deepEqual(relayAppArgs({purpose,user:"alice",workdir:"/home/alice/.heyclaude",command:"/usr/bin/node",args:["/home/alice/.heyclaude/run/relay-runner.mjs"]}),
      ["app","exec","--config",DEFAULT_RELAY.config,"--name",n.name,"--subnet",n.subnet,"--tcp-port",String(n.tcpPort),"--udp-port",String(n.udpPort),"--mark",n.mark,
        "--table-id",String(n.tableId),"--rule-priority",String(n.rulePriority),"--user","alice","--workdir","/home/alice/.heyclaude","--","/usr/bin/node","/home/alice/.heyclaude/run/relay-runner.mjs"]);
    assert.deepEqual(relayCleanupArgs(purpose),["app","cleanup","--name",n.name,"--subnet",n.subnet,"--tcp-port",String(n.tcpPort),"--udp-port",String(n.udpPort),"--mark",n.mark,"--table-id",String(n.tableId),"--rule-priority",String(n.rulePriority)]);
  }
  for(const o of [{user:"root"},{user:"alice; id"},{command:"node"},{workdir:"/tmp:bad"},{relay:{client:"relative"}}])assert.throws(()=>relayAppArgs({user:"alice",workdir:"/tmp/home",command:"/usr/bin/node",...o}));
});
test("relay containers run foreground in namespace with narrow socket mount; Docker is refused",()=>{
  const options: ContainerArgs={runtime:"podman",purpose:"server",uid:1000,gid:1000,bundle:"/m/bundle",home:"/m/home",sessions:"/m/sessions",socketDir:"/m/sock",envFile:"/m/env",version:"v1",configHash:"abc",egress:"relay"};
  const server=containerRunArgs(options);
  assert.deepEqual(server.slice(0,5),["run","--name","heyclaude-server","--network=host","--init"]);
  assert.ok(server.includes("/m/sock:/m/sock:rw"));assert.ok(!server.includes("--detach")&&!server.includes("-p"));
  const auth=containerRunArgs({...options,purpose:"auth",claudeConfig:"/m/claude",action:"status",authWorker:"fixture-worker",arch:"x64"});
  assert.deepEqual(auth.slice(0,5),["run","--rm","-i","--network=host","--init"]);
  assert.ok(!auth.includes("/m/sock:/m/sock:rw"));
  assert.throws(()=>containerRunArgs({...options,runtime:"docker"}),/relay_requires_podman/);
});
test("relay diagnostics do not echo logs and only own leftovers qualify for cleanup",()=>{
  assert.equal(relayFailureCode("relay not reachable: secret"),"relay_unreachable");
  assert.equal(relayFailureCode("preflight refused: leftovers for heyclaude"),"relay_leftovers");
  assert.equal(relayFailureCode("preflight refused: app still running"),"relay_preflight_refused");
  assert.equal(relayFailureCode("leftovers for some-other-app"),"relay_start_failed");
  assert.equal(relayFailureCode("leftovers for heyclaude-unrelated"),"relay_start_failed");
  assert.equal(relayFailureCode("sudo: a password is required"),"relay_sudo_refused");
  assert.equal(relayFailureCode("policy refused: content"),"relay_policy_refused");
  assert.equal(relayFailureCode("private log content"),"relay_start_failed");
  assert.notEqual(envContent(profile),envContent({...profile,egress:"direct"}));
});
test("relay probe checks executable, sudo, ip and nft before any start",async()=>{
  const home=await mkdtemp(path.join(os.tmpdir(),"hc-relay-probe-")),bin=path.join(home,"bin");
  await mkdir(bin);await writeFile(path.join(home,"linux.cjs"),"Object.defineProperty(process,'platform',{value:'linux'});\n");
  await writeFile(path.join(bin,"node"),`#!/bin/sh\nexec ${shellQuote(process.execPath)} --require ${shellQuote(path.join(home,"linux.cjs"))} "$@"\n`,{mode:0o755});
  const config={...profile,relay:{client:path.join(bin,"relay-client"),config:"/etc/relay-client/client.yaml"}};
  const run=()=>new Promise<any>((resolve,reject)=>{const child=execFile("/bin/sh",["-c",probeScript(config)],{env:{PATH:bin,HOME:home}},(_error,stdout)=>{try{resolve(JSON.parse(stdout));}catch(error){reject(error);}});child.stdin!.end();});
  try{
    assert.equal((await run()).error,"relay_client_missing");
    await writeFile(config.relay.client,"#!/bin/sh\nexit 0\n",{mode:0o755});
    assert.equal((await run()).error,"relay_sudo_refused");
    await writeFile(path.join(bin,"sudo"),"#!/bin/sh\nexit 0\n",{mode:0o755});
    assert.equal((await run()).error,"relay_ip_missing");
    await writeFile(path.join(bin,"ip"),"#!/bin/sh\nexit 0\n",{mode:0o755});
    assert.equal((await run()).error,"relay_nft_missing");
    await writeFile(path.join(bin,"nft"),"#!/bin/sh\nexit 0\n",{mode:0o755});
    const probe=await run();assert.equal(probe.socketPath,path.join(home,".heyclaude/sock/server.sock"));assert.equal(probe.nodePath,process.execPath);assert.ok(probe.username);assert.ok(Number.isInteger(probe.uid));
  }finally{await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
