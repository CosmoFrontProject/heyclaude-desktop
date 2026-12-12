import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { socketForward } from "../src/main/remote";
const exec=promisify(execFile),ssh=fileURLToPath(new URL("./fixtures/fake-ssh.mjs",import.meta.url));
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
// Only a refusal means nothing listens. The first forward below points at a closed port, so the master accepts and then
// resets each connection at once; the reset can reach us before the connect completes (ECONNRESET instead of 'connect',
// about 1-3% of the time locally, more on a busy runner), and that still proves the listener is there.
async function isOpen(port:number):Promise<boolean>{return new Promise((resolve,reject)=>{const s=net.connect(port,"127.0.0.1");s.on("connect",()=>{s.destroy();resolve(true);});s.on("error",(error:NodeJS.ErrnoException)=>{if(error.code==="ECONNREFUSED")resolve(false);else if(error.code==="ECONNRESET")resolve(true);else reject(error);});});}
async function freePort(){const s=net.createServer().listen(0,"127.0.0.1");await once(s,"listening");const port=(s.address() as net.AddressInfo).port;await new Promise<void>(resolve=>s.close(()=>resolve()));return port;}

test("socket forwarding uses an absolute remote pathname without TCP destination",()=>{
  assert.equal(socketForward(18000,"/home/alice/.heyclaude/sock/server.sock"),"127.0.0.1:18000:/home/alice/.heyclaude/sock/server.sock");
  for(const target of ["relative","/tmp/a:b","/tmp/a b","/tmp/a\n"] ) assert.throws(()=>socketForward(18000,target));
  for(const port of [0,-1,65536,1.5])assert.throws(()=>socketForward(port,"/tmp/server.sock"));
});

test("SSH fixture models master-owned forwarding after mux client exits, cancellation and master shutdown",{timeout:15000},async()=>{
  const root=await mkdtemp("/tmp/hc-mux-");let master:ChildProcess|undefined;
  const echo=net.createServer(client=>client.pipe(client));
  const base=["-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ForwardAgent=no","-o","ForwardX11=no","-o","RemoteCommand=none","-o","RequestTTY=no","-o","ControlPersist=no","-o","ForkAfterAuthentication=no","-S",path.join(root,"control")];
  const args=(tail:string[])=>[...base,...tail,"--","fake"];
  try{
    master=spawn(ssh,args(["-o","ClearAllForwardings=yes","-o","ControlMaster=yes","-N"]),{stdio:"ignore"});
    let ready=false;for(let i=0;i<100;i++){try{await exec(ssh,args(["-O","check"]));ready=true;break;}catch{await pause(20);}}
    assert.ok(ready);
    const first=await freePort(),second=await freePort();
    // A multiplexed -N/-L invocation exits successfully while its listener survives on the master.
    await exec(ssh,args(["-N","-L",`127.0.0.1:${first}:127.0.0.1:1`]));
    assert.equal(await isOpen(first),true);
    await exec(ssh,args(["-O","cancel","-L",`127.0.0.1:${first}:127.0.0.1:1`]));
    assert.equal(await isOpen(first),false);
    const remoteSocket=path.join(root,"server.sock");echo.listen(remoteSocket);await once(echo,"listening");
    await exec(ssh,args(["-O","forward","-L",socketForward(second,remoteSocket)]));
    assert.equal(await isOpen(second),true);
    const client=net.connect(second,"127.0.0.1");await once(client,"connect");client.write("unix socket tunnel");
    const [reply]=await once(client,"data");assert.equal(String(reply),"unix socket tunnel");client.destroy();
    const exited=once(master,"exit");master.kill();await exited;
    assert.equal(await isOpen(second),false);
  }finally{master?.kill();echo.close();await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
});
