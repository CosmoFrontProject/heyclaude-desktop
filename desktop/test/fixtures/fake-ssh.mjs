#!/usr/bin/env node
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import { hideHostRuntimes } from './host-path.mjs';
const args = process.argv.slice(2), split = args.indexOf('--');
if (split < 0 || !args.includes('BatchMode=yes') || !args.includes('StrictHostKeyChecking=yes')) process.exit(9);
// The app must override inherited ssh_config forwarding on every call (issue #12); ClearAllForwardings belongs on
// the master and on remote commands only: OpenSSH applies it to -O forward|cancel too and silently drops their -L.
for (const option of ['ForwardAgent=no', 'ForwardX11=no', 'RemoteCommand=none', 'RequestTTY=no']) if (!args.includes(option)) process.exit(9);
const clearsForwards = args.includes('ClearAllForwardings=yes');
if ((args.includes('ControlMaster=yes') || args[split + 2] !== undefined) && !clearsForwards) process.exit(9);
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args.slice(0, split + 2)) + '\n');
const controlPath=args[args.indexOf('-S')+1], operation=args.includes('-O')?args[args.indexOf('-O')+1]:undefined;
// Issue #22: while FAKE_SSH_FAIL_FILE exists, connecting fails like OpenSSH does: its text on stderr, exit status 255.
if(!operation && process.env.FAKE_SSH_FAIL_FILE && fs.existsSync(process.env.FAKE_SSH_FAIL_FILE)) {
  process.stderr.write(fs.readFileSync(process.env.FAKE_SSH_FAIL_FILE,'utf8'));process.exit(255);
}
const forward=args.includes('-L')&&!clearsForwards?args[args.indexOf('-L')+1]:undefined;
// Like OpenSSH: ControlMaster=yes makes the master; adding -M turns it into "ask", which refuses every forward.
if(args.includes('ControlMaster=yes') && args.includes('-M')) process.exit(7);
if(args.includes('ControlMaster=yes')) {
  if(!args.includes('ControlPersist=no')||!args.includes('ForkAfterAuthentication=no'))process.exit(8);
  const forwards=new Map(), connections=new Set();let channels=0;
  // Like OpenSSH 10: -O forward only makes the master listen. sshd decides per connection, and a refused or failed
  // channel resets the accepted local connection while the master prints the reason on its stderr.
  const failChannel=(local,reason)=>{process.stderr.write(`channel ${++channels}: open failed: ${reason}\n`);local.resetAndDestroy();};
  const stop=()=>{for(const f of forwards.values())f.close();for(const s of connections)s.destroy();control.close(()=>process.exit());};
  const control=net.createServer(client=>{
    let input='';client.on('error',()=>{});client.on('data',chunk=>{input+=chunk;const at=input.indexOf('\n');if(at<0)return;
      const request=JSON.parse(input.slice(0,at));input='';
      const done=ok=>client.end(JSON.stringify({ok,pid:process.pid}));
      if(request.operation==='check'){done(true);return;}
      if(request.operation==='exit'){done(true);stop();return;}
      if(request.operation==='cancel'){const server=forwards.get(request.forward);if(server){forwards.delete(request.forward);server.close();done(true);}else done(false);return;}
      if(request.operation!=='forward'){done(false);return;}
      const parts=request.forward.split(':'), localPort=parts[1];
      if(parts[0]!=='127.0.0.1'||!/^\d+$/.test(localPort)||!(parts.length===3&&parts[2].startsWith('/')||parts.length===4&&parts[2]==='127.0.0.1')){done(false);return;}
      const streamLocal=parts.length===3;
      const server=net.createServer(local=>{
        local.on('error',()=>{});
        if(streamLocal&&process.env.FAKE_SSH_REFUSE_STREAMLOCAL){failChannel(local,'connect failed: open failed');return;}
        if(!streamLocal&&process.env.FAKE_SSH_REFUSE_TCP){failChannel(local,'administratively prohibited: open failed');return;}
        // FAKE_SSH_DECOY_SOCKET stands in for some other program answering on the forwarded path.
        const remote=streamLocal?net.connect(process.env.FAKE_SSH_DECOY_SOCKET||parts[2]):net.connect(Number(parts[3]),'127.0.0.1');
        let opened=false;remote.on('connect',()=>{opened=true;connections.add(local);connections.add(remote);local.pipe(remote).pipe(local);});
        remote.on('error',()=>{if(!opened)failChannel(local,streamLocal?'connect failed: open failed':'connect failed: Connection refused');else local.destroy();});
        local.on('error',()=>remote.destroy());
        local.on('close',()=>{connections.delete(local);remote.destroy();});remote.on('close',()=>{connections.delete(remote);if(opened)local.destroy();});
      });
      server.once('error',()=>done(false));server.listen(Number(localPort),'127.0.0.1',()=>{forwards.set(request.forward,server);done(true);});
    });
  });
  control.on('error',()=>process.exit(1));control.listen(controlPath);
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
} else if(operation==='forward'&&!forward) {
  process.exit(0); // OpenSSH: ClearAllForwardings=yes leaves -O forward nothing to request, and it still succeeds.
} else if(operation) {
  const socket=net.connect(controlPath);socket.on('connect',()=>socket.write(JSON.stringify({operation,forward})+'\n'));
  let result='';socket.on('data',chunk=>{result+=chunk;});socket.on('error',()=>process.exit(255));
  socket.on('end',()=>{const data=JSON.parse(result);if(operation==='check'&&data.ok)process.stdout.write(`Master running (pid=${data.pid})\n`);process.exit(data.ok?0:1);});
} else if(forward) {
  // Multiplexed forwarding belongs to the master, not the short-lived requesting client.
  const socket=net.connect(controlPath);socket.on('connect',()=>socket.write(JSON.stringify({operation:'forward',forward})+'\n'));
  socket.on('error',()=>process.exit(255));socket.on('data',()=>{});socket.on('end',()=>process.exit());
} else {
  const command=args[split+2];
  // Like an sshd at its MaxSessions: while FAKE_SSH_REFUSE_MUX_FILE exists, a multiplexed preinstalled bridge session is refused.
  if(process.env.FAKE_SSH_REFUSE_MUX_FILE&&fs.existsSync(process.env.FAKE_SSH_REFUSE_MUX_FILE)&&controlPath!=='none'&&command.includes('HEYCLAUDE_BRIDGE')) {
    process.stderr.write('mux_client_request_session: session request failed: Session open refused by peer\n');process.exit(255);
  }
  const env={...process.env,HOME:process.env.FAKE_SSH_HOME};
  if(process.env.FAKE_SSH_RUNTIME_BIN)env.PATH=process.env.FAKE_SSH_RUNTIME_BIN+':'+env.PATH;
  env.PATH=hideHostRuntimes(env.PATH);
  const child=spawn('/bin/sh',['-c',command.startsWith('node ')?`exec ${command}`:command],{env,stdio:['pipe','pipe','pipe']});
  process.stdin.pipe(child.stdin);child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);child.stdin.on('error',()=>{});
  child.on('error',()=>process.exit(1));child.on('exit',code=>process.exit(code??1));
  process.on('SIGTERM',()=>{child.stdin.end();child.kill('SIGHUP');});
}
