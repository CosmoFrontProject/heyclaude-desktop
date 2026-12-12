// Images the user pastes or drops into a message (issue #21). The desktop app builds them from bytes the user gave
// it; the server checks them again before they reach Claude Code. Neither side trusts a file name or a MIME type:
// the type comes from the file header, and the bytes are never decoded into pixels.
import { MAX_IMAGE_BYTES, MAX_USER_IMAGES, MAX_USER_IMAGE_TOTAL_BYTES } from "./limits.js";
import { imageInfo } from "./client/images.js";
import type { UserImageBlock } from "./protocol.js";

const MIB = (bytes: number) => `${Math.round(bytes / 1024 / 1024 * 100) / 100} MiB`;

/** One image from bytes, or a Chinese error saying why it cannot be sent. */
export function userImageFromBytes(bytes: Uint8Array): UserImageBlock {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!data.length) throw new Error("图片是空的");
  const info = imageInfo(data);
  if (!info) throw new Error("只能发送 PNG、JPEG、GIF 或 WebP 图片");
  if (data.length > MAX_IMAGE_BYTES) throw new Error(`图片太大（${MIB(data.length)}），每张最多 ${MIB(MAX_IMAGE_BYTES)}`);
  return { type: "image", data: data.toString("base64"), mimeType: info.mimeType,
    ...(info.width && info.height ? { width: info.width, height: info.height } : {}) };
}

/** The limits for one message, checked on the client before sending. */
export function checkImageCount(count: number, totalBytes: number) {
  if (count > MAX_USER_IMAGES) throw new Error(`一条消息最多带 ${MAX_USER_IMAGES} 张图片`);
  if (totalBytes > MAX_USER_IMAGE_TOTAL_BYTES) throw new Error(`一条消息里的图片加起来最多 ${MIB(MAX_USER_IMAGE_TOTAL_BYTES)}`);
}

/**
 * The server's check of `user_message.content`: at most MAX_USER_IMAGES images, each canonical base64 within
 * MAX_IMAGE_BYTES whose header matches its mimeType, together within MAX_USER_IMAGE_TOTAL_BYTES. The encoded length is
 * bounded before anything is decoded. Returns undefined for anything else (the message is then refused, not trimmed).
 */
export function checkUserImages(raw: unknown): Array<{ data: string; mimeType: UserImageBlock["mimeType"] }> | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_USER_IMAGES) return undefined;
  const out: Array<{ data: string; mimeType: UserImageBlock["mimeType"] }> = [];
  let total = 0;
  for (const block of raw as unknown[]) {
    if (!block || typeof block !== "object") return undefined;
    const { type, data, mimeType } = block as Record<string, unknown>;
    if (type !== "image" || typeof data !== "string" || typeof mimeType !== "string") return undefined;
    if (!data.length || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return undefined;
    const bytes = Buffer.from(data, "base64");
    total += bytes.length;
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || total > MAX_USER_IMAGE_TOTAL_BYTES || bytes.toString("base64") !== data
      || imageInfo(bytes)?.mimeType !== mimeType) return undefined;
    out.push({ data, mimeType: mimeType as UserImageBlock["mimeType"] });
  }
  return out;
}
