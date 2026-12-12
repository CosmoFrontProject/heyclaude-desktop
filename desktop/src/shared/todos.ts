import type { TodoItem } from "./types";

const allDone = (todos: TodoItem[]) => todos.every((t) => t.status === "completed");

/**
 * What is left of the task list when a turn ends (owner's report, 2026-11-26: a finished or abandoned list stayed at
 * the end of the conversation). A list with every item done goes away; so does one that a whole successful turn never
 * touched, since the conversation has moved on. A failed or interrupted turn keeps an unfinished list: “继续” picks it
 * up. The "更新了任务清单" rows in the conversation still show every version.
 */
export function todosAfterTurn(todos: TodoItem[], updated: boolean, subtype: string): TodoItem[] {
  if (!todos.length) return todos;
  if (allDone(todos)) return [];
  return !updated && subtype === "success" ? [] : todos;
}

/** A saved list as shown again later: one that was already finished is not brought back. */
export function restoredTodos(todos: TodoItem[] | undefined): TodoItem[] {
  return !todos?.length || allDone(todos) ? [] : todos;
}
