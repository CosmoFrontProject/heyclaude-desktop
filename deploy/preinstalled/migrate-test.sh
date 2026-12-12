#!/bin/bash
# 在开发机上核对 2026-11-24 的数据目录搬家：先用旧镜像（数据在 /srv/slot/data/heyclaude）照宿主机的参数跑起来，
# 再在同一个数据卷上换新镜像，新镜像的启动器应当把旧目录原地改名成 /srv/slot/data/cruntime，token 和会话记录都在。
#   bash deploy/preinstalled/migrate-test.sh <旧镜像> <新镜像>
# 不连任何服务器；token 只在容器里算摘要比对，不打印。最后 docker stop 所有容器（都带 --rm，匿名卷随之清掉）。
set -uo pipefail
old=${1:?usage: bash migrate-test.sh <old image> <new image>}
new=${2:?usage: bash migrate-test.sh <old image> <new image>}
p=crmig-$$
plat=linux/amd64
cleanup() { docker stop -t 2 "$p-old" "$p-new" "$p-ssh" "$p-data" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $*"; docker logs "$p-new" 2>&1 | tail -n 15 || true; exit 1; }

docker run -d --rm --platform "$plat" --name "$p-ssh" --user 0 --entrypoint /bin/sh -v /srv/slot/ssh "$old" -c \
	'ssh-keygen -q -t ed25519 -N "" -f /srv/slot/ssh/ssh_host_ed25519_key && touch /srv/slot/ssh/authorized_keys &&
	 chown -R 2000:2000 /srv/slot/ssh && chmod 700 /srv/slot/ssh && chmod 600 /srv/slot/ssh/authorized_keys && touch /tmp/ready && exec sleep 900' >/dev/null
docker run -d --rm --platform "$plat" --name "$p-data" --user 0 --entrypoint /bin/sh -v /srv/slot/data "$old" -c \
	'chown 2000:2000 /srv/slot/data && touch /tmp/ready && exec sleep 900' >/dev/null
for c in "$p-ssh" "$p-data"; do
	for _ in $(seq 1 60); do docker exec "$c" test -f /tmp/ready 2>/dev/null && break; sleep 1; done
	docker exec "$c" test -f /tmp/ready || fail "$c did not get ready"
done
run() {
	docker run -d --rm --platform "$plat" --name "$1" --user 2000:2000 --cap-drop ALL --security-opt no-new-privileges \
		--memory 2g --pids-limit 4096 --volumes-from "$p-ssh:ro" --volumes-from "$p-data" "$2" >/dev/null
}
# The service answers /status with the token (read in the container, never printed): prints "<http> <version> <socket>".
status_js='const fs=require("fs"),http=require("http");const r=process.argv[1];
http.get({socketPath:r+"/run/server.sock",path:"/status",headers:{Authorization:"Bearer "+fs.readFileSync(r+"/token","utf8").trim()}},res=>{let t="";res.on("data",c=>t+=c);res.on("end",()=>{const s=JSON.parse(t);console.log(res.statusCode,s.version,s.socket);});}).on("error",()=>process.exit(1));'
# Waits for an answer, not just the socket file: a moved root still holds the old server's socket until the new one binds.
waitsock() { for _ in $(seq 1 90); do docker exec "$1" node -e "$status_js" "$2" 2>/dev/null | grep -q '^200 ' && return 0; sleep 1; done; return 1; }

echo "== old image: data in /srv/slot/data/heyclaude"
run "$p-old" "$old"
waitsock "$p-old" /srv/slot/data/heyclaude || fail "the old image did not start"
tok_before=$(docker exec "$p-old" sha256sum /srv/slot/data/heyclaude/token | cut -c1-16)
docker exec "$p-old" sh -c 'echo kept > /srv/slot/data/heyclaude/sessions/marker'
docker exec "$p-old" ls /srv/slot/data
docker stop -t 5 "$p-old" >/dev/null

echo "== new image on the same volume"
run "$p-new" "$new"
waitsock "$p-new" /srv/slot/data/cruntime || fail "the new image did not start at /srv/slot/data/cruntime"
docker exec "$p-new" ls -la /srv/slot/data
docker exec "$p-new" test -e /srv/slot/data/heyclaude && fail "the old root is still there"
tok_after=$(docker exec "$p-new" sha256sum /srv/slot/data/cruntime/token | cut -c1-16)
[ "$tok_before" = "$tok_after" ] || fail "the token changed"
[ "$(docker exec "$p-new" cat /srv/slot/data/cruntime/sessions/marker)" = kept ] || fail "the session records were lost"
echo "== launcher log"
docker logs "$p-new" 2>&1 | grep -E ' (cruntime|heyclaude-launcher): ' | tail -n 4
docker logs "$p-new" 2>&1 | grep -q ' cruntime: moved the data directory from /srv/slot/data/heyclaude to /srv/slot/data/cruntime' || fail "no move in the log"
others=$(docker top "$p-new" -eo uid,pid | awk 'NR > 1 && $1 != 2000' | wc -l | tr -d ' ')
[ "$others" = 0 ] || fail "$others process(es) not run by uid 2000"
status=$(docker exec "$p-new" node -e "$status_js" /srv/slot/data/cruntime)
echo "status: $status"
case $status in "200 "*"/srv/slot/data/cruntime/run/server.sock") ;; *) fail "unexpected /status" ;; esac
echo "PASS: the new image moved the old image's data root; token and session records kept"
