// What a preview page may load. Pure: the Electron wiring (preview/manager.ts) only calls judgePreviewRequest.
//   - Claude's own domains: never from this computer (the same rule as web_fetch, src/client/claude-network.ts).
//   - Only http(s) and ws(s), plus data: and blob: the page makes itself. No file:, no browser-internal schemes.
//   - This computer and the private network: only hosts granted to this preview. A page opened on this computer's own
//     address (localhost, 127.x, ::1) is granted without asking and opens the other loopback ports too (a dev front
//     end on one port, its API on another); any other private host needs the user's approval (session.ts).
//   - The public internet is open, as for web_fetch.
// Not covered: a public name that Chromium resolves to a private address after this check (DNS rebinding).
import net from "node:net";
import { checkUrl, isPrivateIp, type UrlCheck } from "../../../../src/client/web";

export type RequestVerdict = { allow: true } | { allow: false; reason: string };

/** localhost, *.localhost, 127.0.0.0/8 and ::1, as written in the URL (a name that merely resolves there is not). */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (net.isIPv4(h)) return h.startsWith("127.");
  return net.isIPv6(h) && isPrivateIp(h) && /^(0*:)*0*1$/.test(h);
}

export const previewHost = (raw: string): string | undefined => {
  try { return new URL(raw).hostname.replace(/^\[|\]$/g, "").toLowerCase(); } catch { return undefined; }
};

/** Does the grant (hosts the user approved) cover this private host? */
export function grantCovers(granted: Iterable<string>, host: string): boolean {
  const hosts = [...granted];
  return hosts.includes(host) || (isLoopbackHost(host) && hosts.some(isLoopbackHost));
}

export async function judgePreviewRequest(raw: string, granted: Iterable<string>, check: (url: string) => Promise<UrlCheck> = checkUrl): Promise<RequestVerdict> {
  let url: URL;
  try { url = new URL(raw); } catch { return { allow: false, reason: "invalid URL" }; }
  if (url.protocol === "data:" || url.protocol === "blob:" || raw === "about:blank" || raw === "about:srcdoc") return { allow: true };
  const web = url.protocol === "ws:" ? "http:" : url.protocol === "wss:" ? "https:" : url.protocol;
  if (web !== "http:" && web !== "https:") return { allow: false, reason: `${url.protocol} URLs are not loaded in the preview` };
  const asWeb = new URL(raw);
  asWeb.protocol = web;
  const verdict = await check(asWeb.href);
  if (verdict.ok) return { allow: true };
  if (!verdict.privateNet) return { allow: false, reason: verdict.reason ?? "refused" };
  const host = previewHost(raw) ?? "";
  return grantCovers(granted, host) ? { allow: true } : { allow: false, reason: "private address not approved for this preview" };
}
