import type { PairResponse } from "../../../../shared/mobile-protocol";

export type Device = Pick<PairResponse, "deviceId" | "token">;
export type DeviceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const key = "heyclaude.device";

export function readDevice(storage: DeviceStorage): Device | undefined {
  try {
    const d = JSON.parse(storage.getItem(key) ?? "null");
    if (typeof d?.deviceId === "string" && d.deviceId && typeof d.token === "string" && d.token)
      return { deviceId: d.deviceId, token: d.token };
  } catch { /* 浏览器禁用存储或记录损坏时，回到配对页。 */ }
}
export function writeDevice(storage: DeviceStorage, { deviceId, token }: Device) {
  try { storage.setItem(key, JSON.stringify({ deviceId, token })); }
  catch { throw new Error("无法保存配对，请允许此网站使用本机存储"); }
}
export function clearDevice(storage: DeviceStorage) { storage.removeItem(key); }
