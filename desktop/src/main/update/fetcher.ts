import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import tls from "node:tls";
import { UpdateError } from "./manifest";

export interface FetchResponse {
  status: number;
  /** Content-Length when the server sent one. */
  length?: number;
  location?: string;
  /** Content-Range of a 206 answer to a ranged request (issue #72 G: resumed downloads). */
  contentRange?: string;
  body: AsyncIterable<Buffer>;
  /** Stop reading and free the connection. */
  close(): void;
}

export interface UpdateFetcher {
  /** `from`: ask only for the bytes from this offset on (Range: bytes=<from>-); the server may still send everything. */
  get(url: URL, signal: AbortSignal, github?: boolean, from?: number): Promise<FetchResponse>;
}

const TLS_CODE = /^(?:ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|ERR_CERT|HOSTNAME_MISMATCH|EPROTO$)/;

/** Map a transport error to a result code: certificate and TLS failures are tls, everything else net. */
export function transportCode(error: unknown): "tls" | "net" {
  const code = String((error as NodeJS.ErrnoException)?.code ?? "");
  return TLS_CODE.test(code) ? "tls" : "net";
}

const githubHosts = new Set(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const redirects = new Set([301, 302, 303, 307, 308]);

function checkGithubTarget(url: URL) {
  if (url.protocol !== "https:") throw new UpdateError("net", "GitHub redirect requires HTTPS");
  if (!githubHosts.has(url.hostname)) throw new UpdateError("net", "GitHub redirect host outside allowlist");
  if (url.port) throw new UpdateError("net", "GitHub redirect changed port");
  if (url.username || url.password) throw new UpdateError("net", "GitHub redirect contains credentials");
}

export interface ProxyServer { host: string; port: number }

/**
 * Issue #72 G: the first usable entry of a proxy decision as Chromium reports it (session.resolveProxy:
 * "PROXY host:port; DIRECT", from the system settings or a PAC file). HTTP proxies (CONNECT) and DIRECT are used;
 * entries this updater cannot speak (SOCKS, HTTPS proxies) are skipped. Undefined means a direct connection.
 */
export function parseProxy(decision: string): ProxyServer | undefined {
  for (const entry of decision.split(";").map((e) => e.trim()).filter(Boolean)) {
    if (/^DIRECT$/i.test(entry)) return undefined;
    const m = /^PROXY\s+(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/i.exec(entry);
    if (m && Number(m[2]) > 0 && Number(m[2]) < 65536) return { host: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2]) };
  }
  return undefined;
}

/**
 * An agent whose one connection goes through an HTTP proxy's CONNECT tunnel. TLS (for https) runs inside the tunnel
 * to the update source itself, with the usual certificate checks: the proxy sees the host name, not the content, and
 * cannot change what the signature and the hashes verify.
 */
function tunnelAgent(proxy: ProxyServer, url: URL, plain: boolean, signal: AbortSignal): http.Agent {
  const agent = plain ? new http.Agent() : new https.Agent();
  const target = `${url.hostname}:${url.port || (plain ? 80 : 443)}`;
  (agent as unknown as { createConnection: unknown }).createConnection = (opts: tls.ConnectionOptions, done: (error: Error | null, socket?: Socket) => void) => {
    const req = http.request({ host: proxy.host, port: proxy.port, method: "CONNECT", path: target, headers: { host: target }, agent: false, signal });
    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); done(new UpdateError("net", `proxy answered CONNECT with HTTP ${res.statusCode}`)); return; }
      if (plain) { done(null, socket); return; }
      done(null, tls.connect({ ...opts, socket, servername: url.hostname, minVersion: "TLSv1.2" }));
    });
    req.once("error", (error) => done(error instanceof UpdateError ? error : new UpdateError("net", `proxy: ${(error as NodeJS.ErrnoException).code ?? "error"}`)));
    req.end();
    return undefined;
  };
  return agent;
}

export function httpsFetcher(options: {
  request?: (url: URL, signal: AbortSignal, from?: number) => Promise<FetchResponse>;
  allowLoopbackHttp?: boolean;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Issue #72 G: the system's proxy decision for a URL (Electron's session.resolveProxy); without it, direct. */
  resolveProxy?: (url: string) => Promise<string>;
} = {}): UpdateFetcher {
  const headerTimeout = options.headerTimeoutMs ?? 20_000, idleTimeout = options.idleTimeoutMs ?? 30_000;
  const request = options.request ?? (async (url: URL, signal: AbortSignal, from?: number) => {
    const plain = url.protocol === "http:";
    if (!(url.protocol === "https:" || plain && options.allowLoopbackHttp && url.hostname === "127.0.0.1")) {
      throw new UpdateError("net", "update URL scheme not allowed");
    }
    let proxy: ProxyServer | undefined;
    if (options.resolveProxy) {
      try { proxy = parseProxy(await options.resolveProxy(url.href)); } catch { proxy = undefined; }
    }
    return new Promise<FetchResponse>((resolve, reject) => {
      const req = (plain ? http : https).request(url, {
        method: "GET", agent: proxy ? tunnelAgent(proxy, url, plain, signal) : false, signal,
        headers: { "user-agent": "heyclaude-update", accept: "*/*", ...(from ? { range: `bytes=${from}-` } : {}) },
        ...(plain ? {} : { minVersion: "TLSv1.2" as const }),
      }, (res) => {
        clearTimeout(headerTimer);
        res.setTimeout(idleTimeout, () => res.destroy(new UpdateError("net", "update source stopped sending")));
        const length = res.headers["content-length"] !== undefined && /^\d+$/.test(res.headers["content-length"]) ? Number(res.headers["content-length"]) : undefined;
        resolve({ status: res.statusCode ?? 0, location: res.headers.location, length, body: res, close: () => res.destroy(),
          ...(typeof res.headers["content-range"] === "string" && { contentRange: res.headers["content-range"] }) });
      });
      const headerTimer = setTimeout(() => req.destroy(new UpdateError("net", "update source did not answer in time")), headerTimeout);
      req.on("error", (error) => {
        clearTimeout(headerTimer);
        reject(error instanceof UpdateError ? error : new UpdateError(transportCode(error), `update source: ${(error as NodeJS.ErrnoException).code ?? "error"}`));
      });
      req.end();
    });
  });
  return {
    async get(url, signal, github = false, from) {
      for (let hops = 0; ; hops++) {
        if (github) checkGithubTarget(url);
        const res = await request(url, signal, from);
        if (!github || !redirects.has(res.status)) return res;
        res.close();
        if (hops >= 4) throw new UpdateError("net", "GitHub redirect limit exceeded (4)");
        if (!res.location) throw new UpdateError("net", "GitHub redirect missing Location");
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(res.location) || /[\s\\]/.test(res.location)) {
          throw new UpdateError("net", "GitHub redirect needs an absolute Location");
        }
        try { url = new URL(res.location); }
        catch { throw new UpdateError("net", "GitHub redirect has invalid Location"); }
      }
    },
  };
}
