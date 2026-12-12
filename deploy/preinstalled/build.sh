#!/bin/bash
# 构建 HeyClaude 预装镜像（linux/amd64），不连任何服务器：
#   bash deploy/preinstalled/build.sh <镜像名:标签>        例：bash deploy/preinstalled/build.sh heyclaude-slot:dev
# 做法：在临时目录里拼出构建上下文（本目录的 Dockerfile、slot-entrypoint.sh、sshd_config、app/，加上
# scripts/build-server.mjs 从当前检出生成的服务包 server/），统一文件权限，再 docker build --platform linux/amd64。
# 发布版可以先设 HEYCLAUDE_RELEASE=<序号>（与桌面端发布相同的版本规则，见 scripts/build-server.mjs）。
set -euo pipefail
tag=${1:?usage: bash deploy/preinstalled/build.sh <image:tag>}
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
ctx=$(mktemp -d "${TMPDIR:-/tmp}/heyclaude-image.XXXXXX")
trap 'rm -rf "$ctx"' EXIT

cp "$here/Dockerfile" "$here/slot-entrypoint.sh" "$here/sshd_config" "$ctx/"
mkdir "$ctx/app"
cp "$here/app/run.sh" "$here/app/launcher.mjs" "$ctx/app/"
(cd "$repo" && node scripts/build-server.mjs "$ctx/server" >/dev/null)
# 镜像里的文件归 root；slot（2000）只需要读和执行。拷进来的文件可能是 0600（例如从压缩包解出来的）。
chmod 0755 "$ctx" "$ctx/app" "$ctx/server" "$ctx/slot-entrypoint.sh" "$ctx/app/run.sh"
chmod 0644 "$ctx/Dockerfile" "$ctx/sshd_config" "$ctx/app/launcher.mjs" "$ctx/server/"*
version=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$ctx/server/manifest.json")
echo "server version: $version"
# 镜像本身不带任何个人或平台的信息（token 由启动器在第一次启动时生成在数据目录里），所以一份镜像给所有槽位用。
revision=$(cd "$repo" && git rev-parse HEAD 2>/dev/null || echo unknown)
docker build --platform linux/amd64 --label "cruntime.version=$version" \
  --label "org.opencontainers.image.title=${HEYCLAUDE_IMAGE_TITLE:-heyclaude-slot}" --label "org.opencontainers.image.version=$version" \
  --label "org.opencontainers.image.description=${HEYCLAUDE_IMAGE_DESCRIPTION:-slot image for platform-managed containers (uid 2000, no ports; data under /srv/slot/data/cruntime)}" \
  --label "org.opencontainers.image.revision=$revision" \
  --label "org.opencontainers.image.source=${HEYCLAUDE_IMAGE_SOURCE:-https://github.com/CosmoFrontProject/heyclaude-desktop}" \
  -t "$tag" "$ctx"
docker image inspect -f 'image: {{.Id}} {{.Os}}/{{.Architecture}}' "$tag"
