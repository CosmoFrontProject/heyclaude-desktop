// Shared by desktop storage and the local Git executor. The archive name is reserved.
export function serverKey(id: string): string {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || id.toLowerCase() === "_unassigned") {
    throw new Error("服务器标识无效");
  }
  return id;
}
