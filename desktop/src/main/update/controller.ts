// Issue #15: the desktop client's self-update, as the main process uses it. Checks run only from this controller's
// own timer (at start, then every few hours, and after the Mac wakes) and from the settings window's buttons (index.ts
// handle(), which only the app's own page can call). Nothing from the server, the agent's tools, scheduled tasks or
// a conversation reaches it.
//
// Automatic checks: at most one at a time (a lock file and an in-process flag), at least 10 minutes apart. A newer
// release offered to this device is downloaded, verified and self-checked into a staged app; the line under the
// sidebar then says it takes effect after quitting, and applyAtQuit() puts it in place from the app's will-quit.
// The new app removes the temporary backup once its window has rendered (issue #72 G) and shows "已更新至 Y" once.
// Issue #71: a staged release is only put in place while later checks keep confirming it (KEEPS_STAGED).
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeSync } from "node:fs";
import path from "node:path";
import type { UpdateProgress, UpdateStatus } from "../../shared/types";
import { compiledBuild, sourceOf, type UpdateBuild, type UpdateSource } from "./build-info";
import { bundleIdentity, cleanupBesideApp, isStagedBeside, placementProblem, readBundleInfo, readBundleInfoOrUndefined, rmStaged, swapInStaged, type BundleInfo } from "./bundle";
import { httpsFetcher, type UpdateFetcher } from "./fetcher";
import { windowsPlacement, WINDOWS_BUNDLE_ID, WINDOWS_EXE } from "./windows-bundle";
import { jobDirectory, makeSwapJob, newSwapId, receiveWindowsSwap, removeSwapFiles, startWindowsSwap } from "./windows-swap";
import { KEEPS_STAGED, PLATFORM, supportedPlatform, type ResultCode } from "./manifest";
import { displayUpdateError, loadState, recordResult, RESULT_TEXT, saveState, since, takeNotices, type PendingChange, type UpdateState } from "./state";
import { PARTIAL_RE, runCheck, type UpdaterDeps } from "./updater";

export const MIN_INTERVAL_MS = 10 * 60_000;
export const PERIOD_MS = 4 * 3600_000;
export const FIRST_DELAY_MS = 60_000;
/** Issue #72 G: a lock file not refreshed for this long is stale, whatever process now has its pid. */
export const LOCK_STALE_MS = 30 * 60_000;
const LOCK_BEAT_MS = 60_000;
/** Issue #72 G: an interrupted download kept for resuming is dropped after this long. */
const PARTIAL_KEEP_MS = 7 * 86400_000;

export interface ControllerOptions {
  /** <userData>/update */
  dataDir: string;
  /** The running .app (undefined when not packaged). */
  app?: string;
  packaged: boolean;
  /** False in test processes unless they ask for update checks (HEYCLAUDE_UPDATE_TEST=1). */
  allowed: boolean;
  build?: UpdateBuild;
  platform?: string;
  startWindowsSwap?: typeof startWindowsSwap;
  fetcher?: UpdateFetcher;
  now?: () => number;
  onChange?: (status: UpdateStatus) => void;
  log?: (message: string) => void;
  /** Test seams passed to runCheck. */
  updater?: Pick<UpdaterDeps, "stage" | "verifySignature" | "selfCheck" | "tar" | "probe">;
  /** Issue #72 G: the system's proxy decision for a URL (Electron's session.resolveProxy). */
  resolveProxy?: (url: string) => Promise<string>;
  minIntervalMs?: number;
  periodMs?: number;
  firstDelayMs?: number;
}

export class UpdateController {
  private readonly platform: string;
  private readonly windows: boolean;
  private readonly build: UpdateBuild;
  private readonly now: () => number;
  private state: UpdateState;
  private source?: UpdateSource;
  private bundle?: BundleInfo;
  private identity?: string;
  private reason?: string;
  private checking?: Promise<UpdateStatus>;
  private progress?: UpdateProgress;
  private progressSent = 0;
  private restartRelease?: number;
  private restarting = false;
  private checkingManual = false;
  private startupConfirmed = false;
  private cleanedUp = false;
  private abort?: AbortController;
  private timer?: NodeJS.Timeout;
  private notices: string[] = [];

  constructor(private readonly options: ControllerOptions) {
    this.platform = options.platform ?? PLATFORM;
    this.windows = this.platform.startsWith("win32/");
    this.build = options.build ?? compiledBuild();
    this.now = options.now ?? Date.now;
    // A dev build (npm run dev) never updates and keeps nothing on disk for it.
    if (options.packaged) mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    this.state = options.packaged ? loadState(options.dataDir) : { deviceId: "" };
    this.finishStartup();
  }

