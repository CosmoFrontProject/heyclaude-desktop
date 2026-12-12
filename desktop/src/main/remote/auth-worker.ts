// 本文件生成在服务器（或临时登录容器）内运行的 Node 程序。SSH 只能看到固定协议行。
import { readOAuthToken, writeOAuthToken } from "../../../../src/server/oauth-token";

export function allowedLoginUrl(value: string): string | undefined {
  if (!value.startsWith("https://") || /[\s\x00-\x1f\x7f\\]/.test(value) || value.length > 16384) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && !url.port &&
      ["claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com", "auth.anthropic.com"].includes(url.hostname)
      && !/sk-ant-oat01-/i.test(decodeURIComponent(value))) return url.href;
  } catch { /* 不完整或不合法的 URL。 */ }
}

export function setupUrls(raw: string): string[] {
  const urls: string[] = [];
  // 保留 OSC 8 的目标，忽略其他 OSC 及仍在传输的控制序列。
  let visible = "", cursor = 0, insideLink = false;
  for (const frame of raw.matchAll(/\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)/g)) {
    if (!insideLink) visible += raw.slice(cursor, frame.index) + " ";
    cursor = frame.index + frame[0].length;
    const link = /^8;[^;]*;(.*)$/.exec(frame[1]);
    if (link) {
      insideLink = !!link[1];
      if (insideLink) urls.push(link[1]);
    }
  }
  // Ink 有时用缩写的 URL 作超链接标签，只采用 OSC 目标。
  if (!insideLink) visible += raw.slice(cursor).replace(/\x1b\][\s\S]*$/, "");
  visible = visible.replace(/\x1b\[\d*G/g, " ").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  for (const match of visible.matchAll(/https:\/\/[^\s<>"\x00-\x1f]+(?=[\s<>"])/g)) urls.push(match[0]);
  return urls;
}

/**
 * A minimal terminal screen for the CLI's output. Its renderer redraws only the cells that changed: a character already
 * on the screen at that place (from the prompt drawn there before) is skipped with a cursor move, so the token is not
 * in the byte stream in one piece (seen on Ubuntu 26.04: "sk-ant-", a jump over the "o" of "Paste code", the rest).
 * Fed from the start of the CLI's output and never reset, the screen holds what the user would see.
 * Handles text, CR/LF/BS/TAB, cursor moves (CSI A B C D E F G H d f `), erase (CSI J K), ESC 7 / ESC 8; skips OSC,
 * character set and other escapes. Sizes are capped; nothing is written outside 4000 rows × 8192 columns.
 */
export function createScreen(): { write(chunk: string): void; text(): string } {
  const rows: string[][] = [];
  let r = 0, c = 0, saved = [0, 0], pending = "";
  const CSI = /\x1b\[([0-?]*)[ -/]*([@-~])/y, OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y;
  const line = (i: number) => (rows[i] ??= []);
  const num = (value: string | undefined) => { const n = parseInt(value ?? "", 10); return Number.isFinite(n) ? n : undefined; };
  function put(ch: string) {
    if (r < 4000 && c < 8192) { const l = line(r); while (l.length < c) l.push(" "); l[c] = ch; }
    c++;
  }
  function csi(params: string, final: string) {
    const parts = params.replace(/^[<=>?]/, "").split(";");
    const first = num(parts[0]), n = first && first > 0 ? first : 1, mode = first ?? 0;
    switch (final) {
      case "G": case "`": c = n - 1; break;
      case "C": case "a": c += n; break;
      case "D": c = Math.max(0, c - n); break;
      case "A": r = Math.max(0, r - n); break;
      case "B": case "e": r += n; break;
      case "E": r += n; c = 0; break;
      case "F": r = Math.max(0, r - n); c = 0; break;
      case "d": r = n - 1; break;
      case "H": case "f": { const col = num(parts[1]); r = n - 1; c = (col && col > 0 ? col : 1) - 1; break; }
      case "K": {
        const l = line(r);
        if (mode === 0) l.length = Math.min(l.length, c);
        else if (mode === 1) for (let i = 0; i <= c && i < l.length; i++) l[i] = " ";
        else l.length = 0;
        break;
      }
      case "J": {
        if (mode === 0) { const l = line(r); l.length = Math.min(l.length, c); rows.length = Math.min(rows.length, r + 1); }
        else if (mode === 1) { for (let i = 0; i < r; i++) rows[i] = []; const l = line(r); for (let i = 0; i <= c && i < l.length; i++) l[i] = " "; }
        else rows.length = 0;
        break;
      }
    }
  }
  function write(chunk: string) {
    const s = pending + chunk;
    pending = "";
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === "\x1b") {
        CSI.lastIndex = i;
        let m = CSI.exec(s);
        if (m) { csi(m[1], m[2]); i = CSI.lastIndex; continue; }
        OSC.lastIndex = i;
        m = OSC.exec(s);
        if (m) { i = OSC.lastIndex; continue; }
        const rest = s.slice(i, i + 4096);
        // Cut off at the end of this chunk: keep it for the next one.
        if (rest === "\x1b" || /^\x1b\[[0-?]*[ -/]*$/.test(rest) || /^\x1b\][^\x07]*$/.test(rest) || /^\x1b[()*+\-./]$/.test(rest)) { pending = rest; return; }
        if (s[i + 1] === "7") saved = [r, c];
        else if (s[i + 1] === "8") [r, c] = saved;
        i += /[()*+\-./]/.test(s[i + 1] ?? "") ? 3 : 2;
        continue;
      }
      if (ch === "\r") c = 0;
      else if (ch === "\n") r++;
      else if (ch === "\b") c = Math.max(0, c - 1);
      else if (ch === "\t") c = (Math.floor(c / 8) + 1) * 8;
      else if (ch >= " " && ch !== "\x7f") {
        const code = ch.charCodeAt(0);
        if (code >= 0xd800 && code < 0xdc00 && i + 1 < s.length) { put(ch + s[i + 1]); i += 2; continue; }
        put(ch);
      }
      i++;
    }
  }
  const text = () => Array.from(rows, (l) => (l ?? []).join("").replace(/\s+$/, "")).join("\n");
  return { write, text };
}

