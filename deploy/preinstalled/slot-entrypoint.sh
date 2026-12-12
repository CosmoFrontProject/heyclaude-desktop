#!/bin/bash
# 干活容器的入口（在 tini 之下）：起 docker 里的 sshd 与服务，都以普通用户（uid 2000）跑。
# 任一个退出，这个脚本就以 1 退出，容器随之停下；宿主机的 slot-app@<槽位>.service
# （Restart=always，RestartSec=5）5 秒后新建一个容器。所以服务挂了会被自动拉起，
# 数据放在 /srv/slot/data 里不会丢；放在别处的（家目录、/tmp 等）随容器一起没了。
set -u
/usr/sbin/sshd -D -e -f /etc/ssh/slot_sshd_config &
/opt/app/run.sh &
wait -n
status=$?
echo "slot-entrypoint: a process exited with status $status; the container stops (systemd starts a new one in 5 s)" >&2
exit 1
