// "添加文件…" in the composer's + menu: the files the user chose in the system's file dialog (opened by the main
// process), sorted the way dropped files are. A file already inside the workspace is referenced by its path; an image
// from outside is sent with the message; any other file from outside is copied into the workspace by the existing
// import ("复制到工作区", workspace-import.ts), which the window asks for right away: choosing the file in the dialog
// was the user's own act. What Claude may read does not widen: nothing outside the workspace is referenced.
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { MAX_IMAGE_SOURCE_BYTES, MAX_USER_IMAGES } from "../../../src/limits";
import { imageInfo } from "../../../src/client/images";
import { assertAllowedPath, type WorkspaceSafetyOptions } from "../../../src/client/workspace-safety";
import type { PickedFiles } from "../shared/types";

/** As many as one import takes (workspace-import.ts). */
export const MAX_PICKED_FILES = 100;
/** The same names the composer treats as images when they are dropped. */
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
const MIB = (bytes: number) => `${Math.round(bytes / 1024 / 1024 * 100) / 100} MiB`;

export async function sortPickedFiles(paths: unknown, workspace: { relative(file: string): Promise<string> },
  safety: Pick<WorkspaceSafetyOptions, "userData" | "home"> = {}): Promise<PickedFiles> {
  if (!Array.isArray(paths) || paths.some((file) => typeof file !== "string" || !path.isAbsolute(file) || file.includes("\0"))) throw new Error("选择的文件无效");
  if (paths.length > MAX_PICKED_FILES) throw new Error(`一次最多添加 ${MAX_PICKED_FILES} 个文件`);
  const picked: PickedFiles = { inside: [], outside: [], images: [], problems: [] };
  let tooMany = false;
  for (const file of [...new Set(paths as string[])]) {
    const name = path.basename(file);
    let inside: string | undefined;
    try { inside = await workspace.relative(file); } catch { /* outside the workspace (or not a regular file) */ }
    if (inside !== undefined) { picked.inside.push(inside); continue; }
    if (!IMAGE_FILE.test(name)) { picked.outside.push(file); continue; }
    // An image from outside goes with the message, as when it is dropped: read here, checked again when it is sent.
    if (picked.images.length >= MAX_USER_IMAGES) { tooMany = true; continue; }
    try {
      try { assertAllowedPath(file, safety); } catch { throw new Error("在应用数据或 heyClaude 配置目录里"); }
      const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stats = await handle.stat();
        if (!stats.isFile()) throw new Error("不是普通文件");
        // Larger than Claude takes is fine here: the composer shrinks it (image-fit.ts) and checks the message's total.
        if (stats.size > MAX_IMAGE_SOURCE_BYTES) throw new Error(`图片太大（${MIB(stats.size)}），超过 ${MIB(MAX_IMAGE_SOURCE_BYTES)}`);
        const bytes = Buffer.alloc(stats.size);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        const data = bytes.subarray(0, bytesRead);
        const info = imageInfo(data);
        if (!info) throw new Error("不是 PNG、JPEG、GIF 或 WebP 图片");
        picked.images.push({ name, mimeType: info.mimeType, bytes: new Uint8Array(data) });
      } finally { await handle.close(); }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason = code === "ELOOP" || code === "EMLINK" ? "是符号链接" : code ? "读不出来" : String((error as Error).message).replace(/。$/, "");
      picked.problems.push(`${name} 没有添加：${reason}。`);
    }
  }
  if (tooMany) picked.problems.push(`一条消息最多带 ${MAX_USER_IMAGES} 张图片，其余的图片没有添加。`);
  return picked;
}
