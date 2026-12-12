// `npm run dev` runs node_modules/electron/dist/Electron.app, whose Info.plist names it "Electron": that is what the
// Dock and the menu bar show. Before each dev run, rename that local copy to heyClaude and sign it again (ad hoc, as
// it came). Only the displayed name changes: app.getName(), the data directory and the keychain item
// ("heyclaude-desktop Safe Storage") come from package.json and stay as they are. The packaged app gets its name
// from scripts/package-app.mjs and never uses this copy. Any failure only prints a note: the dev build still starts.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const NAME = "heyClaude";

function plist(file, key) {
  try { return execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, file], { encoding: "utf8" }).trim(); }
  catch { return undefined; }
}

function main() {
  if (process.platform !== "darwin") return;
  const binary = createRequire(import.meta.url)("electron"); // .../Electron.app/Contents/MacOS/Electron
  const app = path.resolve(path.dirname(binary), "..", "..");
  const info = path.join(app, "Contents", "Info.plist");
  if (!app.endsWith(".app") || !existsSync(info)) return;
  if (plist(info, "CFBundleName") === NAME && plist(info, "CFBundleDisplayName") === NAME) return;
  for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
    execFileSync("/usr/bin/plutil", ["-replace", key, "-string", NAME, info]);
  }
  // Info.plist is bound into the signature; without signing again macOS refuses to start the app.
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", app], { stdio: "ignore" });
  console.log(`dev-app-name: the local Electron.app now shows as ${NAME} (the keychain may ask once for access)`);
}

try { main(); }
catch (error) { console.warn(`dev-app-name: could not rename the dev app (${error.message.split("\n")[0]}); it will show as Electron`); }
