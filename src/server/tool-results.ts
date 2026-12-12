import type { ToolResult, ToolResultContentBlock } from "../protocol.js";
import { MAX_READ_IMAGE_BYTES, MAX_RESULT_BYTES, MAX_RESULT_CHARS } from "../limits.js";
import { imageInfo } from "../client/images.js";

type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Old clients only send text. Image metadata is local display data, not part of MCP image content. */
export function toMcpToolResult(result: ToolResult): { content: McpContent[]; isError?: boolean } {
  if (result.content === undefined) return { content: [{ type: "text", text: result.text }], isError: result.isError };
  const invalid = () => ({ content: [{ type: "text" as const, text: "Invalid tool result content; image content was not forwarded." }], isError: true });
  if (!Array.isArray(result.content) || !result.content.length || result.content.length > 10) return invalid();
  const content: McpContent[] = [];
  let textChars = 0, textBytes = 0, images = 0;
  for (const raw of result.content as ToolResultContentBlock[]) {
    if (!raw || typeof raw !== "object") return invalid();
    if (raw.type === "text" && typeof raw.text === "string") {
      textChars += raw.text.length; textBytes += Buffer.byteLength(raw.text);
      if (textChars > MAX_RESULT_CHARS || textBytes > MAX_RESULT_BYTES) return invalid();
      content.push({ type: "text", text: raw.text });
    } else if (raw.type === "image" && typeof raw.data === "string") {
      // One read_file returns one image. Bound encoded length before decoding anything from the wire. Claude Code shrinks
      // it to the model's limits before the API (see MAX_READ_IMAGE_BYTES), so the API's own 5 MB cap does not apply here.
      if (++images > 1 || raw.data.length > Math.ceil(MAX_READ_IMAGE_BYTES / 3) * 4 || (raw.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw.data))) return invalid();
      const bytes = Buffer.from(raw.data, "base64");
      if (!bytes.length || bytes.length > MAX_READ_IMAGE_BYTES || bytes.toString("base64") !== raw.data || imageInfo(bytes)?.mimeType !== raw.mimeType) return invalid();
      content.push({ type: "image", data: raw.data, mimeType: raw.mimeType });
    } else return invalid();
  }
  return { content, isError: result.isError };
}
