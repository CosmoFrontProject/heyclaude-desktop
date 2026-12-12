# 手机访问：协议

2026-11-28 建立。手机上用网页查看和操作电脑上的 heyClaude 会话，做法参照 Codex 的手机远程：手机有自己的界面、自己选看哪个会话，和电脑屏幕上开着的会话互不影响。

类型定义在 [`desktop/src/shared/mobile-protocol.ts`](../desktop/src/shared/mobile-protocol.ts)，这份文档讲它们怎么用、为什么这样。两者不一致时以改动方为准，同时改另一处并升 `MOBILE_PROTOCOL`。

## 组成

```
手机浏览器 ──HTTP/WebSocket──▶ 电脑端「手机网关」(主进程) ──▶ 现有的 LiveSession / 保存记录
                                                         └─(原样)─ 服务器、SSH、工具执行都不变
```

- **手机网页**：`desktop/src/renderer/mobile/`，作为渲染进程的第二个入口一起构建，由网关发给手机。手机不装任何东西，可以“添加到主屏幕”。
- **手机网关**：`desktop/src/main/mobile/`。在电脑上监听，按会话键直接调用现有会话对象的方法，不经过也不改变电脑窗口的“当前会话”。
- 工具仍然在电脑上执行，服务器、SSH 隧道和本机审批规则都不变。手机只是又一个能做“用户的选择”的界面。

## 连接与配对

1. 用户在电脑端 设置 → 手机访问 打开开关（默认关）。网关在本机的局域网地址和 Tailscale 地址（100.64.0.0/10、fd7a:115c:a1e0::/48）上监听一个固定端口（第一次打开时随机选一个 20000–60000 之间的端口并记住，这样主屏幕书签一直有效）。“局域网地址”只算私有网段 10/8、172.16/12、192.168/16 和 IPv6 的 fc00::/7（去掉上面的 Tailscale 段），不算 169.254/16（链路本地）、198.18/15（代理软件的虚拟网卡常用）、公网地址、Docker 和虚拟机的网桥。
2. 电脑端显示二维码，内容是 `http://<地址>:<端口>/#pair=<code>`。
   - `<地址>` 优先用 Tailscale 的 MagicDNS 名字，其次 `<电脑名>.local`，再次局域网 IP；设置里列出所有可用地址，可以切换二维码。
   - `code` 是 128 位随机数（base64url），一次有效，2 分钟过期，放在 `#` 后面所以不会出现在任何请求和日志里。
3. 手机打开页面后，页面读出 `#pair=`，立即用 `history.replaceState` 把它从地址栏去掉，然后 `POST /api/pair`（`PairRequest`，`name` 是用户可改的设备名，默认取浏览器的 UA 简称）。
4. 网关返回 `PairResponse`：`deviceId` 和 256 位的 `token`。网关只存 `token` 的 SHA-256。手机把两者存进 `localStorage["heyclaude.device"]`。
5. 之后手机打开页面直接连 WebSocket `/ws`，第一帧发 `{type:"auth", deviceId, token, protocol}`。
   - 成功：`{type:"ready", desktop, servers, sessions}`。
   - 令牌不对或设备被撤销：关闭码 4401，手机清掉令牌，显示“请在电脑上打开 设置 → 手机访问 重新扫码”。
   - 协议版本不同：关闭码 4426，手机刷新页面（页面是电脑端发的，刷新后就是对应版本）。
   - 5 秒内没收到 `auth`：关闭码 4400。
6. 设置里列出已配对设备（名字、配对时间、最近连接时间和地址），可以逐个撤销。撤销时正在连着的那台先收到 `revoked` 事件，再被以 4401 断开。关掉开关时所有连接以 4403 断开，但配对保留，再打开后无需重扫。

令牌不放进 URL 或 Cookie：只在 WebSocket 第一帧里出现，避免进入浏览器历史、代理日志和跨站请求。

## 调用和事件

都在一条 WebSocket 上，帧是 JSON。

- 调用：`{type:"call", id, method, params}`，`id` 由手机递增。回复 `{type:"result", id, ok:true, value}` 或 `{type:"result", id, ok:false, error:{code, message}}`。`message` 是中文，可以直接显示。
- 事件：`{type:"event", event}`。
- 心跳：网关每 20 秒发 `{type:"tick"}`，同时发 WebSocket ping。手机 45 秒没收到任何帧就当作断开，自己重连。

### 会话键

