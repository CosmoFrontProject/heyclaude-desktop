// Everything the main process needs from plugins. index.ts only calls the functions here; with plugins off none of them
// registers, starts or exposes anything (and host.ts is never loaded), except the switch itself (registerPluginSwitch).
import { app, type CustomScheme } from "electron";
import { readFileSync } from "node:fs";
import path from "node:path";
import { writePrivateAtomic } from "../state-files";
import type { SessionMeta } from "../../shared/types";
import type { LiveSession } from "../session";
import type { PluginHost } from "./host";
import { projectSessions, SCHEME } from "./policy";
import { isKeepWarmLimit, keepWarmFactory } from "./official/keep-warm";

/**
 * On or off for this run. HEYCLAUDE_PLUGINS=1 / =0 forces it; otherwise the user's switch (settings → 插件), read once at
 * start: the plugin scheme must be registered before the app is ready, so a change takes effect after a restart. Called
 * first after index.ts has set the data folder (tests use their own), never at import time.
 */
const switchFile = () => path.join(app.getPath("userData"), "plugins-enabled.json");
const forced = () => process.env.HEYCLAUDE_PLUGINS === "1" ? true : process.env.HEYCLAUDE_PLUGINS === "0" ? false : undefined;
export function savedPluginSwitch(read: (file: string) => string = file => readFileSync(file, "utf8")): boolean {
  try { return (JSON.parse(read(switchFile())) as { enabled?: unknown })?.enabled === true; } catch { return false; }
}
let decided: boolean | undefined;
export const pluginsEnabled = () => decided ??= forced() ?? savedPluginSwitch();

/** The switch on the plugins page, there with plugins on or off. Writing it changes nothing until the next start. */
export function registerPluginSwitch(handle: (channel: string, fn: (...args: never[]) => unknown) => void) {
  handle("plugins:switch", () => ({ running: pluginsEnabled(), saved: savedPluginSwitch(), forced: forced() }));
  handle("plugins:set-switch", (on: boolean) => {
    if (typeof on !== "boolean") throw new Error("invalid");
    writePrivateAtomic(switchFile(), JSON.stringify({ enabled: on }));
  });
  handle("plugins:relaunch", () => { app.relaunch(); app.quit(); });
}

/** For protocol.registerSchemesAsPrivileged (before the app is ready). */
export const pluginSchemes = (): CustomScheme[] => pluginsEnabled()
  ? [{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }] : [];

/** The main window's preload exposes `window.heyPlugins` only when this argument is present. */
export const pluginWindowPreferences = () => pluginsEnabled() ? { additionalArguments: ["--heyclaude-plugin-host"] } : {};

/** Added to each LiveSession's services: official keep warm exists only with plugins on. */
export const pluginSessionServices = () => pluginsEnabled() ? { keepWarm: keepWarmFactory } : {};

export interface PluginDeps {
  testing: boolean;
  window: () => Electron.BrowserWindow | null;
  preload: string;
  /** Saved and running conversations of the selected server, for `session.observe`. */
  sessions: () => { records: SessionMeta[]; running: LiveSession[] };
  /** Every running conversation (to switch keep warm off everywhere). */
  live: () => Iterable<LiveSession>;
  /** The running conversation a window action targets (by id). */
  session: (id: string) => LiveSession | null | undefined;
  handle: (channel: string, fn: (...args: never[]) => unknown) => void;
  notify: (title: string, body: string) => void;
}

export interface Plugins { sessionsChanged(): void; close(): void }

export async function startPlugins(deps: PluginDeps): Promise<Plugins | undefined> {
  if (!pluginsEnabled()) return undefined;
  const { PluginHost } = await import("./host");
  const host: PluginHost = new PluginHost({
    offlineDns: deps.testing && process.env.HEYCLAUDE_TEST_LOOPBACK === "1", main: deps.window, preload: deps.preload,
    officialChanged: state => { if (!state.keepWarm) for (const session of deps.live()) session.setKeepWarm(false); },
    sessions: () => {
      const { records, running } = deps.sessions();
      const byId = new Map(running.map(s => [s.meta.id, s]));
      return projectSessions(records, id => {
        const s = byId.get(id);
        return s && { status: s.status, contextTokens: s.aux().context?.usedTokens, lastTurnEndedAt: s.items.findLast(i => i.kind === "turn")?.at };
      });
    },
    notify: (title, body) => { if (!deps.testing) deps.notify(title, body); },
  });
  await host.start();
  // Official keep warm (保热): the user's click in a conversation's composer row, only while the official plugin is on.
  deps.handle("plugin:keep-warm", (sessionId: string, on: boolean, limitMs?: number) => {
    if (typeof on !== "boolean" || (on && !isKeepWarmLimit(limitMs))) throw new Error("invalid");
    if (on && !host.officialPlugins.keepWarm) throw new Error("请先在插件页打开「保热」");
    const session = deps.session(String(sessionId));
    if (!session) throw new Error("对话不在线");
    session.setKeepWarm(on, on ? limitMs : undefined);
  });
  return { sessionsChanged: () => host.sessionsChanged(), close: () => host.close() };
}
