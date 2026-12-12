// The first message of a "create a plugin" conversation: how to write a v0 plugin, then the user's own request.
// It goes into the start page's composer; nothing is sent until the user adds their request and presses Enter.
export function pluginGuide(directory: string) {
  return `请帮我写一个 heyClaude 插件。工作目录就是插件目录（${directory}），插件写在这里。

【插件规范 v0，实验性】
1. 每个插件一个文件夹，文件夹名就是插件 id：只用小写字母、数字和连字符，最长 40 个字符。
2. 文件夹里只放两个文件：
   - manifest.json：{"id": "插件id", "name": "中文名", "version": "0.1.0", "api": 0, "description": "一句话说明", "permissions": [ ], "background": "background.js"}
   - background.js：插件代码，只能是这一个文件（不能 import，也不能加载别的文件）。
3. 代码跑在沙箱 Worker 里：没有 DOM、没有 Node，不能直接联网（fetch、WebSocket 都会被拦）。用 heyclaude.send(对象) 发消息，heyclaude.on(函数) 收消息。
4. 权限和对应的消息（只能用这些）：
   - "session.observe"：先发 {type:"session.observe"}，之后收到 {type:"sessions", sessions:[{id, title, status, live, contextTokens, lastTurnEndedAt}]}。看不到对话内容。
   - "ui.statusBar"：{type:"statusBar.set", text:"最多 40 字", tone:"normal" 或 "warn"}，显示在输入框下方。
   - "notify"：{type:"notify", title, body}，系统通知，有频率限制。
   - "net:域名"（例如 "net:api.example.com"）：{type:"net.fetch", id, url, method:"GET"|"POST", headers, body}，回复 {type:"net.response", id, status, body}。只能 https、只能访问声明过的域名，每次最多 1 MiB 文本，每分钟 30 次。
   - 不需要权限：{type:"storage.set", key, value} 和 {type:"storage.get", key}（每个插件 64 KiB）、{type:"log", text}、setTimeout / setInterval。
5. 限制：每秒最多 50 条消息，单条最大 16 KiB；6 秒不响应（比如死循环）会被停掉。
6. 只改插件目录里的文件，不要尝试启用插件。写完我会在「设置 → 插件」里看权限、确认后才运行；以后每次改代码都要重新确认。

【写完后请】用一两句话说明插件做什么、用了哪些权限、为什么需要；确认 manifest.json 是合法的 JSON。

【我的需求】
`;
}
