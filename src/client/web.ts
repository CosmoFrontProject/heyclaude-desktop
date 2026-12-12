// Local web fetching for the web_fetch tool: private-network guard, redirect handling, HTML to text.
import dns from "node:dns";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { pipeline, type Readable } from "node:stream";
import zlib from "node:zlib";
import { isClaudeUrl, SERVER_ONLY_DOMAIN } from "./claude-network.js";
import { MAX_RESULT_CHARS, MAX_RESULT_BYTES, clipStart, fitResult, withinBudget } from "./result-budget.js";

import { WEB_MAX_BYTES as MAX_BYTES, WEB_TIMEOUT_MS as TIMEOUT_MS, WEB_MAX_REDIRECTS as MAX_REDIRECTS, WEB_DEFAULT_CHARS, WEB_MIN_CHARS } from "../limits.js";

/** Loopback, private, link-local, CGNAT, multicast and reserved ranges (IPv4 and IPv6). */
export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (net.isIPv6(ip)) {
    // Issue #67: judged by bytes, not text. new URL() writes ::ffff:127.0.0.1 as ::ffff:7f00:1, and an IPv4 address
    // embedded in IPv6 (mapped, NAT64, 6to4) reaches that IPv4 host.
    const b = ipv6Bytes(ip);
    if (!b) return true;
    const v4 = (at: number) => b.slice(at, at + 4).join(".");
    const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
    if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateIp(v4(12)); // ::ffff:0:0/96 mapped
    if (zero(0, 12)) return true; // ::, ::1 and the deprecated IPv4-compatible ::/96
    if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) return isPrivateIp(v4(12)); // ::ffff:0:0:0/96 (SIIT)
    const nat64 = b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b;
    if (nat64 && zero(4, 12)) return isPrivateIp(v4(12)); // 64:ff9b::/96
    if (nat64 && b[4] === 0 && b[5] === 1) return true; // 64:ff9b:1::/48, local-use NAT64
    if (b[0] === 0x20 && b[1] === 0x02) return isPrivateIp(v4(2)); // 2002::/16, 6to4
    // Teredo (2001::/32) is not judged by its embedded addresses: its traffic goes through a relay, never straight to
    // them, and some resolvers answer 2001::1 for public names (judging it private would refuse those names).
    if (b[0] === 0x01 && zero(1, 8)) return true; // 100::/64, discard
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32, documentation
    return (b[0] & 0xfe) === 0xfc // fc00::/7 unique local
      || (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) // fe80::/10 link-local
      || (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) // fec0::/10 site-local (deprecated, still routed inside some networks)
      || b[0] === 0xff; // multicast
  }
  return true; // not an IP at all: treat as unsafe
}

/** The 16 bytes of an IPv6 address (zone ID dropped), or undefined when it is not one. */
function ipv6Bytes(ip: string): number[] | undefined {
  let text = ip.split("%")[0].toLowerCase();
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    if (!net.isIPv4(dotted[2])) return undefined;
    const [a, b, c, d] = dotted[2].split(".").map(Number);
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string) => part ? part.split(":") : [];
  const head = groupsOf(halves[0]), tail = halves.length === 2 ? groupsOf(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 2 && fill < 1)) return undefined;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 0xff]; });
}

const LOCAL_SUFFIX = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/i;

export interface UrlCheck { ok: boolean; privateNet?: boolean; reason?: string }

/**
 * 198.18.0.0/15 (RFC 2544 benchmarking) is where fake-IP proxies (Clash, Surge, Stash, sing-box, ...) put the answers of
 * their DNS: a name that resolves there is reached through the proxy, which connects to the real host by name. So in a
 * name's DNS answer it is not this computer's network (2026-11-25: every fetch was asked as "内网" behind such a proxy).
 * Written as an IP in the URL it still is one: isPrivateIp() keeps the range.
 */
export function isFakeIp(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 198 && (b === 18 || b === 19);
}
/** A private address in a name's DNS answer: isPrivateIp() without the fake-IP range. */
const privateAnswer = (ip: string) => isPrivateIp(ip) && !isFakeIp(ip);

