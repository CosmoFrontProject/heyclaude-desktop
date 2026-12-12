import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { checkUrl } from "../../../../src/client/web";
import { isObject } from "../state-files";

export interface Outbound {
  url: URL; address: string; method: "GET" | "POST"; headers: Headers; body?: string; signal: AbortSignal;
}
export type Transport = (request: Outbound) => Promise<Response>;
type Resolve = NonNullable<Parameters<typeof checkUrl>[1]>;
const allowedHeaders = new Set(["accept", "content-type", "authorization"]);
export const responseLimit = 1024 ** 2;

function validate(m: Record<string, unknown>, permissions: string[]) {
  const url = typeof m.url === "string" && URL.parse(m.url);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || isIP(url.hostname.replace(/^\[|\]$/g, ""))
      || !permissions.includes("net:" + url.hostname)) throw new Error();
  const method = m.method === undefined ? "GET" : m.method;
  if (method !== "GET" && method !== "POST") throw new Error();
  if (m.body !== undefined && (typeof m.body !== "string" || method !== "POST" || Buffer.byteLength(m.body) > 65536)) throw new Error();
  if (m.headers !== undefined && !isObject(m.headers)) throw new Error();
  const headers = new Headers();
  for (const [key, value] of Object.entries(m.headers ?? {})) {
    if (!allowedHeaders.has(key.toLowerCase()) || typeof value !== "string" || headers.has(key)) throw new Error();
    headers.set(key, value);
  }
  return { url, method, headers, body: m.body as string | undefined } as const;
}

async function readText(response: Response) {
  const reader = response.body?.getReader();
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  const redirect = response.status >= 300 && response.status < 400;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "", bytes = 0, truncated = false;
  try {
    if (reader && !redirect) {
      if (!/^(text\/[^\s/]+|application\/(?:json|xml|javascript|[\w.+-]+\+(?:json|xml)))$/.test(mime)) throw new Error();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) { body += decoder.decode(); break; }
        const keep = chunk.value.subarray(0, responseLimit - bytes);
        bytes += keep.byteLength;
        body += decoder.decode(keep, { stream: true });
        if (keep.length < chunk.value.length) { truncated = true; break; }
      }
      if (body.includes("\0")) throw new Error();
    }
    const headers: Record<string, string> = {};
    for (const name of ["content-type", "location"]) if (response.headers.has(name)) headers[name] = response.headers.get(name)!;
    return { body, bytes, truncated, headers, status: response.status };
  } finally { if (reader) void reader.cancel().catch(() => {}); }
}

export class PluginNetwork {
  private times = new Map<string, number[]>();
  constructor(private fetch: Transport, private resolve: Resolve = lookup, private now = () => performance.now()) {}
  async request(plugin: { id: string; permissions: string[] }, m: Record<string, unknown>, lifetime: AbortSignal,
    log: (host: string, status: number, bytes: number) => void) {
    const validId = (typeof m.id === "string" && m.id.length <= 128) || (typeof m.id === "number" && Number.isSafeInteger(m.id));
    const id = validId ? m.id : null;
    const done = new AbortController();
    const signal = AbortSignal.any([lifetime, done.signal, AbortSignal.timeout(15000)]);
    let host = "—", code = "denied";

    try {
      signal.throwIfAborted();
      const now = this.now();
      const times = (this.times.get(plugin.id) ?? []).filter(t => now - t < 60000);
      if (times.length >= 30 || id === null) throw new Error();
      times.push(now);
      this.times.set(plugin.id, times);
      const options = validate(m, plugin.permissions);
      host = options.url.hostname;
      const perform = async () => {
        // checkUrl() judges the answers exactly as web_fetch does: a private address refuses the request, while a
        // fake-IP proxy's 198.18.0.0/15 answer is allowed (the proxy reaches the host by name; see isFakeIp).
        let address = "";
        const check = await checkUrl(options.url.href, async (name, flags) => {
          const answers = await this.resolve(name, flags);
          address = answers[0]?.address ?? "";
          return answers;
        });
        if (!check.ok || check.privateNet !== undefined || !address) throw new Error();
        signal.throwIfAborted();
        code = "transport";
        const response = await this.fetch({ ...options, address, signal });
        return readText(response);
      };
      const cancelled = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error()), { once: true }));
      const result = await Promise.race([perform(), cancelled]);
      log(host, result.status, result.bytes);
      return { type: "net.response", id, ...result };
    } catch {
      log(host, 0, 0);
      return { type: "net.response", id, code, error: "请求未获准或无法完成" };
    } finally { done.abort(); }
  }
}
