import { app, BrowserWindow, ipcMain, Menu, MenuItem, MessageChannelMain, shell, type MessagePortMain } from "electron";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { existsSync, lstatSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { Sandbox } from "./sandbox";
import { RequestBody } from "./request-body";
import { PluginNetwork } from "./network";
import { createTransport } from "./transport";
import { isObject, writePrivateAtomic } from "../state-files";
import { NotificationLimiter } from "../notifications";
import { MessageBudget } from "./budget.js";
import { isolationFor } from "../../shared/plugins";
import type { PluginInfo, PluginList, PluginSessions } from "../../shared/plugins";
import { matches, scanPlugin, validId, type Approval, type Plugin } from "./manifest";
import { clean, statusText } from "./policy";
import { pluginStorage, readDictionary } from "./storage";

interface Running {
  plugin: Plugin; sandbox: Sandbox; port: MessagePortMain; budget: MessageBudget; abort: AbortController; body: RequestBody;
  lastBackground?: string; watcher?: FSWatcher; checking?: Promise<boolean>; observed: boolean;
}
interface Options {
  main: () => BrowserWindow | null; sessions: () => PluginSessions; preload: string;
  offlineDns?: boolean;
  notify: (title: string, body: string) => void;
  /** Official plugins are our own code (not sandboxed): the host only stores whether the user turned them on. */
  officialChanged?: (state: OfficialPlugins) => void;
}
export interface OfficialPlugins { keepWarm: boolean }
const stoppedMessage = "插件文件或清单无效";
const safeDirectory = (dir: string) => !existsSync(dir) || lstatSync(dir).isDirectory();
export class PluginHost {
  // Outside the app's data folder: the file tools refuse that folder (it holds keys), and a conversation that writes a
  // plugin must be able to reach this one. Nothing written here runs before the user confirms its exact code (hash).
  private directory = process.env.HEYCLAUDE_PLUGINS_DIR || path.join(app.getPath("home"), "heyclaude-plugins");
  private officialFile = path.join(app.getPath("userData"), "plugins-official.json");
  private official: OfficialPlugins = { keepWarm: false };
  private stateFile = path.join(app.getPath("userData"), "plugins-state.json");
  private approvals: Record<string, Approval> = Object.create(null);
  private stateWritable = true;
  private rows = new Map<string, PluginInfo>();
  private running = new Map<string, Running>();
  private safe = process.argv.includes("--no-plugins");
  private notice = new NotificationLimiter();
  private serial: Promise<unknown> = Promise.resolve();
  private observeTimer?: NodeJS.Timeout;
  private metricsTimer?: NodeJS.Timeout;
  private closed = false;
  private sandboxes = new Map<string, Sandbox>();
  private lastCrash = new Map<string, number>();
  private network: PluginNetwork;

  constructor(private opts: Options) {
    this.network = new PluginNetwork(createTransport(), opts.offlineDns ? async () => [{ address: "127.0.0.1" }] : undefined);
  }

  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.serial.then(fn);
    this.serial = task.catch(() => {});
    return task;
  }
  async start() {
    try { this.approvals = readDictionary(this.stateFile) as Record<string, Approval>; }
    catch { this.stateWritable = false; }
    try { this.official = { keepWarm: readDictionary(this.officialFile).keepWarm === true }; }
    catch { /* an unreadable file leaves the official plugins off */ }
    for (const [channel, invoke] of Object.entries({
      "plugin:official": (id: string, on: boolean) => this.queue(async () => this.setOfficial(id, on)),
      "plugin:list": (refresh?: boolean) => this.queue(async () => {
        if (refresh) await this.refresh(false);
        return this.list();
      }),
      "plugin:action": (action: string, id?: string, hash?: string) => this.queue(() => this.action(action, id, hash)),
    })) {
      ipcMain.handle(channel, (event, ...args) => {
        const main = this.opts.main()?.webContents;
        if (!main || event.sender !== main || event.senderFrame !== main.mainFrame) throw new Error("来源无效");
        return Reflect.apply(invoke, null, args);
      });
    }
    const menu = Menu.getApplicationMenu() ?? Menu.buildFromTemplate([{ label: "应用", submenu: [] }]);
    const safeRestart = new MenuItem({ label: "不加载插件重启", click: () => {
      app.relaunch({ args: [...process.argv.slice(1).filter(a => a !== "--no-plugins"), "--no-plugins"] });
      app.quit();
    } });
    (menu.items.find(item => item.submenu)?.submenu ?? menu).append(safeRestart);
    Menu.setApplicationMenu(menu);
    await this.refresh(true);
    this.metricsTimer = setInterval(() => this.measure(), 2000);
  }

  // A file change invalidates the live instance. Launch always uses the bytes in the approved scan.
  private verify(r: Running) {
    if (!r.checking) r.checking = scanPlugin(this.directory, r.plugin.id).catch(() => undefined)
      .then(p => {
        const ok = p?.hash === r.plugin.hash;
        if (this.running.get(r.plugin.id) !== r) return false;
        if (!ok) {
          this.stop(r.plugin.id);
          Object.assign(this.rows.get(r.plugin.id)!, { status: "changed", hash: p?.hash },
            p && { name: p.name, version: p.version, permissions: p.permissions, description: p.description });
          this.changed();
        }
        return ok;
      }).finally(() => { r.checking = undefined; });
    return r.checking;
  }
  private changed() { this.opts.main()?.webContents.send("plugin:changed"); }
  private list(): PluginList { return { safe: this.safe, directory: this.directory, plugins: [...this.rows.values()], official: { ...this.official } }; }
  get officialPlugins(): OfficialPlugins { return { ...this.official }; }
  private setOfficial(id: string, on: boolean) {
    if (id !== "keep-warm" || typeof on !== "boolean") throw new Error("找不到官方插件");
    this.official = { ...this.official, keepWarm: on };
    writePrivateAtomic(this.officialFile, JSON.stringify(this.official));
    this.opts.officialChanged?.(this.officialPlugins);
    this.changed();
  }

  private async refresh(start: boolean) {
    let ids: string[] = [];
    try { if (safeDirectory(this.directory) && existsSync(this.directory)) ids = await readdir(this.directory); }
    catch { /* An unreadable plugin directory must not keep the main window from opening. */ }
    for (const id of this.rows.keys()) if (!ids.includes(id)) { this.stop(id); this.rows.delete(id); }
    for (const id of ids) {
      let p: Plugin;
      try { p = await scanPlugin(this.directory, id); }
      catch {
        this.stop(id);
        this.rows.set(id, { id, name: id, version: "—", permissions: [], logs: [],
          status: this.approvals[id] ? "changed" : "stopped", reason: stoppedMessage });
        continue;
      }
      const previous = this.rows.get(id);
      const approved = matches(p, this.approvals[id]);
      if (!approved || this.safe) this.stop(id);
      const run = this.running.get(id);
      const row: PluginInfo = { id, name: p.name, version: p.version, permissions: p.permissions, hash: p.hash, description: p.description,
        logs: previous?.logs ?? [], status: run ? "enabled" : this.approvals[id] && !approved ? "changed" : "disabled" };
      if (run) Object.assign(row, { value: previous?.value, processId: previous?.processId, memoryKiB: previous?.memoryKiB });
      if (!run && previous?.status === "stopped" && previous.hash === p.hash) Object.assign(row, { status: "stopped", reason: previous.reason });
      this.rows.set(id, row);
      if (approved && this.approvals[id].stopped) Object.assign(row, { status: "stopped", reason: this.approvals[id].stopped });
      else if (start && approved && !this.safe) this.launch(p);
    }
  }
  private save(next: Record<string, Approval>) {
    if (!this.stateWritable) throw new Error("插件状态文件无效");
    writePrivateAtomic(this.stateFile, JSON.stringify(next));
    this.approvals = Object.assign(Object.create(null), next);
  }
  private async action(action: string, id?: string, hash?: string) {
    if (action === "prepareFolder") {
      if (!safeDirectory(this.directory)) throw new Error("插件目录无效");
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      return;
    }
    if (action === "openFolder") {
      // Only the fixed plugin folder in this app's data directory, never a path from the page.
      if (!safeDirectory(this.directory)) throw new Error("插件目录无效");
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const failure = await shell.openPath(this.directory);
      if (failure) throw new Error("无法打开插件目录");
      return;
    }
    if (action === "disableAll") {
      try { this.save({}); if (this.official.keepWarm) this.setOfficial("keep-warm", false); }
      finally {
        for (const key of this.rows.keys()) this.stop(key);
        this.changed();
      }
      return;
    } else {
      if (typeof id !== "string" || !this.rows.has(id) || path.basename(id) !== id ||
          (action !== "delete" && !validId(id))) throw new Error("找不到插件");
      if (action === "enable") {
        if (this.safe) throw new Error("本次以安全模式启动");
        const p = await scanPlugin(this.directory, id).catch(() => undefined);
        if (!p || p.hash !== hash) { await this.refresh(false); this.changed(); throw new Error("插件已改变，需要重新确认"); }
        this.save({ ...this.approvals, [id]: { hash: p.hash, permissions: p.permissions, enabledAt: Date.now() } });
        this.stop(id);
        this.launch(p);
      } else if (action === "disable" || action === "delete") {
        const next = { ...this.approvals };
        delete next[id];
        try { this.save(next); } finally { this.stop(id); this.changed(); }
        if (action === "delete") {
          if (!(await lstat(this.directory)).isDirectory()) throw new Error("插件目录无效");
          if (validId(id)) {
            const dir = path.join(app.getPath("userData"), "plugins-data");
            if (!safeDirectory(dir)) throw new Error("插件存储目录无效");
            const data = path.join(dir, id + ".json");
            if (lstatSync(data, { throwIfNoEntry: false })) await shell.trashItem(data);
          }
          await shell.trashItem(path.join(this.directory, id));
          this.rows.delete(id);
        }
      } else throw new Error("无效操作");
    }
    this.changed();
  }
  private launch(plugin: Plugin) {
    if (this.closed) return;
    const id = plugin.id, row = this.rows.get(id)!;
    const key = isolationFor(plugin) === "shared" ? "shared" : "net:" + id;
    let sandbox = this.sandboxes.get(key);
    if (!sandbox) {
      const fresh = new Sandbox(this.opts.preload, () => this.recycle(key, fresh));
      sandbox = fresh;
      this.sandboxes.set(key, sandbox);
    }
    const { port1, port2 } = new MessageChannelMain();
    const run: Running = { sandbox, plugin, port: port1, budget: new MessageBudget(), body: new RequestBody(), observed: false, abort: new AbortController() };
    this.running.set(id, run);
    try {
      run.watcher = watch(path.join(this.directory, id), { recursive: true, persistent: false }, () => { void this.verify(run); });
      run.watcher.on("error", () => { if (this.running.get(id) === run) this.stop(id, "无法监控插件目录"); });
    } catch { port2.close(); this.stop(id, "无法监控插件目录"); return; }
    Object.assign(row, { status: "enabled", reason: undefined });
    const stop = (why: string) => { if (this.running.get(id) === run) this.stop(id, why); };
    port1.on("message", event => {
      if (this.running.get(id) !== run) return;
      // Only the trusted host can send objects. Worker traffic must pass its string budget first.
      if (typeof event.data?.stopped === "string") { stop(event.data.stopped); return; }
      const reason = run.budget.check(event.data);
      if (reason) { stop(reason); return; }
      try { this.handle(run, JSON.parse(event.data)); }
      catch { port1.postMessage({ type: "error", message: "插件请求未获准或无法完成" }); }
    });
    port1.start();
    void sandbox.attach(plugin, port2, () => this.running.get(id) === run);
  }

  private handle(run: Running, m: unknown) {
    if (!isObject(m)) return;
    const p = run.plugin, row = this.rows.get(p.id)!;
    const allowed = (permission: string) => { if (!p.permissions.includes(permission)) throw new Error(); };
    switch (m.type) {
      case "session.observe":
        allowed("session.observe"); run.observed = true; this.sessionsChanged(); break;
      case "statusBar.set": {
        allowed("ui.statusBar");
        const value = statusText(m);
        if (!value) throw new Error();
        row.value = value;
        this.changed();
        break;
      }
      case "notify":
        allowed("notify");
        if (typeof m.title !== "string" || typeof m.body !== "string") throw new Error();
        this.notice.send(() => this.opts.notify("【" + p.name + "】" + clean(m.title, 80), clean(m.body, 200)));
        break;
      case "storage.get":
      case "storage.set": {
        if (m.type === "storage.set" && !Object.hasOwn(m, "value")) throw new Error();
        const value = pluginStorage(app.getPath("userData"), p.id, m.key, m.type === "storage.set" ? { value: m.value } : undefined);
        run.port.postMessage({ type: m.type, key: m.key, value });
        break;
      }
      case "net.body":
        if (isolationFor(p) !== "dedicated") throw new Error();
        run.body.append(m.piece, m.first === true);
        break;
      case "net.fetch":
        if (m.chunkedBody === true) m.body = run.body.take();
        void this.network.request(p, m, run.abort.signal, (host, status, bytes) =>
          this.log(row, [p.id, host, status, bytes].join(" "))).then(reply => {
          if (this.running.get(p.id) === run) run.port.postMessage(reply);
        });
        break;
      case "log":
        this.log(row, "插件记录了一条事件");
        break;
    }
  }
  private log(row: PluginInfo, line: string) {
    row.logs.push(line);
    if (row.logs.length > 50) row.logs.shift();
  }
  sessionsChanged() {
    if (this.closed || this.observeTimer || ![...this.running.values()].some(r => r.plugin.permissions.includes("session.observe"))) return;
    this.observeTimer = setTimeout(() => {
      this.observeTimer = undefined;
      const data = { type: "sessions", ...this.opts.sessions() };
      const key = JSON.stringify(data.sessions);
      for (const r of this.running.values()) if (r.plugin.permissions.includes("session.observe")) {
        if (r.observed && key !== r.lastBackground) { r.port.postMessage(data); r.lastBackground = key; }
      }
    }, 500);
  }
  private measure() {
    if (!this.running.size) return;
    const metrics = new Map(app.getAppMetrics().map(p => [p.pid, p.memory.workingSetSize]));
    for (const [key, sandbox] of this.sandboxes) {
      const kib = metrics.get(sandbox.win.webContents.getOSProcessId());
      const members = [...this.running.values()].filter(r => r.sandbox === sandbox);
      for (const r of members) Object.assign(this.rows.get(r.plugin.id)!, { memoryKiB: kib, processId: sandbox.win.webContents.getOSProcessId() });
      const limit = key === "shared" ? 300 : 150;
      if ((kib ?? 0) * 1024 > limit * 1_000_000) {
        const newest = members.sort((a, b) => (this.approvals[a.plugin.id]?.enabledAt ?? 0) - (this.approvals[b.plugin.id]?.enabledAt ?? 0)).at(-1)!;
        this.recycle(key, sandbox, { id: newest.plugin.id, reason: "进程内存超过 " + limit + " MB" });
      } else sandbox.probe();
    }
    this.changed();
  }
  private recycle(key: string, sandbox: Sandbox, memory?: { id: string; reason: string }) {
    if (this.sandboxes.get(key) !== sandbox) return;
    this.sandboxes.delete(key);
    const now = performance.now();
    const restart = !!memory || now - (this.lastCrash.get(key) ?? -Infinity) >= 60000;
    if (!memory) this.lastCrash.set(key, now);
    const members = [...this.running.values()].filter(r => r.sandbox === sandbox);
    for (const { plugin } of members) {
      this.log(this.rows.get(plugin.id)!, memory ? memory.reason : "插件进程退出");
      if (plugin.id === memory?.id) this.stop(plugin.id, memory.reason);
      else if (!restart) this.stop(plugin.id, "插件进程退出");
      else {
        this.stop(plugin.id);
        Object.assign(this.rows.get(plugin.id)!, { status: "stopped", reason: "插件进程退出" });
      }
    }
    sandbox.close();
    this.changed();
    if (restart) void this.queue(async () => {
      for (const { plugin } of members) {
        const approval = this.approvals[plugin.id];
        if (this.closed || !approval || approval.stopped || this.running.has(plugin.id)) continue;
        const fresh = await scanPlugin(this.directory, plugin.id).catch(() => undefined);
        if (fresh && matches(fresh, approval)) this.launch(fresh);
        else Object.assign(this.rows.get(plugin.id)!, { status: "changed", hash: fresh?.hash, reason: undefined });
      }
      this.changed();
    });
  }
  private stop(id: string, reason?: string) {
    const r = this.running.get(id);
    this.running.delete(id);
    if (r) {
      r.abort.abort();
      r.watcher?.close();
      r.port.postMessage({ type: "host.stop" });
      r.port.close();
      for (const [key, sandbox] of this.sandboxes) {
        if (sandbox === r.sandbox && ![...this.running.values()].some(run => run.sandbox === sandbox)) {
          this.sandboxes.delete(key);
          sandbox.close();
        }
      }
    }
    const row = this.rows.get(id);
    if (row) Object.assign(row, { status: reason ? "stopped" : "disabled", reason, value: undefined, processId: undefined, memoryKiB: undefined });
    if (reason) {
      if (this.approvals[id]) {
        try { this.save({ ...this.approvals, [id]: { ...this.approvals[id], stopped: reason } }); }
        catch { /* The current process stays stopped even if the disk is unavailable. */ }
      }
      this.changed();
    }
  }
  close() {
    this.closed = true;
    clearInterval(this.metricsTimer);
    clearTimeout(this.observeTimer);
    for (const id of this.running.keys()) this.stop(id);
  }
}
