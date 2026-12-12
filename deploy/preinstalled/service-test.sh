#!/bin/bash
# 在开发机上照宿主机的启动参数试跑预装镜像，核对 HeyClaude 服务本身（local-test.sh 只核平台的通用条件），不连任何服务器：
#   bash deploy/preinstalled/service-test.sh <镜像>
# 准备容器的做法与 local-test.sh 相同（两个临时辅助容器各带一个匿名卷，ssh 目录只读，数据目录归 2000）。核对：
#   - 进程全是 uid 2000；数据根目录与子目录 0700、token 0600 且是 64 位十六进制（不打印）、run/server.json 与 0600 的 socket；
#   - 容器里经 socket 带 token 请求 /status（token 只在容器里读，输出只有版本、运行方式、会话数）；
#   - 桌面端的桥接程序（desktop/src/main/remote/scripts.ts 的 bridgeCommand）在容器里把一条 HTTP 请求送到 socket 并带回应答；
#   - 镜像里的 Claude CLI 能运行（--version，不联网），登录要用的 script 命令在；npm 能运行（桌面端升级要用），
#     启动器的 run/launcher.json 写着在用镜像里的那份；
#   - POST /shutdown 后启动器在容器里拉起新进程，容器本身不停。
# 最后 docker stop 三个容器；它们都带 --rm，匿名卷随之清掉。
set -euo pipefail
img=${1:?usage: bash service-test.sh <image>}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
root=/srv/slot/data/cruntime
p=slot-hc-$$
cleanup() { docker stop -t 2 "$p" "$p-ssh" "$p-data" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $*"; docker logs "$p" 2>&1 | tail -n 20 || true; exit 1; }
plat=$(docker image inspect -f '{{.Os}}/{{.Architecture}}' "$img")

docker run -d --rm --platform "$plat" --name "$p-ssh" --user 0 --entrypoint /bin/sh -v /srv/slot/ssh "$img" -c \
	'ssh-keygen -q -t ed25519 -N "" -f /srv/slot/ssh/ssh_host_ed25519_key && touch /srv/slot/ssh/authorized_keys &&
	 chown -R 2000:2000 /srv/slot/ssh && chmod 700 /srv/slot/ssh && chmod 600 /srv/slot/ssh/authorized_keys && touch /tmp/ready && exec sleep 3600' >/dev/null
docker run -d --rm --platform "$plat" --name "$p-data" --user 0 --entrypoint /bin/sh -v /srv/slot/data "$img" -c \
	'chown 2000:2000 /srv/slot/data && touch /tmp/ready && exec sleep 3600' >/dev/null
for c in "$p-ssh" "$p-data"; do
	for _ in $(seq 1 60); do docker exec "$c" test -f /tmp/ready 2>/dev/null && break; sleep 1; done
	docker exec "$c" test -f /tmp/ready || fail "$c did not get ready"
done
docker run -d --rm --platform "$plat" --name "$p" --user 2000:2000 --cap-drop ALL --security-opt no-new-privileges \
	--memory 2g --pids-limit 4096 --volumes-from "$p-ssh:ro" --volumes-from "$p-data" "$img" >/dev/null

echo "== waiting for the HeyClaude server"
for _ in $(seq 1 90); do docker exec "$p" test -S "$root/run/server.sock" 2>/dev/null && docker exec "$p" test -f "$root/run/server.json" && break; sleep 1; done
docker exec "$p" test -S "$root/run/server.sock" || fail "no socket at $root/run/server.sock"

echo "== processes (docker top)"
docker top "$p" -eo uid,pid,args
others=$(docker top "$p" -eo uid,pid | awk 'NR > 1 && $1 != 2000' | wc -l | tr -d ' ')
[ "$others" = 0 ] || fail "$others process(es) not run by uid 2000"

echo "== data root"
docker exec "$p" bash -c "cd $root && stat -c '%a %U %F %n' . run logs sessions claude-config home token run/server.sock run/server.json"
modes=$(docker exec "$p" bash -c "cd $root && stat -c '%a' . run logs sessions claude-config home | sort -u | tr '\n' ' '")
[ "$modes" = "700 " ] || fail "directory modes: $modes"
[ "$(docker exec "$p" stat -c '%a' "$root/token")" = 600 ] || fail "token mode"
[ "$(docker exec "$p" stat -c '%a' "$root/run/server.sock")" = 600 ] || fail "socket mode"
docker exec "$p" grep -qxE '[a-f0-9]{64}' "$root/token" || fail "token format"

status_js='const fs=require("fs"),http=require("http");const root=process.argv[1],method=process.argv[2]||"GET";
const token=fs.readFileSync(root+"/token","utf8").trim();
const req=http.request({socketPath:root+"/run/server.sock",path:method==="GET"?"/status":"/shutdown",method,headers:{Authorization:"Bearer "+token}},res=>{let t="";res.on("data",c=>t+=c);res.on("end",()=>{
 if(method!=="GET"){console.log("shutdown "+res.statusCode);return;}
 const s=JSON.parse(t);console.log(JSON.stringify({status:res.statusCode,pid:s.pid,version:s.version,isolation:s.isolation,egress:s.egress,sessions:s.sessions,authMode:s.authMode,socket:s.socket}));});});
req.on("error",e=>{console.log("error "+e.code);process.exit(1);});req.end();'
echo "== /status inside the container"
first=$(docker exec "$p" node -e "$status_js" "$root") || fail "/status failed"
echo "$first"
case $first in *'"status":200'*'"isolation":"container"'*) ;; *) fail "unexpected /status" ;; esac
pid1=$(printf '%s' "$first" | node -e 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>console.log(JSON.parse(t).pid))')

