import type { EffortLevel } from "./types";

const EFFORT_LABELS: Record<EffortLevel, string> = { low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" };
const ORDER: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The effort a conversation uses when nobody picked one (the client always names a real level instead of "默认").
 * Medium, as Claude Code's own default for Opus 5.5 and Sonnet 5.5 (owner, 2026-12-07); it was high (the Claude API's
 * default), which costs about half as much again per turn.
 */
export const DEFAULT_EFFORT: EffortLevel = "medium";

/** How a reasoning effort is named in the desktop client (issue #18). Null or absent: DEFAULT_EFFORT. */
export const effortName = (effort: EffortLevel | null | undefined) => EFFORT_LABELS[effort ?? DEFAULT_EFFORT] ?? effort;

/**
 * The level to use and show: the one asked for (DEFAULT_EFFORT when none), or, when the model does not offer it, the
 * closest level it offers at or below it (else the lowest above it). An empty or unknown list allows every level.
 */
export function concreteEffort(effort: EffortLevel | null | undefined, supported?: readonly EffortLevel[]): EffortLevel {
  const wanted = effort && ORDER.includes(effort) ? effort : DEFAULT_EFFORT;
  const offered = (supported ?? []).filter((e) => ORDER.includes(e));
  if (!offered.length || offered.includes(wanted)) return wanted;
  const rank = (e: EffortLevel) => ORDER.indexOf(e);
  const below = offered.filter((e) => rank(e) <= rank(wanted)).sort((a, b) => rank(b) - rank(a))[0];
  return below ?? [...offered].sort((a, b) => rank(a) - rank(b))[0];
}
