import type { PairRequest, PairResponse } from "../../../../shared/mobile-protocol";

export function takePairCode(loc: Pick<Location, "hash" | "pathname" | "search">, history: Pick<History, "replaceState" | "state">) {
  const params = new URLSearchParams(loc.hash.slice(1));
  if (!params.has("pair")) return undefined;
  const code = params.get("pair")!;
  history.replaceState(history.state, "", loc.pathname + loc.search);
  return code;
}
export async function pair(code: string, name: string, request: typeof fetch = fetch): Promise<PairResponse> {
  let response: Response;
  try {
    response = await request("/api/pair", { method: "POST", credentials: "omit", redirect: "error",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, name } satisfies PairRequest) });
  } catch { throw new Error("无法连接电脑，请检查网络后重新扫码"); }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.deviceId || !data.token)
    throw new Error(typeof data?.error === "string" && /[\u3400-\u9fff]/.test(data.error) ? data.error : "配对失败，请在电脑上重新显示二维码");
  return data;
}
export function defaultDeviceName(ua: string) {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : "手机";
  const browser = /Edg/.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "浏览器";
  return os + " " + browser;
}
