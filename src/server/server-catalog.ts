// What the start page shows before any session runs: Claude Code's command list (the / menu) and model list (the
// model menu), read once from a short-lived CLI that gets no prompt (so it never calls the model), and afterwards
// kept current by the lists real sessions report.
import { cleanCommands, cleanModelChoices, type ModelChoice, type SlashCommandInfo } from "../protocol.js";

export const CATALOG_PROBE_TIMEOUT_MS = 90_000;
/** After a failed or empty probe, a new request waits this long before another CLI is started. */
export const CATALOG_PROBE_RETRY_MS = 5 * 60_000;

export interface Catalog { commands: SlashCommandInfo[]; models: ModelChoice[] }
export interface ServerCatalog {
  readonly commands: SlashCommandInfo[] | undefined;
  readonly models: ModelChoice[] | undefined;
  /** A session's own command list (supportedCommands or commands_changed); an empty or invalid one is ignored. */
  noteCommands(value: unknown): void;
  /** A session's own model list, as ModelChoice entries; an empty or invalid one is ignored. */
  noteModels(value: unknown): void;
  /** Both lists, starting one probe while either is missing; undefined when nothing is known (probe failed or backing off). */
  get(): Promise<Catalog | undefined>;
}

/** `probe` returns the raw lists (models already as ModelChoice entries) and must stop its CLI when `signal` aborts. */
export function serverCatalog(probe: (signal: AbortSignal) => Promise<{ commands?: unknown; models?: unknown }>,
  options: { timeoutMs?: number; retryMs?: number; now?: () => number } = {}): ServerCatalog {
  const timeoutMs = options.timeoutMs ?? CATALOG_PROBE_TIMEOUT_MS, retryMs = options.retryMs ?? CATALOG_PROBE_RETRY_MS, now = options.now ?? Date.now;
  let commands: SlashCommandInfo[] | undefined, models: ModelChoice[] | undefined;
  let running: Promise<Catalog | undefined> | undefined;
  let failedAt: number | undefined;
  const noteCommands = (value: unknown) => { const clean = cleanCommands(value); if (clean.length) commands = clean; };
  const noteModels = (value: unknown) => { const clean = cleanModelChoices(value); if (clean.length) models = clean; };
  const known = (): Catalog | undefined => commands || models ? { commands: commands ?? [], models: models ?? [] } : undefined;
  return {
    get commands() { return commands; },
    get models() { return models; },
    noteCommands, noteModels,
    get() {
      if (commands && models) return Promise.resolve(known());
      if (running) return running;
      if (failedAt !== undefined && now() - failedAt < retryMs) return Promise.resolve(known());
      const abort = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new Error("timeout")); }, timeoutMs); });
      running = Promise.race([probe(abort.signal), timeout]).then((value) => { noteCommands(value?.commands); noteModels(value?.models); }, () => {}).then(() => {
        clearTimeout(timer);
        running = undefined;
        if (!commands || !models) failedAt = now();
        return known();
      });
      return running;
    },
  };
}
