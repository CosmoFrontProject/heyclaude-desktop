export const windows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
export const fileManager = windows ? "文件资源管理器" : "访达";
export const shortcutLabel = windows ? "Ctrl+" : "⌘";
export const shortcutKey = (event: KeyboardEvent) => windows ? event.ctrlKey && !event.metaKey : event.metaKey && !event.ctrlKey;
