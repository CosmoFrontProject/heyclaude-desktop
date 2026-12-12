import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { readStateFile, writePrivateAtomic } from "../state-files";
import type { MobileDevice } from "../../shared/types";

type Entry = MobileDevice & { tokenHash: string };
const hash = (token: string) => createHash("sha256").update(token).digest();

export class Devices {
  private file: string;
  private entries: Entry[];
  constructor(directory: string, private now = Date.now) {
    this.file = path.join(directory, "mobile-devices.json");
    this.entries = readStateFile(this.file, bytes => {
      const list = JSON.parse(bytes.toString());
      if (!Array.isArray(list) || !list.every(d => d && typeof d.deviceId === "string" && typeof d.name === "string"
        && Number.isFinite(d.createdAt) && typeof d.tokenHash === "string" && /^[a-f0-9]{64}$/.test(d.tokenHash)
        && (d.lastSeenAt === undefined || Number.isFinite(d.lastSeenAt))
        && (d.lastAddress === undefined || typeof d.lastAddress === "string"))) throw new Error("设备记录无效");
      return list.map(({ deviceId, name, tokenHash, createdAt, lastSeenAt, lastAddress }) => ({ deviceId, name, tokenHash, createdAt, lastSeenAt, lastAddress }));
    }) ?? [];
  }
  list(): MobileDevice[] { return this.entries.map(({ tokenHash, ...device }) => device); }
  private save(entries: Entry[]) {
    writePrivateAtomic(this.file, JSON.stringify(entries));
    this.entries = entries;
  }
  add(name: string) {
    const deviceId = randomBytes(12).toString("base64url");
    const token = randomBytes(32).toString("base64url");
    this.save([...this.entries, { deviceId, name, tokenHash: hash(token).toString("hex"), createdAt: this.now() }]);
    return { deviceId, token };
  }
  authenticate(deviceId: unknown, token: unknown, address: string) {
    const entry = this.entries.find(d => d.deviceId === deviceId);
    if (!entry || typeof token !== "string" || token.length !== 43 || !timingSafeEqual(hash(token), Buffer.from(entry.tokenHash, "hex"))) return false;
    this.save(this.entries.map(d => d === entry ? { ...entry, lastSeenAt: this.now(), lastAddress: address } : d));
    return true;
  }
  revoke(id: string) { this.save(this.entries.filter(d => d.deviceId !== id)); }
}
