# 执行器参考测试对照（2026-11-15）

任务 D 对照只读 `clouddev-base/test/{file-safety,shell,shell-output,search,state-files}.test.ts` 的用例名；参考代码为 MIT，许可见根目录 `LICENSE.clouddev-base`。这里按行为合并同类用例，不把名称不同算作缺测。前几批已覆盖的安全检查、预算、编码、进程组、搜索规则和状态恢复不重复移植。

## 本批补上的缺口

以下 10 项在 `test/reference-regressions.test.ts`，全部只使用临时工作区、本机进程或本机 socket：

| 参考用例名或关键片段 | heyClaude 新增检查 |
|---|---|
| file-safety: `write and edit keep the file's mode`、`keep the file's group`、`emptying a file keeps it the same file`、`break a hard link` | 写入、编辑、清空保留 mode、group、inode 和硬链接关系；新文件权限与同一 umask 下的普通写入一致。heyClaude 原位保存，不采用参考实现断开硬链接的行为 |
| file-safety: `whose name is near the length limit`、`writing through a symlink` | 250 字节文件名仍可写/编辑，内部符号链接保留且修改其目标 |
| file-safety: `whose folder does not allow new files`、`a read-only file stays refused` | 只读目录中已有可写文件仍可原位保存；只读文件拒绝两种写工具且原内容不变 |
| file-safety: `refuse a named pipe at once`、`refuse a socket` | 原测试已覆盖读取；新测试覆盖写入/编辑迅速拒绝 FIFO、Unix socket 且不替换它们 |
| file-safety: `extended attributes and ACLs survive write and edit` | 补 macOS 扩展属性保留；ACL 的专门场景仍见下表 |
| shell-output: `one-line JSON response still parses`、`20,000-character window ... comes back whole`；file-safety: `bash command for the rest ... prints exactly the next part` | 完整单行 JSON 可解析；大行读取提示后的 `sed`/`cut -b` 窗口逐字节返回所选 20,000 字节，结果不再二次截断。当前提示含 `<file>` / `START-END` 占位符，不声称已生成可直接执行的命令 |
| shell-output: `more lines than the line limit, though few characters` | 短行失败输出仍受行数限制，首尾与省略行数之和等于原始行数 |
| shell: `runner that stops its detached helper on SIGTERM` | 超时给 runner 清理机会，独立进程组的 helper 被终止并回收 |
| search: `tracked files ... real repositories, including index v4 and SHA-256` | 用真实 Git 生成 SHA-1/SHA-256 的 v4 index，搜索时移除 PATH 中的 Git，仍找全已跟踪且被忽略的 Unicode 文件名 |
| search: `parallel searches all complete` | 超过 worker 并发数的 12 个查询正常排队，分别返回正确结果 |

2026-11-17（issue #10）补上参考用例 file-safety: `write refuses a nearly full disk`、`space kept free scales with the disk`：`test/file-tools-robustness.test.ts` 验证 `statfs` 余量预检（拒绝时不改原文件、不建目录）、预留随卷大小变化并限制在 1–64 MiB、截断后写入失败时写回原字节或明确报告文件可能为空；macOS 上用 `hdiutil` 临时磁盘镜像真实写满（没有 `hdiutil` 时跳过，Ubuntu CI 预计跳过这 1 项）。仍是原位写入，原子替换照旧延期。

功能本身另有独立回归：`test/shell-live-output.test.ts`（实时清理、Unicode、上限与节流）、`test/images.test.ts`（图片识别与 MCP/能力兼容）、`test/server-agent.test.ts`（真实 SDK 对本机 mock 的图片传递及提示词）、`desktop/test/local-output.test.ts`（本地直达界面、完成替换、图片元信息和旧服务器重放）、`desktop/test/login-environment.test.ts`（环境解析、超时/失败回退与各类进程的密钥过滤）。具体测试总数见 `details.md`。

## 仍没有独立对应测试的适用场景

这些是覆盖缺口，不代表已复现实现错误，也不把同类测试当作对每个细分场景的证明。

