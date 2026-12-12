// Formulas are rare in these conversations: KaTeX and the math plugins load when the first text with a formula is
// shown (like the highlighter), and every message waiting for them renders again once they are there.
import { useEffect, useSyncExternalStore } from "react";

export type MathPlugins = Pick<typeof import("./math"), "remarkMathPlugins" | "rehypeMathPlugins">;

let loaded: MathPlugins | undefined;
let loading: Promise<void> | undefined;
const waiting = new Set<() => void>();

/** Whether the text can hold a formula at all: `$$`, or a fenced block marked `math`. */
export const mayHaveMath = (text: string) => text.includes("$$") || /(?:^|\n)[ \t>]*(?:`{3,}|~{3,})[ \t]*math(?:\s|$)/.test(text);

export function loadMath(): Promise<void> {
  loading ??= import("./math").then((math) => {
    loaded = math;
    for (const changed of [...waiting]) changed();
  }, () => { loading = undefined; /* The source stays readable; the next formula tries again. */ });
  return loading;
}

const watch = (changed: () => void) => { waiting.add(changed); return () => { waiting.delete(changed); }; };

/** The math plugins when `needed` and loaded; asks for them otherwise. */
export function useMath(needed: boolean): MathPlugins | undefined {
  const math = useSyncExternalStore(watch, () => needed ? loaded : undefined, () => needed ? loaded : undefined);
  useEffect(() => { if (needed && !loaded) void loadMath(); }, [needed]);
  return math;
}
