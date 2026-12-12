import { session } from "electron";
import { randomUUID } from "node:crypto";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { SCHEME } from "./policy";
import { responseLimit, type Outbound, type Transport } from "./network";

// Carry at most one extra byte through Chromium so the reader can distinguish exact size from truncation.
async function* boundedBody(response: IncomingMessage) {
  let remaining = responseLimit + 1;
  try {
    for await (const chunk of response) {
      const kept = (chunk as Buffer).subarray(0, remaining);
      remaining -= kept.length;
      yield kept;
      if (!remaining) return;
    }
  } finally { response.destroy(); }
}

// Electron's fetch has no socket lookup hook. This partition serves single-use tickets;
// the TLS socket connects to the vetted literal IP, with the original HTTP Host and TLS identity.
function tlsRequest(options: Outbound): Promise<Response> {
  const { url, address, method, headers, signal } = options;
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: address, servername: url.hostname, port: 443, method,
      path: url.pathname + url.search, signal, agent: false,
      headers: { ...Object.fromEntries(headers), host: url.hostname, "accept-encoding": "identity" },
    }, res => {
      const status = res.statusCode!;
      const meta = new Headers({ "x-plugin-status": String(status) });
      for (const key of ["content-type", "location"] as const) if (res.headers[key]) meta.set(key, res.headers[key]!);
      // The local envelope always uses 200 so Chromium can never follow an upstream redirect.
      resolve(new Response(Readable.toWeb(Readable.from(boundedBody(res), { objectMode: false })) as ReadableStream<Uint8Array<ArrayBuffer>>, { headers: meta }));
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

export function createTransport(send = tlsRequest): Transport {
  const partition = session.fromPartition("plugin-network-" + randomUUID(), { cache: false });
  const pending = new Map<string, Outbound>();
  partition.protocol.handle(SCHEME, req => {
    const options = pending.get(req.url);
    if (!options) return new Response(null, { status: 403 });
    pending.delete(req.url);
    return send(options).catch(() => new Response(null, { status: 502 }));
  });
  partition.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !pending.has(d.url) }));
  return async options => {
    const ticket = SCHEME + "://request/" + randomUUID();
    pending.set(ticket, options);
    try {
      const res = await partition.fetch(ticket, { signal: options.signal, credentials: "omit", redirect: "manual", cache: "no-store" });
      const status = Number(res.headers.get("x-plugin-status"));
      if (!res.ok || status < 200 || status > 599) throw new Error();
      if ([204, 205, 304].includes(status)) {
        await res.body?.cancel();
        return new Response(null, { status, headers: res.headers });
      }
      return new Response(res.body, { status, headers: res.headers });
    } finally { pending.delete(ticket); }
  };
}
