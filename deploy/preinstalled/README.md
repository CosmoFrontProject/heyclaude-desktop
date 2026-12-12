# HeyClaude 预装镜像（平台管理的容器）

这是为 Linux x64 编写的预装镜像。启动器和服务以普通用户运行，持久化数据与镜像分开。参阅[桌面连接与升级](../../docs/preinstalled-server.md)。

| 文件 | 作用 |
|---|---|
| `Dockerfile` | 平台模板加两样：第一阶段在官方 `node:24-bookworm-slim`（按摘要固定）里 `npm ci --omit=dev` 服务包；最终镜像（仍是模板的 Ubuntu 26.04、`USER 2000:2000`、tini 入口）拷入 `node`、`npm`（桌面端自动升级要用）和保底的 `/opt/cruntime/server` |
| `slot-entrypoint.sh`、`sshd_config`、`local-test.sh` | 与平台模板一字不差（`sshd_config` 不许改：不开端口转发，桌面端也不需要） |
| `app/run.sh` | 替换模板的示例服务：前台运行 `launcher.mjs` |
| `app/launcher.mjs` | 启动器：建数据目录（`0700`）、没有时生成 token（`0600`）、每次启动前读 `server.env`（只认固定几个键）、优先运行桌面端部署的 `server/current`（校验不过或连续快速退出就退回镜像那份）、前台跑服务、服务退出后按 1、2、4…30 秒退避重启，自己不退出 |
| `build.sh` | 从当前检出生成服务包（`scripts/build-server.mjs`），在临时目录拼构建上下文，`docker build --platform linux/amd64` |
| `service-test.sh` | 本机试跑镜像并核对 HeyClaude 服务（权限、`/status`、桌面端的桥接程序、Claude CLI、经 `/shutdown` 重启） |
| `migrate-test.sh` | 本机核对 2026-11-24 的改名搬家：同一个数据卷上先跑旧镜像（数据在 `/srv/slot/data/heyclaude`），再换新镜像，旧目录应当被原地改名成 `/srv/slot/data/cruntime`，token 和会话记录都在 |
| `ssh-e2e.mts` | 本机用真实 OpenSSH 连试跑的容器，走一遍桌面端的预装模式，包括自动升级（见下） |
| `slot-status.sh` | 在维护的 Docker 主机上查看服务状态。分享结果前先移除主机、用户、网络和日志信息。 |

数据卷包含登录凭据、服务令牌和对话记录。不要把实际运行目录放进镜像或提交到仓库。以下测试使用临时容器。请先安装两个目录的依赖并启动 Docker。

## 构建（开发机，linux/amd64）

需要 Docker（Apple 芯片的 Mac 要能用 Rosetta 跑 amd64：QEMU 下 `npm ci` 里的 node 会段错误）。在仓库根目录：

```bash
npm ci
npm --prefix desktop ci
bash deploy/preinstalled/build.sh heyclaude-slot:dev   # 为本次测试选择未使用的镜像标签
```

发布版可以先 `export HEYCLAUDE_RELEASE=<序号>`，服务器版本就带发布序号（与桌面端的“只往新升”规则一致）。构建会联网拉基础镜像、npm 包和 Ubuntu 软件包。脚本最后打印镜像 ID 和平台，应当是 `linux/amd64`；镜像带标签 `cruntime.version=<服务器版本>`。

用 Colima 时：`colima start --vz-rosetta`（只用 `binfmt` 的 QEMU 会在 `npm ci` 段错误）。

## 本机试跑

```bash
bash deploy/preinstalled/local-test.sh heyclaude-slot:dev     # 平台模板的检查：最后一行 PASS
bash deploy/preinstalled/service-test.sh heyclaude-slot:dev   # HeyClaude 服务本身：最后一行 PASS
```

还可以用真实的 OpenSSH 走一遍桌面端的预装模式（容器的 22 端口只发布在本机回环上，一次性的密钥和 known_hosts，不读 `~/.ssh`，不登录 Claude、不发消息）：

```bash
cd desktop && npx tsx ../deploy/preinstalled/ssh-e2e.mts heyclaude-slot:dev       # 最后是 E2E PASS
```

它核对：普通 `ssh -L` 到服务的 socket 被容器的 sshd 拒绝（平台的 `AllowTcpForwarding no`）；预装模式连接成功（第一次连接写配置、经 `/shutdown` 让启动器重启服务）；经桥接的 `/status` 和 WebSocket；杀掉服务后启动器拉起、桌面端自己换新桥接；自动升级：用 `HEYCLAUDE_RELEASE=1` 重新生成同一份代码当桌面端附带的新版本 B（镜像里是不带发布号的 A，只是版本号前缀不同），桌面端在容器里真实 `npm ci` 把 B 装进数据目录、`/shutdown`，启动器换成 B，进程都是 uid 2000，镜像里的 `/opt/cruntime/server` 不变。这一步要联网下载 npm 包，Rosetta 下几分钟；`npm ci` 偶尔段错误时脚本自己重试（最多 3 次）。

这几个脚本都照宿主机的参数起容器（`--user 2000:2000 --cap-drop ALL --security-opt no-new-privileges --memory 2g --pids-limit 4096`，ssh 目录只读），用完 `docker stop`（都带 `--rm`）。`service-test.sh` 需要仓库的 `desktop/node_modules`（用 tsx 生成桌面端的桥接程序）。网络是开发机自己的，服务启动时测出口 IP（ipify）看到的是开发机的地址。
