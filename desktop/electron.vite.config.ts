import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { updateBuildFromEnv } from "./scripts/update-build-env.mjs";

const buildManagedServer = {
  name: "managed-server-resource",
  closeBundle() {
    execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/build-server.mjs", import.meta.url)),
      fileURLToPath(new URL("./out/server", import.meta.url))], { stdio: "inherit" });
  },
};

// KaTeX's stylesheet lists every font as woff2, woff and ttf. Chromium only ever takes the first, so the other two
// (about 0.9 MB) are left out of the app. If a KaTeX update changes the wording, nothing breaks: all three ship again.
const katexWoff2Only = {
  name: "katex-woff2-only",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!/[\\/]katex[\\/]dist[\\/]katex(\.min)?\.css(\?|$)/.test(id)) return null;
    return { code: code.replace(/,\s*url\([^)]+\.woff\)\s*format\("woff"\)\s*,\s*url\([^)]+\.ttf\)\s*format\("truetype"\)/g, ""), map: null };
  },
};

// Issue #15: release number, label, update URL and trusted keys of a release build (null otherwise: never updates).
const updateBuild = updateBuildFromEnv();

export default defineConfig({
  main: { plugins: [buildManagedServer], define: { __HEYCLAUDE_UPDATE_BUILD__: JSON.stringify(updateBuild) },
    // node-pty loads its native addon from node_modules (unpacked from the asar, see package-app.mjs): never bundled.
    build: { rollupOptions: { external: ["ws", "node-pty"] } } },
  preload: { build: { rollupOptions: { input: {
    index: fileURLToPath(new URL("./src/preload/index.ts", import.meta.url)),
    plugin: fileURLToPath(new URL("./src/preload/plugin.ts", import.meta.url)),
  }, output: { format: "cjs", entryFileNames: "[name].cjs" } } } },
  renderer: { plugins: [react(), katexWoff2Only, {
    name: "mobile-manifest",
    generateBundle() {
      for (const name of ["manifest.webmanifest", "icons/180.png", "icons/192.png", "icons/512.png"]) {
        this.emitFile({ type: "asset", fileName: "mobile/" + name,
          source: readFileSync(new URL("./src/renderer/mobile/" + name, import.meta.url)) });
      }
    },
  }],
    // Fonts stay files: an inlined `data:` font is refused by the window's CSP (font-src falls back to 'self'),
    // and one KaTeX font is small enough to be inlined by default.
    build: {
      // 保留电脑入口原有的预加载标签。共用组件仍由入口模块正常导入。
      modulePreload: { resolveDependencies: (_url, deps, context) =>
        context.hostType === "html" && context.hostId === "index.html" ? deps.filter(dep => dep.includes("/rolldown-runtime-")) : deps },
      rollupOptions: {
        input: {
          index: fileURLToPath(new URL("./src/renderer/index.html", import.meta.url)),
          mobile: fileURLToPath(new URL("./src/renderer/mobile/index.html", import.meta.url)),
        },
        output: {
          assetFileNames: asset => asset.names.includes("styles.css") ? "assets/index-[hash][extname]" : "assets/[name]-[hash][extname]",
        },
      },
      assetsInlineLimit: (file: string) => /\.(woff2?|ttf|otf)$/.test(file) ? false : undefined,
    },
  },
});
