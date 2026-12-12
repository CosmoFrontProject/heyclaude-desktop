import { getServers, Resolver } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { boundedText } from "../netcheck-report.js";
import { stun } from "./stun.js";

export const sources = {
  tcp: ["https://api.ipify.org", "https://ipv4.icanhazip.com"], ipv6: "https://api6.ipify.org",
  // The third geolocation service only fills in when one of the first two fails (ipapi.co often rate-limits shared exits).
  geo: ["ipinfo.io", "get.geojs.io", "ipapi.co"], dns: ["whoami.akamai.net", "o-o.myaddr.l.google.com"],
  stun: [["stun.l.google.com", 19302], ["stun.cloudflare.com", 3478]],
} as const;

const field = (value: unknown) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 150) : "";
export function resolverAddresses(records: string[]) {
  const ips = [...new Set(records.filter(value => isIP(value)))].slice(0, 4);
  const ecs = records.filter(value => /^edns0-client-subnet\s+[\da-f.:]+\/\d{1,3}$/i.test(value)).slice(0, 4);
  if (!ips.length && !ecs.length) throw new Error("无解析记录");
  return { ips, ecs };
}
async function text(url: string, signal: AbortSignal) {
  return boundedText(await fetch(url, { signal, redirect: "error", credentials: "omit" }), 16384);
}
export const systemIO = {
  async ip(url: string, family: number, signal: AbortSignal) {
    const ip = (await text(url, signal)).trim();
    if (isIP(ip) !== family) throw new Error("地址无效");
    return ip;
  },
  async geo(provider: typeof sources.geo[number], ip: string, signal: AbortSignal) {
    if (!isIP(ip)) throw new Error("地址无效");
    const url = provider === "ipinfo.io" ? `https://ipinfo.io/${ip}/json` : provider === "get.geojs.io" ? `https://get.geojs.io/v1/ip/geo/${ip}.json` : `https://ipapi.co/${ip}/json/`;
    const data = JSON.parse(await text(url, signal));
    const country = field(provider === "ipinfo.io" ? data.country : data.country_code);
    if (data.error || !/^[A-Z]{2}$/.test(country)) throw new Error("无地理数据");
    // geojs reports the ASN as a bare number and the operator separately.
    const org = field(provider === "get.geojs.io" ? data.organization_name : data.org);
    const asn = (provider === "get.geojs.io" && /^\d+$/.test(String(data.asn)) ? `AS${data.asn}` : field(data.asn || org)).match(/^AS\d+\b/i)?.[0].toUpperCase() ?? "";
    return { country, region: field(data.region), city: field(data.city), org, asn, zone: field(data.timezone) };
  },
  async dns(host: typeof sources.dns[number], signal: AbortSignal) {
    signal.throwIfAborted();
    const resolver = new Resolver();
    resolver.setServers(getServers());
    const cancel = () => resolver.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const records = host === sources.dns[0] ? await resolver.resolve4(host) : (await resolver.resolveTxt(host)).map(parts => parts.join(""));
      return resolverAddresses(records);
    } finally { signal.removeEventListener("abort", cancel); }
  },
  stun,
  async nameservers() { return [...(await readFile("/etc/resolv.conf", "utf8")).matchAll(/^\s*nameserver\s+([^\s#;]+)/gm)].map(match => match[1]); },
  async servers() { return getServers(); },
  async local() { return { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, tz: field(process.env.TZ),
    lang: field(process.env.LANG), lcAll: field(process.env.LC_ALL), locale: Intl.DateTimeFormat().resolvedOptions().locale }; },
};
