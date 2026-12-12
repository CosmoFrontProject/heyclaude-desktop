import type { RelaySettings } from "./types";

export const DEFAULT_RELAY: Readonly<RelaySettings> = {
  client: "/usr/local/bin/relay-client",
  config: "/etc/relay-client/client.yaml",
};

// Linux paths are also checked in the desktop process, which may run on macOS.
// Keep them unambiguous in ssh forwards, volume specifications and diagnostics.
export function validateRelayPath(value: unknown, label = "中转路径"): string {
  if (typeof value !== "string" || !value.startsWith("/") || value === "/" || /[\s:\x00-\x1f\x7f]/u.test(value)
    || value.split("/").some((part) => part === "." || part === "..")) {
    throw new Error(`${label}必须是绝对文件路径，不能包含空白、冒号、控制字符或 . / .. 路径段`);
  }
  return value;
}

export function relaySettings(value?: RelaySettings): RelaySettings {
  if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) throw new Error("中转路径设置无效");
  return {
    client: validateRelayPath(value?.client === undefined ? DEFAULT_RELAY.client : value.client, "relay-client 路径"),
    config: validateRelayPath(value?.config === undefined ? DEFAULT_RELAY.config : value.config, "中转配置路径"),
  };
}
