import { DEFAULT_RELAY } from "../../shared/relay-settings";
export { DEFAULT_RELAY } from "../../shared/relay-settings";
export const RELAY_NETWORKS = {
  server: { name: "heyclaude", subnet: "10.252.254.64/30", tcpPort: 18465, udpPort: 18466, mark: "0x4772", tableId: 42772, rulePriority: 12772 },
  auth: { name: "heyclaude-auth", subnet: "10.252.254.68/30", tcpPort: 18467, udpPort: 18468, mark: "0x4773", tableId: 42773, rulePriority: 12773 },
} as const;

// Also embedded in remote scripts. Paths are passed as arguments, never interpolated into a shell command.
export function validateSocketPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value === "/" || /[\s:\x00-\x1f\x7f]/.test(value) || value.split("/").some(x => x === "." || x === "..")) throw new Error("unsafe_path");
  return value;
}
export function relayPaths(value?: { client?: string; config?: string }) {
  return { client: validateSocketPath(value?.client === undefined ? DEFAULT_RELAY.client : value.client), config: validateSocketPath(value?.config === undefined ? DEFAULT_RELAY.config : value.config) };
}
export interface RelayAppOptions {
  relay?: { client?: string; config?: string };
  purpose?: "server" | "auth";
  user: string;
  workdir: string;
  command: string;
  args?: string[];
}
export function relayNetworkArgs(purpose: "server" | "auth" = "server"): string[] {
  if (purpose !== "server" && purpose !== "auth") throw new Error("invalid_relay_config");
  const n = RELAY_NETWORKS[purpose];
  return ["--name", n.name, "--subnet", n.subnet, "--tcp-port", String(n.tcpPort), "--udp-port", String(n.udpPort), "--mark", n.mark,
    "--table-id", String(n.tableId), "--rule-priority", String(n.rulePriority)];
}
export function relayAppArgs(o: RelayAppOptions): string[] {
  const relay = relayPaths(o.relay);
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$/.test(o.user) || o.user === "root") throw new Error("invalid_relay_user");
  validateSocketPath(o.workdir); validateSocketPath(o.command);
  for (const arg of o.args ?? []) if (typeof arg !== "string" || /[\x00-\x1f\x7f]/.test(arg)) throw new Error("invalid_relay_config");
  return ["app", "exec", "--config", relay.config, ...relayNetworkArgs(o.purpose), "--user", o.user, "--workdir", o.workdir, "--", o.command, ...(o.args ?? [])];
}
export function relayCleanupArgs(purpose: "server" | "auth" = "server"): string[] {
  return ["app", "cleanup", ...relayNetworkArgs(purpose)];
}
export function relayFailureCode(text: string): string {
  if (/relay not reachable|relay unreachable/i.test(text)) return "relay_unreachable";
  if (/(?:leftover|already exists).*(?<![a-z0-9-])heyclaude(?:-auth)?(?![a-z0-9-])|(?<![a-z0-9-])heyclaude(?:-auth)?(?![a-z0-9-]).*leftover/i.test(text)) return "relay_leftovers";
  if (/preflight.*refus/i.test(text)) return "relay_preflight_refused";
  if (/sudo.*(?:password|not allowed|not permitted|required)|sudo refused/i.test(text)) return "relay_sudo_refused";
  if (/policy.*(?:refus|denied|reject)|(?:refus|denied).*policy/i.test(text)) return "relay_policy_refused";
  return "relay_start_failed";
}
export const relayPrelude = `
const DEFAULT_RELAY=${JSON.stringify(DEFAULT_RELAY)}, RELAY_NETWORKS=${JSON.stringify(RELAY_NETWORKS)};
${validateSocketPath.toString()}
${relayPaths.toString()}
${relayNetworkArgs.toString()}
${relayAppArgs.toString()}
${relayCleanupArgs.toString()}
${relayFailureCode.toString()}
`;
