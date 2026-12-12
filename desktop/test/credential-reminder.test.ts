import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CredentialReminder, credentialReminderText, REMIND_DAYS } from "../src/main/credential-reminder";

const DAY = 86_400_000;

test("the reminder starts a few days before the reported expiry and says when the login may have ended", () => {
  const now = new Date(2026, 10, 17, 10).getTime();
  assert.equal(credentialReminderText(now + (REMIND_DAYS + 1) * DAY, now), undefined);
  assert.match(credentialReminderText(now + 3 * DAY - 3_600_000, now)!, /约 3 天后到期（11月20日/);
  assert.match(credentialReminderText(now - DAY, now)!, /可能已经到期（11月16日）/);
});

test("at most one reminder per server per local day, also after a restart; the file holds no identity", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heyclaude-reminder-"));
  try {
    const file = path.join(dir, "credential-reminders.json");
    let now = new Date(2026, 10, 17, 9).getTime();
    const expires = new Date(now + 3 * DAY).toISOString();
    const reminder = new CredentialReminder(file, () => now);
    assert.ok(reminder.check("ssh:my-server", expires));
    assert.equal(reminder.check("ssh:my-server", expires), undefined, "same day");
    assert.ok(reminder.check("ssh:other", expires), "another server");
    assert.equal(new CredentialReminder(file, () => now).check("ssh:my-server", expires), undefined, "after a restart, same day");
    assert.doesNotMatch(await readFile(file, "utf8"), /my-server/);
    now += DAY;
    assert.ok(new CredentialReminder(file, () => now).check("ssh:my-server", expires), "the next day");
    assert.equal(reminder.check("ssh:my-server", "not a date"), undefined);
    assert.equal(reminder.check("ssh:far", new Date(now + 30 * DAY).toISOString()), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
