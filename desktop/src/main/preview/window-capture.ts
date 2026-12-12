// Local UI: a picture of one native window (tool window_screenshot), for programs that draw their own window (a
// desktop app, a Godot / Unity / pygame game). Capture only: nothing is ever sent to another program's window.
//
// Only the window the request names is captured, and the user sees every picture that was sent on its tool card
// (session.ts; when a mode asks first, the card shows the picture and that same picture is sent). Titles of windows that
// did not match never leave this function: they would tell the server what else the user has open.
import { desktopCapturer, systemPreferences } from "electron";
import { SCREENSHOT_MAX_EDGE } from "../../../../src/limits";
import { encodeScreenshot } from "./manager";
import { pickWindow, screenshotSize } from "./support";
import type { WindowCaptureService } from "./types";

const NO_PERMISSION = {
  ok: false as const,
  text: "heyClaude does not have the macOS screen recording permission, so it cannot capture other programs' windows. Tell the user: open System Settings → Privacy & Security → Screen & System Audio Recording, turn on heyClaude (if it is not in the list, add it with the + button), then restart heyClaude. Do not retry until they say it is done.",
  userText: "heyClaude 还没有“屏幕录制”权限，截不到其他程序的窗口。请打开“系统设置 → 隐私与安全性 → 屏幕与系统音频录制”，打开 heyClaude（列表里没有就点“+”添加），然后重启 heyClaude。",
};

const screenAccess = () => process.platform === "darwin" ? systemPreferences.getMediaAccessStatus("screen") : "granted";

export const captureWindow: WindowCaptureService = async (title) => {
  // Asked even when macOS already reports "denied": that is also what it reports for an app that never asked, and only
  // a real request makes macOS show its prompt and put the app in the Screen Recording list for the user to turn on
  // (2026-12-08: without the request there was no entry to turn on). A request that was already refused asks nothing.
  let sources: Electron.DesktopCapturerSource[];
  try {
    sources = await desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: SCREENSHOT_MAX_EDGE, height: SCREENSHOT_MAX_EDGE }, fetchWindowIcons: false });
  } catch (error) {
    // Without the permission the request itself fails on current macOS.
    if (screenAccess() !== "granted") return NO_PERMISSION;
    return { ok: false, text: `Could not list the windows on this computer: ${String((error as Error)?.message ?? error)}` };
  }
  // Until the user allows it (and restarts the app) other programs' windows stay invisible.
  if (screenAccess() !== "granted") return NO_PERMISSION;
  const { window, matches } = pickWindow(sources, title);
  if (!window) {
    return { ok: false, text: `No window title contains ${JSON.stringify(title)} (${sources.length} window${sources.length === 1 ? " is" : "s are"} open; their titles are not listed). Check that the program is running and its window is not minimised, or ask the user for the exact window title.`,
      userText: `没有找到标题包含“${title}”的窗口。` };
  }
  const size = window.thumbnail.getSize();
  if (window.thumbnail.isEmpty() || !size.width || !size.height) {
    return { ok: false, text: `The window "${window.name}" could not be captured: it is minimised, on another desktop or has not drawn yet. Ask the user to bring it on screen.`,
      userText: `窗口“${window.name}”截不到：可能已最小化或在别的桌面上。` };
  }
  const fitted = screenshotSize(size.width, size.height);
  const { bytes, mimeType, width, height } = encodeScreenshot(window.thumbnail, fitted.width, fitted.height);
  return { ok: true, capture: { data: bytes, mimeType, width: width ?? fitted.width, height: height ?? fitted.height, title: window.name, matches } };
};
