import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DesktopFrame, SessionSnapshot } from "../src/shared/mobile-protocol";
import { MobileClient } from "../src/renderer/mobile/src/net/client";
import { Backoff } from "../src/renderer/mobile/src/net/backoff";
import { writeDevice, readDevice } from "../src/renderer/mobile/src/net/device";
import { Controller } from "../src/renderer/mobile/src/state/controller";

class Socket {
  readyState = 1;
  frames: string[] = [];
  onopen?: () => void;
  onclose?: (e: { code: number }) => void;
  onmessage?: (e: { data: string }) => void;
  send(s: string) { this.frames.push(s); }
  close() { this.readyState = 3; }
  receive(f: DesktopFrame) { this.onmessage?.({ data: JSON.stringify(f) }); }
}
const ready: DesktopFrame = { type: "ready", desktop: { name: "", appVersion: "", protocol: 1 }, servers: [], sessions: [] };
function setup() {
  const sockets: Socket[] = [], urls: string[] = [];
  const timers = new Map<number, { fn(): void; ms: number }>();
  let seq = 0, reloads = 0, value: string | null = null;
  const storage = { getItem: () => value, setItem: (_: string, next: string) => { value = next; }, removeItem: () => { value = null; } };
  const device = { deviceId: "device", token: randomUUID() };
  writeDevice(storage, device);
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as const });
  const client = new MobileClient({ socket: url => { const ws = new Socket(); sockets.push(ws); urls.push(url); return ws as unknown as WebSocket; },
    storage, doc, online: doc, location: { host: "example.test", protocol: "https:" }, reload: () => { reloads++; },
    later: (fn, ms) => { timers.set(++seq, { fn, ms }); return seq; }, cancel: id => { timers.delete(id); }, backoff: new Backoff(() => .5) });
  const tick = (ms: number) => {
    const next = [...timers].find(([, task]) => task.ms === ms);
    assert.ok(next); timers.delete(next[0]); next[1].fn();
  };
  return { client, sockets, urls, device, storage, timers, doc, tick, reloads: () => reloads };
}
test("认证只出现在首帧，按调用编号收结果，断线拒绝所有等待者", async () => {
  const { client, sockets, device, urls } = setup();
  client.start(); const ws = sockets[0]; ws.onopen!();
  assert.ok(urls[0] === "wss://example.test/ws" && ws.frames.length === 1);
  const frame = JSON.parse(ws.frames[0]); assert.ok(frame.type === "auth" && frame.token === device.token);
  ws.receive(ready);
  const first = client.call("sessions.list", {}), second = client.call("session.open", { key: "k" });
  const ids = ws.frames.slice(1).map(s => JSON.parse(s).id);
  assert.ok(ids[1] > ids[0] && ws.frames.slice(1).every(s => !s.includes(device.token)));
  ws.receive({ type: "result", id: ids[1], ok: false, error: { code: "changed", message: "已变更" } });
  ws.receive({ type: "result", id: ids[0], ok: true, value: { sessions: [], servers: [] } });
  await assert.rejects(second, { code: "changed" }); assert.deepEqual(await first, { sessions: [], servers: [] });
  const waiting = client.call("session.interrupt", { key: "k" }); ws.onclose!({ code: 1006 });
  await assert.rejects(waiting, { code: "disconnected" });
});
test("撤销或 4401 清配对并停止重连", () => {
  for (const revoked of [true, false]) {
    const { client, sockets, storage, timers, doc } = setup(); client.start();
    if (revoked) sockets[0].receive({ type: "event", event: { type: "revoked" } }); else sockets[0].onclose!({ code: 4401 });
    assert.equal(client.state.kind, "unauthorized"); assert.ok(!readDevice(storage)); assert.equal(timers.size, 0);
    doc.dispatchEvent(new Event("online")); assert.equal(sockets.length, 1);
  }
});
test("退避翻倍封顶，恢复后重置，协议不符只刷新一次", () => {
  const { client, sockets, tick, reloads } = setup(); client.start();
  for (const delay of [1000,2000,4000,8000,15000,15000]) { sockets.at(-1)!.onclose!({ code: 4426 }); tick(delay); }
  assert.equal(reloads(), 1); sockets.at(-1)!.receive(ready); sockets.at(-1)!.onclose!({ code: 4403 });
  assert.deepEqual(client.state, { kind: "disabled", inMs: 1000 }); tick(1000);
});
test("心跳续期、45 秒无帧重连、前台探活、网络恢复立即重连", () => {
  const { client, sockets, doc, timers, tick } = setup(); client.start();
  sockets[0].receive(ready); const before = [...timers.keys()][0]; sockets[0].receive({ type: "tick" });
  assert.ok(!timers.has(before));
  doc.dispatchEvent(new Event("visibilitychange")); assert.ok(JSON.parse(sockets[0].frames.at(-1)!).method === "sessions.list");
  tick(45000); assert.equal(client.state.kind, "reconnecting"); doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(sockets.length, 2); sockets[1].onclose!({ code: 4400 }); doc.dispatchEvent(new Event("online")); assert.equal(sockets.length, 3);
});
test("重连后控制器按原键重新关注，用完整快照覆盖过期内容", async () => {
  const { client, sockets, tick } = setup();
  const controller = new Controller(client, () => assert.fail("恢复失败")); controller.start(); sockets[0].receive(ready);
  const snapshot: SessionSnapshot = { key: "k", meta: { id: "k", workspace: "", title: "", model: "", createdAt: 0, updatedAt: 0 },
    live: true, serverId: "s", aux: { tasks: [] }, status: "ready", items: [{ kind: "notice", id: "old", message: "" }] };
  const opening = controller.openSession("k"); await Promise.resolve();
  sockets[0].receive({ type: "result", id: JSON.parse(sockets[0].frames.at(-1)!).id, ok: true, value: snapshot }); await opening;
  sockets[0].onclose!({ code: 1006 }); assert.equal(controller.store.getState().view?.stale, true);
  tick(1000); sockets[1].receive(ready); await Promise.resolve();
  const frame = JSON.parse(sockets[1].frames.at(-1)!); assert.ok(frame.method === "session.open" && frame.params.key === "k");
  sockets[1].receive({ type: "result", id: frame.id, ok: true, value: { ...snapshot, items: [] } });
  await new Promise(r => setImmediate(r));
  assert.equal(controller.store.getState().view?.snapshot.items.length, 0);
  assert.ok(!controller.store.getState().view?.stale); controller.stop();
});
test("保存记录发送期间回到前台，发送和重新关注都使用继续后的键", async () => {
  const { client, sockets, doc } = setup();
  const controller = new Controller(client, () => assert.fail("会话操作失败"));
  controller.start();
  const ws = sockets[0];
  ws.receive(ready);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const calls = () => ws.frames.map(s => JSON.parse(s)).filter(f => f.type === "call");
  const answer = (id: number, value?: unknown) => ws.receive({ type: "result", id, ok: true, value });
  const saved: SessionSnapshot = { key: "record", serverId: "srv", meta: { id: "record", workspace: "", title: "", model: "", createdAt: 0, updatedAt: 0 },
    live: false, resumable: true, status: "closed", aux: { tasks: [] }, items: [] };
  const opened = controller.openSession(saved.key); await flush(); answer(calls().at(-1).id, saved); await opened;
  const sending = controller.send({ key: saved.key, text: "1" }); await flush();
  const resume = calls().at(-1); assert.ok(resume.method === "session.resume");
  doc.dispatchEvent(new Event("visibilitychange"));
  answer(calls().at(-1).id, { servers: [], sessions: [] }); await flush();
  const live: SessionSnapshot = { ...saved, key: "online", live: true, status: "ready", meta: { ...saved.meta, localId: "online" } };
  answer(resume.id, live); await flush();
  const sent = calls().find(f => f.method === "session.send");
  const restored = calls().findLast(f => f.method === "session.open");
  assert.ok(sent?.params.key === live.key && restored?.params.key === live.key);
  answer(sent.id); answer(restored.id, live); await sending; await flush();
  controller.stop();
});
