import path from "node:path";
import type { ToolName } from "../protocol.js";
import { credentialPathReason } from "./credential-paths.js";
import type { Workspace } from "./tools.js";

/** The terminal prototype fails closed for credential file tools, even with --yes or SDK approval. */
export function assertTerminalFileRequest(workspace: Workspace, name: ToolName, input: Record<string, unknown>): void {
  if (["write_file", "edit_file", "notebook_edit"].includes(name)) {
    workspace.assertWritablePath(typeof input.path === "string" ? input.path : undefined);
  }
  if (name !== "read_file" && name !== "grep") return;
  if (name === "grep" && input.path === undefined) return; // Directory searches filter credentials in the executor.
  const requested = path.resolve(workspace.cwd, typeof input.path === "string" ? input.path : ".");
  const reason = credentialPathReason(requested) || credentialPathReason(workspace.resolve(requested));
  if (reason) throw new Error(`终端客户端不支持文件工具读取凭据（${reason}），已拒绝。请在桌面端用 read_file 单独读取并逐次确认；--yes 和会话授权不能放开此限制。`);
}
