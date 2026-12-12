#!/bin/bash
# 槽位服务（替换模板里的示例服务）：前台运行启动器，由 slot-entrypoint.sh 与 sshd 一起起，都是 uid 2000。
# 启动器自己负责服务退出后的退避重启，不会因为服务为换配置退出而退出；它退出时容器会被平台重建（见 slot-entrypoint.sh）。
# 数据都在 /srv/slot/data/cruntime（见 deploy/preinstalled/README.md）。
set -u
exec /usr/local/bin/node /opt/app/launcher.mjs