echo "== desktop bridge program inside the container (an unauthenticated request must come back as the server's 401)"
bridge=$(cd "$repo/desktop" && npx tsx -e 'import("./src/main/remote/scripts.ts").then(m=>process.stdout.write(m.bridgeCommand(process.argv[1])))' "$root")
answer=$(printf 'GET /status HTTP/1.1\r\nHost: heyclaude\r\nConnection: close\r\n\r\n' | docker exec -i "$p" sh -c "$bridge" | head -n 1 | tr -d '\r')
echo "$answer"
case $answer in "HTTP/1.1 401"*) ;; *) fail "the bridge did not reach the server" ;; esac

echo "== Claude CLI and script(1)"
docker exec "$p" /opt/cruntime/server/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude --version || fail "Claude CLI does not run"
docker exec "$p" bash -c 'command -v script' || fail "script(1) missing (needed for Claude login)"
docker exec "$p" node --version

echo "== npm (the desktop installs newer server versions into the data root with it) and the launcher's state"
docker exec "$p" npm --version || fail "npm missing (needed for the desktop's upgrades)"
state=$(docker exec "$p" cat "$root/run/launcher.json") || fail "no run/launcher.json"
echo "$state"
case $state in *'"using":"image"'*) ;; *) fail "the launcher should run the image's server before any upgrade" ;; esac

echo "== restart through /shutdown (the launcher starts it again; the container keeps running)"
docker exec "$p" node -e "$status_js" "$root" POST
second=
for _ in $(seq 1 60); do
	sleep 1
	second=$(docker exec "$p" node -e "$status_js" "$root" 2>/dev/null || true)
	case $second in *'"status":200'*) pid2=$(printf '%s' "$second" | node -e 'let t="";process.stdin.on("data",c=>t+=c).on("end",()=>console.log(JSON.parse(t).pid))'); [ "$pid2" != "$pid1" ] && break ;; esac
done
echo "$second"
[ "${pid2:-$pid1}" != "$pid1" ] || fail "the server was not started again"
[ "$(docker inspect -f '{{.State.Running}}' "$p")" = true ] || fail "the container stopped"
echo "== the container's own output so far"
docker logs "$p" 2>&1 | tail -n 8
echo "PASS: $img runs HeyClaude under the slot's limits"
