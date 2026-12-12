export const DEFAULT_MAX_RUNNING = 4;
export const MAX_RUNNING = 16;

export function validRunLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_RUNNING;
}
