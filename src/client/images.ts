import type { ImageMimeType } from "../protocol.js";

export interface ImageInfo { mimeType: ImageMimeType; width?: number; height?: number }

/** Header sniffing only: never trust a filename extension, and never decode pixel data. */
export function imageInfo(data: Buffer): ImageInfo | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return dimensions("image/png", data.length >= 24 && data.toString("ascii", 12, 16) === "IHDR"
      ? [data.readUInt32BE(16), data.readUInt32BE(20)] : undefined);
  }
  const gif = data.toString("ascii", 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") {
    return dimensions("image/gif", data.length >= 10 ? [data.readUInt16LE(6), data.readUInt16LE(8)] : undefined);
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    let offset = 2;
    while (offset + 3 < data.length) {
      if (data[offset++] !== 0xff) break;
      while (data[offset] === 0xff) offset++;
      const marker = data[offset++];
      if (marker === undefined || marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > data.length) break;
      const size = data.readUInt16BE(offset);
      if (size < 2 || offset + size > data.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && size >= 7) {
        return dimensions("image/jpeg", [data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)]);
      }
      offset += size;
    }
    return { mimeType: "image/jpeg" };
  }
  if (data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") {
    for (let offset = 12; offset + 8 <= data.length;) {
      const kind = data.toString("ascii", offset, offset + 4), size = data.readUInt32LE(offset + 4), start = offset + 8;
      if (kind === "VP8X" && size >= 10 && start + 10 <= data.length) {
        return dimensions("image/webp", [1 + data.readUIntLE(start + 4, 3), 1 + data.readUIntLE(start + 7, 3)]);
      }
      if (kind === "VP8L" && size >= 5 && start + 5 <= data.length && data[start] === 0x2f) {
        const bits = data.readUInt32LE(start + 1);
        return dimensions("image/webp", [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]);
      }
      if (kind === "VP8 " && size >= 10 && start + 10 <= data.length && data.subarray(start + 3, start + 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
        return dimensions("image/webp", [data.readUInt16LE(start + 6) & 0x3fff, data.readUInt16LE(start + 8) & 0x3fff]);
      }
      offset = start + size + (size % 2);
    }
    return { mimeType: "image/webp" };
  }
  return undefined;
}

function dimensions(mimeType: ImageMimeType, size?: [number, number]): ImageInfo {
  return size?.every((value) => value > 0) ? { mimeType, width: size[0], height: size[1] } : { mimeType };
}
