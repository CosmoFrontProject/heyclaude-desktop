import os from "node:os";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DirectConnection, SshConnection } from "../src/shared/types";
import { connectionIdentity, resolveSessionConnection, taskConnection } from "../src/main/session-connection";
import { sshHostKey } from "../src/main/remote/ssh-config";
import { conflictingHostUse } from "../src/main/remote/host-conflict";

const direct: DirectConnection = { id: "d", name: "本地", kind: "direct", serverUrl: "ws://localhost:9000",
  authMode: "api-key", apiBaseUrl: "https://example.invalid", hasApiKey: true, hasToken: true };
const ssh: SshConnection = { ...direct, kind: "ssh", id: "s", name: "容器", host: "dev@[::1]:2022",
  isolation: "container", stripBetas: false, nativeAuto: false };
const profiles = [direct, ssh];
test("new and legacy history match the original identity even when the default changes", () => {
  for (const c of profiles) for (const id of [c.id, undefined]) {
    assert.equal(resolveSessionConnection(profiles, id, connectionIdentity(c)).profile, c);
  }
  assert.match(resolveSessionConnection(profiles, "deleted", direct.serverUrl).error!, /已从设置中删除/);
  for (const host of ["dev@[::1]", "other@[::1]:2022", "dev@other:2022"]) {
    const old = connectionIdentity(ssh);
    assert.match(resolveSessionConnection([{ ...ssh, host }], undefined, old).error!, /dev@::1:2022.*已更改/);
  }
  assert.match(resolveSessionConnection([{ ...direct, serverUrl: "ws://localhost:9001" }], direct.id, direct.serverUrl, "本地").error!, /本地.*9000.*已更改/);
  assert.match(resolveSessionConnection([], undefined, direct.serverUrl).error!, /localhost:9000.*只能查看/);
  assert.match(resolveSessionConnection([direct, { ...direct, id: "other" }], undefined, direct.serverUrl).error!, /多个连接/);
});
test("bound tasks fail closed on deletion, only old tasks follow the default", () => {
  assert.equal(taskConnection({ connectionId: "s" }, profiles, "d"), ssh);
  assert.equal(taskConnection({}, profiles, "d"), direct);
  assert.throws(() => taskConnection({ connectionId: "s" }, [direct], "d"), /所在服务器已删除/);
});
test("SSH aliases, explicit accounts and ports, and actual server configuration determine conflicts", () => {
  const config = [{ key: "host", args: ["work-*", "!work-excluded"] }, { key: "hostname", args: ["machine"] },
    { key: "user", args: ["dev"] }, { key: "port", args: ["2222"] }];
  const key = sshHostKey("work-a", config);
  assert.equal(key, sshHostKey("work-b", config));
  assert.equal(key, sshHostKey("dev@MACHINE:2222"));
  assert.notEqual(key, sshHostKey("another@work-a", config));
  assert.notEqual(key, sshHostKey("work-b:22", config));
  assert.notEqual(key, sshHostKey("work-excluded", config));
  assert.equal(sshHostKey("machine"), sshHostKey("machine:22"));
  assert.equal(sshHostKey("machine"), sshHostKey(`${os.userInfo().username}@machine`));
  const active = { profile: ssh, hostKey: key };
  const other = { ...ssh, id: "b", host: "work-b" };
  assert.equal(conflictingHostUse({ profile: other, hostKey: key }, [active]), undefined);
  for (const change of [{ isolation: "none" }, { egress: "relay" }, { authMode: "claude-login" }, { stripBetas: true }, { apiBaseUrl: "https://other.invalid" }] as const) {
    const target = { profile: { ...other, ...change }, hostKey: key };
    assert.equal(conflictingHostUse(target, [active]), active);
    assert.equal(conflictingHostUse({ ...target, hostKey: sshHostKey("different") }, [active]), undefined);
    assert.equal(conflictingHostUse(target, []), undefined);
  }
});
