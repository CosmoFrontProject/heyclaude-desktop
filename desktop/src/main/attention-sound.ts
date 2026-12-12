// 完成和需要你输入时的提示音（2026-12-02，所有者要求；设置 → 通知 → 提示音，默认开）。
// No Electron or child_process import: the caller passes play(), so tests never make a sound.
// - Which events count follows the notification switches: a kind turned off there makes no sound either.
// - Unlike the notification, the sound also plays for the conversation on screen: you may be looking elsewhere.
// - "done" (完成、失败、定时任务) and "input" (等确认、提问) sound different. Connection notices are silent.
// - A burst (several conversations ending at once, approvals in a row) plays once per kind within MIN_GAP_MS.
import type { NotificationCategory, NotificationPrefs } from "../shared/types";
import { notificationEnabled, soundEnabled } from "../shared/ui-prefs";

export type SoundKind = "done" | "input";

const KIND: Partial<Record<NotificationCategory, SoundKind>> = { done: "done", failed: "done", scheduled: "done", approval: "input", question: "input" };

export const MIN_GAP_MS = 1500;

/** macOS system sounds; elsewhere the system beep. */
export const MAC_SOUNDS: Record<SoundKind, string> = { done: "/System/Library/Sounds/Glass.aiff", input: "/System/Library/Sounds/Submarine.aiff" };

export interface SoundCueDeps {
  prefs(): NotificationPrefs | undefined;
  play(kind: SoundKind): void;
  now?(): number;
}

export class SoundCue {
  private last: Record<SoundKind, number> = { done: -Infinity, input: -Infinity };
  constructor(private deps: SoundCueDeps) {}

  /** Plays the sound for this kind of notice if wanted; returns whether it played. Never throws. */
  cue(category: NotificationCategory): boolean {
    const kind = KIND[category];
    const prefs = this.deps.prefs();
    if (!kind || !soundEnabled(prefs) || !notificationEnabled(prefs, category)) return false;
    const now = this.deps.now?.() ?? Date.now();
    if (now - this.last[kind] < MIN_GAP_MS) return false;
    this.last[kind] = now;
    try { this.deps.play(kind); } catch { return false; }
    return true;
  }
}
