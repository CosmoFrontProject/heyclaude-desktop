import os from "node:os";
import { isIP } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MobileAddress } from "../../shared/types";

export function listeningAddresses(interfaces: ReturnType<typeof os.networkInterfaces>): MobileAddress[] {
  const addresses = new Map<string, MobileAddress>();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (/^(docker|br-|veth|vmnet|bridge|virbr|vboxnet|vEthernet)/i.test(name)) continue;
    for (const { address, internal } of entries ?? []) {
      if (internal || address.includes("%") || !isIP(address)) continue;
      const v6 = isIP(address) === 6;
      const host = v6 ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address;
      const [a, b] = host.split(".").map(Number);
      const tailscale = v6 ? host.startsWith("fd7a:115c:a1e0:") : a === 100 && b >= 64 && b <= 127;
      if (!tailscale && /^(utun|tun|tap|tailscale)/i.test(name)) continue;
      const lan = v6 ? /^f[cd]/.test(host) : a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
      if (tailscale || lan) addresses.set(host, { host, kind: tailscale ? "tailscale" : "lan" });
    }
  }
  return [...addresses.values()].sort((a, b) => a.host.localeCompare(b.host));
}

export const localAddresses = () => listeningAddresses(os.networkInterfaces());
export const authority = (host: string, port: number) => `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;

function dnsName(name: unknown): string | undefined {
  if (typeof name !== "string") return;
  const host = name.toLowerCase().replace(/\.$/, "");
  if (host.length <= 253 && host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return host;
}

export async function advertisedAddresses(ips: MobileAddress[]): Promise<MobileAddress[]> {
  const result: MobileAddress[] = [];
  if (ips.some(ip => ip.kind === "tailscale")) {
    try {
      const { stdout } = await promisify(execFile)("tailscale", ["status", "--json"], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
      const host = dnsName(JSON.parse(stdout).Self?.DNSName);
      if (host) result.push({ host, kind: "tailscale" });
    } catch { /* 没装命令或本机服务不可用时仍可以用 IP。 */ }
  }
  const host = dnsName(os.hostname().replace(/(?:\.local)?\.?$/i, "") + ".local");
  if (host) result.push({ host, kind: "mdns" });
  return [...result, ...ips.filter(ip => ip.kind === "tailscale"), ...ips.filter(ip => ip.kind === "lan")];
}