export function setupToken(raw: string, ended: boolean): string | undefined {
  // Two-byte escapes too (ESC 7 / ESC 8 save and restore the cursor, ESC ( B picks the character set): some terminals
  // get them in the middle of the token line, and with only the ESC dropped they would leave stray characters in it.
  const visible = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b[()*+-./][ -~]/g, "").replace(/\x1b[0-~]/g, "").replace(/\r+\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
  // 只把完全由 token 字符组成的续行接回去；保留 export、说明文字和下次重绘的边界。
  // 末尾换行可能只是终端折行，等待下一行说明文字或 CLI 关闭来确认边界。
  const lines = visible.split("\n");
  const logical: string[] = [];
  for (const line of lines) {
    const last = logical.at(-1) ?? "";
    const tail = last.match(/[A-Za-z0-9_-]+$/)?.[0];
    const part = line.trim();
    if (tail && (tail.includes("sk-ant-oat01-") || "sk-ant-oat01-".startsWith(tail))
        && /^[A-Za-z0-9_-]+$/.test(part) && !part.startsWith("sk-ant-oat01-")) {
      logical[logical.length - 1] = last + part;
    } else logical.push(line);
  }
  const joined = logical.join("\n");
  let longest: string | undefined;
  for (const match of joined.matchAll(/sk-ant-oat01-[A-Za-z0-9_-]{20,}/g)) {
    const suffix = joined.slice(match.index + match[0].length);
    if (!ended && !suffix.trim()) return;
    if (!longest || match[0].length > longest.length) longest = match[0];
  }
  return longest;
}

/**
 * What the CLI last showed, for the connection log when a login fails: escape sequences removed, tokens, links, long
 * code-like strings and e-mail addresses replaced, whitespace folded, the last 600 characters.
 */
