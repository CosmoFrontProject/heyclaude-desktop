<p align="center"><b>简体中文</b>　·　<a href="README.en.md">English</a></p>

<h1 align="center"><img src="docs/images/cover-zh.png" width="100%" alt="heyClaude · Claude Code 在服务器上运行，文件和命令在本机处理"></h1>

<p align="center">
  <strong><a href="https://github.com/CosmoFrontProject/heyclaude-releases/releases/latest">下载&nbsp;↗</a></strong> &middot; <a href="#快速开始">快速开始</a> &middot; <a href="#从源码运行">源码运行</a> &middot; <a href="docs/handbook.md">开发手册</a>
</p>

**用远程 Claude Code，不用搬项目，也不用在服务器上重装依赖。**

在 Windows 或 Mac 上，用 **heyClaude** 通过 SSH 连上 Linux 服务器，再选中本机项目文件夹。刚保存、还没提交的代码，Claude 就能接着改。让它运行 `npm test`，用的也是你电脑上配好的环境。

[![heyClaude 桌面端左侧显示对话，右侧显示本机文件 src/login.html 的改动](docs/images/changes.png)](docs/images/changes.png)

<p align="center"><sub>右侧的「改动」面板显示本地文件的差异。你可以逐个文件撤销 Claude 的编辑。</sub></p>

## 快速开始

[下载最新版](https://github.com/CosmoFrontProject/heyclaude-releases/releases/latest) · [看图安装与手机配对](https://github.com/CosmoFrontProject/heyclaude-releases#readme)

- **Windows 10 / 11**　先装 [Git for Windows](https://gitforwindows.org/)。Intel / AMD 选 `win32-x64`，Arm 选 `win32-arm64`。完整解压到可写目录，运行 `heyClaude.exe`。
- **macOS**　Apple 芯片选 `darwin-arm64`，将 `heyClaude.app` 拖进「应用程序」。目前 Mac 包使用自签证书，未经 Apple 公证。Windows 包没有 Authenticode 签名。

准备一个可用密钥登录的 SSH 主机。在终端运行 `ssh my-server`，将 `my-server` 换成你的 SSH 别名。向管理员核对主机指纹，确认能登录后退出。

| 你有哪种服务器？ | 在哪里设置？ |
| --- | --- |
| 已预装 heyClaude 的服务 | 打开「设置 → 服务器 → 添加 SSH」，保留默认的「预装服务器」，填写名称和 SSH 别名。 |
| 自己的 Linux 主机 | 准备 Node.js 22+、Podman 或 Docker，并确保主机能访问 npm、镜像仓库和模型服务。在「设置 → 关于」快速连点版本号 5 次，再添加 SSH，选「容器（应用部署和启动）」。 |

点击「保存并连接」。自建主机按提示完成 Claude 登录。看到「Claude 已登录」后，按 <kbd>Ctrl</kbd> + <kbd>N</kbd> 或 <kbd>⌘</kbd> + <kbd>N</kbd>，选择一个本机项目文件夹即可开始。

## 一个项目可以怎么用

- **并行处理任务**　让一个会话修页面，另一个会话查测试。会话按项目分组，工作时可以把补充要求排到下一轮。
- **对照原文核对数据**　引用 PDF、Word、Excel 或 PowerPoint，让 Claude 找出报表间的差异，在文件面板里核对原文。
- **检查界面**　在「设置 → 权限与文件」开启实验性的「让 Claude 看界面」，让它打开本地网页、检查控制台、回看截图。默认关闭。
- **用手机接着做**　在「设置 → 手机访问」配对浏览器，查看进度、回答问题和审批命令。电脑需要保持唤醒并运行客户端。

## 数据和权限

**电脑** 负责文件工具、命令和审批界面。**服务器** 运行 Claude Agent SDK，保留会话记录并向模型服务发送请求。消息和工具结果会经过服务器，可能包含代码、命令输出和截图。请选择可信的主机，只授权必要的文件夹。

文件工具受工作区限制，Shell 命令可以访问工作区以外的路径。「改动」面板只能撤销文件工具的编辑。建议先用 Git 保存基线，用「每次询问」了解审批流程。原生 Auto 和 Bypass 可能直接执行操作。[审批模式](docs/handbook.md#审批模式) · [风险与限制](docs/threat-model.md)

## 从源码运行

开发环境推荐 Node.js 24、npm 和 Git。

```bash
git clone https://github.com/CosmoFrontProject/heyclaude-desktop.git
cd heyclaude-desktop
npm ci
npm --prefix desktop ci
npm --prefix desktop run dev
```

开发版使用独立的应用数据目录，连接方式同上。在仓库根目录检查源码并构建两端。

```bash
npm run check
npm run typecheck
npm --prefix desktop run typecheck
npm run build:server
npm --prefix desktop run build
```

`npm run check` 检查 Git 暂存区。[贡献指南](CONTRIBUTING.md)提供 Windows 客户端测试和 Linux 完整测试命令。`*.live.ts` 会连接真实服务，可能产生费用，未包含在以上命令中。

| 要了解的部分 | 从这里读起 |
| --- | --- |
| 一次工具调用如何完成 | [架构与时序图](docs/handbook.md#架构) · [通信协议](src/protocol.ts) |
| 服务器、桌面与本机工具 | [服务端](src/server/) · [Electron 客户端](desktop/) · [本机执行器](src/client/) |
| 部署与维护 | [托管服务器](docs/handbook.md#托管服务器) · [预装服务器](docs/preinstalled-server.md) · [打包与更新](docs/handbook.md#打包与自动更新) |
| 扩展与测试 | [手机协议](docs/mobile-protocol.md) · [插件](docs/plugins.md) · [实现与测试场景](docs/details.md) · [开发约定](CONTRIBUTING.md) |

## 许可与参与

heyClaude 采用 [MIT 许可证](LICENSE)。本机执行器的部分代码改编自 clouddev-base，保留了[上游版权与许可声明](LICENSE.clouddev-base)。

[参与贡献](CONTRIBUTING.md) · [私下报告安全问题](SECURITY.md)

[反馈问题](https://github.com/CosmoFrontProject/heyclaude-desktop/issues)时请隐去密钥、服务器地址、本机路径和对话内容。　[分享封面](docs/images/social-preview.png) · [English](README.en.md)
