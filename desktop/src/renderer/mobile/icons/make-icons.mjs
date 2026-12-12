import { writeFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";

function chunk(type, data) {
  const bytes = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(bytes));
  return Buffer.concat([length, bytes, checksum]);
}
// 八道圆头笔画均在可遮罩的中心区域内，边缘以像素覆盖率混色。
for (const size of [180, 192, 512]) {
  const stride = size * 3 + 1;
  const pixels = Buffer.alloc(size * stride);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = x + 0.5 - size / 2, dy = y + 0.5 - size / 2;
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4;
    const length = Math.max(0, Math.min(size * 0.245, dx * Math.cos(angle) + dy * Math.sin(angle)));
    const distance = Math.hypot(dx - length * Math.cos(angle), dy - length * Math.sin(angle));
    const cover = Math.max(0, Math.min(1, size * 0.025 + 0.5 - distance));
    [164, 83, 57].forEach((v, i) => { pixels[y * stride + 1 + x * 3 + i] = Math.round(v + cover * (250 - v)); });
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 2;
  writeFileSync(new URL(size + ".png", import.meta.url), Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)),
  ]));
}
