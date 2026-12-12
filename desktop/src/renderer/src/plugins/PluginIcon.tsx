// A plugin has no icon file in v0: show the first character of its name on a colour picked from its id.
const HUES = 6;
export function hueOf(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % HUES;
}
export function PluginIcon({ id, name, size = "md" }: { id: string; name: string; size?: "sm" | "md" | "lg" }) {
  const initial = Array.from(name.trim())[0] ?? "?";
  return <span className={`plugin-icon ${size} h${hueOf(id)}`} aria-hidden="true">{initial}</span>;
}

/** The keep-warm flame, drawn like the app's own icons (Icon.tsx) but kept with the plugin code. */
export function FlameIcon({ size = 18 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65}
    strokeLinecap="round" strokeLinejoin="round"><path d="M12 2.8c.7 3.1 4.6 5.2 4.6 9.9a4.6 4.6 0 0 1-9.2 0c0-2.3 1.2-3.8 2.4-4.9.1 1.8.9 3 2 3.4-.6-2.8-.4-5.5.2-8.4Z" /></svg>;
}