  private finishStartup() {
    const options = this.options;
    const handoff = this.state.windowsHandoff;
    if (this.windows && handoff && options.packaged) {
      if (receiveWindowsSwap(options.dataDir, this.state, handoff, options.app, this.build.release, this.build.version, this.now()) === "busy") {
        this.reason = "正在等待便携版替换结束…";
        return;
      }
      if (this.save()) removeSwapFiles(options.dataDir, handoff.id);
    }
    this.reason = this.unavailableReason();
    if (options.app) {
      try { this.identity = bundleIdentity(options.app); } catch {}
    }
    // Issue #72 G: the user put an older release back by hand after this updater had installed a newer one. That
    // newer release is not staged again (立即检查 takes this back). The record is used up here, once.
    const inst = this.state.installed;
    if (!this.reason && options.app && inst && inst.toRelease > this.build.release && (!inst.app || path.win32.relative(inst.app, options.app) === "")) {
      this.state.skipRelease = Math.max(this.state.skipRelease ?? 0, inst.toRelease);
      delete this.state.installed;
    }
    // Issue #72 G: a release staged before the app ended without will-quit (a crash; Windows shutting down or logging
    // off, which does not emit it) is kept while it is still whole and newer than the running one, instead of being
    // downloaded again. The next check has to confirm it like any staged release (KEEPS_STAGED) before quitting
    // puts it in place.
    const p = this.state.pending;
    if (p && !this.keepsStaged(p)) {
      rmStaged(p.staged, this.options.app, this.platform);
      delete this.state.pending;
    }
    this.cleanupIfConfirmed();
    this.cleanupDownloads();
    this.notices = takeNotices(this.state, this.now(), this.build.release, this.build.version, options.app);
    this.save();
  }

  private keepsStaged(p: PendingChange): boolean {
    const app = this.options.app;
    return !this.reason && !!app && p.release > this.build.release && (this.state.skipRelease === undefined || p.release > this.state.skipRelease)
      && isStagedBeside(app, p.staged, this.platform) && readBundleInfoOrUndefined(p.staged, this.platform)?.release === p.release;
  }

  /**
   * Issue #72 G: the window has rendered (index.ts: the page's first updateStatus call). Only then is this start
   * taken as working: the replaced release's backup (.prev) and other leftovers next to the app are removed. Before
   * (a blank window, a startup that throws) the backup stays and can be moved back by hand.
   */
  confirmStartup() {
    this.startupConfirmed = true;
    this.cleanupIfConfirmed();
  }

  /** Once per process, never during a check (its staging directory is next to the app too), keeping the staged release. */
  private cleanupIfConfirmed() {
    const app = this.options.app;
    if (!this.startupConfirmed || this.cleanedUp || this.checking || this.reason || !app) return;
    this.cleanedUp = true;
    if (this.windows) cleanupBesideApp(app, this.state.pending?.staged);
    else setTimeout(() => { if (!this.checking) cleanupBesideApp(app, this.state.pending?.staged); else this.cleanedUp = false; }, 0).unref?.();
  }

  private unavailableReason(): string | undefined {
    const o = this.options;
    if (!o.packaged) return "开发版（npm run dev 或未打包的构建）不自动更新。";
    if (!supportedPlatform(this.platform)) return "自动更新支持 Apple 芯片的 Mac 和 x64、ARM64 Windows 便携版。";
    try { this.source = sourceOf(this.build); } catch (error) { return `${(error as Error).message}。`; }
    if (!o.app) return "找不到正在运行的 heyClaude 应用目录。";
    const placement = this.windows ? windowsPlacement(o.app, o.dataDir) : placementProblem(o.app);
    if (placement) return placement;
    if (this.windows) {
      this.bundle = { release: this.build.release, version: this.build.version, executable: WINDOWS_EXE, bundleId: WINDOWS_BUNDLE_ID };
    } else {
      try { this.bundle = readBundleInfo(o.app, this.platform); } catch { return "读不出应用的 Info.plist。"; }
      if (this.bundle.release !== this.build.release) return "应用的 Info.plist 与程序里的发布序号不一致，不自动更新。";
    }
    if (!o.allowed) return "测试进程不检查更新。";
    return undefined;
  }

  private cleanupDownloads() {
    const dir = this.options.dataDir;
    for (const name of readdirSafe(dir)) {
      try {
        if (/^download-[0-9a-f]{12}\.zip$/.test(name)) rmSync(path.join(dir, name), { force: true });
        // Issue #72 G: an interrupted download is kept for the next check to resume, for a week at most.
        else if (PARTIAL_RE.test(name) && since(Date.now(), statSync(path.join(dir, name)).mtimeMs) > PARTIAL_KEEP_MS) rmSync(path.join(dir, name), { force: true });
      } catch {}
    }
  }

