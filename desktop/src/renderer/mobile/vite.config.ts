import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const target = "http://127.0.0.1:" + (process.env.MOBILE_MOCK_PORT || 8790);
export default defineConfig({
  root,
  envDir: false,
  // 使用外部模块，不注入 React 刷新所需的内联脚本。
  oxc: { jsx: { runtime: "automatic" } },
  plugins: [{ name: "手机图标", configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (/^\/mobile\/(manifest\.webmanifest|icons\/(180|192|512)\.png)(\?|$)/.test(req.url ?? ""))
        req.url = req.url!.slice("/mobile".length);
      next();
    });
  } }],
  server: { host: true, strictPort: true,
    headers: { "Content-Security-Policy": "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'" },
    fs: { allow: [root, ...["../src", "../../shared", "../../../../src", "../../../node_modules", "../../../../node_modules"].map(p => fileURLToPath(new URL(p, import.meta.url)))] },
    proxy: { "/api": { target, changeOrigin: false }, "/ws": { target, ws: true, changeOrigin: false } },
  },
});