在线会话的 `meta.id` 在连上服务器后会从本机 ID 变成服务器的会话 ID，`meta.localId` 不变，所以手机用 `SessionKey` 指代会话：在线会话是 `localId`，只有保存记录的是 `id`。网关两者都认。保存的会话被继续后会变成在线会话、键随之改变，以 `session.resume` 返回的快照为准。

### 典型流程

**打开 app**
1. `auth` → `ready`，拿到所有服务器和所有会话的列表。等待处理的（`needsInput`）排最前，其余按 `updatedAt`。
2. 之后列表有变化时会收到 `sessions` 事件（整张表，300ms 内的变化合并）。

**看一个会话**
1. `session.open {key}` → `SessionSnapshot`，从此关注它。一个连接同时只关注一个，打开别的会话自动取消。离开会话页时调 `session.unwatch`。
2. 之后增量收到 `session.item`（按 `item.id` 新增或替换）、`session.status`、`session.aux`、`session.prompt_suggestion`。收到 `session.snapshot` 时整个替换。
3. 回到前台或重连后，重新 `session.open` 拿一份完整快照，不做断点续传。

**保存记录**
- 快照的 `live:false`。`resumable` 先是 `undefined`（网关在检查服务器上的记录），检查完后会推一次 `session.snapshot`。
- 用户点“继续”或者直接发消息时，先 `session.resume {key}`，拿到新快照（新键）后再 `session.send`。

**新建会话**
1. `workspaces.recent {serverId}` 拿最近用过的文件夹，用户从中选。手机不能输入任意路径，也不能浏览电脑上的文件夹。
2. `session.create {...}` 发出第一条消息，返回快照并关注它。

**需要用户处理的**
- 工具调用的 `status === "awaiting"`：显示审批卡片，调 `session.decide`。
- 提问（`AskUserQuestion`）：用 `session.answer` 或 `session.skipQuestion`。
- 计划（`ExitPlanMode`）：用 `session.reviewPlan`。
- 如果电脑上已经先处理了，调用会返回 `changed`，同时卡片会随 `session.item` 更新消失。手机提示“已在电脑上处理”即可。

**图片**
- `session.send` 的 `images` 是 base64。网关像电脑端粘贴图片一样重新检查格式、大小和张数，不合格就返回 `bad_request`，`message` 里写原因。
- 手机发图前最好先压缩，长边 2000 像素以内、JPEG 质量 0.85 左右。单帧上限 `MOBILE_MAX_FRAME_BYTES`（24 MiB）。
- 会话记录里的图片只有类型和尺寸（`ImageMeta`），没有图片内容，和电脑端一样显示成占位。

### 手机端渲染约定

- `assistant` 的 Markdown、公式、流程图、代码块照电脑端渲染，可以复用 `desktop/src/renderer/src/` 里的组件。凡是会调用 `window.heyclaude` 的地方（文件链接菜单、预览、在编辑器里打开）在手机上降级成纯文本或隐藏。
- 链接一律 `rel="noopener noreferrer"`、新标签页打开。Claude 相关域名的链接只复制、不打开，和电脑端一样。
- 审批按钮不自动聚焦，不响应键盘快捷键（CLAUDE.md 的安全约定）。批准和拒绝之间留足间距，防止误触。

## 手机不能做的事（第一版）

这些调用协议里没有，网关也不提供：

- **设置、服务器连接、SSH、账号登录和 API key**：在手机上远程改这些风险大，而且很多步骤（输入主机密钥确认、浏览器登录）本来就要在电脑前做。
- **切到 bypass 模式**：电脑端每次切换都要当面确认，手机上不提供。已经是 bypass 的会话在手机上照常显示和运行。
- **终端、在 Finder 或编辑器里打开、打开日志文件夹、重启更新、反馈**：动作发生在电脑上，或者需要电脑前的人。
- **定时任务的增删改**：硬规则要求逐次确认，第一版不在手机上做。
- **文件预览、改动列表、分叉、编辑重发、改名、删除**：以后按需加。工具调用里的 `diff` 已经能看到每次改了什么。
- **从手机上传文件到工作文件夹**：第一版只支持图片随消息发送。

## 安全

- **授权**：手机网关是新的信任入口。配对后的设备等同于坐在电脑前的用户：它的批准、回答和发出的消息都算用户的明确选择，硬规则的逐次确认在手机上点一次就算一次。所以：
  - 配对只能在电脑前完成（二维码只在电脑屏幕上显示，2 分钟过期，一次有效）；
  - 每台设备单独的令牌，可以单独撤销；
  - 手机上不能做的事见上一节。