  private save() {
    if (!this.options.packaged) return;
    try { saveState(this.options.dataDir, this.state); return true; }
    catch (error) { this.options.log?.(`update state not saved: ${(error as NodeJS.ErrnoException).code ?? "error"}`); }
  }

  private changed() { this.options.onChange?.(this.status()); }

  status(): UpdateStatus {
    const s = this.state;
    return {
      release: this.build.release, version: this.build.version, deviceId: s.deviceId,
      available: !this.reason, ...(this.reason ? { reason: this.reason } : {}),
      enabled: !s.disabled, checking: !!this.checking, ...(this.checking && this.progress ? { progress: this.progress } : {}),
      ...(s.lastRun && s.lastResult ? { lastCheck: { at: s.lastRun, result: s.lastResult, text: RESULT_TEXT[s.lastResult], ...(s.lastError ? { error: displayUpdateError(s.lastError) } : {}) } } : {}),
      ...(s.pending ? { pending: { kind: s.pending.kind, release: s.pending.release, version: s.pending.version } } : {}),
      notices: [...this.notices],
    };
  }

  /** A step of the running check. Download bytes go out at most every 200 ms (and once more when complete). */
  private report(p: UpdateProgress) {
    const step = p.phase !== this.progress?.phase;
    this.progress = p;
    const now = Date.now();
    if (!step && p.phase === "downloading" && p.received < p.total && now - this.progressSent < 200) return;
    this.progressSent = now;
    this.changed();
  }

  dismissNotices() { this.notices = []; this.changed(); }

  /** Timers for automatic checks; call once after the app is ready. */
  start() {
    // A manual launch can overlap the previous process's helper. Keep its staging intact, then
    // deliver its receipt and resume ordinary checks in this very window.
    if (this.windows && this.state.windowsHandoff) {
      this.timer = setTimeout(() => { this.finishStartup(); this.changed(); this.start(); }, 1000);
      this.timer.unref?.();
      return;
    }
    if (this.reason) return;
    const tick = () => { void this.check(false); this.timer = setTimeout(tick, this.options.periodMs ?? PERIOD_MS); this.timer.unref?.(); };
    this.timer = setTimeout(tick, this.options.firstDelayMs ?? FIRST_DELAY_MS);
    this.timer.unref?.();
  }

  /** After the Mac wakes: an automatic check (throttled like the others). */
  wake() { if (!this.reason) void this.check(false); }

  stop() { if (this.timer) clearTimeout(this.timer); this.abort?.abort(); }

  setEnabled(enabled: boolean): UpdateStatus {
    if (enabled) delete this.state.disabled;
    else {
      this.state.disabled = true;
      // Turning updates off also drops a downloaded release that has not been put in place yet.
      if (this.state.pending) { rmStaged(this.state.pending.staged, this.options.app, this.platform); delete this.state.pending; }
      // Issue #72 G: and stops an automatic check still downloading, which would otherwise stage it a moment later.
      if (this.checking && !this.checkingManual) this.abort?.abort();
    }
    this.save();
    this.changed();
    return this.status();
  }

