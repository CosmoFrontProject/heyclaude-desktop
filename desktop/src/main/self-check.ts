// Issue #23: what only a real launch of the built (or packaged) app can show. Reachable from the smoke test
// through Playwright's main-process evaluate, and only in a test process (HEYCLAUDE_USER_DATA): index.ts puts it on
// globalThis then and never otherwise. The renderer cannot call it. Results are yes/no and our own messages:
// no file contents, environment values or paths outside the test's data directory.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Workspace } from "../../../src/client/tools";
import { loadBundle } from "./remote";
import { commandEnvironmentReady } from "./login-environment";

export interface SelfCheckOptions { userData: string; bundleDir: string; resourcesPath: string; isPackaged: boolean }
export interface SelfCheck {
  isPackaged: boolean;
  /** Which of the two places index.ts looks in held the server bundle, and whether its manifest checked out. */
  serverBundle: { location: "app" | "resources"; ok: boolean; error?: string };
  /** glob and grep through the inline worker (worker_threads with eval: true), inside app.asar when packaged. */
  search: { ok: boolean; error?: string };
  /** A command run by the executor sees the variable the smoke test's login shell exported. */
  loginEnvironment: { ok: boolean; error?: string };
}

export const SELF_CHECK_ENV_NAME = "HEYCLAUDE_SMOKE_LOGIN_ENV";

const failure = (error: unknown) => String((error as Error)?.message ?? error).split("\n")[0].slice(0, 300);

export async function selfCheck(options: SelfCheckOptions): Promise<SelfCheck> {
  const location = path.resolve(options.bundleDir) === path.resolve(options.resourcesPath, "server") ? "resources" : "app";
  let serverBundle: SelfCheck["serverBundle"];
  try { await loadBundle(options.bundleDir); serverBundle = { location, ok: true }; }
  catch (error) { serverBundle = { location, ok: false, error: failure(error) }; }

  const root = path.join(options.userData, "self-check-workspace");
  mkdirSync(path.join(root, "notes"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(root, "notes", "needle.txt"), "self-check-needle\n");
  const workspace = new Workspace(root);
  let search: SelfCheck["search"];
  let loginEnvironment: SelfCheck["loginEnvironment"];
  try {
    const found = await workspace.run("glob", { pattern: "**/*.txt" });
    const matches = await workspace.run("grep", { pattern: "self-check-needle" });
    search = !found.isError && found.text === "notes/needle.txt" && !matches.isError && matches.text === "notes/needle.txt:1:self-check-needle"
      ? { ok: true } : { ok: false, error: failure(found.isError ? found.text : matches.isError ? matches.text : "unexpected search result") };
    // Sessions wait for the login environment the same way (openSession awaits commandEnvironmentReady).
    await commandEnvironmentReady();
    const command = await workspace.run("bash", { command: `if [ "\${${SELF_CHECK_ENV_NAME}-}" = present ]; then printf yes; else printf no; fi` });
    loginEnvironment = !command.isError && command.text.trim().startsWith("yes") ? { ok: true } : { ok: false, error: command.isError ? failure(command.text) : "variable not inherited" };
  } catch (error) {
    search ??= { ok: false, error: failure(error) };
    loginEnvironment = { ok: false, error: failure(error) };
  } finally { await workspace.close(); }
  return { isPackaged: options.isPackaged, serverBundle, search, loginEnvironment: loginEnvironment! };
}
