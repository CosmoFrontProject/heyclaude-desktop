// Issue #20: the unsent text of each session's composer. One owner-only file (0600, atomic replace) in the app's
// data folder; nothing here is sent to a server. Writes are debounced; flush() writes at once (window hidden or
// closed, quitting). A draft is keyed by the session's ID as the session list knows it ("start": the start page).
// Issue #83: a draft's images go to their own file in draft-images/ beside it (0600, written at once); the list says
// which file is whose. At most DRAFT_MAX_IMAGE_SETS drafts keep images: older ones lose theirs, not their text.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_USER_IMAGES, MAX_USER_IMAGE_TOTAL_BYTES } from "../../../src/limits";
import { isObject, readStateFile, writePrivateAtomic } from "./state-files";

export const DRAFT_MAX_CHARS = 100_000;
export const DRAFT_MAX_SESSIONS = 200;
export const DRAFT_MAX_IMAGE_SETS = 20;
const IMAGE_FILE = /^[0-9a-f]{32}\.json$/;

export interface DraftStoreOptions {
  file: string;
  delayMs?: number;
  write?: (file: string, data: string) => void;
  now?: () => number;
  /** Where images of drafts are kept (default: draft-images beside the file). */
  imageDir?: string;
}

type Entry = { text: string; at: number; images?: string };

export class DraftStore {
  private drafts = new Map<string, Entry>();
  private timer?: NodeJS.Timeout;
  private dirty = false;
  private readonly delayMs: number;
  private readonly write: (file: string, data: string) => void;
  private readonly now: () => number;
  private readonly imageDir: string;

  constructor(private options: DraftStoreOptions) {
    this.delayMs = options.delayMs ?? 800;
    this.write = options.write ?? writePrivateAtomic;
    this.now = options.now ?? Date.now;
    this.imageDir = options.imageDir ?? path.join(path.dirname(options.file), "draft-images");
    const stored = readStateFile(options.file, (data) => {
      const value: unknown = JSON.parse(data.toString("utf8"));
      if (!isObject(value) || !isObject(value.drafts)) throw new Error("草稿结构无效");
      return value.drafts as Record<string, unknown>;
    });
    for (const [id, entry] of Object.entries(stored ?? {})) {
      if (!isObject(entry) || typeof entry.text !== "string" || typeof entry.at !== "number") continue;
      const images = typeof entry.images === "string" && IMAGE_FILE.test(entry.images) ? entry.images : undefined;
      if (entry.text || images) this.drafts.set(id, { text: entry.text.slice(0, DRAFT_MAX_CHARS), at: entry.at, ...(images ? { images } : {}) });
    }
    this.removeStrayImages();
  }

  get(id: string): string {
    return this.drafts.get(id)?.text ?? "";
  }

  /** An empty text removes the draft (the message was sent, or the box cleared), unless it still has images. */
  set(id: string, text: string): void {
    if (typeof id !== "string" || !id || typeof text !== "string") return;
    const value = text.slice(0, DRAFT_MAX_CHARS);
    const entry = this.drafts.get(id);
    if (!value.trim()) {
      if (!entry?.text) return;
      if (entry.images) { entry.text = ""; this.schedule(); } else this.delete(id);
      return;
    }
    if (entry?.text === value) return;
    this.put(id, { ...entry, text: value, at: this.now() });
  }

  /** Issue #83: the images waiting in a draft's composer (nothing when they cannot be read back). */
  getImages(id: string): Buffer[] {
    const name = this.drafts.get(id)?.images;
    if (!name) return [];
    try {
      const value: unknown = JSON.parse(fs.readFileSync(path.join(this.imageDir, name), "utf8"));
      if (!isObject(value) || !Array.isArray(value.images)) return [];
      return value.images.filter((b): b is string => typeof b === "string").slice(0, MAX_USER_IMAGES).map(b => Buffer.from(b, "base64"));
    } catch { return []; }
  }

  /** Issue #83: no images removes them (sent, or all removed). Within the limits of one message, or refused. */
  setImages(id: string, images: Uint8Array[]): void {
    if (typeof id !== "string" || !id || !Array.isArray(images) || !images.every(i => i instanceof Uint8Array)) return;
    const entry = this.drafts.get(id);
    if (!images.length) {
      if (!entry?.images) return;
      this.removeImageFile(entry.images);
      delete entry.images;
      if (!entry.text) this.drafts.delete(id);
      this.schedule();
      return;
    }
    if (images.length > MAX_USER_IMAGES || images.reduce((n, i) => n + i.byteLength, 0) > MAX_USER_IMAGE_TOTAL_BYTES) throw new Error("草稿里的图片超出一条消息的上限");
    const name = createHash("sha256").update(id).digest("hex").slice(0, 32) + ".json";
    writePrivateAtomic(path.join(this.imageDir, name), JSON.stringify({ id, images: images.map(i => Buffer.from(i).toString("base64")) }));
    if (entry?.images && entry.images !== name) this.removeImageFile(entry.images);
    this.put(id, { text: entry?.text ?? "", at: this.now(), images: name });
    const withImages = [...this.drafts].filter(([, e]) => e.images);
    for (const [other] of withImages.slice(0, Math.max(0, withImages.length - DRAFT_MAX_IMAGE_SETS))) this.setImages(other, []);
  }

  delete(id: string): void {
    const entry = this.drafts.get(id);
    if (!entry) return;
    if (entry.images) this.removeImageFile(entry.images);
    this.drafts.delete(id);
    this.schedule();
  }

  private put(id: string, entry: Entry) {
    this.drafts.delete(id); // re-insert so the newest are kept when trimming
    this.drafts.set(id, entry);
    while (this.drafts.size > DRAFT_MAX_SESSIONS) this.delete(this.drafts.keys().next().value!);
    this.schedule();
  }

  private removeImageFile(name: string) {
    try { fs.unlinkSync(path.join(this.imageDir, name)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("未能删除草稿图片"); }
  }

  /** Image files no draft points to (a write that the list never recorded, or a list that was lost). */
  private removeStrayImages() {
    let names: string[];
    try { names = fs.readdirSync(this.imageDir); } catch { return; }
    const used = new Set([...this.drafts.values()].map(e => e.images));
    for (const name of names) if (IMAGE_FILE.test(name) && !used.has(name)) this.removeImageFile(name);
  }

  /** A new session gets its server ID after connecting: move its draft along. */
  rename(from: string, to: string): void {
    if (from === to) return;
    const entry = this.drafts.get(from);
    if (!entry) return;
    this.drafts.delete(from);
    this.drafts.set(to, entry);
    this.schedule();
  }

  /** Write now if anything changed. A failed write keeps the drafts in memory and is tried again on the next change. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      this.write(this.options.file, JSON.stringify({ drafts: Object.fromEntries(this.drafts) }));
    } catch {
      this.dirty = true;
      console.error("未能保存输入框草稿，内容仍在内存里");
    }
  }

  private schedule() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.delayMs);
    this.timer.unref?.();
  }
}