  /**
   * One check: manual ones (立即检查) ignore the switch and the 10-minute spacing, never the lock, download again an
   * offer that failed to install today, and take back 不换这一版 (unless keepSkip: checks the app makes on its own).
   */
  check(manual: boolean, o: { keepSkip?: boolean } = {}): Promise<UpdateStatus> {
    if (this.reason) return manual ? Promise.reject(new Error(this.reason)) : Promise.resolve(this.status());
    if (this.checking) return this.checking;
    if (!manual && (this.state.disabled || since(this.now(), this.state.lastRun) < (this.options.minIntervalMs ?? MIN_INTERVAL_MS))) return Promise.resolve(this.status());
    const release = this.lock();
    if (!release) {
      if (manual) return Promise.reject(new Error("另一个 heyClaude 正在检查更新，请稍后再试。"));
      // Issue #72 G: recorded (and spaced like any check), so that a lock that never goes away is not silent: it
      // counts as a failure and shows the daily notice after 24 hours.
      recordResult(this.state, this.now(), "locked", new Error("another process holds the update lock"));
      this.notices.push(...takeNotices(this.state, this.now(), this.build.release, this.build.version, this.options.app));
      this.save();
      this.changed();
      return Promise.resolve(this.status());
    }
    if (manual && !o.keepSkip) delete this.state.skipRelease;
    this.abort = new AbortController();
    this.checkingManual = manual;
    const signal = this.abort.signal;
    this.checking = (async () => {
      try {
        const st = this.state;
        const outcome = await runCheck({
          platform: this.platform, source: this.source!, release: this.build.release, version: this.build.version, app: this.options.app!,
          bundleId: this.bundle!.bundleId, dataDir: this.options.dataDir,
          fetcher: this.options.fetcher ?? httpsFetcher({ allowLoopbackHttp: !!this.build.testLoopback, resolveProxy: this.options.resolveProxy }),
          now: this.now, log: this.options.log, progress: p => this.report(p), retry: manual, ...this.options.updater,
        }, st, signal);
        if (signal.aborted) {
          // Stopped (quitting, or automatic updates switched off): a release staged by this very run is not kept.
          if (outcome.staged && outcome.staged !== st.pending?.staged) rmStaged(outcome.staged, this.options.app, this.platform);
          return this.status();
        }
        if (outcome.code === "staged" && outcome.manifest && outcome.staged) {
          const p = st.pending;
          if (p && p.staged !== outcome.staged) rmStaged(p.staged, this.options.app, this.platform);
          st.pending = { kind: "update", release: outcome.manifest.release, version: outcome.manifest.version, staged: outcome.staged, at: this.now(), ...(outcome.manifestHash && { manifestHash: outcome.manifestHash }) };
        } else if (st.pending && !KEEPS_STAGED.has(outcome.code)) {
          // Issue #71: a staged release stays only while the source keeps offering it. After any other answer (an
          // older manifest because latest was pointed back, release.json gone, expired, a changed offer, ...) it is
          // dropped here, so the update icon goes away and quitting installs nothing.
          rmStaged(st.pending.staged, this.options.app, this.platform);
          delete st.pending;
        }
        recordResult(st, this.now(), outcome.code, outcome.error);
        this.notices.push(...takeNotices(st, this.now(), this.build.release, this.build.version, this.options.app));
        this.save();
        return this.status();
      } finally {
        release();
        this.checking = undefined;
        this.checkingManual = false;
        this.progress = undefined;
        this.abort = undefined;
        this.cleanupIfConfirmed();
        this.changed();
      }
    })().then(() => this.status()); // read after the cleanup above: no longer checking, no progress
    this.changed();
    return this.checking;
  }

  /** Drop the staged update (不换这一版). Issue #72 G: later checks do not stage this release again (立即检查 does). */
  cancelPending(): UpdateStatus {
    const p = this.state.pending;
    if (p) {
      rmStaged(p.staged, this.options.app, this.platform);
      this.state.skipRelease = Math.max(this.state.skipRelease ?? 0, p.release);
      if (this.state.lastResult === "staged") this.state.lastResult = "skipped";
    }
    delete this.state.pending;
    this.save();
    this.changed();
    return this.status();
  }

  /**
   * 立即重启更新. Issue #71: asks the source once more before quitting, so a release taken back since it was staged
   * is not installed (the check drops it and this throws with the reason). Unreachable source: as at quit.
   */
  async requestRestart(activeSessions: boolean, confirm: () => boolean, quit: () => void): Promise<void> {
    if (!this.state.pending) throw new Error("没有等待生效的更新");
    if (this.restartRelease !== undefined || this.restarting || (activeSessions && !confirm())) return;
    this.restarting = true;
    try {
      try { await this.check(true, { keepSkip: true }); }
      catch (error) { throw new Error(`重启前没能确认这一版仍然有效：${(error as Error).message}`); }
      const p = this.state.pending;
      if (!p || !this.state.lastResult || !KEEPS_STAGED.has(this.state.lastResult)) {
        throw new Error(`没有重启：更新源不再提供已下载的这一版（${RESULT_TEXT[this.state.lastResult ?? "none"]}）。`);
      }
      this.stop();
      this.restartRelease = p.release;
      quit();
    } finally { this.restarting = false; }
  }

  /**
   * Issue #72 G: startup failed after this controller was made (index.ts: the data migration and what follows) and
   * the app is about to exit. One check, limited in time; a staged release is put in place before exiting (nothing is
   * relaunched), so a release that cannot start receives its fix instead of waiting for a manual reinstall.
   */
  async checkBeforeExit(limitMs = 180_000): Promise<void> {
    if (this.reason) return;
    const timer = setTimeout(() => this.abort?.abort(), limitMs);
    try { await this.check(true, { keepSkip: true }); } catch {} finally { clearTimeout(timer); }
    this.applyAtQuit();
  }

