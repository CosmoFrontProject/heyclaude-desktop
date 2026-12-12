#!/bin/bash
# 在开发机上照宿主机的启动参数试跑一个干活容器的镜像，不连任何服务器：
#   bash local-test.sh <镜像>        例：bash local-test.sh demo1-svc:v1
# 做法：两个临时的辅助容器各带一个匿名卷，准备好 /srv/slot/ssh（新生成的 host key，归 2000）与
# /srv/slot/data（归 2000）；再照 slot-app@.service 的参数（--user 2000:2000、--cap-drop ALL、
# no-new-privileges、2g、4096，ssh 目录只读）起镜像，核三样：进程全是 uid 2000、22 端口答 SSH 的
# banner、数据目录可写。最后 docker stop 三个容器；它们都带 --rm，匿名卷随之一起清掉。
# 网络是开发机自己的（不经 A 与出口），所以示例服务记下的是开发机的出口地址。
set -euo pipefail
img=${1:?usage: bash local-test.sh <image>}
p=slot-local-$$
cleanup() { docker stop -t 2 "$p" "$p-ssh" "$p-data" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $*"; exit 1; }
plat=$(docker image inspect -f '{{.Os}}/{{.Architecture}}' "$img")   # linux/amd64 for the host; Rosetta or QEMU on an arm64 Mac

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
banner=
for _ in $(seq 1 30); do
	banner=$(docker exec "$p" bash -c 'exec 3<>/dev/tcp/127.0.0.1/22 && IFS= read -r -t 5 line <&3 && printf "%s" "$line"' 2>/dev/null || true)
	[ -n "$banner" ] && break
	sleep 1
done

echo "== processes (docker top)"
docker top "$p" -eo uid,pid,args
others=$(docker top "$p" -eo uid,pid | awk 'NR > 1 && $1 != 2000' | wc -l | tr -d ' ')
[ "$others" = 0 ] || fail "$others process(es) not run by uid 2000"
echo "== sshd on 22: ${banner:-none}"
case $banner in SSH-2.0-*) ;; *) fail "no SSH banner on port 22" ;; esac
echo "== data directory"
docker exec "$p" bash -c 'echo ok > /srv/slot/data/.local-test && cat /srv/slot/data/.local-test' | grep -qx ok || fail "/srv/slot/data is not writable"
docker exec "$p" bash -c 'echo x > /srv/slot/ssh/.x' 2>/dev/null && fail "/srv/slot/ssh is writable" || echo "writable /srv/slot/data, read-only /srv/slot/ssh"
echo "== limits"
docker inspect -f 'user={{.Config.User}} capdrop={{.HostConfig.CapDrop}} securityopt={{.HostConfig.SecurityOpt}} memory={{.HostConfig.Memory}} pids={{.HostConfig.PidsLimit}}' "$p"
echo "== the container's own output so far"
docker logs "$p" 2>&1 | tail -n 5
echo "PASS: $img runs under the slot's limits"
