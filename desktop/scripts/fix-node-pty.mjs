// node-pty 1.1.0 ships its macOS spawn-helper without the executable bit, so every pty spawn fails with
// "posix_spawnp failed". Restore it after install (npm ci runs this as postinstall, for dev and release builds alike).
// package-app.mjs checks the packaged copy again. Nothing else in node_modules is touched.
import { chmodSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const prebuilds = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "node-pty", "prebuilds");
if (existsSync(prebuilds)) {
  for (const platform of readdirSync(prebuilds)) {
    if (!platform.startsWith("darwin-")) continue;
    const helper = path.join(prebuilds, platform, "spawn-helper");
    if (existsSync(helper) && statSync(helper).isFile()) chmodSync(helper, 0o755);
  }
}
