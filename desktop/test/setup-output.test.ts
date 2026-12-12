import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { allowedLoginUrl, createScreen, setupDetail, setupShape, setupToken, setupUrls } from "../src/main/remote/auth-worker";

test("Ink redraws, OSC links and folded tokens are parsed only at complete boundaries", () => {
  const url = "https://claude.com/cai/oauth/authorize?state=fixture";
  const screen = "\x1b[2K⠹\x1b]8;id=x;" + url + "\x07https://claude.com/short… \x1b]8;;\x07\r\n" +
    url + "\r\nPaste\x1b[8Gcode here if prompted >";
  assert.deepEqual([...new Set(setupUrls(screen).map(allowedLoginUrl))], [url]);
  assert.equal(setupUrls(screen.slice(0, screen.indexOf("?"))).length, 0);
  const token = "sk-ant-oat01-" + randomBytes(64).toString("hex");
  const firstLine = token.slice(0,48) + "\r\n";
  assert.ok(!setupToken(firstLine, false));
  const output = firstLine + token.slice(48,68) + "\x1b[37m" + token.slice(68) + "\x1b[0m\r\n";
  assert.ok(setupToken(output, true) === token);
  assert.ok(setupToken(token.slice(0,40) + " ...\n" + output + "export CLAUDE_CODE_OAUTH_TOKEN=" + token, true) === token);
  assert.ok(!allowedLoginUrl(url + "&private=" + token));
});

test("a token the renderer drew over the code prompt is read from the screen, not the byte stream", () => {
  // Seen on Ubuntu 26.04: the success screen is drawn over the rows of the code prompt, and a cell that already shows
  // the right character is skipped with a cursor move. Here the "o" of "sk-ant-oat01" lands on the "o" of "Paste code".
  const token = "sk-ant-oat01-" + randomBytes(48).toString("hex");
  const screen = createScreen();
  screen.write("\x1b[2J\x1b[H  Browser didn't open? Use the url below\r\n\r\n  Paste code here if prompted > ");
  screen.write("****" + "abcd");
  const success = "\r\x1b[2A\x1b[2K\x1b[3G\u2713\x1b[5GLong-lived\x1b[16Gtoken\r\n\x1b[2KYour\x1b[6GOAuth\x1b[12Gtoken:\r\x1b[1B\x1b[3G"
    + token.slice(0, 7) + "\x1b[11G" + token.slice(8) + "\x1b[K\r\r\n\r\r\n\x1b[3GStore\x1b[9Gthis\x1b[14Gtoken\x1b7\x1b(B\x1b8";
  // Split inside escape sequences: the screen keeps the cut-off part for the next chunk.
  for (const part of [success.slice(0, 5), success.slice(5, 41), success.slice(41)]) screen.write(part);
  assert.equal(setupToken(screen.text(), false), token);
  assert.notEqual(setupToken(success, true), token, "the byte stream alone lacks the skipped character");
  // The diagnostics for the connection log carry nothing of the token.
  for (const text of [setupDetail(success), setupShape(success)]) assert.ok(!text.includes(token.slice(13, 29)) && !/sk-ant/.test(text));
});
