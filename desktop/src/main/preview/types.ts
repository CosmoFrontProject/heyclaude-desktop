// Local UI (ClientCapabilities.localUi): what a session needs from the preview browser and the window capture. No
// Electron here: session.ts takes these through SessionServices, and its tests pass fakes.
import type { ImageMimeType, LocalUiTool, ToolResult } from "../../../../src/protocol";

export type PreviewTool = Exclude<LocalUiTool, "window_screenshot">;

export interface PreviewState { url: string; host: string }

/** One conversation's preview window. Nothing exists until preview_open runs. */
export interface PreviewHandle {
  /**
   * allowPrivateHost (preview_open only): a private-network host the user approved for this conversation. This
   * computer's own addresses need none (net-policy.ts).
   */
  run(name: PreviewTool, input: Record<string, unknown>, options?: { allowPrivateHost?: string; signal?: AbortSignal }): Promise<ToolResult>;
  state(): PreviewState | undefined;
  /** The user's own action: bring the window to the front. */
  show(): void;
  close(): void;
}

export type PreviewFactory = (options: { title: () => string; changed: () => void }) => PreviewHandle;

export interface WindowCapture {
  data: Buffer; mimeType: ImageMimeType; width: number; height: number;
  /** The captured window's full title, and how many windows matched the request. */
  title: string; matches: number;
}
/** text: for the model (English); userText: for the card (Chinese), when it differs. */
export type WindowCaptureOutcome = { ok: true; capture: WindowCapture } | { ok: false; text: string; userText?: string };
export type WindowCaptureService = (title: string) => Promise<WindowCaptureOutcome>;
