#!/bin/bash
# 只读：看各槽位上 HeyClaude 的状态。平台运维在宿主机上运行（要能用 docker）：
#   bash slot-status.sh              所有用这个镜像的槽位（容器带 cruntime.version 标签，2026-11-24 以前的镜像是 heyclaude.version）
#   bash slot-status.sh <槽位> …      只看这几个
# 一切经 docker exec 以容器自己的用户（uid 2000）读，不在宿主机上读数据目录，不进 root。
# 不打印 token 和 Claude 登录凭据：/status 只取版本、会话数、认证方式和出口 IP。什么都不改、不重启。
set -uo pipefail

slots=()
if [ $# -gt 0 ]; then slots=("$@"); else
  while IFS= read -r name; do [ -n "$name" ] && slots+=("$name"); done < <({ docker ps -a --filter label=cruntime.version --format '{{.Names}}'; docker ps -a --filter label=heyclaude.version --format '{{.Names}}'; } | sort -u)
fi
[ ${#slots[@]} -gt 0 ] || { echo "没有用这个镜像的容器"; exit 0; }

# Runs in the container (as uid 2000): the service's own view, without printing the token.
read -r -d '' probe <<'EOF'
const fs = require("fs"), http = require("http");
// The data root: /srv/slot/data/cruntime, or /srv/slot/data/heyclaude in images before 2026-11-24 (the new image moves it).
const root = ["/srv/slot/data/cruntime", "/srv/slot/data/heyclaude"].find((d) => { try { return fs.lstatSync(d).isDirectory(); } catch { return false; } }) || "/srv/slot/data/cruntime";
const read = (f) => { try { return fs.readFileSync(root + "/" + f, "utf8").trim(); } catch { return ""; } };
const out = { root };
try { const s = JSON.parse(read("run/launcher.json")); out.launcher = { using: s.using, version: s.version, rejected: s.rejected }; } catch { out.launcher = null; }
try { out.current = fs.readlinkSync(root + "/server/current"); } catch { out.current = null; }
try { out.versions = fs.readdirSync(root + "/server").filter((n) => !n.startsWith(".") && n !== "current"); } catch { out.versions = []; }
const token = read("token");
if (!token) { out.status = "no token"; console.log(JSON.stringify(out)); process.exit(0); }
const req = http.get({ socketPath: root + "/run/server.sock", path: "/status", headers: { Authorization: "Bearer " + token }, timeout: 5000 }, (res) => {
  let t = ""; res.on("data", (c) => (t += c));
  res.on("end", () => {
    try { const s = JSON.parse(t); out.status = { http: res.statusCode, version: s.version, sessions: s.sessions, authMode: s.authMode, egressIp: s.egressIp }; }
    catch { out.status = { http: res.statusCode }; }
    console.log(JSON.stringify(out));
  });
});
req.on("timeout", () => req.destroy(new Error("timeout")));
req.on("error", (e) => { out.status = "not answering (" + (e.code || e.message) + ")"; console.log(JSON.stringify(out)); });
EOF

for s in "${slots[@]}"; do
  echo "== $s"
  if ! docker inspect "$s" >/dev/null 2>&1; then echo "  没有这个容器"; continue; fi
  docker inspect -f '  容器：{{.State.Status}}，启动于 {{.State.StartedAt}}；镜像 {{.Config.Image}}（服务端 {{with index .Config.Labels "cruntime.version"}}{{.}}{{else}}{{index .Config.Labels "heyclaude.version"}}{{end}}）' "$s"
  restarts=$(systemctl show "slot-app@$s.service" -p NRestarts --value 2>/dev/null || true)
  [ -n "$restarts" ] && echo "  slot-app@$s 重启次数：$restarts（一直在涨说明容器起不来，看下面的启动器日志）"
  if [ "$(docker inspect -f '{{.State.Running}}' "$s")" != true ]; then echo "  容器没在运行"; continue; fi
  # docker top needs a pid column in its format. A failure is reported as such, never read as "all uid 2000".
  if ! procs=$(docker top "$s" -eo uid,pid,args 2>&1); then echo "  进程：查不了（$procs）"
  else
    others=$(printf '%s\n' "$procs" | awk 'NR > 1 && $1 != "2000"')
    count=$(printf '%s\n' "$procs" | awk 'NR > 1' | wc -l | tr -d ' ')
    if [ "$count" = 0 ]; then echo "  进程：一个也没有"
    elif [ -z "$others" ]; then echo "  进程：$count 个，全是 uid 2000"
    else echo "  进程里有不是 uid 2000 的："; echo "$others" | sed 's/^/    /'; fi
  fi
  echo "  服务：$(docker exec "$s" node -e "$probe" 2>&1 | tail -n 1)"
  echo "  内存 / CPU：$(docker stats --no-stream --format '{{.MemUsage}} / {{.CPUPerc}}' "$s" 2>/dev/null)"
  echo "  数据目录占用：$(docker exec "$s" sh -c 'for d in /srv/slot/data/cruntime /srv/slot/data/heyclaude; do [ -d "$d" ] && cd "$d" && break; done; du -sh server sessions npm-cache logs 2>/dev/null | tr "\t\n" ": "')"
  echo "  启动器最近的日志："
  docker logs --tail 200 "$s" 2>&1 | grep -E ' (cruntime|heyclaude-launcher): ' | tail -n 3 | cut -c1-200 | sed 's/^/    /'
  echo "  服务日志里最近的错误："
  docker exec "$s" sh -c 'for d in /srv/slot/data/cruntime /srv/slot/data/heyclaude; do [ -f "$d/logs/server.log" ] && { grep -iE "error|fatal|uncaught" "$d/logs/server.log" | tail -n 3; break; }; done'  | cut -c1-200 | sed 's/^/    /'
done
