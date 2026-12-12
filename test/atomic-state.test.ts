import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { TranscriptStore } from "../src/server/session-state.js";
import { writeRunInfo } from "../src/server/managed.js";

function stores(root: string) {
  const transcripts = new TranscriptStore(path.join(root, "sessions"));
  const { record } = transcripts.create({ root: "/fixture", platform: "darwin", shell: "/bin/sh" });
  const runFile = path.join(root, "run", "server.json");
  const info = { pid: 42, port: 1234, version: "fixture", startedAt: new Date().toISOString() };
  writeRunInfo(runFile, info);
  return [
    { file: path.join(transcripts.directory(record.sessionId), "state.json"), save: () => transcripts.save({ ...record, seq: 7 }) },
    { file: runFile, save: () => writeRunInfo(runFile, { ...info, version: "updated" }) },
  ];
}

test("server state writes create private temp files, fsync data before rename and fsync the directory afterward", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-atomic-state-"));
  const original = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  const oldMask = process.umask(0);
  try {
    const cases = stores(root);
    const events: string[] = [], descriptors = new Map<number, string>();
    t.mock.method(fs, "openSync", (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      const fd = original.openSync(file, flags, mode);
      descriptors.set(fd, String(file));
      if (String(file).endsWith(".tmp")) {
        assert.equal(flags, "wx");
        assert.equal(mode, 0o600);
        assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600, "private immediately after creation");
        events.push("create");
      }
      return fd;
    });
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      events.push(descriptors.get(fd)?.endsWith(".tmp") ? "sync-file" : "sync-directory");
      original.fsyncSync(fd);
    });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      events.push("rename"); original.renameSync(from, to);
    });
    syncBuiltinESMExports();
    for (const entry of cases) {
      events.length = 0;
      entry.save();
      assert.deepEqual(events, ["create", "sync-file", "rename", "sync-directory"]);
      assert.equal(fs.statSync(entry.file).mode & 0o777, 0o600);
      assert.ok(!fs.readdirSync(path.dirname(entry.file)).some((name) => name.endsWith(".tmp")));
    }
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports(); process.umask(oldMask);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("server state write failures retain the old file and remove only the incomplete temporary file", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-atomic-failure-"));
  try {
    const cases = stores(root), originalWrite = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      if (typeof file === "number") {
        originalWrite(file, "partial");
        throw Object.assign(new Error("injected temporary write failure"), { code: "ENOSPC" });
      }
      return originalWrite(file, data, options);
    });
    syncBuiltinESMExports();
    for (const entry of cases) {
      const before = fs.readFileSync(entry.file);
      assert.throws(entry.save, /injected temporary write failure/);
      assert.deepEqual(fs.readFileSync(entry.file), before);
      assert.ok(!fs.readdirSync(path.dirname(entry.file)).some((name) => name.endsWith(".tmp")));
    }
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
