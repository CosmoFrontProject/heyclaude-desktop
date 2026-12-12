import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQuestions } from "../src/client/interactions.js";
import { cleanNextStep, clientAccepts } from "../src/protocol.js";
import { parseServerMsg } from "../src/wire.js";

test("展示文字在两端有界，预览保留换行和缩进", () => {
  const parse = (message: unknown) => parseServerMsg(JSON.stringify(message));
  const suggestion = parse({ type: "prompt_suggestion", text: " a\x00\nb " + "😀".repeat(300) });
  assert.ok(suggestion.ok && suggestion.message.type === "prompt_suggestion");
  assert.equal(suggestion.message.text, "a b " + "😀".repeat(296));
  assert.equal(parse({ type: "prompt_suggestion", text: "\n" }).ok, false);
  const step = parse({ type: "next_step", id: "card", recap: "a\x00b" + "甲".repeat(300), ask: "问".repeat(101), actions: [{ label: "一".repeat(25) }] });
  assert.ok(step.ok && step.message.type === "next_step");
  assert.equal(step.message.recap, "a b" + "甲".repeat(297));
  assert.equal(step.message.ask!.length, 100);
  assert.equal(step.message.actions![0].label.length, 24);
  assert.equal(parse({ type: "next_step", id: "card", recap: "小结", ask: "选择？" }).ok, false);
  const [q] = parseQuestions({ questions: [{ header: "界面", question: "哪种？", options: [
    { label: "一", preview: "a\r\n  b\x07\x7f" + "😀".repeat(4000) }, { label: "二" },
  ] }] });
  assert.equal(q.options[0].preview, "a\n  b" + "😀".repeat(3995));
  assert.equal(q.options[1].preview, undefined);
});

test("工具拒绝无效输入，展示帧只发送给声明了对应能力的客户端", () => {
  const actions = [{ label: "继续" }];
  for (const input of [{}, { recap: "\u0001" }, { recap: "x".repeat(301) }, { ask: "？" }, { recap: "完成", ask: "？" },
    { recap: "完成", actions: [] }, { recap: "完成", actions: [{ label: " " }] }, { recap: "完成", actions: Array(3).fill(actions[0]) },
    { recap: "完成", actions: [{ label: "x".repeat(25) }] }, { recap: "完成", actions, ask: "问".repeat(101) }]) {
    assert.throws(() => cleanNextStep(input, "reject"));
  }
  assert.deepEqual(cleanNextStep({ recap: " 完成 " }, "reject"), { recap: "完成" });
  assert.deepEqual(cleanNextStep({ recap: "完成", ask: "继续？", actions }, "reject"), { recap: "完成", ask: "继续？", actions });
  for (const [type, flag] of [["prompt_suggestion", "promptSuggestions"], ["next_step", "nextStep"]] as const) {
    assert.equal(clientAccepts(undefined, type), false);
    assert.equal(clientAccepts({ [flag]: false }, type), false);
    assert.equal(clientAccepts({ [flag]: true }, type), true);
  }
});
