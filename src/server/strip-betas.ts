// Optional loopback proxy between the Agent SDK and the API gateway that removes every beta.
// Some gateways route requests that carry any anthropic-beta header through a less reliable path;
// without betas the core loop (tools, streaming, adaptive thinking, effort) still works.
// Enabled with HEYCLAUDE_STRIP_BETAS=1. Never logs headers (they carry the user's key).
import http from "node:http";
import type { AddressInfo } from "node:net";

/** Body fields that only exist under a beta. Returns the names it removed. */
export function stripBetaFields(j: any): string[] {
  const removed: string[] = [];
  if (!j || typeof j !== "object") return removed;
  for (const f of ["context_management", "container", "mcp_servers", "betas"]) {
    if (f in j) { delete j[f]; removed.push(f); }
  }
  // thinking.display "updates" needs thinking-display-updates; the default ("omitted") hides the same reasoning.
  if (j.thinking && j.thinking.display === "updates") { delete j.thinking.display; removed.push("thinking.display"); }
  // Per-message effort needs mid-conversation-output-config; the top-level effort still applies.
  if (Array.isArray(j.messages)) {
    for (const m of j.messages) if (m && typeof m === "object" && "output_config" in m) { delete m.output_config; removed.push("messages[].output_config"); }
  }
  return [...new Set(removed)];
}

const HOP = new Set(["host", "content-length", "connection", "keep-alive", "transfer-encoding", "accept-encoding", "anthropic-beta"]);

/** Starts the proxy on 127.0.0.1 (random port) and resolves to its base URL. */
export function startStripProxy(upstream: string, log: (s: string) => void = () => {}): Promise<{ url: string; close(): void }> {
  const base = upstream.replace(/\/+$/, "");
  const server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let body: Buffer | undefined = chunks.length ? Buffer.concat(chunks) : undefined;
      if (body && String(req.headers["content-type"] ?? "").includes("json")) {
        try { const j = JSON.parse(body.toString()); stripBetaFields(j); body = Buffer.from(JSON.stringify(j)); } catch { /* forward as is */ }
      }
      const url = new URL(req.url ?? "/", "http://x");
      url.searchParams.delete("beta");
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : v;
      const r = await fetch(base + url.pathname + url.search, {
        method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" || !body ? undefined : new Uint8Array(body),
      });
      const out: Record<string, string> = {};
      r.headers.forEach((v, k) => { if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v; });
      res.writeHead(r.status, out);
      if (r.status >= 400 && req.method !== "HEAD") {
        const t = await r.text();
        log(`[strip-betas] ${req.method} ${url.pathname} -> ${r.status} ${t.slice(0, 300)}`);
        res.end(t);
        return;
      }
      if (!r.body) { res.end(); return; }
      for await (const chunk of r.body as any) res.write(chunk); // stream (SSE) through as it arrives
      res.end();
    } catch (e: any) {
      log(`[strip-betas] ${req.method} ${req.url} failed: ${e?.message ?? e}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "heyClaude beta-stripping proxy could not reach the gateway" } }));
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
  }));
}
