# 参与 heyClaude · Contributing

[简体中文首页](README.md) · [English overview](README.en.md) · [开发手册](docs/handbook.md) · [Security](SECURITY.md)

## 第一次贡献

1. 从[源码运行](README.md#从源码运行)启动开发版。新建一个临时项目，使用虚构的文件名、地址和会话内容复现问题。
2. 改动集中在一件事上。修复缺陷时，写一条能在修改前复现故障的测试。协议变更请同时检查服务端和桌面端。改动手机消息时也要检查[手机协议](docs/mobile-protocol.md)。
3. 暂存准备分享的文件，从仓库根目录运行下方检查。`npm run check` 读取的是 Git 暂存区。Linux 适合运行完整离线测试，部分用例需要 POSIX 文件权限、Unix 套接字或 `/tmp`。
4. 在 PR 里说明你遇到的问题、改动和已测试的平台。界面有变化时，可以附上用示例项目录制的截图。请检查标题栏、路径、日志、二维码和终端输出。

## Your first change

1. [Run the development build](README.en.md#run-from-source) and reproduce the problem with a disposable project and synthetic data.
2. Keep the patch focused. Include a regression test for a fix. Check both ends of a wire change, including the [phone protocol](docs/mobile-protocol.md) when applicable.
3. Stage only the files you intend to share. Run the checks below from the repository root. `npm run check` reads the Git index. Use Linux for the full offline suites. Some tests need POSIX file permissions, Unix sockets or `/tmp`.
4. Describe the problem, change and tested platforms in the pull request. For UI changes, use a demo project and review window titles, paths, logs, pairing codes and terminal output before sharing screenshots.

## 检查命令 · Checks

```bash
npm run check
npm run typecheck
npm --prefix desktop run typecheck
npm run build:server
npm --prefix desktop run build
```

**Linux** · 完整离线测试 / Full offline suites

```bash
npm test
npm --prefix desktop test
```

**Windows** · 客户端兼容性 / Client compatibility

```bash
node --import tsx --test test/windows-client.test.ts
```

`*.live.ts` 可能接触真实主机、账户和付费服务。请勿在公共 CI 中运行。遇到敏感信息请使用[安全报告说明](SECURITY.md)。

Scripts ending in `.live.ts` can reach real machines, accounts and paid services. Keep them out of public CI. Follow the [security reporting guide](SECURITY.md) if you encounter sensitive data.
