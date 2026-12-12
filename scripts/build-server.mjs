import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function buildServer(output = path.join(root, "dist", "server")) {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const sourceLock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
  const dependencies = Object.fromEntries(["@anthropic-ai/claude-agent-sdk", "ws", "zod"].map((name) =>
    [name, sourceLock.packages[`node_modules/${name}`].version]));
  const manifestPackage = { name: "heyclaude-server", version: pkg.version, private: true, type: "module", engines: { node: ">=22" }, dependencies };
  const packages = Object.fromEntries(Object.entries(sourceLock.packages).filter(([name, value]) => name && !value.dev));
  const lock = { name: manifestPackage.name, version: pkg.version, lockfileVersion: 3, requires: true,
    packages: { "": { name: manifestPackage.name, version: pkg.version, engines: manifestPackage.engines, dependencies }, ...packages } };
  await mkdir(output, { recursive: true });
  await build({ absWorkingDir: root, entryPoints: [path.join(root, "src", "server", "server.ts")], outfile: path.join(output, "server.mjs"),
    bundle: true, platform: "node", target: "node22", format: "esm", packages: "external",
    define: { __HEYCLAUDE_VERSION__: JSON.stringify("__HEYCLAUDE_BUILD_VERSION__") }, logLevel: "silent" });
  await writeFile(path.join(output, "package.json"), JSON.stringify(manifestPackage, null, 2) + "\n");
  await writeFile(path.join(output, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
  const initialBundle = await readFile(path.join(output, "server.mjs"), "utf8");
  // A rebuilt app must update a managed server even before the next release-number bump.
  const identity = createHash("sha256").update(initialBundle).update(JSON.stringify(manifestPackage)).update(JSON.stringify(lock)).digest("hex").slice(0, 12);
  // Issue #15 item 6: a release build's server version starts with its release number (r<YYYYMMDDNN>-), so a client
  // replaces a managed server only with a newer release (desktop/src/main/remote/server-release.ts), never an older one.
  const release = process.env.HEYCLAUDE_RELEASE ?? "";
  if (release && !/^[1-9][0-9]{0,9}$/.test(release)) throw new Error("HEYCLAUDE_RELEASE must be 1..9999999999");
  const version = `${release ? `r${release}-` : ""}${pkg.version}-${identity}`;
  await writeFile(path.join(output, "server.mjs"), initialBundle.replaceAll("__HEYCLAUDE_BUILD_VERSION__", version));
  const files = {};
  for (const name of ["server.mjs", "package.json", "package-lock.json"]) {
    files[name] = createHash("sha256").update(await readFile(path.join(output, name))).digest("hex");
  }
  const manifest = { version, files };
  await writeFile(path.join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await buildServer(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
  console.log("Server bundle built.");
}
