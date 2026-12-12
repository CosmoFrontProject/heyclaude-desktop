/**
 * Issue #19: whether the conversation follows new output. The user scrolling up (wheel, touch, scrollbar, keys)
 * stops it at once, however small the step; only reaching the very bottom again, or 回到底部, resumes it. A scroll
 * the program made (to the bottom) or the browser made (clamping after content shrank) is told apart from the
 * user's by comparing with the last scrollTop seen: only a move up that does not end at the bottom is the user's.
 */
export class ScrollFollow {
  following = true;
  private lastTop = 0;
  constructor(private slack = 2) {}

  atBottom(el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">) {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= this.slack;
  }

  /** A wheel or touch gesture toward earlier output, before the scroll it causes. */
  upward(el: Pick<HTMLElement, "scrollTop">) { if (el.scrollTop > 0) this.following = false; }

  /** Every scroll event; returns whether it is following now. */
  scrolled(el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">): boolean {
    const top = el.scrollTop;
    if (this.atBottom(el)) this.following = true;
    else if (top < this.lastTop - 0.5) this.following = false;
    this.lastTop = top;
    return this.following;
  }

  /** Follow again and go to the end now (回到底部, sending a message). */
  resume(el?: HTMLElement | null) { this.following = true; if (el) this.toBottom(el); }

  toBottom(el: HTMLElement) { el.scrollTop = el.scrollHeight; this.lastTop = el.scrollTop; }
}