export function setupDetail(raw: string): string {
  const visible = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "").replace(/\x1b\[\d*G/g, " ").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, " ");
  return visible.replace(/sk-ant-[A-Za-z0-9_-]*/gi, "[token]").replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/g, "[email]").replace(/[A-Za-z0-9_#+/=-]{24,}/g, "[code]")
    .replace(/\s+/g, " ").trim().slice(-600);
}

/**
 * The shape of the output around a token the parser could not take: every letter, digit, _ and - becomes x, so only the
 * separators (escape sequences, line breaks, spaces) are left. Nothing of the token itself.
 */
export function setupShape(raw: string): string {
  const at = raw.search(/sk-ant-/i);
  if (at < 0) return "";
  return JSON.stringify(raw.slice(Math.max(0, at - 40), at + 320).replace(/[A-Za-z0-9_-]/g, "x")).slice(0, 1200);
}

export function setupRejected(raw: string): boolean {
  const visible = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "").replace(/\x1b\[\d*G/g, " ").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  return /OAuth error|wasn't accepted|Press Enter to retry/i.test(visible);
}

export const authWorker = `
// Functions below are inserted with toString(); a build that keeps function names wraps inner ones in __name().
const __name = (fn) => fn;
const fs = require('node:fs'), { spawn, spawnSync } = require('node:child_process');
const readOAuthToken = ${readOAuthToken.toString()}, writeOAuthToken = ${writeOAuthToken.toString()};
const allowedLoginUrl = ${allowedLoginUrl.toString()}, setupUrls = ${setupUrls.toString()}, setupToken = ${setupToken.toString()};
const createScreen = ${createScreen.toString()};
const setupRejected = ${setupRejected.toString()}, setupDetail = ${setupDetail.toString()}, setupShape = ${setupShape.toString()};
` + String.raw`
const [action, cli] = process.argv.slice(1), dir = process.env.CLAUDE_CONFIG_DIR;
const env = { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
delete env.CLAUDE_CODE_OAUTH_TOKEN;
function auth() {
  if (action === 'status') {
    const token = readOAuthToken(fs, dir);
    if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
    const result = spawnSync(cli, ['auth', 'status', '--json'], {env, stdio:['ignore','pipe','ignore'], timeout:25000, maxBuffer:65536});
    if (result.error || ![0,1].includes(result.status)) throw Error();
    const {loggedIn} = JSON.parse(result.stdout);
    if (typeof loggedIn !== 'boolean') throw Error();
    process.stdout.write(JSON.stringify({loggedIn}));
  } else if (action === 'logout') {
    fs.rmSync(dir + '/heyclaude-oauth-token', {force:true});
    const result = spawnSync(cli, ['auth','logout'], {env, stdio:'ignore', timeout:25000});
    if (result.status !== 0) throw Error();
  } else if (action === 'login') login();
  else throw Error();
}
function login() {
  Object.assign(env, {TERM:'dumb', COLUMNS:'4000', BROWSER:'/bin/true', HEYCLAUDE_SETUP_CLI:cli});
  // script 开的伪终端默认 80 列（COLUMNS 管不到它），长 token 会被折行；先把伪终端设宽。
  const child = spawn('script', ['-qfec', 'stty cols 4000 rows 60 2>/dev/null; exec "$HEYCLAUDE_SETUP_CLI" setup-token', '/dev/null'],
    {env, stdio:['pipe','pipe','ignore']});
  let raw = '', pendingCode = '', submitted = false, finished = false;
  let settled;
  const sent = new Set(), screen = createScreen();
  const timer = setTimeout(() => finish('timeout'), 600000);
  function finish(failure) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearTimeout(settled);
    process.stdin.pause();
    child.stdin.end();
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    force.unref();
    process.exitCode = failure ? 1 : 0;
    if (failure && failure !== 'invalid_code' && failure !== 'timeout') {
      try { const detail = setupDetail(raw), shape = setupShape(raw); if (detail || shape) process.stdout.write('HEYCLAUDE_LOGIN_DETAIL ' + JSON.stringify(detail + (shape ? ' | shape ' + shape : '')) + '\n'); } catch {}
    }
    process.stdout.write(failure ? 'HEYCLAUDE_LOGIN_FAILED ' + failure + '\n' : 'HEYCLAUDE_LOGIN_DONE\n');
  }
  function parse(ended) {
    if (finished) return;
    if (!submitted) {
      for (const candidate of setupUrls(raw)) {
        const url = allowedLoginUrl(candidate);
        if (url && !sent.has(url)) {
          sent.add(url);
          process.stdout.write('HEYCLAUDE_LOGIN_URL ' + url + '\n');
        }
      }
      return;
    }
    // The screen first: the byte stream can lack characters the renderer skipped (see createScreen). The stream is the
    // fallback for output the screen does not render.
    const shown = screen.text();
    const token = /sk-ant-oat01-/.test(shown) ? setupToken(shown, ended) : setupToken(raw, ended);
    if (!token) {
      // 授权码被拒时 CLI 显示错误并等回车重试，不会自己退出。
      if (setupRejected(raw)) finish('rejected');
      return;
    }
    try { writeOAuthToken(fs, dir, token, require('node:crypto').randomUUID()); }
    catch { return finish('write_failed'); }
    finish();
  }
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (finished) return;
    screen.write(chunk);
    raw += chunk;
    // spinner 可以无限重绘，只保留最近的画面。
    if (raw.length > 131072) raw = raw.slice(-65536);
    if (!submitted) parse(false);
    else {
      // 每块都先试一次：token 后面已经有别的输出（说明、转圈动画）就是完整的。spinner 会一直刷新，
      // 不能只等画面静止；静止 1 秒后再按“已结束”试一次，接住 token 恰好是最后输出的情况。
      parse(false);
      clearTimeout(settled);
      settled = setTimeout(() => parse(true), 1000);
    }
  });
  child.stdin.on('error', () => {});
  child.on('error', () => finish('cli_exit'));
  child.on('close', code => {
    if (finished) return;
    parse(true);
    if (!finished) finish(code === 0 ? 'no_token' : 'cli_exit');
  });
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (submitted || finished) return;
    pendingCode += chunk;
    const end = pendingCode.indexOf('\n');
    if (end < 0 && pendingCode.length <= 4096) return;
    const code = pendingCode.slice(0,end);
    if (end < 1 || end > 4096 || /[\x00-\x1f\x7f]/.test(code) || !sent.size || /sk-ant-oat01-/.test(code)) return finish('invalid_code');
    raw = pendingCode = '';
    submitted = true;
    // 和回车写在同一块里时，CLI 把整段当成粘贴，回车被吞掉（长授权码实测如此）；回车要单独发。
    child.stdin.write(code);
    setTimeout(() => { if (!finished) child.stdin.write('\r'); }, 400);
  });
  process.stdin.on('end', () => { if (!submitted) finish('cli_exit'); });
  for (const signal of ['SIGTERM','SIGINT','SIGHUP']) process.on(signal, () => finish('cli_exit'));
}
try { auth(); } catch { process.exitCode = 1; }
`;
