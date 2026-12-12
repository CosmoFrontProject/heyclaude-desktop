export const levels = ["一致", "提示", "警告", "严重"] as const;
export type CheckLevel = typeof levels[number];
export interface CheckRow {
  item: string; source: string; value: string; ms: number; ok: boolean; level: CheckLevel; note: string;
}
export interface NetcheckReport {
  checkedAt: string; level: CheckLevel; summary: string; rows: CheckRow[];
}

export async function boundedText(response: Response, limit: number): Promise<string> {
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error("请求失败"); }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0, text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > limit) { await reader.cancel(); throw new Error("响应过大"); }
    text += decoder.decode(value, { stream: true });
  }
}
