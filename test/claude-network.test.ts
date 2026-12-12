import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { assertLocalNetworkPolicy, isClaudeUrl } from "../src/client/claude-network.js";
import { fetchPage } from "../src/client/web.js";

test("Claude domains match the URL host after URL and IDN normalization", () => {
  for (const host of ["anthropic.com", "a.b.ClAuDe.Ai.:8443", "CLAUDE.com.", "子.ＣＬＡＵＤＥ。ＡＩ", "art.claudeusercontent.com", "x.anthropic.dev"]) {
    assert.ok(isClaudeUrl(new URL("https://" + host)), host);
  }
  for (const url of ["https://notclaude.ai", "https://claude.ai.example.org", "https://claude.ai@example.org", "https://example.org/claude.ai", "https://clаude.ai", "http://[::1]:8888"]) {
    assert.equal(isClaudeUrl(new URL(url)), false, url);
  }
});

test("foreground, background and monitor commands share the same text policy", () => {
  for (const name of ["bash", "monitor"]) {
    for (const command of ["curl https://API.Anthropic.COM.:9443/v1", "ping x.ｃｌａｕｄｅ。ａｉ", "claude", "command claude --help",
      "FOO=1 /opt/bin/claude -p hi", "./claude", '"/opt/bin/claude" --version', "true && claude", "echo $(claude)", "bash -lc 'claude -p hi'",
      "npx --yes @anthropic-ai/claude-code@latest", "npm exec -- @anthropic-ai/claude-code"]) {
      assert.throws(() => assertLocalNetworkPolicy(name, { command, run_in_background: true }), /只能/, command);
    }
    for (const command of ["ls ./claude", "cat ./docs/claude/readme", "echo claude", "git clone https://example.org/claude",
      "git clone https://github.com/anthropics/claude-code", "cat node_modules/@anthropic-ai/claude-code/README.md",
      "git clone https://example.org/@anthropic-ai/claude-code", "curl https://claude.ai.example.org", "my-claude --help"]) {
      assert.doesNotThrow(() => assertLocalNetworkPolicy(name, { command }));
    }
  }
});

test("web_fetch refuses before dispatch on direct and redirected URLs even with private-network approval", async () => {
  const seen: string[] = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(302, { location: seen.length === 1 ? "/next" : "https://docs.anthropic.com./" }); res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  try {
    for (const url of ["https://api.anthropic.com/", `http://127.0.0.1:${port}/start`]) {
      const result = await fetchPage(url, { allowPrivate: true });
      assert.equal(result.isError, true);
      assert.match(result.text, /该域名只能经服务器访问，本机不连接/);
    }
    assert.deepEqual(seen, ["/start", "/next"]);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test("client sources contain no Anthropic SDK imports or hardcoded Claude endpoints", () => {
  for (const directory of ["desktop/src", "src/client"]) {
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || /\.(test|spec)\./.test(entry.name)) continue;
      const file = path.relative(".", path.join(entry.parentPath, entry.name));
      for (const line of readFileSync(file, "utf8").split("\n")) {
        assert.doesNotMatch(line, /["'`]@anthropic-ai\/sdk(?:\/|["'`])/, file);
        // Only this exact configuration declaration is exempt, never a whole file or a request.
        if (file === "desktop/src/shared/connections.ts" && line === 'export const DEFAULT_SERVER_API_BASE_URL = "https://api.anthropic.com";') continue;
        for (const match of line.matchAll(/\bhost(?:name)?\s*:\s*["'`]([^"'`]+)["'`]/gi)) {
          const url = URL.parse("https://" + match[1]);
          assert.ok(!url || !isClaudeUrl(url), file);
        }
        for (const match of line.matchAll(/(?:https?|wss?):\/\/[^\s"'`<>]+/gi)) {
          const url = URL.parse(match[0]);
          assert.ok(!url || !isClaudeUrl(url), file);
        }
      }
    }
  }
});