| 参考文件 | 用例名或关键片段 | 当前覆盖和未补原因 |
|---|---|---|
| file-safety | `extended attributes and ACLs survive ...`、`ACL forbids deleting it`、`folder's ACL forbids deleting files` | 已补扩展属性、inode、普通 Unix 权限；尚未构造 macOS ACL 的删除拒绝组合。原位写入不调用 clone/rename，但 ACL 行为仍值得专门测试 |
| shell | `with a proxy set, commands reach ... servers directly` | 已测 `no_proxy`/`NO_PROXY` 传给前台/后台/LSP；尚未用 curl 在失效代理下实际请求本机 HTTP 服务 |
| shell | `background process holding the output does not keep the server from exiting`、`killRunningCommandsNow ...`、`server ... exits during the grace` | 已测管道排空、洪泛、工作区关闭和 SIGTERM/SIGKILL；尚未单独在子宿主进程退出时证明所有存活/终止边界 |
| shell | `git commit stopped by a timeout leaves no index.lock` | 已测清理 handler 与独立 helper 回收，未增加 Git 提交钩子的中断场景；本任务不新增提交操作 |
| shell | `output written after bash has exited ... while ... being stopped` | 清理输出已有覆盖；尚未单独构造 shell 先退出、同组子进程后输出的顺序 |
| shell | `longest bash call ends before the client's own timeout` | bash 最长 10 分钟，服务器等待 15 分钟（含用户审批）；时长常量和 schema 共用，但没有等满默认时限的端到端测试。长时间审批会消耗这段余量；超时后模型已收到“结果未知”的指导。2026-11-17（issue #9）起服务器到期会发 `cancel`：客户端撤掉过期的审批卡、停掉这次调用的前台命令，已做完的标“未送达”，由 `test/server-cancel.test.ts`（真实 SDK 对 mock，期限设为 1 秒）、`test/cli-cancel.test.ts` 和 `desktop/test/cancel.test.ts` 覆盖；不能中途停止的工具（写文件、抓网页）仍会做完，只是标成未送达 |
| shell-output | `few long lines ... do not crowd out ... short ones`、`line whose beginning was not kept ...`、`first line ... not ... made-up end`、`line ... ends where the head buffer ends`、`progress line longer than ... memory` | 已有多 MiB 长行首尾、字节预算、ANSI/重画、短行计数；尚未移植每个 head/rolling 精确边界和长行混排组合 |
| search | `search path swapped for a symlink`、`skipped files and folders outside ... not reported`、`folder ... listed but not entered`、`folder full of skipped files ... resolved once` | 静态符号链接、工作区越界、读取权限错误、预计算凭据规则已有测试；实时目录替换、遍历权限组合及 syscall 次数没有独立对应用例 |
| search | `compiled build starts its own worker file` | heyClaude 的 worker 源码随构建内联，不依赖独立 worker 文件；前批 `desktop/test/search-bundle.smoke.ts` 已测打包产物，尚未加入默认 `npm test`/CI |

`state-files.test.ts` 的适用核心（损坏文件备份后空状态启动、权限收紧、000 状态修复、失败不覆盖原文件）在前批 `desktop/test/state-files.test.ts`、`test/atomic-state.test.ts` 已覆盖。OAuth/Owner 密码、launchd 日志轮转、缺失 WebUI 页面仍启动 MCP，以及把 HOME 当状态目录等参考实现专属场景不移植。文件原子替换失败、clone 超时/ACL 回退、Windows busy rename 的测试依赖本项目明确延期的原子保存设计，见 `details.md` 里“本机执行器：结果预算、文件编码与命令”一节保留原位写入的那一条。

## CI 平台边界

在 GitHub Actions 中手动运行 Source checks 时，完整离线测试使用 Ubuntu 和 Node.js 24。测试中的 SSH、容器工具和网络服务使用本地替身。常规推送与 PR 自动运行构建和重点回归。

- Ubuntu 预计跳过 **3 项**：macOS APFS 数据卷别名、macOS xattr 保留、`hdiutil` 临时磁盘镜像写满；跳过原因写在测试中。
- 如果以 root 跑套件，还会跳过搜索不可读文件和只读文件/目录的权限测试（root 会绕过 mode 位）。GitHub 托管 runner 通常是普通用户，不预计跳过。
- FIFO/Unix socket 在 Windows 跳过；Ubuntu/macOS 正常运行。CI 需要 Node 子进程、worker、进程组信号、回环监听与系统 Git/POSIX 工具，托管 Ubuntu 提供这些条件。
- SDK 本机 mock 与 fake SSH/container 的集成测试有 20–120 秒等待期限；低性能或受限 runner 可能超时，SDK 原生平台包安装失败也会让这部分失败。这些失败不静默跳过。
- `*.live.ts`、Electron UI e2e、独立 `.smoke.ts` 均不在 `npm test` 通配符内，CI 没有主动跳过它们，而是明确不运行。未提交/推送，因此尚未观察 GitHub Actions 的实际运行结果。
