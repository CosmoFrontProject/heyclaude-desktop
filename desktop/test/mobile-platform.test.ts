import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { takePairCode } from "../src/renderer/mobile/src/net/pairing";
import { fitWithin } from "../src/renderer/mobile/src/platform/image";
import { mobileLinks } from "../src/renderer/mobile/src/platform/links";

test("取配对码时同步清地址，普通页面不写历史", () => {
  const code = randomUUID();
  const urls: unknown[] = [];
  const history = { state: null, replaceState(_state: unknown, _unused: string, url?: unknown) { urls.push(url); } };
  const loc = { pathname: "/", search: "?a=2", hash: "#pair=" + code };
  assert.ok(takePairCode(loc, history) === code);
  assert.ok(urls.length === 1 && urls[0] === "/?a=2");
  assert.equal(takePairCode({ ...loc, hash: "" }, history), undefined);
  assert.equal(urls.length, 1);
});
test("图片按长边缩放，小图保持原尺寸", () => {
  for (const [w,h,x,y] of [[2000,50,2000,50],[1000,4000,500,2000],[3000,1500,2000,1000],[3,4,3,4]])
    assert.deepEqual(fitWithin(w,h), { width:x, height:y });
});
test("Claude 地址只能复制，普通链接新窗口打开，其他协议不打开", async () => {
  const copied: string[] = [], opened: string[] = [], notices: string[] = [];
  const links = mobileLinks(s => notices.push(s), async s => { copied.push(s); }, s => { opened.push(s); return null; });
  for (const s of ["https://Claude.AI./", "https://a.b.anthropic.com/x", "https://ClaudeUserContent.com"]) {
    assert.equal(links.href(s), undefined); await links.activate(s);
  }
  await links.activate("javascript:alert(1)"); await links.activate("file:///tmp/");
  await links.activate("https://anthropic.com.example.org/");
  assert.equal(copied.length, 3); assert.equal(notices.length, 3);
  assert.deepEqual(opened, ["https://anthropic.com.example.org/"]);
});
