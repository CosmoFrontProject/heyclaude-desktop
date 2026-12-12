import http from "node:http";
import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { WebSocketServer } from "ws";
import { MOBILE_MAX_FRAME_BYTES, type PairResponse } from "../../shared/mobile-protocol";
import type { Gateway } from "./gateway";
import type { Devices } from "./devices";
import type { Pairing } from "./pairing";

const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";
const mime: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json", ".webmanifest": "application/manifest+json" };

async function staticFile(root: string, pathname: string) {
  let relative;
  try { relative = pathname === "/" ? "mobile/index.html" : decodeURIComponent(pathname.slice(1)); } catch { return; }
  const parts = relative.split("/");
  if (!pathname.startsWith("/") || !["assets", "mobile"].includes(parts[0]) || parts.length < 2
    || parts.some(p => !p || /[. ]$/.test(p) || /[\\:\x00-\x1f]/.test(p))) return;
  let file = root;
  try {
    if (!(await lstat(root)).isDirectory()) return;
    for (const [i, part] of parts.entries()) {
      file = path.join(file, part);
      const st = await lstat(file);
      if (i === parts.length - 1 ? !st.isFile() : !st.isDirectory()) return;
    }
    return { body: await readFile(file), type: mime[path.extname(file)] ?? "application/octet-stream" };
  } catch (e) {
    if (pathname === "/" && (e as NodeJS.ErrnoException).code === "ENOENT")
      return { body: "<!doctype html><meta charset=utf-8><title>手机访问</title><p>手机页面还没包含在这个版本里</p>", type: mime[".html"] };
  }
}

export interface HttpOptions {
  root: string; hosts: Set<string>; pairing: Pairing; devices: Devices; gateway: Gateway;
  changed(): void;
}

/** 只构造处理器；监听的网卡和端口由控制器统一选择。 */
export function createMobileServer(options: HttpOptions) {
  const { hosts, pairing, devices, gateway } = options;
  let active = true;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MOBILE_MAX_FRAME_BYTES });
  const allowedHost = (req: http.IncomingMessage) => {
    const value = req.headers.host;
    if (!value || !/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/i.test(value)) return false;
    try { return hosts.has(new URL(`http://${value}`).hostname.toLowerCase()); } catch { return false; }
  };
  const sameOrigin = (req: http.IncomingMessage) => req.headers.origin === `http://${req.headers.host}`;
  const request: http.RequestListener = async (req, res) => {
    res.setHeader("Content-Security-Policy", CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const end = (status: number, error?: string) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(error && JSON.stringify({ error }));
    };
    if (!active) return end(503);
    if (!allowedHost(req)) return end(421);
    const pathname = (req.url ?? "").split("?")[0];
    try {
      if (pathname === "/api/pair") {
        if (req.method !== "POST" || !sameOrigin(req)) return end(403, "forbidden");
        if (!pairing.attempts.take()) return end(429, "配对尝试过多，请稍后重试");
        let body = Buffer.alloc(0);
        for await (const chunk of req) {
          if (body.length + chunk.length > 4096) return end(400, "bad_request");
          body = Buffer.concat([body, chunk]);
        }
        let pair;
        try { pair = JSON.parse(body.toString()); } catch { return end(400, "bad_request"); }
        if (!active || !pairing.consume(pair?.code)) return end(403, "配对码无效或已过期，请在电脑上重新显示二维码");
        const name = typeof pair.name === "string" ? pair.name.trim().slice(0, 40) : "";
        const result: PairResponse = { ...devices.add(name || "手机"), desktop: gateway.host.desktop };
        options.changed();
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(result)); return;
      }
      if (req.method !== "GET") return end(405);
      const file = await staticFile(options.root, pathname);
      if (!file) return end(404);
      res.writeHead(200, { "content-type": file.type }); res.end(file.body);
    } catch { end(500, "操作失败"); }
  };
  const upgrade = (req: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    if (!active || !allowedHost(req) || !sameOrigin(req) || req.url !== "/ws") {
      socket.end(`HTTP/1.1 ${allowedHost(req) ? "403 Forbidden" : "421 Misdirected Request"}\r\nConnection: close\r\n\r\n`); return;
    }
    wss.handleUpgrade(req, socket, head, ws => gateway.accept(ws, req.socket.remoteAddress ?? ""));
  };
  const servers: http.Server[] = [];
  return {
    listener() {
      const server = http.createServer(request);
      server.on("upgrade", upgrade);
      servers.push(server);
      return server;
    },
    close() {
      active = false;
      for (const server of servers) { server.close(); server.closeAllConnections(); }
      wss.close();
    },
  };
}
