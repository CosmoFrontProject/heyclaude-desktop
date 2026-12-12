// Git for Windows supplies a POSIX shell and an OpenSSH with MSYS control sockets.
// Use the installed tools, independent of the workspace and the inherited working directory.
import { existsSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export function windowsGitTool(tool: "bash" | "ssh" | "git"): string {
  const relative = { bash: "bin/bash.exe", ssh: "usr/bin/ssh.exe", git: "cmd/git.exe" }[tool];
  for (const root of [process.env.HEYCLAUDE_GIT_ROOT,
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Git"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Git")]) {
    if (root && path.isAbsolute(root)) {
      const file = path.join(root, relative);
      if (existsSync(file)) return file;
    }
  }
  throw new Error("请安装 Git for Windows（含 Git Bash 和 OpenSSH），或将 HEYCLAUDE_GIT_ROOT 设为 Git 的绝对安装目录。");
}

export function commandShell(env: NodeJS.ProcessEnv): string {
  return process.platform === "win32" ? windowsGitTool("bash") : env.SHELL || "/bin/sh";
}

export function stopWindowsTree(pid: number) {
  return spawn(path.join(process.env.SystemRoot!, "System32", "taskkill.exe"),
    ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).on("error", () => {});
}
