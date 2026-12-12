// Issue #19: the process groups this client started (foreground commands while they run, background tasks and
// monitors, language servers), written down so that the next launch can stop the ones a crash or a forced quit left
// behind. "exit" handlers do not run when the app is killed by a signal; this list does not depend on them.
//
// Only a group whose leader is still the same process (same pid AND same start time, still leading its own group)
// is signalled, so a reused pid is never hit. A group whose leader has exited is left alone: what is left in it was
// put in the background on purpose (`cmd &`), the same convention as killRunningCommandsNow in shell.ts.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

export type ProcessKind = "command" | "background" | "lsp";
export interface ProcessRecord { pid: number; kind: ProcessKind; started: string }
interface Identity { pid: number; started: string }
/** What `ps` says about a live process: when it started and which group it is in. */
export interface ProcessInfo { started: string; pgid: number }

export interface ProcessRegistryOptions {
  /** In the app's data directory; written whole, privately (0600) and atomically by `write`. */
  file: string;
  write(file: string, data: string): void;
  /** Look processes up; `ps -o pid=,pgid=,lstart=` by default. Missing pids are simply absent. */
  inspect?(pids: number[]): Promise<Map<number, ProcessInfo>>;
  /** Between SIGTERM and SIGKILL when stopping a left-over group. */
  graceMs?: number;
  kill?(pid: number, signal: NodeJS.Signals): void;
}

const VERSION = 1;
const KINDS = new Set<ProcessKind>(["command", "background", "lsp"]);

/** `ps` in the C locale; the start time is to the second, which is enough to tell a reused pid apart. */
export function inspectProcesses(pids: number[]): Promise<Map<number, ProcessInfo>> {
  const list = [...new Set(pids)].filter((pid) => Number.isInteger(pid) && pid > 1);
  if (!list.length || process.platform === "win32") return Promise.resolve(new Map());
  return new Promise((resolve) => {
    execFile("ps", ["-o", "pid=,pgid=,lstart=", "-p", list.join(",")], { env: { ...process.env, LC_ALL: "C" }, timeout: 5000 }, (_error, stdout) => {
      // ps exits 1 when some pid is gone; the lines it printed are still right.
      const found = new Map<number, ProcessInfo>();
      for (const line of String(stdout ?? "").split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
        if (m) found.set(Number(m[1]), { pgid: Number(m[2]), started: m[3].replace(/\s+/g, " ") });
      }
      resolve(found);
    });
  });
}

export class ProcessRegistry {
  private current = new Map<number, ProcessRecord>();
  /** Left by an earlier launch, until reapPrevious has looked at them. */
  private previous: ProcessRecord[] = [];
  private previousOwner?: Identity;
  private owner?: Identity;
  private reaped?: Promise<{ stopped: number; skipped: number }>;
  private warned = false;
  private inspect: (pids: number[]) => Promise<Map<number, ProcessInfo>>;

  constructor(private options: ProcessRegistryOptions) {
    this.inspect = options.inspect ?? inspectProcesses;
    try {
      const raw = JSON.parse(readFileSync(options.file, "utf8"));
      if (raw?.version === VERSION && Array.isArray(raw.groups)) {
        this.previous = raw.groups.filter((r: any): r is ProcessRecord => Number.isInteger(r?.pid) && r.pid > 1 && typeof r.started === "string" && KINDS.has(r.kind))
          .map((r: ProcessRecord) => ({ pid: r.pid, kind: r.kind, started: r.started }));
        if (Number.isInteger(raw.owner?.pid) && typeof raw.owner?.started === "string") this.previousOwner = { pid: raw.owner.pid, started: raw.owner.started };
      }
    } catch {
      // Missing (first launch) or unreadable: nothing to clean up. It is rewritten at the next change.
    }
  }

  /** Right after spawning a detached group leader. Returns what to call once that leader has exited. */
  track(pid: number | undefined, kind: ProcessKind): () => void {
    if (process.platform === "win32" || !pid || pid <= 1) return () => {};
    let live = true;
    // Async, so a spawn never waits for ps. A crash within these few milliseconds loses one record, never kills.
    void this.inspect([pid]).then((found) => {
      const info = found.get(pid);
      if (!live || !info || info.pgid !== pid) return;
      this.current.set(pid, { pid, kind, started: info.started });
      this.persist();
    }).catch(() => {});
    return () => {
      if (!live) return;
      live = false;
      if (this.current.delete(pid)) this.persist();
    };
  }

  /** The groups recorded now (this launch), for tests and diagnostics. */
  get tracked(): ProcessRecord[] { return [...this.current.values()].map((r) => ({ ...r })); }

  /**
   * Stop what an earlier launch left running: SIGTERM to each group whose leader is verifiably the same process,
   * then SIGKILL after the grace if that leader is still there. Runs once; never rejects.
   */
  reapPrevious(): Promise<{ stopped: number; skipped: number }> {
    return this.reaped ??= this.reap().catch(() => ({ stopped: 0, skipped: this.previous.length }));
  }

  private async reap() {
    const previous = this.previous;
    const owner = this.previousOwner;
    const found = await this.inspect([process.pid, ...(owner ? [owner.pid] : []), ...previous.map((r) => r.pid)]);
    const self = found.get(process.pid);
    if (self) this.owner = { pid: process.pid, started: self.started };
    // The launch that wrote the list is still running (it should not be: one app per data directory). Its groups are its own.
    const ownerAlive = !!owner && owner.pid !== process.pid && found.get(owner.pid)?.started === owner.started;
    const ours = ownerAlive ? [] : previous.filter((r) => { const now = found.get(r.pid); return !!now && now.started === r.started && now.pgid === r.pid; });
    const kill = this.options.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(-pid, signal));
    let stopped = 0;
    for (const record of ours) { try { kill(record.pid, "SIGTERM"); stopped++; } catch { /* gone meanwhile */ } }
    if (ours.length) {
      await new Promise((r) => setTimeout(r, this.options.graceMs ?? 3000));
      const still = await this.inspect(ours.map((r) => r.pid));
      for (const record of ours) {
        const now = still.get(record.pid);
        if (now && now.started === record.started && now.pgid === record.pid) { try { kill(record.pid, "SIGKILL"); } catch { /* gone */ } }
      }
    }
    this.previous = [];
    this.previousOwner = undefined;
    this.persist();
    return { stopped, skipped: previous.length - stopped };
  }

  private persist() {
    const data = { version: VERSION, owner: this.owner ?? null, groups: [...this.previous, ...this.current.values()] };
    try { this.options.write(this.options.file, JSON.stringify(data)); }
    catch (error) {
      if (this.warned) return;
      this.warned = true;
      console.error(`未能写入子进程登记（${(error as NodeJS.ErrnoException)?.code ?? "未知错误"}）；应用被强制退出时这些进程可能留在后台`);
    }
  }
}

let registry: ProcessRegistry | undefined;

/** The desktop app installs one registry at startup; without one (the CLI, most tests) tracking does nothing. */
export function setProcessRegistry(next: ProcessRegistry | undefined): void { registry = next; }

/** Record a detached group leader this client spawned; call the result when the leader exits. */
export function trackProcessGroup(pid: number | undefined, kind: ProcessKind, owner = registry): () => void {
  return owner ? owner.track(pid, kind) : () => {};
}
