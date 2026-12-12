// Images too large to send are shrunk in the composer instead of refused: re-encoded (JPEG when opaque, WebP when the
// picture has transparency) and, if still too large, scaled down until they fit. Animated GIFs are left alone (a
// canvas keeps only their first frame). The main process still checks every image when the message is sent.
import { MAX_IMAGE_BYTES, MAX_IMAGE_SOURCE_BYTES, MAX_USER_IMAGE_TOTAL_BYTES } from "../../../../src/limits";

/** Re-encoded images are at most this many pixels on the long edge: Claude scales larger ones down on its side anyway. */
export const FIT_MAX_EDGE = 4096;
/** Below this much room left in the message, fitting one more image is not worth trying. */
const MIN_FIT_TARGET = 64 * 1024;
const QUALITY = 0.85;
const ATTEMPTS = 6;

export const MIB = (bytes: number) => `${Math.round(bytes / 1024 / 1024 * 100) / 100} MiB`;

/**
 * What to do with an image of `size` bytes when `used` bytes of images are already attached: keep it as it is, fit it
 * into `target` bytes, or refuse it with a reason.
 */
export function fitDecision(size: number, mimeType: string, used: number): { keep: true } | { target: number } | { problem: string } {
  const room = MAX_USER_IMAGE_TOTAL_BYTES - used;
  if (size <= MAX_IMAGE_BYTES && size <= room) return { keep: true };
  if (size > MAX_IMAGE_SOURCE_BYTES) return { problem: `图片太大（${MIB(size)}），超过 ${MIB(MAX_IMAGE_SOURCE_BYTES)}，没有压缩` };
  if (mimeType === "image/gif") return { problem: `动图 GIF 不压缩（${MIB(size)}），每张最多 ${MIB(MAX_IMAGE_BYTES)}` };
  const target = Math.min(MAX_IMAGE_BYTES, room);
  if (target < MIN_FIT_TARGET) return { problem: `一条消息里的图片加起来最多 ${MIB(MAX_USER_IMAGE_TOTAL_BYTES)}` };
  return { target };
}

/** A decoded picture the fitting loop can encode at any size. */
export interface LoadedImage {
  width: number; height: number; hasAlpha: boolean;
  encode(width: number, height: number, type: "image/jpeg" | "image/webp", quality: number): Promise<Blob>;
  close(): void;
}
export type ImageLoader = (file: Blob, mimeType: string) => Promise<LoadedImage>;

export interface FittedImage { blob: Blob; mimeType: string; width: number; height: number }

/** The image re-encoded (and scaled down as needed) to at most `target` bytes, or undefined when it does not get there. */
export async function fitImage(file: Blob, mimeType: string, target: number, load: ImageLoader = loadInBrowser): Promise<FittedImage | undefined> {
  const image = await load(file, mimeType);
  try {
    const type = image.hasAlpha ? "image/webp" : "image/jpeg";
    let scale = Math.min(1, FIT_MAX_EDGE / Math.max(image.width, image.height, 1));
    for (let i = 0; i < ATTEMPTS; i++) {
      const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
      const blob = await image.encode(width, height, type, QUALITY);
      // A browser that cannot write WebP falls back to PNG: still a type Claude takes.
      const written = ["image/jpeg", "image/webp", "image/png"].includes(blob.type) ? blob.type : type;
      if (blob.size <= target) return { blob, mimeType: written, width, height };
      // Bytes grow roughly with the pixel count: aim a little under the target.
      scale *= Math.min(0.9, Math.sqrt(target / blob.size) * 0.95);
    }
    return undefined;
  } finally { image.close(); }
}

/** Decodes with the browser (EXIF orientation applied) and encodes on an offscreen canvas. */
const loadInBrowser: ImageLoader = async (file, mimeType) => {
  const bitmap = await createImageBitmap(file);
  const canvas = (width: number, height: number) => {
    const c = new OffscreenCanvas(width, height);
    const context = c.getContext("2d");
    if (!context) throw new Error("无法压缩图片");
    return { c, context };
  };
  let hasAlpha = false;
  if (mimeType !== "image/jpeg") {
    // A small copy is enough to tell: any pixel that is not fully opaque keeps the alpha channel (WebP).
    const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height, 1));
    const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
    const { context } = canvas(w, h);
    context.drawImage(bitmap, 0, 0, w, h);
    const data = context.getImageData(0, 0, w, h).data;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 255) { hasAlpha = true; break; }
  }
  return {
    width: bitmap.width, height: bitmap.height, hasAlpha,
    async encode(width, height, type, quality) {
      const { c, context } = canvas(width, height);
      if (type === "image/jpeg") { context.fillStyle = "#fff"; context.fillRect(0, 0, width, height); }
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, width, height);
      return c.convertToBlob({ type, quality });
    },
    close: () => bitmap.close(),
  };
};
