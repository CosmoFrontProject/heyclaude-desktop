#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.CLAUDE_CONFIG_DIR;
const local = name => path.join(dir, name);
if (process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC !== "1") process.exit(8);
if (process.env.ANTHROPIC_API_KEY || dir !== process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR || !path.isAbsolute(process.env.HOME)) process.exit(8);
fs.writeFileSync(local("auth-env.json"), JSON.stringify({home: process.env.HOME, config: dir}));
const legacy = local(".credentials.json");
const token = "sk-ant-oat01-" + require("node:crypto").randomBytes(48).toString("hex");
if (process.argv[3] === "status") {
  if (fs.existsSync(local("broken-status"))) process.exit(2);
  // Issue #72 F: a slow check (the real one takes about 1.7 s) lets health checks run while it is in flight.
  const delay = fs.existsSync(local("slow-status")) ? Number(fs.readFileSync(local("slow-status"), "utf8")) || 1500 : 0;
  setTimeout(() => {
    const loggedIn = fs.existsSync(legacy) || !!process.env.CLAUDE_CODE_OAUTH_TOKEN;
    console.log(JSON.stringify({loggedIn, privateField: process.env.CLAUDE_CODE_OAUTH_TOKEN || token}));
    process.exit(loggedIn ? 0 : 1);
  }, delay);
  return;
}
if (process.argv[3] === "logout") {
  if (fs.existsSync(local("heyclaude-oauth-token"))) process.exit(4);
  fs.rmSync(legacy, {force:true});
  console.log(token);
  process.exit();
}
if (process.argv[2] !== "setup-token" || !process.stdin.isTTY || !process.stdout.isTTY ||
    process.env.BROWSER !== "/bin/true" || process.env.TERM !== "dumb" || process.env.COLUMNS !== "4000" || process.stdout.columns < 4000) process.exit(9);
const url = "https://claude.com/cai/oauth/authorize?state=test-state";
fs.writeFileSync(local("auth-pid"), String(process.pid));
process.stdin.setRawMode(true);
process.stdout.write("\x1b]8;id=fixture;" + url.slice(0,20));
setTimeout(() => process.stdout.write(url.slice(20) + "\x07Open link\x1b]8;;\x07\n" + url + "\nPaste\x1b[7Gcode here if prompted > "), 30);
let input = "";
process.stdin.on("data", chunk => {
  // 和真实 CLI 一样：一块里不止一个字符算粘贴，里面的回车不算提交。
  if (chunk.length > 1) { input += String(chunk).replace(/\r/g, ""); return; }
  input += chunk;
  if (!input.endsWith("\r")) return;
  if (input === "no-token\r") return process.exit(0);
  // 和真实 CLI 一样：授权码被拒时显示错误、等回车重试，不退出。
  if (input === "rejected-code\r") return process.stdout.write("\x1b[31mOAuth error: That code wasn't accepted.\x1b[0m\r\nPress\x1b[7GEnter to retry.\r\n");
  if (input !== "test-code#test-state\r") return process.exit(3);
  // 比较哈希即可确认解析没有丢掉折行后的字符。
  fs.writeFileSync(local("expected-hash"), require("node:crypto").createHash("sha256").update(token).digest("hex"));
  process.stdout.write("\x1b[32m" + token.slice(0,44) + "\r\n");
  setTimeout(() => {
    process.stdout.write(token.slice(44,65) + "\x1b[0m" + token.slice(65) + "\nexport CLAUDE_CODE_OAUTH_TOKEN=" + token + "\n");
    process.stderr.write(token + "\n", () => process.exit(0));
  }, 50);
});
