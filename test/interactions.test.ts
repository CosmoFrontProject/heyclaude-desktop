import { test } from "node:test";
import assert from "node:assert/strict";
import { formatAnswers, parseQuestions, reconstructTodos } from "../src/client/interactions.js";

const question = { header: "部署方式", question: "如何部署？", options: [{ label: "Docker" }, { label: "直接运行", description: "运行在主机上" }] };

test("questions validate client-side bounds and retain optional descriptions", () => {
  assert.deepEqual(parseQuestions({ questions: [question] }), [question]);
  for (const questions of [[], Array(5).fill(question), [{ ...question, header: "a".repeat(13) }], [{ ...question, options: [{ label: "one" }] }], [{ ...question, multiSelect: "yes" }]]) {
    assert.throws(() => parseQuestions({ questions }));
  }
});

test("answer summary formats single, multi and other answers without unselected options", () => {
  assert.equal(formatAnswers([question], [{ selected: [0] }]), "Q1 部署方式: 选择了「Docker」");
  assert.equal(formatAnswers([{ ...question, multiSelect: true }, question], [{ selected: [0, 1], other: "  另有要求  " }, { selected: [], other: "先只调研" }]),
    "Q1 部署方式: 选择了「Docker」、「直接运行」；其他：另有要求\nQ2 部署方式: 其他：先只调研");
});

test("invalid, empty, duplicate and conflicting answers are rejected", () => {
  for (const answers of [[], [{ selected: [] }], [{ selected: [2] }], [{ selected: [-1] }], [{ selected: [0.5] }], [{ selected: [0, 0] }], [{ selected: [0, 1] }], [{ selected: [0], other: "also" }]]) {
    assert.throws(() => formatAnswers([question], answers));
  }
});

test("TodoWrite reconstructs a detached full list and supports replacement and clearing", () => {
  const input = { todos: [{ content: "读取文件", status: "in_progress", activeForm: "正在读取文件" }] };
  const first = reconstructTodos(input);
  input.todos[0].content = "changed";
  assert.equal(first[0].content, "读取文件");
  assert.deepEqual(reconstructTodos({ todos: [{ content: "完成", status: "completed", activeForm: "完成中" }] }), [{ content: "完成", status: "completed", activeForm: "完成中" }]);
  assert.deepEqual(reconstructTodos({ todos: [] }), []);
  assert.throws(() => reconstructTodos({}));
  assert.throws(() => reconstructTodos({ todos: [{ content: "错误", status: "done", activeForm: "错误" }] }));
  assert.throws(() => reconstructTodos({ todos: [{ content: "错误", status: "pending" }] }));
});
