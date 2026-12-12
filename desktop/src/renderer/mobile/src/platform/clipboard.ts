export async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); return; } catch { /* 普通局域网 HTTP 没有 Clipboard API。 */ }
  copyWithTextarea(text);
}
export function copyWithTextarea(text: string) {
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.cssText = "position:fixed;left:-9999px;top:0";
  const previous = document.activeElement;
  document.body.append(field);
  try {
    field.select();
    if (!document.execCommand("copy")) throw new Error("复制失败，请长按文字复制");
  } finally {
    field.remove();
    if (previous instanceof HTMLTextAreaElement || previous instanceof HTMLInputElement) previous.focus({ preventScroll: true });
  }
}
