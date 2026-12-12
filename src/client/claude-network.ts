// Match complete DNS labels. URL.hostname has already normalized case, IDNs and ports.
const CLAUDE_DOMAINS = ["anthropic.com", "claude.ai", "claude.com", "claudeusercontent.com", "anthropic.dev"] as const;

export function isClaudeUrl(url: URL): boolean {
  return isClaudeHost(url.hostname);
}

function isClaudeHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return CLAUDE_DOMAINS.some(domain => host === domain || host.endsWith("." + domain));
}

export const SERVER_ONLY_DOMAIN = "该域名只能经服务器访问，本机不连接";

// Text inspection only. Match an executable in command position, including common launchers,
// without treating ordinary arguments such as "cat ./docs/claude" as an invocation.
const commandStart = /(?:^|[\n;&|(`])\s*(?:(?:if|while|until|then|do|else|!|command|exec|env|sudo|nohup|time|xargs|[\w]+=[^\s;&|]+|-[\w-]+)\s+)*/.source;
const executablePath = /["']?(?:[^\s"';&|()]*\/)?/.source;
const claudeCommand = new RegExp(commandStart + executablePath + /claude["']?(?=$|[\s;&|()<>`])/.source);
const packageRunner = /(?:npx|pnpx|bunx|(?:npm|pnpm|yarn|bun)\s+(?:exec|dlx|x))/.source;
const claudePackage = new RegExp(commandStart + executablePath + packageRunner
  + /\s+[^;&|\n]*?["'=\s]?@anthropic-ai\/claude-code(?=$|[\s"'@;&|()`])/.source);
const shellCommand = /(?:^|[\s;&|(])(?:[^\s;&|()]*\/)?(?:ba|da|z|k)?sh\s+-[a-z]*c\s+["']([^"']+)/g;

function invokesClaude(command: string): boolean {
  return claudeCommand.test(command) || claudePackage.test(command);
}

function commandMentionsDomain(command: string): boolean {
  // Compatibility normalization also covers fullwidth letters and Unicode DNS dots.
  const text = command.normalize("NFKC").toLowerCase().replace(/[。｡]/g, ".");
  const hosts = text.match(/[\p{L}\p{M}\p{N}_.-]+/gu) ?? [];
  return hosts.some(isClaudeHost);
}

/** Shared preflight for permission requests and execution (including upstream/session grants). */
export function assertLocalNetworkPolicy(name: string, input: Record<string, unknown> | undefined): void {
  if (name === "web_fetch" || name === "preview_open") {
    const url = URL.parse(String(input?.url ?? ""));
    if (url && isClaudeUrl(url)) throw new Error(SERVER_ONLY_DOMAIN);
  }
  if (name === "bash" || name === "monitor") {
    const raw = String(input?.command ?? "");
    const command = process.platform === "win32" ? raw.replaceAll("\\", "/").replace(/\.(?:exe|cmd|bat)\b/gi, "").toLowerCase() : raw;
    if (commandMentionsDomain(command)) throw new Error(SERVER_ONLY_DOMAIN);
    if (invokesClaude(command) || [...command.matchAll(shellCommand)].some(match => invokesClaude(match[1]))) {
      throw new Error("Claude 命令只能在服务器上运行，本机不执行");
    }
  }
}
