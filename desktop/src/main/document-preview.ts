// File preview of Word, Excel and PowerPoint files: the side pane shows the text and tables that read_file extracts
// (the same code, src/client/documents.ts, in its worker thread), as Markdown. The path is checked like every other
// preview (WorkspaceFiles.describe) and the file is opened without following a link swapped in after the check.
// PDFs are not handled here: they open in Chromium's own viewer (file-preview.ts).
import { constants, promises as fs } from "node:fs";
import { documentKind, documentSignature, extractDocument, MAX_DOCUMENT_FILE_BYTES } from "../../../src/client/documents";
import { readBytes } from "../../../src/client/file-safety";
import type { DocumentPreview } from "../shared/types";
import type { WorkspaceFiles } from "./workspace-files";

/** Text shown at most, as for Markdown and source files (512 KiB); the rest is cut with a line that says so. */
export const MAX_DOCUMENT_PREVIEW_CHARS = 512 * 1024;

export function previewDocumentKind(file: string): DocumentPreview["kind"] | undefined {
  const kind = documentKind(file);
  return kind === "pdf" ? undefined : kind;
}

export async function previewDocument(files: Pick<WorkspaceFiles, "describe">, input: string, extract: typeof extractDocument = extractDocument): Promise<DocumentPreview> {
  const kind = previewDocumentKind(String(input));
  if (!kind) throw new Error("这种文件不能预览");
  const info = await files.describe(input);
  const tooLarge = () => new Error(`文件太大（超过 ${MAX_DOCUMENT_FILE_BYTES / 1024 / 1024} MB），不预览`);
  if (info.size > MAX_DOCUMENT_FILE_BYTES) throw tooLarge();
  let bytes: Buffer;
  const handle = await fs.open(info.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("只能查看普通文件");
    if (stat.size > MAX_DOCUMENT_FILE_BYTES) throw tooLarge();
    bytes = await readBytes(handle, stat.size);
  } finally { await handle.close(); }
  const signature = documentSignature(kind, bytes.subarray(0, 1024));
  if (signature === "protected") throw new Error("这个文件有密码保护，或是旧版 Office 格式，不能预览");
  if (!signature) throw new Error("文件内容不是 Office 文档，不能预览");
  const document = await extract(bytes, kind, { preview: true, limits: { maxTextChars: MAX_DOCUMENT_PREVIEW_CHARS } });
  return { kind, path: info.path, size: bytes.length, content: document.text, count: document.count, truncated: document.truncated };
}