/** Is this URL safe to fetch without asking? Resolves the host to catch names that point inside. */
export async function checkUrl(raw: string, resolve: (host: string, options: { all: true; verbatim: true }) => Promise<{ address: string }[]> = lookup): Promise<UrlCheck> {
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false, reason: "不是有效的网址" }; }
  if (isClaudeUrl(u)) return { ok: false, reason: SERVER_ONLY_DOMAIN };
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: `不支持 ${u.protocol} 协议` };
  if (u.username || u.password) return { ok: false, privateNet: false, reason: "网址里带了用户名或密码" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) return isPrivateIp(host) ? { ok: false, privateNet: true, reason: "本机或内网地址" } : { ok: true };
  if (!host.includes(".") || LOCAL_SUFFIX.test(host)) return { ok: false, privateNet: true, reason: "本机或内网地址" };
  let addrs: { address: string }[];
  try { addrs = await resolve(host, { all: true, verbatim: true }); } catch { return { ok: false, reason: `无法解析域名 ${host}` }; }
  if (addrs.some((a) => privateAnswer(a.address))) return { ok: false, privateNet: true, reason: `${host} 解析到了内网地址` };
  return { ok: true };
}

/** The host part of a URL as checkUrl() sees it (lowercase, IPv6 brackets dropped); undefined for an invalid URL. */
export function urlHost(raw: string): string | undefined {
  try { return new URL(raw).hostname.replace(/^\[|\]$/g, "").toLowerCase(); } catch { return undefined; }
}

/**
 * Fetch a page and return readable text. Refuses private addresses (every redirect hop) unless allowed.
 * allowPrivate: a host name allows private addresses for that host only (issue #72 C: what the user approved), so a
 * redirect from it to another intranet host is refused again; `true` allows any (tests only).
 */
export async function fetchPage(url: string, { maxChars = WEB_DEFAULT_CHARS, allowPrivate = false as boolean | string } = {}): Promise<{ text: string; isError?: boolean }> {
  maxChars = Number.isNaN(maxChars) ? WEB_DEFAULT_CHARS : Math.min(MAX_RESULT_CHARS, Math.max(WEB_MIN_CHARS, Math.floor(maxChars)));
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const privateOk = allowPrivate === true || (typeof allowPrivate === "string" && !!allowPrivate && urlHost(current) === allowPrivate.toLowerCase());
    const check = await checkUrl(current);
    if (!check.ok && !(check.privateNet && privateOk)) {
      if (check.reason === SERVER_ONLY_DOMAIN) return { text: SERVER_ONLY_DOMAIN, isError: true };
      return { text: `Refused to fetch ${current}: ${check.reason}. Ask the user if they want this address fetched.`, isError: true };
    }
    let res: Reply;
    let body: string, truncated: boolean;
    try {
      res = await get(new URL(current), privateOk, AbortSignal.timeout(TIMEOUT_MS));
      if (res.status >= 300 && res.status < 400 && res.location) {
        res.body.destroy();
        current = new URL(res.location, current).toString();
        continue;
      }
      ({ text: body, truncated } = await readCapped(res.body));
    } catch (e: any) {
      return { text: `Fetch failed for ${current}: ${e?.cause?.message ?? e?.message ?? e}`, isError: true };
    }
    const type = res.type.toLowerCase();
    const bodyNote = truncated ? `[Web response body truncated at ${MAX_BYTES} bytes. Save the URL with bash to inspect the rest.]\n` : "";
    const head = `${bodyNote}URL: ${current}\nStatus: ${res.status}\n`;
    if (res.status < 200 || res.status > 299) return { text: `${head}\n${body.slice(0, 2000)}`, isError: true };
    let text: string;
    if (type.includes("html") || (!type && /^\s*</.test(body))) text = htmlToText(body, current);
    else if (/^text\/|json|xml|javascript|markdown|yaml|csv/.test(type)) text = body;
    else return { text: `${head}Content-Type: ${type || "unknown"} is not text; not returned.`, isError: true };
    const hint = "Use bash to save the page to a local file, then read_file with offset/limit or filter it with grep.";
    const complete = head + "\n" + text;
    if (text.length <= maxChars && withinBudget(complete)) return { text: complete };
    const note = (shown: number) => `[Web page text truncated: showing the first ${shown} of ${text.length} characters. ${hint}]\n`;
    // Reserve the header and the longest possible count before cutting the body. The final note may be a few
    // characters shorter, but its count must describe the actual excerpt, including when bytes are the limit.
    const reserved = note(maxChars) + head + "\n";
    const clipped = clipStart(text, Math.min(maxChars, MAX_RESULT_CHARS - reserved.length), MAX_RESULT_BYTES - Buffer.byteLength(reserved));
    return { text: fitResult(note(clipped.length) + head + "\n" + clipped, hint) };
  }
  return { text: `Too many redirects starting from ${url}`, isError: true };
}

interface Reply { status: number; location?: string; type: string; body: Readable }

