import { offlineBundle, relayBinaries } from "./fixtures/managed-fixtures";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { send, type ServerMsg } from "../../src/protocol";
import { RemoteManager, sshArgs } from "../src/main/remote";
import type { RemoteState, SshConnection } from "../src/shared/types";
const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const pause = (ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
async function until(predicate:()=>boolean, label:string, timeout=20000) {
  const end=Date.now()+timeout;
  while(Date.now()<end) {if(predicate()) return; await pause(30);}
  assert.fail(`Timed out: ${label}`);
}

for (const egress of ["direct", "relay"] as const) {
test(`fake SSH ${egress} deploys verified bundle, starts real SDK against mock API, tunnels and follows remote restart`,{timeout:90000}, async()=>{
  const root=await mkdtemp("/tmp/hc-remote-");
  const sockets:WebSocket[]=[]; let mock:ChildProcess|undefined; let manager:RemoteManager|undefined; const states:RemoteState[]=[];
  const remoteHome=path.join(root,"home"),runFile=path.join(remoteHome,".heyclaude","run","server.json");
  try {
    await mkdir(remoteHome); await mkdir(path.join(root,"bin"));
    const relay=egress==="relay" ? await relayBinaries(path.join(root,"bin")) : undefined;
    const bundle=path.join(root,"bundle");
    await offlineBundle(bundle);
    // The test substitutes installation only; the deployed bundle and SDK are real, and all API traffic is local.
    await writeFile(path.join(root,"bin","npm"),`#!/usr/bin/env node\nconst fs=require('node:fs');fs.symlinkSync(${JSON.stringify(path.join(repo,"node_modules"))},'node_modules');fs.writeFileSync('installed-args.json',JSON.stringify(process.argv.slice(2)));console.log('installed test dependencies');\n`,{mode:0o755});
    mock=spawn(process.execPath,[path.join(repo,"desktop/test/mock-api.mjs")],{env:{PATH:process.env.PATH,HOME:root,MOCK_PORT:"0"},stdio:["ignore","pipe","pipe"]});
    let mockOutput=""; mock.stdout!.on("data",d=>{mockOutput+=d.toString();}); mock.stderr!.resume();
    await until(()=>/mock api on (\d+)/.test(mockOutput),"mock startup");
    const mockPort=/mock api on (\d+)/.exec(mockOutput)![1];
    manager=new RemoteManager({dataDir:path.join(root,"app"),bundleDir:bundle,sshBinary:path.join(repo,"desktop/test/fixtures/fake-ssh.mjs"),
      sshEnv:{PATH:`${path.join(root,"bin")}:${process.env.PATH}`,HOME:root,FAKE_SSH_HOME:remoteHome,FAKE_SSH_LOG:path.join(root,"ssh-args.jsonl")},pollIntervalMs:200,onState:s=>states.push(s)});
    const profile:SshConnection={egress,relay,id:"test",name:"测试",kind:"ssh",isolation:"none",host:"tester@fake:2222",authMode:"api-key",apiBaseUrl:`http://127.0.0.1:${mockPort}`,stripBetas:false,nativeAuto:false,hasApiKey:true,hasToken:false};
    const endpoint=await manager.connect(profile);
    let firstUrl=endpoint.getUrl(); assert.match(firstUrl,/^ws:\/\/127\.0\.0\.1:\d+$/); assert.match(endpoint.identity,/tester@fake:2222$/);
    for(const step of ["probe","deploy","token","start","tunnel","ready"]) assert.ok(states.some(s=>s.step===step),step);
    const run=JSON.parse(await readFile(runFile,"utf8")); assert.equal(run.egress,egress); assert.equal(manager.getState(profile.id).egressIp,"203.0.113.42"); assert.equal(run.port,undefined); assert.equal(run.socket,path.join(remoteHome,".heyclaude/sock/server.sock")); assert.equal((await stat(run.socket)).mode&0o777,0o600); assert.equal((await stat(runFile)).mode&0o777,0o600);
    assert.equal((await stat(path.join(root,"app","ssh"))).mode&0o777,0o700);
    const version=JSON.parse(await readFile(path.join(bundle,"manifest.json"),"utf8")).version;
    assert.deepEqual(JSON.parse(await readFile(path.join(remoteHome,".heyclaude","server",version,"installed-args.json"),"utf8")),["ci","--omit=dev","--no-audit","--no-fund"]);
    const messages:ServerMsg[]=[];
    const connect=async(url:string,resume?:{sessionId:string;secret:string})=>{
      const ws=new WebSocket(url); sockets.push(ws); ws.on("error",()=>{}); ws.on("message",raw=>messages.push(JSON.parse(raw.toString())));
      await once(ws,"open");
      send(ws,{type:"hello",token:endpoint.token,apiKey:"test-placeholder",mode:"default",model:"claude-sonnet-4-6",workspace:{root,platform:process.platform,shell:"/bin/sh"},...(resume?{resumeTranscript:resume}:{})});
      await until(()=>messages.some(m=>m.type==="ready"),"SDK hello"); return ws;
    };
    const initialArgs=(await readFile(path.join(root,"ssh-args.jsonl"),"utf8")).trim().split("\n").map(line=>JSON.parse(line) as string[]);
    const masterArgs=initialArgs.find(args=>args.includes("ControlMaster=yes"))!; assert.ok(masterArgs.includes("ControlPersist=no"));
    // OpenSSH treats -M on top of ControlMaster=yes as "ask", which refuses forwards without an askpass.
    assert.ok(!masterArgs.includes("-M"));
    const control=masterArgs[masterArgs.indexOf("-S")+1];
    const checked=await exec(path.join(repo,"desktop/test/fixtures/fake-ssh.mjs"),sshArgs("fake",control,["-O","check"],"control"));
    process.kill(Number(/pid=(\d+)/.exec(checked.stdout)![1]),"SIGTERM");
    await until(()=>endpoint.getUrl()!==firstUrl,"master replacement and forwarding recovery",15000);firstUrl=endpoint.getUrl();
    assert.equal(JSON.parse(await readFile(runFile,"utf8")).pid,run.pid,"losing SSH must not restart healthy server");
    const first=await connect(firstUrl);
    const firstReady=messages.find(m=>m.type==="ready")!; assert.equal(firstReady.type,"ready");
    const resume=firstReady.type==="ready"?{sessionId:firstReady.sessionId,secret:firstReady.secret}:undefined;
    send(first,{type:"user_message",text:"SCENARIO_SSH_CONNECTION"});
    await until(()=>messages.some(m=>m.type==="tool_call"),"local tool forwarded",30000);
    const call=messages.find(m=>m.type==="tool_call")!; assert.equal(call.type,"tool_call");
    if(call.type==="tool_call") send(first,{type:"tool_result",id:call.id,text:"fake SSH integration README"});
    await until(()=>messages.some(m=>m.type==="turn_end"),"SDK turn completed",30000);
    assert.match(messages.filter(m=>m.type==="text_delta").map(m=>m.text).join(""),/fake SSH integration README/);
    const oldGetter=endpoint.getUrl;
    // A profile edit must never redirect an existing session and its credentials to the new host.
    await assert.rejects(manager.connect({...profile,host:"different-host",apiBaseUrl:"https://api.example.test"}),/仍有会话/);
    assert.equal(oldGetter(),firstUrl);
    send(first,{type:"close_session"}); await once(first,"close");
    // Restore original target, then restart the fake remote process to obtain a new remote and local port.
    const restored=await manager.connect(profile);
    const restoredUrl=restored.getUrl();
    process.kill(run.pid,egress === "relay" ? "SIGKILL" : "SIGTERM");
    await until(()=>restored.getUrl()!==restoredUrl,"new tunnel after remote process restart",30000);
    const newRun=JSON.parse(await readFile(runFile,"utf8")); assert.notEqual(newRun.pid,run.pid); assert.equal(newRun.socket,run.socket); assert.equal(newRun.port,undefined);
    messages.length=0;
    const second=await connect(restored.getUrl(),resume);
    const ready=messages.find(m=>m.type==="ready"); assert.equal(ready?.type==="ready" && ready.resumed,"transcript");
    send(second,{type:"user_message",text:"SCENARIO_SSH_CONNECTION"});
    await until(()=>messages.some(m=>m.type==="tool_call"),"resumed SDK tool",30000);
    const resumedCall=messages.find(m=>m.type==="tool_call");
    if(resumedCall?.type==="tool_call") send(second,{type:"tool_result",id:resumedCall.id,text:"resumed managed connection"});
    await until(()=>messages.some(m=>m.type==="turn_end"),"resumed SDK completed",30000);
    send(second,{type:"close_session"}); await once(second,"close");
    const log=await readFile(path.join(root,"ssh-args.jsonl"),"utf8");
    assert.ok(!log.includes(endpoint.token)); assert.ok(!JSON.stringify(states).includes(endpoint.token));
    assert.ok(log.includes('"forward"'));assert.ok(log.includes('"cancel"'));
    for(const line of log.trim().split("\n")) {const args=JSON.parse(line);assert.ok(args.includes("BatchMode=yes"));assert.ok(args.includes("--"));}
  } finally {
    await manager?.dispose(); for(const ws of sockets) ws.terminate();
    try {const run=JSON.parse(await readFile(runFile,"utf8")); process.kill(run.pid,"SIGTERM");} catch {}
    if(mock && mock.exitCode===null) {mock.kill();await once(mock,"exit");}
    await pause(200); await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
});

}
