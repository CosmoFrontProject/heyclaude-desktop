# HeyClaude 预装镜像：在平台给的 docker（干活的容器）镜像模板上加 Node.js 和 HeyClaude 服务端。
# 模板原样保留的部分：Ubuntu 26.04、sshd、tini、用户 slot（2000）、slot-entrypoint.sh、sshd_config（一字不改）。
# 加的部分：第一阶段在官方 Node 镜像里对服务包 npm ci --omit=dev（SDK 自带的 Claude CLI 原生包因此是 linux-x64 那份），
# 再把 node、npm 和装好的 /opt/cruntime/server 拷进最终镜像；app/run.sh 换成启动器（app/launcher.mjs）。
# 构建用 deploy/preinstalled/build.sh（先从仓库生成服务包，再 docker build），说明见同目录 README.md。
#
# 以下是模板原来的说明。
# docker（干活的容器）镜像模板：照仓库里步骤 3 的测试镜像 relay/deploy/host/testimage 改的，
# 要满足的条件见 docs/22-docker-exits.md 第 4.9、5 节，本包的 02-服务做成镜像并上线.md 有说明。
#
# 宿主机上 slot-app@<槽位>.service 是这样起它的（每次启动都先删旧容器、新建一个）：
#   docker run --rm --name <槽位> --network container:<槽位>-net --user 2000:2000 --cap-drop ALL \
#     --security-opt no-new-privileges --memory 2g --pids-limit 4096 \
#     --volume /srv/slots/<槽位>/ssh:/srv/slot/ssh:ro --volume /srv/slots/<槽位>/data:/srv/slot/data <镜像>
# 所以：容器里没有 root，也不能 sudo（Q17）；只有 /srv/slot/data 在容器重建之后还在；/srv/slot/ssh
# 是只读的 host key 与 authorized_keys，由清单生成，不进镜像。
#
# 在开发机上构建，不在宿主机上构建（第 4.1 节）；宿主机是 x86-64：
#   docker build --platform linux/amd64 -t heyclaude-slot:<标签> .
# 基础镜像建议在构建后记下摘要（docker image inspect … RepoDigests），换版时好对照。

# 第一阶段：安装服务端的运行依赖。基础镜像与桌面端容器模式用的是同一个（按摘要固定，见 desktop/src/main/remote/container.ts）。
FROM --platform=linux/amd64 docker.io/library/node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS server
WORKDIR /opt/cruntime/server
# build.sh 用 scripts/build-server.mjs 生成：server.mjs、package.json、package-lock.json、manifest.json。
COPY server/ ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force \
	&& test -x node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude

FROM ubuntu:26.04

# 构建时以 root 装包；跑起来之后一切都是 uid 2000。
# sshd、tini 与 ca-certificates 不能少；curl、python3、procps 是示例服务与排查用的，按需留。
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
	openssh-server tini ca-certificates curl python3 procps
# 你的服务要的系统包加在这里，例如：
# RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends <包>

# 普通用户 slot（uid/gid 2000，与宿主机 slot.env 的 SLOT_APP_USER 一致）；sshd 的 pid 目录与数据目录归它。
# 要改用户名的话，清单里这个 docker 那一行写 ssh_user: <名字>，sshd_config 的 AllowUsers 跟着改。
RUN useradd --uid 2000 --user-group --create-home --shell /bin/bash slot \
	&& mkdir -p /run/slot-sshd /srv/slot/data \
	&& chown slot:slot /run/slot-sshd /srv/slot/data

# HeyClaude：node 与 npm（sshd 登录的默认 PATH 里有 /usr/local/bin）和一份保底的服务包，归 root、slot 只读。
# 以后的服务端新版本由桌面端装进数据目录（/srv/slot/data/cruntime/server/<版本>，用这里的 node 和 npm 在容器里
# npm ci），启动器优先运行那一份；只有 Node.js 或系统包要升级时才需要换镜像。
COPY --from=server /usr/local/bin/node /usr/local/bin/node
COPY --from=server /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=server /opt/cruntime/server /opt/cruntime/server

COPY sshd_config /etc/ssh/slot_sshd_config
COPY slot-entrypoint.sh /usr/local/bin/slot-entrypoint
COPY app/ /opt/app/
RUN chmod 0755 /usr/local/bin/slot-entrypoint /opt/app/run.sh \
	&& chmod 0644 /etc/ssh/slot_sshd_config /opt/app/launcher.mjs \
	&& ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
	&& ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
	&& /usr/local/bin/node --version && /usr/local/bin/npm --version

USER 2000:2000
WORKDIR /home/slot
# tini 当 1 号进程（收养僵尸进程）；-g 把 docker stop 的 SIGTERM 传给整个进程组，sshd 与服务一起收到。
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/slot-entrypoint"]
