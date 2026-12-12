# heyClaude 开发手册

[简体中文首页](../README.md) · [English](../README.en.md) · [实现细节](details.md) · [安全模型](threat-model.md) · [开发约定](../CONTRIBUTING.md)

## 架构

下面以桌面端部署容器的方式为例。新建连接默认使用[预装服务器](#预装服务器平台管理)。

```mermaid
flowchart LR
  subgraph Mac["你的 Windows 或 Mac · 桌面客户端（Electron）"]
    direction TB
    UI["界面<br/>对话 · 审批卡 · 改动面板"]
    Main["主进程<br/>会话 · 审批 · 硬规则"]
    Exec["本机执行器<br/>文件 · bash · 网页<br/>LSP · 工作树"]
    BG["后台任务 · 监视器<br/>唤醒 · 定时任务"]
    RM["连接管理<br/>系统 ssh"]
    UI <-->|IPC| Main
    Main --> Exec
    Main --> BG
    Main --- RM
  end
  subgraph Host["SSH 主机（如 my-server）"]
    direction TB
    subgraph Box["无 root 容器 heyclaude-server"]
      direction TB
      Srv["heyClaude 服务器<br/>会话登记 · 重放日志<br/>权限转发"]
      CLI["Claude Code CLI<br/>Agent SDK 子进程"]
      Srv <--> CLI
    end
    Data[("~/.heyclaude<br/>会话记录 · 登录 · token")]
    Box -. 挂载 .- Data
  end
  API["Claude 模型服务"]
  RM <==>|"SSH 隧道 · WebSocket<br/>由客户端连出"| Srv
  CLI -->|"模型请求<br/>WebSearch"| API
```

- **工具在本机执行**：服务器上的 agent 调用“转发工具”（`mcp__local__*`），请求经 WebSocket 发给客户端，由本机执行。文件工具先解析真实路径并限制工作区，Shell 命令可以访问工作区外的内容。服务器上运行 WebSearch、任务清单、下一步卡片和子代理的思考，没有服务器端的 Bash / Read / Write。
- **审批来自 Claude Code**：SDK 的 `canUseTool` 发出的权限请求转给客户端显示；客户端执行前再查一遍本机硬规则（凭据、sudo、上传、强制推送、大范围删除、内网抓取等），各模式的例外见[审批模式](#审批模式)。
- **服务器由应用托管**：你只填 SSH 主机，应用负责部署、启动、建隧道和断线重连；服务器跑在容器里，看不到主机上的其他文件。
- **对话可以协作**：桌面端可让同一服务器上的两个对话互发消息，也可以在当前项目后台启动新对话分工。首次连通和每次启动都要确认（Bypass 除外），回信会唤醒等待的对话。[跨对话消息](details.md#跨对话消息)
- **会话不怕断线**：服务器上的会话独立于连接，重连后补发遗漏消息，已执行的工具不会重复执行；超过宽限期也能从 Claude Code 自己的会话记录恢复。

一次需要审批的工具调用：

```mermaid
sequenceDiagram
  participant U as 你
  participant C as 桌面客户端（Windows / macOS）
  participant S as heyClaude 服务器
  participant A as Claude Code / 模型
  U->>C: 输入消息
  C->>S: user_message
  S->>A: 新一轮对话
  A-->>S: 调用 bash
  S->>C: permission_request（Claude Code 的审批）
  C->>U: 审批卡（Auto 模式由服务器原生 Auto 或本机规则判断）
  U->>C: 允许
  C->>S: permission_response
  S->>C: tool_call
  Note over C: 按模式检查权限<br/>在本机执行
  C->>S: tool_result
  S->>A: 工具结果
  A-->>S: 回答
  S->>C: text_delta … turn_end
```

| 目录 | 内容 |
|---|---|
| `src/protocol.ts` | 客户端与服务器之间的消息协议 |
| `src/server/` | 服务器：SDK 查询、工具转发、权限请求、会话登记与续连、去 beta 代理 |
| `src/client/` | 本机执行器（`tools.ts`）、后台任务、网页抓取、LSP、Notebook、工作树，以及终端客户端 `cli.ts` |
| `desktop/` | Electron 桌面客户端；`src/main/remote/` 负责 SSH 托管服务器 |
| `scripts/build-server.mjs` | 把服务器打包成单个 ESM 文件，随桌面应用分发 |

## Windows 客户端

从 [发布页](https://github.com/CosmoFrontProject/heyclaude-releases/releases/latest) 下载与系统架构对应的 `heyClaude-<序号>-win32-x64.zip` 或 `-win32-arm64.zip`，解压完整目录，运行里面的 `heyClaude.exe`。普通 Intel / AMD 电脑选 x64，Windows on Arm 选 ARM64。两个 zip 和 Mac 包写在同一份维护者签名的 `release.json` 里（大小和 SHA-256），可以对照核对。文件、命令、审批和会话界面都在 Windows。服务器端使用 Linux。平台预装和自行部署的区别见[上手](#上手)。

1. 在 Windows 安装 [Git for Windows](https://gitforwindows.org/)，保留 Git Bash 和随附的 OpenSSH。自定义安装位置可用环境变量 `HEYCLAUDE_GIT_ROOT` 指定。便携包自带 Electron，使用客户端无需另装 Node.js 或 WSL。
2. 把服务器别名写在 `%USERPROFILE%\.ssh\config`。从 Git Bash 运行 `ssh -F "$USERPROFILE/.ssh/config" <别名>`，核对主机指纹，并确认可以用密钥登录。应用只使用非交互认证。如果 Git 的用户目录与 Windows 配置文件目录不同，可在该 Host 段用带引号的绝对路径设置 `IdentityFile` 和 `UserKnownHostsFile`。
3. 打开“设置 → 添加 SSH”，填同一别名，点“保存并连接”。自建 Linux 主机请先按[上手](#上手)选择容器模式。在设置中完成服务器上的 Claude 登录后，按 Ctrl+N，在 Windows 本地磁盘选择项目文件夹开始对话。

设置与会话默认保存在 `%APPDATA%\heyClaude`。关闭最后一个窗口会退出 Windows 客户端。从本版起，Windows 10/11 的正式便携包会在后台检查并下载更新。请把整个目录解压到自己的可写文件夹，例如 `%LOCALAPPDATA%\Programs` 下，便携目录和上级目录都要可写。旧客户端首次升级到支持自更新的版本仍需手工解压一次。

准备好后，点左下角更新图标会重启并换上新版，也可以等关闭最后一个窗口时更新。替换时旧目录暂存为旁边的 `.<便携目录名>.prev`，新版从原位置正常启动后会删除它，并提示“已更新至 X”。在“设置 → 更新”可看下载进度或立即检查。放在临时解压目录或 Program Files 时，这里会显示无法更新的原因。Windows 程序没有 Authenticode 签名，首次运行可能遇到 SmartScreen 提示。自动更新会验证维护者的清单签名、压缩包大小和 SHA-256，并运行新版本自检。

从源码构建时在仓库根目录运行 `npm ci`，再进入 `desktop` 运行 `npm ci` 和 `npm run package`。在 macOS 上交叉打包时使用 `npm run package -- --platform win32 --arch x64` 或 `--arch arm64`。产物目录为 `desktop/dist-app/heyClaude-win32-<架构>/`。在 Windows 上可用 `node test/windows.e2e.cjs <heyClaude.exe 路径>` 测试便携包，附加一个专用 Linux 测试机别名会实际执行托管部署和登录状态检查。

## 上手

```bash
npm ci
npm --prefix desktop ci
npm --prefix desktop run dev
```

如果平台已预装 heyClaude，请保留默认运行方式。自建 Linux 主机时，先到“设置 → 关于”快速连点版本号 5 次，让“运行方式”显示出来。

1. 打开“设置 → 服务器 → 添加 SSH”，填写名称和 `~/.ssh/config` 里的别名（如 `my-server`）或 `user@host:22`。应用用系统 ssh 和已有密钥，不会询问密码；第一次连接前请先在终端 `ssh <主机>` 确认主机指纹。
2. 自建主机选“容器（应用部署和启动）”，点“保存并连接”。应用会部署服务并建立 SSH 隧道。预装服务器由平台启动。连接成功后应用会检查服务器上的 Claude 登录。看到“Claude 已登录”即可开始。看到“未登录”时，点旁边的“登录 Claude”。检查失败时点“重试”。
3. 按 ⌘N（Windows 为 Ctrl+N），在输入框下方点文件夹标签，可选择最近文件夹、其他本机文件夹或 SSH 服务器。输入第一句话并按回车，应用会连接所选服务器，在该文件夹开会话。应用记住上次所选的服务器，尚未连接的 SSH 主机会显示连接进度。默认拒绝 `/`、家目录及其上级；设置中的“允许把家目录或更大的目录当工作区”可放开宽目录检查，但包含应用数据目录或 `~/.config/heyclaude` 的目录始终不能开放。

自建服务器要求：Linux，Node.js 22 或更新版本，能访问 npm、镜像仓库和模型服务；还需要 Podman（推荐）或 Docker。应用不会替你安装系统软件。Ubuntu 上可以这样装：

```bash
sudo apt install podman && sudo loginctl enable-linger $USER
```

终端客户端的 `--server` 和服务器端手工 TCP 部署仅供开发调试。调试注意事项见 [docs/details.md](details.md#运行)。

## 打包与自动更新

`npm --prefix desktop run package` 打出 `desktop/dist-app/heyClaude-darwin-arm64/heyClaude.app`（只有 Apple 芯片的 Mac；默认 ad-hoc 签名，`HEYCLAUDE_CODESIGN_IDENTITY` 可换成自己的证书）。打包版的数据目录是 `~/Library/Application Support/heyClaude`，和 `npm run dev` 的 `heyclaude-desktop` 分开。

发布构建（带发布序号、更新地址和发布公钥）会自己更新：后台检查维护者签名的 `release.json`，只装序号更大、没过期、放给这台电脑的版本，在后台静默下载，核对大小和 SHA-256，运行新版本自检。macOS 还会验证应用的代码签名。准备好后左下角设置按钮旁出现一个更新图标，点它重启换上新版本（不点的话下次退出时换上）。替换期间旧版本暂存为 `.prev`，新版从原位置正常启动后删除它，并在侧栏底部提示一次“已更新至 Y”。设置的“更新”一栏显示当前版本和上一次检查的结果，可以关掉自动检查、立即检查或放弃待装的更新。如果需要旧版，只能到[历史发布页](https://github.com/CosmoFrontProject/heyclaude-releases/releases)手动下载安装保留的旧发布包。自动更新只接受序号更大的签名发布。开发版和没有这些值的构建一律不更新。托管服务器跟着客户端升级，但只往新升：旧客户端不会把新服务器换回去。

自行分发构建时，请配置自己的更新渠道和签名身份。打包参数和验证流程见[打包与更新](details.md#打包)。

## 认证方式

SSH 托管连接使用服务器上的 Claude 登录。点状态提示旁的“登录 Claude”，复制链接，在你选择的设备或浏览器完成登录，再把授权码粘贴回应用。应用会自动复查登录结果。你也可以在“设置 → 服务器 → 高级”登录或退出。

服务器在伪终端中运行 `claude setup-token`。生成的 OAuth token 有效期一年，权限为 `user:inference`，仅保存在服务器的 `~/.heyclaude/claude-config/heyclaude-oauth-token`（目录 `0700`、文件 `0600`）。桌面只收到授权链接和登录结果。服务器上同一 Linux 用户的进程和 root 可以读取文件，使用 Claude 登录的 CLI 子进程通过环境变量取得 token。

同一服务器用户的各个连接共用登录，原有登录凭据仍可使用。退出登录会删除 token 并清理旧凭据。悬停或点击输入框右下角的圆环可查看本会话的上下文使用情况、托管服务器报告的内存，以及 5 小时和本周的订阅用量与重置时间。用量是 Claude 每次回复附带的（响应头 `anthropic-ratelimit-unified-*`），所以要等这台服务器上有过一次回复才有；开始页显示这台服务器最近一次的数值和时间。用过 Fable 后另有一行“Fable 本周”（只有 Fable 的回复带这个窗口，换用别的模型后保留到它重置）。回复里没有 Opus、Sonnet 单独的周额度和超额用量的金额，setup-token 的权限也查不到，这几项不显示。本机不向 Claude 发请求。

在输入框打 `/` 会弹出 Claude Code 的命令列表（如 `/compact`、`/context`、`/review`），继续输入可以过滤，Enter 或 Tab 填入，再按 Enter 发送。

### 回复建议、下一步与方案预览

- **回复建议**在一轮结束、输入框为空时以灰字显示。Tab 或光标在末尾时按 → 可填入建议，按 Enter 才发送。开始打字、发送、开始新一轮或切换对话都会清掉建议。“设置 → 通用 → 显示回复建议”默认关闭，下次连接时协商 `promptSuggestions`。使用 API 密钥时，生成建议每轮会多一次请求，大部分输入可复用提示缓存。定时运行不开启。
- **下一步卡片**由主代理在多步工作收尾时给出，包含小结，也可以给出一个待决定的问题和一两个按钮，第一个是推荐项。点击会把按钮文字发成普通用户消息。只有最新且尚未回复的卡片可以操作，× 可隐藏当前卡片。能力位为 `nextStep`，断线可补发。保存的卡片可回看，导出 Markdown 时保留小结和问题。
- **提问卡片**的单选方案可带 Markdown 预览。悬停或选择选项可比较界面、代码或配置。窄窗口中预览移到选项下方，多选题沿用选项列表。

## 审批模式

在输入框外的右下方切换：

| 模式 | 读文件 / 搜索 | 改文件 | bash 等其他操作 |
|---|---|---|---|
| 每次询问 | 直接执行 | 问你 | 问你 |
| 自动编辑 | 直接执行 | 自动允许（可撤销） | 问你 |
| Auto | 直接执行 | 原生 Auto 或本机规则 | 原生 Auto 或本机规则 |
| 计划 | 直接执行 | 原生计划模式请求确认；先审阅计划 | 同左 |
| Bypass | 直接执行 | 直接执行 | 直接执行 |

- Bypass 会跳过审批，包括高风险操作。只在了解后果时使用。
- 服务器启用原生 Auto 且网关支持 beta 时，由 Claude Code 审批，和 Claude 自己的 Auto 一样：它放行的命令和文件操作直接执行，本机不再重复确认（只有访问内网地址、定时任务的增删改仍要你点）。服务器未提供原生 Auto 时（菜单显示“Auto · 本机规则”），客户端按本机规则处理审批请求，明确允许的操作照常执行，其余交给你确认。
- 看界面的工具：查看预览（截图、页面文字、控制台）和读文件一样直接执行；`preview_open` 打开本机地址（localhost、127.x）不单独确认，打开公网页面按 `web_fetch` 的规则，打开其他内网主机每个对话每台主机问一次（原生 Auto 也问）；`preview_input`、`preview_eval`、`window_screenshot` 属于“其他操作”：Auto 下不问，“每次询问”下问，可以“本会话都允许”。窗口截图只在无人值守的定时任务里仍要确认。Bypass 下都不问。
- 表中的直接读取仅指普通文件。`read_file` 和显式指定目标的 `grep` 命中 `.env`、SSH 私钥等凭据路径时，是否确认取决于审批模式；`.env.example` / `.sample` / `.template` 除外。目录搜索跳过凭据内容并报告路径，`glob` 仍可列文件名。
- 除了原生 Auto 和 Bypass，其他模式下硬规则都要逐次确认，“本会话都允许”不能覆盖；定时任务这类无人值守的运行即使选了 Auto 也照样按硬规则。三个文件编辑工具拒绝写 `.git`、裸仓库及其符号链接目标；修改 Git 状态须使用经过审批流程的 bash / git。普通文件改动仍可按文件撤销。

## 托管服务器

- 自建模式使用容器隔离和服务器直连。容器使用固定 digest 的官方 `node:24-bookworm-slim` 镜像：只读根文件系统、去掉全部 capabilities、禁止提权、限制 512 个进程和 2 GiB 内存。所有托管运行方式都只监听 Unix socket，不监听 TCP，也不发布容器端口。只挂载下面几个目录：

| 服务器目录 | 容器内 | 权限 |
|---|---|---|
| `~/.heyclaude/server/<版本>-c/` | `/opt/heyclaude` | 只读（服务代码和依赖） |
| `~/.heyclaude/managed-sessions/` | 与主机相同的路径 | 读写（会话记录；路径一致，切换运行方式后仍能继续旧会话） |
| `~/.heyclaude/container-home/server/` | `/data/home` | 读写（专用 HOME） |
| `~/.heyclaude/claude-config/` | `/data/claude-config` | 读写，仅登录模式挂载 |
| `~/.heyclaude/sock/` | 与主机相同的绝对路径 | 读写，仅此 socket 目录，不挂载整个 `~/.heyclaude` |

- 升级时，应用会统一旧 SSH 连接的配置，清理旧 API key。旧服务有会话时保留运行，待服务器空闲后再按新配置启动。
- 服务器上的所有内容都在 `~/.heyclaude/` 下。服务器 token 由应用自动生成和读取，无需手工复制。
- `~/.heyclaude/sock/` 权限为 `0700`，`server.sock` 为 `0600`。SSH ControlMaster 把本机回环端口转发到这个 socket；`sshd` 需要允许 `AllowStreamLocalForwarding`。隧道建好后，应用经它带 token 访问一次服务器状态，核对进程编号和启动时间之后才显示“服务器已连接”；sshd 拒绝转发、服务器上没有进程在监听、另一端回答的不是本服务，都会给出各自的提示。旧版本留下的 TCP run file 仍可识别，按原有升级和会话规则替换；手工部署仍可使用 TCP。
- 应用的 SSH 调用沿用 `~/.ssh/config` 里的主机名、用户、端口、密钥和跳板设置，但固定关闭 agent 转发、X11 转发、`RemoteCommand`、TTY，并清掉配置里的 `LocalForward` / `RemoteForward`，在终端里给这台主机配的这些选项不会带进应用的连接。
- 本机连接日志在应用数据目录的 `servers/<连接id>/logs/connection.log`（开发版根目录为 `~/Library/Application Support/heyclaude-desktop/`；“设置 → 服务器 → 高级 → 打开日志文件夹”），权限 `0600`，超过 1 MiB 轮换为 `connection.log.1`，每行不超过 4 KiB。`kind: "ssh"` 记 SSH 步骤、退出码和 ssh 的错误输出；`kind: "session"` 记每条会话连接何时开始连、何时建立、哪一方先断（服务器 / 本机 / 网络）、关闭码、持续多久、重试第几次、为什么放弃。只有元数据，不含 token、会话凭据、API key、消息正文、命令内容和远端脚本的输出；连不上时先看这里。
- SSH 连不上时按原因提示：域名解析失败、拒绝连接、超时、网络不通、登录前被断开、主机指纹未确认、主机指纹变了、密钥被拒、密钥代理拒绝签名。第一行说原因，后面说该查什么、重试有没有用。密钥被拒、指纹未确认这类重试不会好的问题，自动重试三次后停下；主机指纹变化立刻停止自动重试（休眠唤醒、网络恢复也不重试），先通过可信渠道核对新指纹，再在设置里重新连接。
- 每次部署新版本后，服务器上没有会话时清理 `~/.heyclaude/server/` 下的旧版本目录（每个都带几百 MB 的 SDK 原生包）：保留 `current` 指向的、正在运行的（两种运行方式各一份），再多留一个最近的版本，供切换运行方式或退回时不用重装；超过 1 小时的 `.install-*` 临时目录一并清掉。只动这个目录里像是本应用部署的条目（版本名目录且带 `server.mjs`），不跟随符号链接，不碰 `managed-sessions/`、其他目录和手工部署的 `~/heyclaude`。有会话时推迟到服务器空闲后的健康检查再做。
- 服务器上还有会话（包括断线宽限期内的）时，升级和切换配置会等会话结束，不会强行中断你。
- 查看日志：`podman logs --tail 100 heyclaude-server`。卸载（Docker 把 `podman` 换成 `docker`）：

```bash
podman rm -f heyclaude-server
podman rmi docker.io/library/node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54
rm -rf ~/.heyclaude
```

删除 `~/.heyclaude` 会同时清掉服务器上的会话记录和 Claude 登录。手工部署的服务如果用默认的 `~/.heyclaude/sessions/` 存记录，先备份。

### 预装服务器（平台管理）

平台在容器里运行 heyClaude 时（镜像用 `deploy/preinstalled/` 构建，平台负责创建、重建和换镜像），设置里把运行方式选为“预装服务器（平台管理）”，数据目录默认 `/srv/slot/data/cruntime`。应用不启动、不停止它，也不运行 docker 或 podman；平台的 sshd 不许端口转发，所以应用不用 `-L`，而是在本机开回环端口，每条连接经 SSH 执行一个只连固定 socket 的桥接程序。服务没运行时等平台重启。镜像只需要换一次：服务端比本机附带的旧时，应用在空闲时把新版本装进数据目录（`<数据目录>/server/<版本>`），镜像里的启动器优先运行它，坏了自己退回镜像里的那份；只有镜像里的 Node.js 过旧才需要重新构建并换镜像（所有者的操作脚本在 `deploy/preinstalled/ops/`）。详见 [docs/preinstalled-server.md](preinstalled-server.md) 和 [deploy/preinstalled/README.md](../deploy/preinstalled/README.md)。

### 服务器网络环境

模型请求和登录命令均从服务器直连。托管服务启动时访问一次 ipify 以显示出口 IP，测量失败时显示“未知”。桌面应用不再提供“检查网络环境”按钮（2026-11-19 移除）；服务器端仍保留带 token 的 `GET /netcheck` 接口，需要排查出口、DNS、UDP 时可以手动调用，方法和判定见[服务器网络环境检查](details.md#服务器网络环境检查)。

## 功能一览

- **反馈**：在左下角服务器菜单或设置的“更新”旁点“反馈”，可预览诊断信息、复制反馈，或到公开的 GitHub Issues 页面确认提交 Bug 和建议。


- **侧栏**按工作文件夹分组，分叉缩进，置顶会话排在最上方。搜索、分组方式和新会话在顶部，左下服务器菜单可切换空间、打开定时任务或未归属历史。升级会停用旧直接地址、清理该连接的密钥，原会话仍可在未归属历史中阅读。
- **多个会话同时在线**：切换对话、打开新会话或分叉时，其他会话继续运行。侧栏标题后面的小圆点和 Claude 一样：橙色是在等你回复或确认，灰色是正在运行，蓝色是在你看别的会话时已经完成、还没点开看过；其他情况不显示。侧栏右边缘可以拖动调宽，双击恢复默认宽度。点开保存的对话会无感地接回原服务器：输入框立刻可用，这时发的消息会等接上后自动发出；接不上时才提示、消息退回输入框，并给出“重试接续”。空闲会话可在侧栏菜单中“断开”，之后仍可打开记录。不在屏幕上、空闲超过 5 分钟的会话自动断开，把服务器内存让出来（固定 5 分钟，不可调）；正在运行、等你回答或确认、有后台任务、监视器、排队事件或预约唤醒的会话不会被断开。记录保留，点开会自动接上。
- **同时运行的对话**：[显示运行方式](#上手)后，在“设置 → 通用”可选 1–16 个，默认 4 个。这台电脑上所有服务器共用名额，每个正在处理一轮的对话占一个，定时任务也算。空闲对话和运行中追加的消息不另占名额。满额时按先来后到等候，侧栏和对话里的灰色小时钟可查看前面还有几个。点对话里的“取消”可撤回未发消息，文字回到输入框。有对话在等时，刚跑完且没有待处理工作的会话会关闭服务器进程，再启动队首；之后发消息时自动接回。无人等候时沿用原来的 5 分钟空闲规则。
- **服务器内存**：新开、恢复或分叉前检查剩余内存。内存不足时，卡片列出本机在该服务器上的在线会话，可手动关闭空闲会话并重试。托管 SSH 连接的用量圆环会显示服务器报告的内存已用量和上限。
- **多服务器会话**：侧栏和开始页共用服务器选择。会话、草稿、定时任务和日志按连接保存在本机 `servers/<连接id>/`。后台会话与定时任务在切换后继续运行，点侧栏的待确认数字或系统通知可回到对应会话。恢复和分叉使用原连接。升级时会自动分配旧记录，原文件挪进应用数据目录的 `legacy-before-server-spaces/` 备份；归属不明或连接已移除的会话可在侧栏“未归属的历史”中阅读。移除连接后，空间目录保留供手动删除。
- **对话界面**：会话名菜单可重命名、导出、分叉或在访达中显示目录。工具调用逐行展开，连续调用跑完后收成一行摘要（如“读取了 3 个文件，运行了 2 条命令 ›”），点开是一张卡片，正在跑的那组保持展开，运行中的前台命令可单独终止。圆形勾选清单跟在最新回复下方，末尾的跳动圆点显示本轮用时。悬停回复可看本轮费用和 token；输入框上方可看会话总额与明细。审批、提问、计划和后台任务入口固定在输入框上方。输入框的“+”可引用工作区文件或附加图片。支持 Markdown、代码高亮、公式（`$$…$$`，KaTeX）、mermaid 图表和 `@` 引用文件，右侧面板可查看改动、文件和后台任务。
- **消息**：Claude 工作中也能补一句话；消息没送到服务器时标出并可重发；被停下或出错的一轮可以一键“继续”；提问可以跳过。
- **日常操作**：草稿按会话保存在本机；⌘F 在对话里查找；路径链接带行号，右键可在编辑器中打开、在访达中显示、复制路径；卡住的前台命令可以单独“终止”；侧栏可按项目分组、置顶，会话可导出成 Markdown；消息显示时间；完成、失败、等确认等通知在设置里分类开关；定时任务可设“不等审批，直接拒绝”。
- **本机输出与图片**：展开正在运行的前台命令可看实时输出（最近 200 行、32 KiB），结束后替换为最终结果。`read_file` 按文件头识别不超过 10 MiB 的 PNG/JPEG/GIF/WebP，原样交给服务器，由服务器上的 Claude Code 缩到模型的图片上限再发给 Claude；界面显示图片尺寸，旧服务器只收到说明文字。
- **读文档**（2026-11-27）：`read_file` 能读 PDF、Word（`.docx`）、Excel（`.xlsx`）和 PowerPoint（`.pptx`），最大 40 MiB：返回提取出的文字和表格（PDF 按页，工作表按表格，幻灯片带备注），可以分页读；扫描的 PDF 没有文字层，会直接说明。右侧文件面板点开这三种 Office 文件看到的是同一份文字（PDF 仍用内置查看器）。只取文字，不渲染版式，不运行文档里的任何东西；上限和剩余风险见 [docs/threat-model.md](threat-model.md) 的 L20。
- **打包启动环境**：打包应用启动时在后台从登录交互 shell 获取导出的环境（最多 10 秒），供命令、后台任务和 LSP 使用；窗口不等它，会话等它。失败时回退并在界面提示一次，执行前仍过滤服务密钥。开发模式默认不启用，测试可设 `HEYCLAUDE_LOAD_SHELL_ENV=1`。
- **看界面**（2026-12-07，默认关闭：在“设置 → 权限与文件”打开“让 Claude 看界面”）：Claude 能看到自己做出来的东西。网页和网页游戏：用 `preview_open` 在一个独立的预览窗口里打开本机 dev server，之后可以截图、读页面文字、看控制台报错、点击、按住按键、输入、执行脚本（`preview_screenshot` / `preview_snapshot` / `preview_console` / `preview_input` / `preview_eval`）；预览窗口不抢焦点，挡住或最小化也照常工作，对话标题栏有“预览 · 地址”标记，可以显示或关闭。原生窗口（Godot、Unity、pygame、桌面应用）：`window_screenshot` 按窗口标题截一张图，只截这一个窗口；需要确认时卡片上先显示这张图，发出去的就是它；macOS 需要给 heyClaude“屏幕录制”权限。Claude 看到的每张截图都显示在工具卡片里。“设置 → 权限与文件”里有两个开关：“让 Claude 看界面”默认关闭，不打开时对话里完全没有这些工具；打开后，“改完界面后自动验证”（默认开）关掉时工具还在，但 Claude 只在你要求时才看界面。只有桌面端有，需要服务器同步更新。规则和风险见下面“审批模式”和 [docs/threat-model.md](threat-model.md) 的 M17。
- **后台与唤醒**：`bash` 可在后台运行，结束时自动通知 agent；`monitor` 把每行输出当作事件；`schedule_wakeup` 到点后在同一会话继续。
- **定时任务**：对 agent 说“每天早上 9 点检查依赖更新”即可创建（需要你确认）；任务沿用创建它的会话的服务器，在定时任务面板中创建则绑定当时的默认服务器。任务由本机保存和触发，错过的会补跑一次，无人值守时需要确认的步骤超时即拒绝。
- **子任务**：SDK 的 `Agent` 把独立工作交给子代理，子代理的工具同样在本机执行、同样走审批。
- **其他工具**：Notebook 编辑、Git 工作树（`enter_worktree` / `exit_worktree`）、LSP 代码查询、macOS 通知。
- **报错原因**：服务器拒绝连接时先发一帧带代码的错误（token 不对、会话凭据失效、工作文件夹不符、版本不兼容、会话数已满、分叉失败等），客户端按代码给中文提示，不再一律显示“验证失败”；一轮失败时分开显示认证失败、限速、过载和其他错误。客户端和服务器都在首帧声明协议版本，不兼容时说明该升级哪一端。
- **重启后继续对话**：启动时自动接上上次正在看的交互会话，接好后可接着输入。接续期间可取消；连接失败时仍能阅读本机记录。在“设置 → 通用”关闭“启动时自动接上上次打开的会话”，下次启动会进入开始页。
- **断线续连**：重连期间草稿保留，审批照常回答，答复会排队送出；服务端默认宽限期 300 秒（`HEYCLAUDE_GRACE_SECONDS`），一轮正在处理时 2 小时（`HEYCLAUDE_BUSY_GRACE_SECONDS`）；有会话开着时，自动重连最长隔 15 秒。服务器上的 Claude Code 会话记录默认永久保留，不自动清理；只有显式设置 `HEYCLAUDE_KEEP_DAYS` 才会删除超过该天数未使用的记录。

## 开发与测试

以下命令分别从仓库根目录运行。

```bash
npm test                                # 根目录：执行器、服务器、真实 SDK 对接本机 mock
npm --prefix desktop test                  # 桌面端：审批、会话、续连、SSH 托管（用假 ssh / 假 podman）
(cd desktop && npx electron-vite build && npx tsx test/ui.e2e.ts)
                                        # 界面回归：Playwright 驱动真实应用，自己起 mock 和本机服务器（随机端口）
npm --prefix desktop run package          # 打包 heyClaude.app（darwin/arm64，产物在 desktop/dist-app/，不进 git）
(cd desktop && node --import tsx test/state-startup.smoke.ts [heyClaude.app])
(cd desktop && node --import tsx test/secrets-lazy.smoke.ts)   # 只在用到密钥时才读钥匙串（需先 electron-vite build）
                                        # 启动冒烟：给 .app 路径时检查打包版（见 docs/details.md「打包」）
(cd desktop && npx tsx test/update.e2e.ts)
                                        # 自更新端到端：打两个测试发布，本机模拟更新源，换上、提示、清理旧包（离线，约 1–3 分钟）
npm run check                           # 提交前检查：只查 git 索引里的禁止路径、key、JSON 和 Markdown 链接
npm run build:server                    # 打包服务器到 dist/server/
```

离线测试都不调用真实模型。`*.live.ts` 用真实模型或真实 SSH 主机，会产生费用。mock 场景（`SCENARIO_*`）和界面回归的启动方式见 [docs/details.md](details.md#测试)。

推送到 main 或提交 PR 时，Linux 工作流运行仓库检查、类型检查、两端构建、回归测试和依赖审计。手动运行 Source checks 还会执行两套完整离线测试。Windows 工作流检查客户端、生成 x64 便携包并运行启动测试。macOS 的签名和系统权限需要在 Mac 上另行验证。参阅[执行器测试对照](executor-test-checklist.md)。

## 已知限制与后续

1. 隧道之外还没有 TLS 和用户账号体系，目前靠 SSH 隧道和服务器 token 保护连接。
2. bash 命令只靠审批把关，不受工作目录限制；可以考虑 macOS `sandbox-exec`，或用专用账户运行。
3. 改动面板只记录文件工具的修改，不追踪命令造成的改动。
4. 开机自启还没做。
5. 还不支持跨设备恢复会话，也没有服务器端的记录管理界面。
