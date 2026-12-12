// Issue #72 E: undo restores the file as it was before that call. When the file changed after the call (a later edit,
// the user's editor, a command), the main process changes nothing and says so; the user decides whether to go on.
export const UNDO_CHANGED_TEXT = "这个文件在那次修改之后又被改过（后来的编辑、你在编辑器里的修改或命令）。撤销会把它恢复到那次修改之前，之后的改动也会一起丢掉。仍要撤销吗？";

export async function undoChange(toolId: string, sessionId?: string, confirm: (text: string) => boolean = (text) => window.confirm(text)): Promise<void> {
  const api = window.heyclaude;
  const result = await api.undo(toolId, sessionId);
  if (result && result.changedSince && confirm(UNDO_CHANGED_TEXT)) await api.undo(toolId, sessionId, true);
}
