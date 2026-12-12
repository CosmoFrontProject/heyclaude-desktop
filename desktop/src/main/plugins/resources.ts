import pageScript from "./host-page.js?raw";
import budget from "./budget.js?raw";
import shim from "./worker-shim.js?raw";
import type { Plugin } from "./manifest";
import { SCHEME } from "./policy";

export const hostPage = SCHEME + "://host/index.html";
const page = '<!doctype html><html><head><meta charset="utf-8"><script type="module" src="./host.js"></script></head></html>';
const assets = new Map([
  [hostPage, page],
  [new URL("host.js", hostPage).href, pageScript],
  [new URL("budget.js", hostPage).href, budget],
]);
export const hostAsset = (url: string) => assets.has(url);
export function hostResponse(req: Request) {
  const text = assets.get(req.url);
  if (req.method !== "GET" || text === undefined) return new Response(null, { status: 403 });
  return new Response(text, { headers: {
    "Content-Type": (req.url === hostPage ? "text/html" : "text/javascript") + "; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; worker-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; trusted-types host-worker; require-trusted-types-for 'script'",
    "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "X-DNS-Prefetch-Control": "off",
  } });
}
export function workerScript(plugin: Plugin) {
  const bytes = Buffer.concat([Buffer.from(shim + "\n"), plugin.files.get(plugin.background)!]);
  return "data:text/javascript;charset=utf-8;base64," + bytes.toString("base64");
}
