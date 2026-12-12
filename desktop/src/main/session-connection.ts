import type { Connection, SessionMeta, ScheduledTask } from "../shared/types";
import { parseHost } from "./remote/ssh-config";

export type ConnectionBinding = Pick<Extract<Connection, { kind: "ssh" }>, "kind" | "id" | "name" | "host">
  | Pick<Extract<Connection, { kind: "direct" }>, "kind" | "id" | "name" | "serverUrl">;

export function connectionIdentity(profile: ConnectionBinding): string {
  if (profile.kind === "direct") return profile.serverUrl;
  const { destination, port } = parseHost(profile.host);
  return `ssh:${profile.id}:${destination}:${port ?? "config"}`;
}

/** Only the recorded identity is needed for routing, never the resume secret. */
export function resolveSessionConnection<T extends ConnectionBinding>(connections: T[], id?: string, identity?: string, name?: string) {
  const ssh = typeof identity === "string" && identity.match(/^ssh:([\w-]+):(.+):(config|\d+)$/);
  const original = ssh ? `${ssh[2]}${ssh[3] === "config" ? "" : ":" + ssh[3]}` : displayAddress(identity);
  const label = [name, original].filter(Boolean).join(" · ") || "未知服务器";
  const boundId = id ?? (ssh ? ssh[1] : undefined);
  const matches = connections.filter((c) => boundId !== undefined ? c.id === boundId : c.kind === "direct" && c.serverUrl === identity);
  if (matches.length !== 1) {
    const reason = matches.length > 1 ? "有多个连接使用原地址，无法确定所属连接"
      : boundId ? "所在服务器已从设置中删除" : "所在服务器已从设置中删除或地址已更改";
    return { label, error: `「${label}」${reason}，只能查看历史记录。` };
  }
  const profile = matches[0];
  if (identity !== undefined && connectionIdentity(profile) !== identity) {
    return { label, error: `「${label}」的主机、端口或服务器地址已更改，只能查看历史记录。` };
  }
  return { label: profile.name, profile };
}

function displayAddress(identity?: string) {
  if (!identity) return;
  try {
    const url = new URL(identity);
    if (url.protocol === "ws:" || url.protocol === "wss:") return url.origin + (url.pathname === "/" ? "" : url.pathname);
  } catch { /* Malformed legacy addresses are never echoed. */ }
}

export function sessionConnectionMeta(meta: SessionMeta, binding: ReturnType<typeof resolveSessionConnection>): SessionMeta {
  return { ...meta, connectionId: binding.profile?.id, connectionName: binding.label };
}

export function taskConnection(task: Pick<ScheduledTask, "connectionId">, connections: Connection[], defaultId: string): Connection {
  const id = task.connectionId === undefined ? defaultId : task.connectionId;
  const profile = connections.find((c) => c.id === id);
  if (!profile) throw new Error("定时任务所在服务器已删除");
  return profile;
}
