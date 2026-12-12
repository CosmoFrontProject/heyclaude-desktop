import { windowsGitTool } from "./windows.js";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { serverKey } from "./server-key.js";
import type { ToolOutcome } from "./tools.js";

const exec = promisify(execFile);

export interface ActiveWorktree { name: string; path: string; branch: string }

export class WorktreeManager {
  private active?: ActiveWorktree;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private root: string, private resolve: (p: string) => string, private key?: string) {
    if (key !== undefined) serverKey(key);
  }

  get cwd() { return this.active?.path ?? this.root; }
  get current(): ActiveWorktree | undefined { return this.active && { ...this.active }; }

  enter(input: { name?: unknown }): Promise<ToolOutcome> {
    return this.serial(async () => {
      if (this.active) throw new Error("Already in a worktree. Call exit_worktree first.");
      if (typeof input.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.name)) {
        throw new Error("Worktree name must be 1–64 letters, digits, underscores or hyphens, starting with a letter or digit.");
      }
      await this.checkRepository();
      const name = input.name;
      const base = this.safe(path.join(this.root, ".heyclaude", "worktrees"));
      const branch = this.key ? `heyclaude-spaces/${this.key}/${name}` : `heyclaude/${name}`;
      const destination = this.safe(path.join(base, this.key ?? "", name));
      const legacy = this.safe(path.join(base, name));
      if (this.key && !await this.exists(destination) && await this.exists(path.join(legacy, ".git"))) {
        const old = { name, path: legacy, branch: `heyclaude/${name}` };
        await this.verifyLinked(old, true);
        this.active = old;
        return { text: `Entered existing worktree ${name}: ${legacy}.` };
      }
      if (this.key && await this.exists(path.join(base, this.key, ".git"))) throw new Error("A legacy worktree occupies the server directory.");
      if (await this.exists(destination)) {
        // Issue #64: a worktree this naming scheme created earlier (before a disconnect or restart) can be entered again,
        // but only while its Git metadata still links it to this repository on the expected branch.
        const existing = { name, path: destination, branch };
        try { await this.verifyLinked(existing, true); }
        catch { throw new Error(`Worktree path already exists: ${destination}`); }
        this.active = existing;
        return { text: `Entered existing worktree ${name} on branch ${branch}. Current working directory: ${destination}. Relative file paths and bash now use this directory; the confinement root remains ${this.root}.` };
      }
      if (await this.git(this.root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], [], true) !== null) {
        throw new Error(`Branch already exists: ${branch}. Choose another name.`);
      }
      const filters = await this.disabledFilters(this.root);
      const head = (await this.git(this.root, ["rev-parse", "--verify", "HEAD"]))!.trim();
      // Git resolves info/exclude to the common repository, including for linked worktrees.
      const exclude = this.safe(path.resolve(this.root, (await this.git(this.root, ["rev-parse", "--git-path", "info/exclude"]))!.trim()));
      const existing = await fs.readFile(exclude, "utf8").catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return ""; throw e; });
      const excludeExisted = await this.exists(exclude);
      const addition = existing.split(/\r?\n/).includes(".heyclaude/") ? "" : `${existing && !existing.endsWith("\n") ? "\n" : ""}.heyclaude/\n`;
      const created: string[] = [];
      let reserved = false;
      let branchCreated = false;
      try {
        for (const dir of new Set([path.dirname(exclude), path.join(this.root, ".heyclaude"), base, path.dirname(destination)])) {
          try { await fs.mkdir(this.safe(dir), { mode: 0o700 }); created.push(dir); }
          catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST" || !(await fs.lstat(this.safe(dir))).isDirectory()) throw e;
          }
        }
        await fs.mkdir(this.safe(destination));
        reserved = true;
        await this.checkRepository();
        // Reserve the new ref atomically, so rollback can never delete somebody else's branch.
        await this.git(this.root, ["update-ref", `refs/heads/${branch}`, head, "0".repeat(head.length)]);
        branchCreated = true;
        if (addition) await fs.appendFile(this.safe(exclude), addition, "utf8");
        await this.git(this.root, ["worktree", "add", "--", this.safe(destination), branch], filters);
      } catch (error) {
        if (reserved) {
          try {
            const listed = await this.git(this.root, ["worktree", "list", "--porcelain", "-z"]);
            if (listed?.split("\0").some(line => line.startsWith("worktree ") && path.normalize(line.slice(9)) === destination)) await this.git(this.root, ["worktree", "remove", "--force", "--", this.safe(destination)], filters);
            else await fs.rm(this.safe(destination), { recursive: true, force: true });
            if (branchCreated) await this.git(this.root, ["update-ref", "-d", `refs/heads/${branch}`, head]);
          } catch {
            throw new Error(`${(error as Error).message}\nCleanup was incomplete. Inspect ${destination} and branch ${branch}; no other worktrees were removed.`);
          }
        }
        if (addition && await fs.readFile(this.safe(exclude), "utf8").catch(() => "") === existing + addition) {
          if (excludeExisted) await fs.writeFile(exclude, existing, "utf8");
          else await fs.unlink(exclude);
        }
        for (const dir of created.reverse()) await fs.rmdir(this.safe(dir)).catch(() => {});
        throw error;
      }
      this.active = { name, path: destination, branch };
      return { text: `Entered worktree ${name} on new branch ${branch}. Current working directory: ${destination}. Relative file paths and bash now use this directory; the confinement root remains ${this.root}.` };
    });
  }

  /**
   * Issue #64: re-enter the worktree a continued conversation was in. Only a path and branch this manager would have
   * created for that name (or the legacy layout), whose Git metadata still checks out; anything else throws.
   */
  restore(saved: { name?: unknown; path?: unknown; branch?: unknown }): Promise<ActiveWorktree> {
    const run = this.pending.then(async () => {
      if (this.active) throw new Error("Already in a worktree.");
      if (typeof saved.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(saved.name)) throw new Error("Invalid worktree name.");
      await this.checkRepository();
      const name = saved.name;
      const base = this.safe(path.join(this.root, ".heyclaude", "worktrees"));
      const candidates: ActiveWorktree[] = [
        { name, path: this.safe(path.join(base, this.key ?? "", name)), branch: this.key ? `heyclaude-spaces/${this.key}/${name}` : `heyclaude/${name}` },
        ...(this.key ? [{ name, path: this.safe(path.join(base, name)), branch: `heyclaude/${name}` }] : []),
      ];
      const match = candidates.find((c) => c.path === saved.path && c.branch === saved.branch);
      if (!match) throw new Error("The saved worktree is not one this session would create.");
      if (!await this.exists(match.path)) throw new Error(`The worktree no longer exists: ${match.path}`);
      await this.verifyLinked(match, true);
      this.active = match;
      return { ...match };
    });
    this.pending = run.catch(() => {});
    return run;
  }

  exit(input: { keep?: unknown; discard?: unknown }): Promise<ToolOutcome> {
    return this.serial(async () => {
      if (typeof input.keep !== "boolean" || (input.discard !== undefined && typeof input.discard !== "boolean")) {
        throw new Error("exit_worktree requires keep: boolean and an optional discard: boolean.");
      }
      const active = this.active;
      if (!active) throw new Error("This session is not in a worktree.");
      if (input.keep) {
        this.active = undefined;
        return { text: `Returned to ${this.root}. Kept worktree ${active.path} and branch ${active.branch}.` };
      }
      await this.checkRepository();
      await this.verifyLinked(active);
      const filters = await this.disabledFilters(active.path);
      const status = await this.git(active.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], filters);
      if (status && !input.discard) throw new Error("Worktree has uncommitted changes, untracked files or ignored files. Keep it, or explicitly request discard: true to remove them.");
      await this.git(this.root, ["worktree", "remove", ...(input.discard ? ["--force"] : []), "--", active.path], filters);
      this.active = undefined;
      return { text: `Returned to ${this.root}. Removed worktree ${active.path}${input.discard ? " and discarded its uncommitted files" : ""}. Kept branch ${active.branch}, including any commits.` };
    });
  }

  private async verifyLinked(active: ActiveWorktree, verifyBranch = false) {
    const dotgit = this.safe(path.join(active.path, ".git"));
    const link = await fs.readFile(dotgit, "utf8");
    const gitdir = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(link)?.[1];
    const metadata = gitdir && this.safe(path.resolve(active.path, gitdir));
    if (!metadata || path.dirname(metadata) !== path.join(this.root, ".git", "worktrees") ||
        this.safe(path.resolve(metadata, (await fs.readFile(this.safe(path.join(metadata, "commondir")), "utf8")).trimEnd())) !== path.join(this.root, ".git") ||
        path.normalize((await fs.readFile(this.safe(path.join(metadata, "gitdir")), "utf8")).trimEnd()) !== dotgit ||
        path.normalize((await this.git(active.path, ["rev-parse", "--show-toplevel"]))!.trim()) !== active.path ||
        verifyBranch && (await this.git(active.path, ["symbolic-ref", "HEAD"]))!.trim() !== `refs/heads/${active.branch}`) {
      throw new Error("The worktree Git metadata changed; refusing to use it.");
    }
  }

  private serial(fn: () => Promise<ToolOutcome>): Promise<ToolOutcome> {
    const result = this.pending.then(fn).catch((e) => ({ text: String(e?.message ?? e), isError: true }));
    this.pending = result;
    return result;
  }

  private safe(p: string): string {
    const absolute = path.resolve(p);
    const resolved = this.resolve(absolute);
    if (resolved !== absolute) throw new Error(`Refusing a symlink in a worktree or Git metadata path: ${absolute}`);
    return resolved;
  }

  private async exists(p: string) {
    try { await fs.lstat(p); return true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
  }

  private async checkRepository() {
    const dotgit = this.safe(path.join(this.root, ".git"));
    const stat = await fs.lstat(dotgit).catch(() => undefined);
    if (!stat?.isDirectory()) throw new Error("Worktrees require a Git repository at the workspace root, with its .git directory inside the workspace. Linked repositories with external metadata are not supported.");
    // Git writes refs, logs, indexes and worktree records itself; none may redirect outside the grant.
    await this.checkMetadata(dotgit);
    const top = (await this.git(this.root, ["rev-parse", "--show-toplevel"]))!.trim();
    if (path.normalize(top) !== this.root) throw new Error("The Git repository root must match the workspace root.");
    await this.git(this.root, ["rev-parse", "--verify", "HEAD"]);
  }

  private async checkMetadata(directory: string): Promise<void> {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const p = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Refusing a symlink in Git metadata: ${p}`);
      if (entry.isDirectory()) await this.checkMetadata(p);
    }
  }

  private async disabledFilters(cwd: string): Promise<string[]> {
    const names = await this.git(cwd, ["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], [], true);
    const prefixes = new Set((names ?? "").split("\0").filter(Boolean).map((key) => key.slice(0, key.lastIndexOf("."))));
    // Creating a worktree is routine approval; repository filters must not turn it into shell execution.
    return [...prefixes].flatMap((prefix) => ["-c", `${prefix}.clean=`, "-c", `${prefix}.smudge=`, "-c", `${prefix}.process=`, "-c", `${prefix}.required=false`]);
  }

  private async git(cwd: string, args: string[], options: string[] = [], missingOk = false): Promise<string | null> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    try {
      const r = await exec(process.platform === "win32" ? windowsGitTool("git") : "git", ["--no-pager", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", ...options, "-C", cwd, ...args], {
        env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
        encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      });
      return r.stdout;
    } catch (e) {
      const error = e as { message: string; stderr?: string; code?: string | number };
      if (missingOk && error.code === 1) return null;
      throw new Error(error.code === "ENOENT" ? "Git is not installed. Install Git to use worktrees." : `Git worktree operation failed: ${(error.stderr?.trim() || error.message).slice(0, 3000)}`);
    }
  }
}
