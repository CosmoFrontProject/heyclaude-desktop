import { test } from "node:test";
import assert from "node:assert/strict";
import { RunQueue } from "../src/main/run-queue";

function fixture(limit: number) {
  const sessions = Array.from({ length: 6 }, (_, id) => ({
    id, status: "ready", ahead: undefined as number | undefined,
    queuePositionChanged(ahead: number | undefined) { this.ahead = ahead; },
  }));
  const queue = new RunQueue(() => sessions.filter(s => s.status === "busy").length);
  queue.setLimit(limit);
  const started: number[] = [];
  function send(id: number, append = false) {
    const s = sessions[id];
    queue.request(s, append, () => { started.push(id); s.status = "busy"; }, () => {});
  }
  return { sessions, queue, started, send };
}

test("全局上限、追加、FIFO 和队列去重", () => {
  const { sessions, queue, started, send } = fixture(1);
  send(0); send(1); send(2); send(0, true);
  assert.throws(() => send(1));
  assert.deepEqual(started, [0, 0]);
  assert.deepEqual(sessions.slice(1, 3).map(s => s.ahead), [0, 1]);
  sessions[0].status = "ready";
  queue.finished();
  assert.deepEqual(started, [0, 0, 1]);
  assert.equal(sessions[2].ahead, 0);
});

test("关闭刚跑完的 CLI 后才启动队首，退出期间到达的请求不能插队", async () => {
  const { sessions, queue, started, send } = fixture(1);
  send(0); send(1);
  sessions[0].status = "ready";
  let confirmClose!: () => void;
  const stopped = new Promise<void>(resolve => { confirmClose = resolve; });
  queue.finished(() => { sessions[0].status = "closed"; return stopped; });
  send(2);
  queue.drain();
  assert.equal(sessions[0].status, "closed");
  assert.deepEqual(started, [0]);
  confirmClose();
  await stopped;
  assert.deepEqual(started, [0, 1]);
});

test("调小不打断，调大按顺序填满名额", () => {
  const { sessions, queue, started, send } = fixture(2);
  send(0); send(1); queue.setLimit(1); send(2); send(3);
  sessions[1].status = "ready";
  queue.finished();
  assert.deepEqual(started, [0, 1]);
  queue.setLimit(3);
  assert.deepEqual(started, [0, 1, 2, 3]);
});

test("取消或关闭移出队列，断线的队首保留位置，退出时不启动新轮次", () => {
  const { sessions, queue, started, send } = fixture(1);
  send(0); send(1); send(2); send(3);
  sessions[1].status = "reconnecting";
  sessions[0].status = "ready";
  queue.finished();
  // Issue #62: the reconnecting head keeps its place; the connected one behind it takes the free slot.
  assert.deepEqual(started, [0, 2]);
  assert.deepEqual([sessions[1].ahead, sessions[3].ahead], [0, 1]);
  queue.remove(sessions[1]);
  assert.equal(sessions[3].ahead, 0);
  sessions[2].status = "ready";
  queue.drain();
  assert.deepEqual(started, [0, 2, 3]);
  send(4);
  queue.stop();
  sessions[3].status = "closed";
  queue.drain();
  assert.deepEqual(started, [0, 2, 3]);
});

test("issue #62: a disconnected head does not hold back connected sessions of other servers, and gets the next slot once back", () => {
  const { sessions, queue, started, send } = fixture(2);
  send(0); send(1); // server Y: both slots taken
  send(2); send(3); send(4); // A on server X first, then B and C on Y
  sessions[2].status = "reconnecting"; // X goes down
  sessions[0].status = "ready";
  queue.finished();
  assert.deepEqual(started, [0, 1, 3], "B starts without waiting for A");
  assert.deepEqual([sessions[2].ahead, sessions[4].ahead], [0, 1], "A keeps the head of the queue");
  sessions[2].status = "ready"; // X is back, but no slot is free
  queue.drain();
  assert.deepEqual(started, [0, 1, 3]);
  sessions[1].status = "ready";
  queue.finished();
  assert.deepEqual(started, [0, 1, 3, 2], "the next free slot goes to A, before C");
  assert.equal(sessions[4].ahead, 0);
  // Only reconnecting sessions waiting: a connected newcomer with a free slot starts at once.
  const other = fixture(1);
  other.send(0); other.send(1);
  other.sessions[1].status = "reconnecting";
  other.sessions[0].status = "ready";
  other.queue.finished();
  other.send(2);
  assert.deepEqual(other.started, [0, 2]);
  assert.equal(other.sessions[1].ahead, 0);
});
