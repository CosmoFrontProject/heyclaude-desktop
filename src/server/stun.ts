import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";

const cookie = 0x2112a442;
export function bindingRequest(transaction = randomBytes(12)): Buffer {
  if (transaction.length !== 12) throw new Error("事务标识长度无效");
  const packet = Buffer.alloc(20);
  packet.writeUInt16BE(1); packet.writeUInt32BE(cookie, 4); transaction.copy(packet, 8);
  return packet;
}

export function mappedAddress(packet: Buffer, request: Buffer) {
  if (packet.length < 20 || packet.readUInt16BE() !== 0x101 || packet.readUInt16BE(2) !== packet.length - 20
    || packet.length % 4 || !packet.subarray(4, 20).equals(request.subarray(4, 20))) return null;
  for (let offset = 20; offset + 4 <= packet.length;) {
    const type = packet.readUInt16BE(offset), size = packet.readUInt16BE(offset + 2);
    const start = offset + 4;
    if (start + size > packet.length) return null;
    if (type === 0x20) {
      const family = packet[start + 1];
      if (!(family === 1 && size === 8 || family === 2 && size === 20)) return null;
      const bytes = Buffer.from(packet.subarray(start + 4, start + size));
      for (let index = 0; index < bytes.length; index++) bytes[index] ^= request[4 + index];
      const ip = family === 1 ? bytes.join(".") : new URL(`http://[${bytes.toString("hex").match(/.{4}/g)!.join(":")}]/`).hostname.slice(1, -1);
      return { ip, port: packet.readUInt16BE(start + 2) ^ (cookie >>> 16) };
    }
    offset = start + Math.ceil(size / 4) * 4;
  }
  return null;
}

export async function stun(host: string, port: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = createSocket("udp4"), request = bindingRequest();
  let retry: ReturnType<typeof setInterval> | undefined;
  const abort = () => socket.emit("error", new Error("超时"));
  try {
    return await new Promise<{ ip: string; port: number }>((resolve, reject) => {
      socket.on("error", reject);
      signal.addEventListener("abort", abort, { once: true });
      socket.on("message", packet => { const result = mappedAddress(packet, request); if (result) resolve(result); });
      socket.connect(port, host, () => {
        if (signal.aborted) return;
        socket.send(request); retry = setInterval(() => socket.send(request), 1000);
      });
    });
  } finally { clearInterval(retry); signal.removeEventListener("abort", abort); socket.close(); }
}
