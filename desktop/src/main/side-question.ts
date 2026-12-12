// `/btw` on this computer: the one side-question card of a session. It lives in memory only: it is not a row of the
// conversation, is never saved or exported, and is gone when the session or the app closes. Display data: nothing in
// it is user intent and nothing in it can approve anything.
import { randomUUID } from "node:crypto";
import type { ClientMsg, ServerMsg } from "../../../src/protocol";
import { MAX_SIDE_ANSWER_CHARS, MAX_SIDE_QUESTION_CHARS, SIDE_COMMAND_HELP, SIDE_DISCONNECTED, parseSideCommand, sideQuestionErrorText } from "../../../src/side-question";
import type { SideCard } from "../shared/types";

/** The server gives up on a side question after 90 seconds; a card that hears nothing for longer than that gives up itself. */
export const SIDE_CARD_TIMEOUT_MS = 120_000;

export class SideQuestionState {
  private card?: SideCard;
  private timer?: NodeJS.Timeout;
  /** changed(streaming): the card changed; streaming means only more answer text arrived (the window may batch it). */
  constructor(private changed: (streaming: boolean) => void, private timeoutMs = SIDE_CARD_TIMEOUT_MS) {}

  /** A copy for the window. */
  get view(): SideCard | undefined { return this.card && { ...this.card }; }
  get answering() { return this.card?.state === "answering"; }

  /** A new card for `question`, replacing a finished one; returns the message for the server. */
  begin(question: string): Extract<ClientMsg, { type: "side_question" }> {
    const text = question.trim();
    if (!text) throw new Error(SIDE_COMMAND_HELP);
    if (text.length > MAX_SIDE_QUESTION_CHARS) throw new Error(sideQuestionErrorText({ error: "invalid" }));
    if (this.answering) throw new Error(sideQuestionErrorText({ error: "busy" }));
    this.card = { id: randomUUID(), question: text, answer: "", state: "answering" };
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(sideQuestionErrorText({ error: "timeout" })), this.timeoutMs);
    this.timer.unref();
    this.changed(false);
    return { type: "side_question", id: this.card.id, text };
  }

  /** The question could not be sent: no card (the composer gets the text back). */
  abandon(id: string) {
    if (this.card?.id !== id) return;
    this.clear();
  }

  receive(m: Extract<ServerMsg, { type: "side_answer" }>) {
    const card = this.card;
    // Another question's answer (a card the user closed, an earlier connection): not shown.
    if (!card || card.id !== m.id || card.state !== "answering") return;
    // The server sends one final message. A piece of text before it (`delta`) is accepted from a server that streams.
    if (typeof m.delta === "string" && !m.done) {
      if (card.answer.length < MAX_SIDE_ANSWER_CHARS) card.answer = (card.answer + m.delta).slice(0, MAX_SIDE_ANSWER_CHARS);
      this.changed(true);
      return;
    }
    if (m.done !== true) return;
    if (typeof m.error === "string") { this.fail(sideQuestionErrorText(m)); return; }
    const text = typeof m.text === "string" && m.text.trim() ? m.text.slice(0, MAX_SIDE_ANSWER_CHARS) : card.answer;
    if (!text.trim()) { this.fail(sideQuestionErrorText({ error: "failed" })); return; }
    clearTimeout(this.timer);
    this.card = { ...card, answer: text, state: "done" };
    this.changed(false);
  }

  /** The connection is gone: the server has cancelled the question, and a side answer is never replayed. */
  disconnected() {
    if (this.answering) this.fail(SIDE_DISCONNECTED);
  }

  /** The user closed the card. Returns the question's ID when the server is still answering it (to cancel it there). */
  dismiss(): string | undefined {
    const card = this.card;
    if (!card) return undefined;
    this.clear();
    return card.state === "answering" ? card.id : undefined;
  }

  private clear() {
    clearTimeout(this.timer);
    this.card = undefined;
    this.changed(false);
  }

  private fail(error: string) {
    if (!this.card) return;
    clearTimeout(this.timer);
    // What had arrived of the answer is dropped: half an answer under an error reads as the answer.
    this.card = { id: this.card.id, question: this.card.question, answer: "", state: "error", error };
    this.changed(false);
  }
}

/**
 * What sending a draft does when it is a `/btw` command and this session offers side questions: the question goes to
 * the side, never into the conversation. Returns false for an ordinary message (also on a server without the feature,
 * where `/btw …` is sent as typed, as before). A thrown error leaves the draft in the composer.
 */
export function sendSideQuestion(session: { readonly sideQuestions: boolean; askSide(question: string): void }, text: string, images: number): boolean {
  const command = parseSideCommand(text);
  if (!command || !session.sideQuestions) return false;
  if (!command.question) throw new Error(SIDE_COMMAND_HELP);
  if (images) throw new Error("旁路问题（/btw）不能带图片：请先移除图片，或作为普通消息发送。");
  session.askSide(command.question);
  return true;
}
