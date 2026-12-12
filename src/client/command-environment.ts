/**
 * Adapted from clouddev-base src/tools/shell.ts and src/tools/common.ts (MIT).
 * Source: https://github.com/kylerrrliu/clouddev-base (commit 7e33290)
 *
 * MIT License
 *
 * Copyright (c) 2026 Waishnav (original DevSpace design, https://github.com/Waishnav/devspace)
 * Copyright (c) 2026 clouddev-base contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
/** Server secrets that commands run for the AI must never see. */
const PRIVATE_ENV_VARS = ["HEYCLAUDE_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "HEYCLAUDE_START_NONCE"];

const PROXY_ENV_VARS = ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

/** This computer itself, where the servers Claude starts listen. */
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];

// Only packaged desktop startup installs a snapshot. CLI and development keep
// reading process.env, and the application's own credentials are never replaced.
let inheritedEnvironment: NodeJS.ProcessEnv | undefined;

export function setCommandEnvironment(env: NodeJS.ProcessEnv | undefined): void {
  inheritedEnvironment = env === undefined ? undefined : { ...env };
}

/**
 * The server's environment minus its own secrets. When it has a proxy, loopback goes into no_proxy and NO_PROXY:
 * curl, wget, git and test runners would otherwise send requests for this computer's own servers to the proxy, which
 * fail when the proxy is down or does not pass loopback, as if the server were not running.
 */
export function commandEnvironment(): NodeJS.ProcessEnv {
  const env = { ...(inheritedEnvironment ?? process.env) };

  if (process.platform === "win32") {
    const key = Object.keys(env).find(name => name.toUpperCase() === "PATH");
    if (key && key !== "PATH") { env.PATH = env[key]; delete env[key]; }
  }
  for (const name of Object.keys(env)) {
    if (PRIVATE_ENV_VARS.includes(name.toUpperCase()) || /^HEYCLAUDE_.*(?:TOKEN|SECRET|PASSWORD|API_KEY|NONCE)$/i.test(name)) delete env[name];
  }

  if (PROXY_ENV_VARS.some((name) => env[name]?.trim())) {
    // Some tools read the lowercase name first, others the uppercase one: each gets the entries of whichever is set.
    const lower = env.no_proxy?.trim() ? env.no_proxy : env.NO_PROXY;
    const upper = env.NO_PROXY?.trim() ? env.NO_PROXY : env.no_proxy;
    env.no_proxy = withLoopback(lower);
    env.NO_PROXY = withLoopback(upper);
  }

  return env;
}

/** A no_proxy list with the loopback hosts it lacks added at its end. */
function withLoopback(list = ""): string {
  const entries = list.split(",").map((entry) => entry.trim()).filter(Boolean);

  // "*" exempts every host already, and curl (like most tools) honours it only when it is the whole list.
  if (entries.length === 1 && entries[0] === "*") return list;

  const missing = LOOPBACK_HOSTS.filter((host) => !entries.some((entry) => entry.toLowerCase() === host));

  return [...entries, ...missing].join(",");
}
