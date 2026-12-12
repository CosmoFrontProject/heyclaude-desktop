import { sources, type systemIO } from "../../src/server/netcheck-io.js";

export const address = "203.0.113.9", resolver = "192.0.2.7";
export function offlineIO(): typeof systemIO {
  return {
    async ip(url) { if (url === sources.ipv6) throw new Error(); return address; },
    async dns() { return { ips: [resolver], ecs: ["edns0-client-subnet 192.0.2.0/24"] }; },
    async geo() { return { country: "US", asn: "AS64496", org: "Example", region: "Virginia", city: "Ashburn", zone: "America/New_York" }; },
    async stun() { return { ip: address, port: 54321 }; }, async servers() { return ["127.0.0.11"]; },
    async nameservers() { return ["127.0.0.11"]; }, async local() { return { zone: "America/New_York", tz: "", lang: "C", lcAll: "", locale: "en-US" }; },
  };
}
