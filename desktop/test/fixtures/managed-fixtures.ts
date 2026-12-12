import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, symlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const exec = promisify(execFile);
export const repo = fileURLToPath(new URL("../../../", import.meta.url));

// Only the packaged test artifact is changed. Real SDK queries must disable
// nonessential traffic even when fake SSH starts with its own environment.
export async function offlineBundle(directory: string) {
  await exec(process.execPath, [path.join(repo, "scripts/build-server.mjs"), directory], { cwd: repo });
  const file = path.join(directory, "server.mjs");
  const source = `process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';\nconst originalFetch = globalThis.fetch; globalThis.fetch = (url, ...args) => String(url) === 'https://api.ipify.org?format=json' ? Promise.resolve(new Response('{"ip":"203.0.113.42"}', {status:200})) : originalFetch(url, ...args);\n` + await readFile(file, "utf8");
  await writeFile(file, source);
  const manifest = JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8"));
  manifest.files["server.mjs"] = createHash("sha256").update(source).digest("hex");
  await writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifest));
}

export async function relayBinaries(bin: string) {
  for (const name of ["sudo", "relay-client"]) await symlink(path.join(repo, "desktop/test/fixtures/fake-" + name), path.join(bin, name));
  for (const name of ["ip", "nft"]) await writeFile(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // Remote control scripts model a Linux host even when the offline suite runs on macOS.
  // The real server uses process.execPath and keeps its native platform/SDK binary.
  const preload = path.join(bin, "linux.cjs");
  await writeFile(preload, "Object.defineProperty(process,'platform',{value:'linux'});\n");
  const quote = (text: string) => "'" + text.replace(/'/g, "'\\''") + "'";
  await writeFile(path.join(bin, "node"), `#!/bin/sh\nif [ "$1" = '-e' ]; then exec ${quote(process.execPath)} --require ${quote(preload)} "$@"; else exec ${quote(process.execPath)} "$@"; fi\n`, { mode: 0o755 });
  // macOS does not ship setsid; detached Node already creates a session for this fake.
  if (process.platform !== "linux") await writeFile(path.join(bin, "setsid"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  return { client: path.join(bin, "relay-client"), config: path.join(bin, "client.yaml") };
}