/**
 * Issue #67: the address a connection uses is the address that was checked. Each lookup resolves once, refuses an
 * answer with a private address (unless the user approved private-network fetching), and hands that same answer to
 * the socket, so a name cannot resolve to a public address for the check and to 127.0.0.1 for the connection. IP
 * literals never reach a lookup; checkUrl() judged them already.
 */
export function pinnedLookup(allowPrivate: boolean, resolve: typeof dns.lookup = dns.lookup): net.LookupFunction {
  return ((hostname: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => {
    resolve(hostname, { family: options.family, hints: options.hints, all: true, verbatim: true }, (error, addresses) => {
      if (error) { callback(error); return; }
      const list = addresses as dns.LookupAddress[];
      if (!list.length) { callback(Object.assign(new Error(`无法解析域名 ${hostname}`), { code: "ENOTFOUND" })); return; }
      if (!allowPrivate && list.some((a) => privateAnswer(a.address))) {
        callback(Object.assign(new Error(`${hostname} 解析到了内网地址`), { code: "EPRIVATE" })); return;
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    });
  }) as net.LookupFunction;
}

const REQUEST_HEADERS = {
  "user-agent": "Mozilla/5.0 (Macintosh) heyClaude/0.1",
  accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
  "accept-encoding": "gzip, deflate, br",
};

/** One GET without following redirects, over Node's http/https so the DNS lookup can be pinned (issue #67). */
function get(url: URL, allowPrivate: boolean, signal: AbortSignal): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.request(url, { method: "GET", headers: REQUEST_HEADERS, lookup: pinnedLookup(allowPrivate), signal, agent: false }, (res) => {
      const header = (name: string) => { const value = res.headers[name]; return Array.isArray(value) ? value[0] : value; };
      const encoding = (header("content-encoding") ?? "").trim().toLowerCase();
      const decoder = encoding === "gzip" || encoding === "x-gzip" ? zlib.createGunzip()
        : encoding === "deflate" ? zlib.createInflate() : encoding === "br" ? zlib.createBrotliDecompress() : undefined;
      const body: Readable = decoder ? pipeline(res, decoder, () => {}) : res;
      resolve({ status: res.statusCode ?? 0, location: header("location") || undefined, type: header("content-type") ?? "", body });
    });
    request.on("error", reject);
    request.end();
  });
}

async function readCapped(body: Readable): Promise<{ text: string; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0, truncated = false;
  for await (const chunk of body) {
    const value = typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer;
    const kept = value.subarray(0, MAX_BYTES - size);
    chunks.push(kept);
    size += kept.byteLength;
    if (kept.byteLength < value.byteLength) { truncated = true; body.destroy(); break; }
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks), { stream: truncated }), truncated };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", laquo: "«", raquo: "»", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", middot: "·" };
function decode(s: string) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Rough HTML to Markdown-ish text: keeps headings, lists, links, code blocks and table cells. */
export function htmlToText(html: string, base = "about:blank"): string {
  const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim());
  let h = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|iframe|head|form|nav|footer)\b[\s\S]*?<\/\1\s*>/gi, "");
  const main = h.match(/<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i)?.[2];
  if (main && main.replace(/<[^>]+>/g, "").trim().length > 200) h = main;
  const pres: string[] = [];
  h = h.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
    pres.push(decode(inner.replace(/<[^>]+>/g, "")));
    return `\n\u0000PRE${pres.length - 1}\u0000\n`;
  });
  h = h
    .replace(/<h([1-6])\b[^>]*>/gi, (_, n: string) => "\n\n" + "#".repeat(Number(n)) + " ")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
      const t = inner.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      if (!t) return "";
      if (/^(javascript|mailto|tel):|^#/.test(href)) return t;
      let abs = href;
      try { abs = new URL(decode(href), base).toString(); } catch { /* keep as is */ }
      return `[${t}](${abs})`;
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<(td|th)\b[^>]*>/gi, " | ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|ul|ol|tr|table|blockquote|header|dd|dt|figure|figcaption)>/gi, "\n")
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, c: string) => "`" + c.replace(/<[^>]+>/g, "") + "`")
    .replace(/<[^>]+>/g, "");
  h = decode(h)
    .split("\n").map((l) => l.replace(/[ \t ]+/g, " ").trim()).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\u0000PRE(\d+)\u0000/g, (_, i: string) => "```\n" + pres[Number(i)].replace(/\n+$/, "") + "\n```")
    .trim();
  return (title ? `# ${title}\n\n` : "") + h;
}
