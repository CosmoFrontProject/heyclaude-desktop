import { test } from "node:test";
import assert from "node:assert/strict";
import { bufferedStages, monitorBufferingWarning, monitorEndNote } from "../src/client/monitor-buffering.js";

const names = (command: string) => bufferedStages(command).map(s => s.command);

test("the command that lost RL_DONE: a local cut after ssh is flagged, the remote grep --line-buffered is not", () => {
  const command = `KH="/Users/u/.ssh/known_hosts"; while true; do ssh -o ServerAliveInterval=20 -o UserKnownHostsFile=$KH -p 40200 user@192.0.2.1 'tail -n0 -F /tmp/job.log /tmp/rl.log 2>/dev/null | grep --line-buffered -E "STEP|FAIL|METRICS|probe after|RL_DONE|Traceback"' 2>/dev/null | cut -c1-500; sleep 20; done`;
  assert.deepEqual(names(command), ["cut"]);
  const warning = monitorBufferingWarning(command, "mon1");
  assert.match(warning, /`cut`/);
  assert.match(warning, /already cut at 2000 characters/);
  assert.match(warning, /task_stop \{"id":"mon1"\}/);
});

test("line-buffered pipelines pass", () => {
  for (const command of [
    "tail -f log | grep --line-buffered -E 'ERROR|ready'",
    "tail -F a.log | grep --line-buffered x | sed -l 's/a/b/'",
    "tail -F a.log | grep --line-buffered x | sed -u 's/a/b/'",
    "tail -F a.log | awk '{print substr($0,1,500); fflush()}'",
    "tail -F a.log | stdbuf -oL cut -c1-100",
    "tail -F a.log | jq --unbuffered .msg",
    "python3 -u watch.py",
    "PYTHONUNBUFFERED=1 python3 watch.py | grep --line-buffered x",
    "python3 -c 'import time\nwhile True: print(1, flush=True); time.sleep(5)'",
    "grep -c 'a|cut' file; tail -F b",
    "until curl -sf localhost:3000; do sleep 2; done; echo ready",
  ]) assert.deepEqual(names(command), [], command);
});

test("buffering stages are found in plain, nested and remote pipelines", () => {
  assert.deepEqual(names("tail -F log | grep ERROR"), ["grep"]);
  assert.deepEqual(names("tail -F log | grep --line-buffered E | cut -c1-80 | tr a b"), ["cut", "tr"]);
  assert.deepEqual(names("tail -F log | awk '{print $1}'"), ["awk"]);
  assert.deepEqual(names("python3 train.py"), ["python3"]);
  assert.deepEqual(names("ssh host 'tail -F /tmp/x | grep METRICS'"), ["grep"]);
  assert.deepEqual(names(`bash -c "tail -F x | sed 's/a/b/'"`), ["sed"]);
  assert.deepEqual(names("while true; do tail -F x; done | sort"), ["sort"]);
  assert.deepEqual(names("tail -F x |& /usr/bin/grep y"), ["grep"]);
  assert.equal(monitorBufferingWarning("tail -F log | grep --line-buffered x", "mon2"), "");
});

test("the end note says how long the monitor was quiet and, after a long quiet stretch, what may be lost", () => {
  const h = 3600_000;
  const base = { startedAt: 0, endedAt: 6 * h, command: "ssh h 'tail -F x | grep --line-buffered y' | cut -c1-500" };
  const timedOut = monitorEndNote({ ...base, reason: "timeout", events: 1, lastEventAt: 2 * h + 9 * 60_000 });
  assert.match(timedOut, /last batch arrived 3h 51m before it ended/);
  assert.match(timedOut, /\(cut\)/);
  assert.match(timedOut, /check the log or the job's state/);
  assert.match(monitorEndNote({ ...base, reason: "stopped", events: 0, endedAt: 20 * 60_000 }), /printed nothing in 20m\..*Before re-arming/);
  // A short quiet stretch, a normal exit (the pipe was flushed) or a flood: no advice.
  assert.equal(monitorEndNote({ ...base, reason: "timeout", events: 3, lastEventAt: 6 * h - 60_000 }), " The last batch arrived 1m before it ended.");
  assert.doesNotMatch(monitorEndNote({ ...base, reason: "exit", events: 1, lastEventAt: h }), /re-arming/);
  assert.equal(monitorEndNote({ ...base, reason: "flood", events: 9 }), "");
  assert.equal(monitorEndNote({ reason: "timeout", events: 0 }), "", "an event without times (an older client) adds nothing");
});