  /**
   * From the app's will-quit (windows closed, sessions closed): put the staged release in place.
   * Synchronous: only renames in one directory and one state write. On failure the installed app stays as it was
   * (the renames are undone) and the result is recorded as "install".
   */
  applyAtQuit(relaunch?: (executable: string) => void): void {
    this.stop();
    const p = this.state.pending;
    const app = this.options.app;
    if (!p || !app || this.state.windowsHandoff) return;
    delete this.state.pending;
    const now = this.now();
    let executable: string | undefined;
    try {
      if (this.identity && bundleIdentity(app) !== this.identity) throw new Error("another app was put at this path after heyClaude started; the next check decides");
      const expires = this.state.manifestExpires;
      if (p.release <= this.build.release || p.release !== this.state.latestSeen || !expires || now > expires) {
        throw new Error("staged release is no longer eligible");
      }
      // Issue #71: the last answer from the source must not have taken it back (see KEEPS_STAGED).
      if (!this.state.lastResult || !KEEPS_STAGED.has(this.state.lastResult)) throw new Error("the last check did not confirm the staged release");
      if (this.windows) {
        this.deferWindowsSwap(app, p, now, expires);
        return;
      }
      const staged = readBundleInfoOrUndefined(p.staged, this.platform);
      if (staged?.release !== p.release) throw new Error("the staged release is gone or changed");
      swapInStaged(app, p.staged);
      executable = staged.executable;
      // The app path (issue #72 G): a manual downgrade is only recognised at this path, not in another copy elsewhere.
      this.state.installed = { app, fromRelease: this.build.release, fromVersion: this.build.version, toRelease: p.release, toVersion: p.version, at: now, shown: false };
      recordResult(this.state, now, "installed");
    } catch (error) {
      rmStaged(p.staged, this.options.app, this.platform);
      recordResult(this.state, now, "install", error);
      this.state.showInstallError = true;
    }
    this.save();
    if (executable && this.restartRelease === p.release) relaunch?.(path.join(app, "Contents/MacOS", executable));
  }

  private deferWindowsSwap(app: string, p: PendingChange, now: number, expires: number) {
    if (this.reason || !this.bundle || !this.identity) throw new Error("cannot identify the running portable app");
    const staged = p.staged;
    if (!isStagedBeside(app, staged, this.platform)) throw new Error("invalid staging directory");
    const info = readBundleInfo(staged, this.platform);
    if (info.bundleId !== this.bundle.bundleId || info.release !== p.release || info.version !== p.version) throw new Error("replacement build information changed");
    const id = newSwapId();
    const change = { fromRelease: this.build.release, fromVersion: this.build.version, toRelease: p.release, toVersion: p.version, at: now, shown: false };
    this.state.windowsHandoff = { id, app, kind: p.kind, change };
    // Persist the intent before CreateProcess. A helper that cannot start or dies without writing a receipt
    // must never be interpreted as an installation, or lose the user's failure notice.
    try { saveState(this.options.dataDir, this.state); }
    catch { delete this.state.windowsHandoff; throw new Error("win-result"); }
    const job = makeSwapJob(app, staged, info, this.restartRelease === p.release, expires);
    try { this.state.windowsHandoff.pid = (this.options.startWindowsSwap ?? startWindowsSwap)(jobDirectory(this.options.dataDir, id), job); }
    catch {
      removeSwapFiles(this.options.dataDir, id);
      delete this.state.windowsHandoff;
      throw new Error("win-start");
    }
    this.save();
  }

  /**
   * Exclusive lock file with this process's pid; a lock whose process is gone is taken over. Issue #72 G: so is one
   * whose modification time is more than LOCK_STALE_MS away: the holder touches it every minute, and after a crash its
   * pid may belong to an unrelated process that would otherwise keep automatic updates off for good.
   */
  private lock(): (() => void) | undefined {
    const file = path.join(this.options.dataDir, "lock");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(file, "wx", 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        const beat = setInterval(() => { try { const t = new Date(); utimesSync(file, t, t); } catch {} }, LOCK_BEAT_MS);
        beat.unref?.();
        return () => { clearInterval(beat); try { if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file, { force: true }); } catch {} };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
        let pid = 0, age = Infinity;
        try { pid = Number(readFileSync(file, "utf8")); age = Math.abs(Date.now() - statSync(file).mtimeMs); } catch {}
        if (pid > 0 && pid !== process.pid && alive(pid) && age < LOCK_STALE_MS) return undefined;
        rmSync(file, { force: true });
      }
    }
    return undefined;
  }

  /** For tests: the current state. */
  get debugState(): Readonly<UpdateState> { return this.state; }
  get lastCode(): ResultCode | undefined { return this.state.lastResult; }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function readdirSafe(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}
