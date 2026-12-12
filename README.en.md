<p align="center"><a href="README.md">简体中文</a>　·　<b>English</b></p>

<h1 align="center"><img src="docs/images/cover-en.png" width="100%" alt="heyClaude · Claude Code on your server. Tools on your computer."></h1>

<p align="center">
  <strong><a href="https://github.com/CosmoFrontProject/heyclaude-releases/releases/latest">Download&nbsp;↗</a></strong> &middot; <a href="#quick-start">Setup</a> &middot; <a href="#run-from-source">Develop</a> &middot; <a href="https://github.com/CosmoFrontProject/heyclaude-releases/blob/main/Guide.en.md">Guide</a>
</p>

**heyClaude** brings Claude Code to the project already open on your Windows PC or Mac. The Claude Agent SDK runs on a Linux server that you connect to over SSH. File edits and commands run on your computer, using your existing dependencies and test environment. There's no need to copy the whole project to the server.

> Add a “Remember me” checkbox to the login form. Show me the diff and wait for my approval before running the tests.

Review the diff beside the conversation. With **Ask every time** selected, you can approve `npm test` from your paired phone after you leave your desk.

[![The desktop app shows the chat alongside a one-line change to src/login.html and a per-file undo action. The interface is in Chinese.](docs/images/changes.png)](docs/images/changes.png)

## Quick start

[Latest release](https://github.com/CosmoFrontProject/heyclaude-releases/releases/latest) · [Illustrated setup and phone pairing](https://github.com/CosmoFrontProject/heyclaude-releases/blob/main/Guide.en.md)

- **Windows 10 / 11**　Install [Git for Windows](https://gitforwindows.org/). Choose `win32-x64` for Intel or AMD, or `win32-arm64` for Arm. Extract the entire ZIP to a writable folder and run `heyClaude.exe`.
- **macOS**　On Apple silicon, choose `darwin-arm64` and drag `heyClaude.app` into Applications. The Mac build is self-signed and unnotarized. The Windows build has no Authenticode signature.

You'll need SSH key access. Run `ssh my-server` in a terminal, replacing `my-server` with your SSH alias. Verify the host fingerprint with the administrator, check that you can log in, then exit.

The current UI is in Chinese. Look for the labels in parentheses.

| Server | Setup |
| --- | --- |
| A server with heyClaude preinstalled | Open Settings → Servers → Add SSH (设置 → 服务器 → 添加 SSH). Keep the default preinstalled mode and enter a name and SSH alias. |
| Your own Linux host | Install Node.js 22+ and Podman or Docker. The host needs access to npm, a container registry and the model service. In Settings → About (设置 → 关于), quickly click the version number five times. Add SSH and choose 容器（应用部署和启动）. |

Click **Save and connect** (保存并连接). For a self-managed host, follow the Claude sign-in prompt. Once you see **Claude 已登录**, press <kbd>Ctrl</kbd> + <kbd>N</kbd> or <kbd>⌘</kbd> + <kbd>N</kbd> and select a local project folder.

## What you can do

- **Work in parallel.** Keep a UI fix and its tests in separate conversations grouped by project. Queue follow-up instructions while a turn is running.
- **Cross-check a report.** Ask Claude to compare figures across PDFs, Word documents, Excel workbooks and PowerPoint slides. Inspect the source text in the file pane.
- **Review a UI change.** Enable the experimental preview under 设置 → 权限与文件 → 让 Claude 看界面. Claude can open a local page, inspect the console and take screenshots. This feature is off by default.
- **Step away from your desk.** Pair a phone in 设置 → 手机访问 to check progress, answer questions and approve commands in a browser. Keep your computer awake with the app running.

## Data and permissions

Your **computer** handles file tools, shell commands and the approval UI. Your **server** runs Claude Code, stores session history and talks to the model provider. Messages and tool results can include source code, command output and screenshots. Choose a trusted host and a narrow project folder.

File tools stay inside the workspace. Shell commands can reach outside it. The Changes panel can undo direct file edits only. Save a Git checkpoint before starting. Try **Ask every time** (每次询问) first. Native Auto and Bypass can run operations without prompting. [Permission guide](https://github.com/CosmoFrontProject/heyclaude-releases/blob/main/Guide.en.md#choose-an-approval-mode) · [Threat model (中文)](docs/threat-model.md)

## Run from source

Use Node.js 24, npm and Git.

```bash
git clone https://github.com/CosmoFrontProject/heyclaude-desktop.git
cd heyclaude-desktop
npm ci
npm --prefix desktop ci
npm --prefix desktop run dev
```

The development build uses its own app data directory. Follow the connection instructions above. Check the source and build both components from the repository root.

```bash
npm run check
npm run typecheck
npm --prefix desktop run typecheck
npm run build:server
npm --prefix desktop run build
```

`npm run check` checks the Git index. See [Contributing](CONTRIBUTING.md) for Windows client tests and the full Linux test suites. The commands above exclude `*.live.ts` scripts, which contact real services and may incur charges.

| Area | Entry points |
| --- | --- |
| Tool calls | [Architecture and sequence diagrams](docs/handbook.md#架构) · [Wire protocol](src/protocol.ts) |
| Components | [Server](src/server/) · [Electron app](desktop/) · [Local executor](src/client/) |
| Deployment | [Managed servers](docs/handbook.md#托管服务器) · [Preinstalled servers](docs/preinstalled-server.md) · [Packaging and updates](docs/handbook.md#打包与自动更新) |
| Extensions and testing | [Phone protocol](docs/mobile-protocol.md) · [Plugins](docs/plugins.md) · [Technical reference](docs/details.md) · [Development conventions](CONTRIBUTING.md) |

## License and contributions

heyClaude is available under the [MIT License](LICENSE). The local executor includes code adapted from clouddev-base. See the [upstream copyright and license](LICENSE.clouddev-base).

[Contribute](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md)

The detailed engineering notes are in Chinese. Remove secrets, hostnames, local paths and conversation text before [filing a public issue](https://github.com/CosmoFrontProject/heyclaude-desktop/issues).　[Share image](docs/images/social-preview.png) · [简体中文](README.md)