- **传输**：
  - 走 Tailscale 时，流量由 WireGuard 加密。
  - 走普通局域网时是明文 HTTP，同一网络里的人能看到内容，也能篡改发给手机的页面，进而拿到令牌。所以开关旁写明“只在自己家或信任的网络里打开”。电脑的网络变了（局域网地址集合变化）时网关自动停止监听并提示；连续 4 小时没有手机连接也自动关闭。
  - 不用自签证书 HTTPS：iOS 上 WebSocket 配自签证书经常连不上，而且会让用户习惯点“继续访问”。
- **DNS 重绑定和跨站**：
  - HTTP 和 WebSocket 都检查 `Host` 是否是网关自己的地址之一（监听的 IP、`<电脑名>.local`、MagicDNS 名字），不是就返回 421。
  - WebSocket 和 `POST /api/pair` 还要求 `Origin` 等于 `http://<Host>`。
  - 页面带严格的 CSP：`default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'`。
- **限流**：`/api/pair` 每分钟最多 10 次，失败的 WebSocket 认证每分钟最多 20 次，超过的直接断开。
- **不外泄**：网关发出的数据只有 `SessionMeta`、`ChatItem`、`SessionAux` 和服务器的 `id`/`name`。保存记录里的恢复凭据（`SavedSession.resume`）、服务器 token、API key、SSH 配置都不发给手机，日志里不写令牌、配对码和消息正文。
- **静态文件**：网关只发 `out/renderer/mobile/` 下的页面和 `out/renderer/assets/` 下的构建产物，其他路径一律 404，不跟随符号链接。

另见[手机访问的信任边界](threat-model.md)。

## 网关实现要点（电脑端）

给实现的人看，手机端不用关心。

- **调用会话**：按键在所有服务器的在线会话里找（`meta.localId` 或 `meta.id`），直接调 `LiveSession` 的 `sendUser`、`interrupt`、`decide`、`answer`、`skipQuestion`、`reviewPlan`、`setMode`、`switchModel`、`continueTurn`、`compact`、`cancelQueued`、`stopCommand`、`stopTask`、`wakeNow`、`cancelWakeup`、`dismissSide` 和 `bg.output`。
  - 不能用 `index.ts` 里依赖 `current` 的那些 handler。
  - `decide` 等对已经处理过的工具调用要返回 `changed`。
- **事件**：在 `index.ts` 创建 `LiveSession` 时传入的回调（`item`、`status`、`promptSuggestion`、aux 推送等）里加一行“通知网关”，网关只转发给关注这个会话的连接。会话列表在现有 `pushSessions()` 里通知网关，但网关要自己按所有服务器重新生成列表（`listSessions()` 只列当前服务器）。
- **新建和继续不能动电脑的画面**：
  - `startInteractive` 和 `resumeSaved` 末尾会 `show(session)`，还检查 `selectedId`。网关要走不调 `show`、不碰 `autoResume` 的版本，可以抽出公共部分，或者给它们加一个“不显示”的参数。
  - 继续之前同样要做 `canResume`，以及“已经有人在连这个会话”的检查，有的话直接用那个在线会话。
- **闲置断开**：被手机关注的会话要算作“在屏幕上”，不能被 `idle-sessions` 的 5 分钟闲置断开。
- **未读**：手机打开一个会话时清掉它的未读标记，和电脑端一样。
- **斜杠命令和旁路快问**：`session.send` 和电脑端 `send` 走同一套逻辑（`sendSideQuestion` 优先）。
- **设备存储**：设备列表存在应用数据目录的 `mobile-devices.json`，只存 `deviceId`、名字、`tokenHash`、时间和最近地址。

## 开发

- **模拟网关**：`cd desktop && npx tsx scripts/mobile-mock.ts`。实现了完整协议和假数据（两台服务器、几个会话、一个等待批准的工具调用；发消息会流式回复，偶尔触发审批和提问），启动时打印配对地址。
  - 配合手机页面的 Vite 开发服务器：Vite 把 `/api` 和 `/ws` 代理到模拟网关。模拟网关接受 `--dev-origin http://<地址>:5173` 作为额外允许的 Origin。
- **真机调试**：手机和电脑连同一 WiFi，用电脑的局域网 IP 打开 Vite 的地址。iOS Safari 用 Mac 上的 Safari → 开发 菜单调试。

电脑端网关已实现，待真机验证。
