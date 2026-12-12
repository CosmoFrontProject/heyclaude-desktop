import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { HeldPeerHistory } from "../../../src/HeldPeerMessage";
import { isHeldPeerItem } from "../../../../shared/peer-messages";
import { NextStepCard, TodoPanel } from "../../../src/InteractionCard";
import { OperationGroup } from "../../../src/OperationGroup";
import { Message } from "../../../src/Message";
import { ToolCard } from "../../../src/ToolCard";
import { ScrollFollow } from "../../../src/follow";
import { compactionText, deliveryNote, duration, groupOperations, turnBlocks, turnUsageText, turnSideQuestionsText, workingLabel, type PresentationEntry } from "../../../src/presentation";
import type { View } from "../state/store";
import { canSend, pendingInteractions } from "../state/selectors";

export function Transcript({ view, onError }: { view: View; onError(e: unknown): void }) {
  const s = view.snapshot, { items, aux } = s;
  const live = s.live && !view.stale, busy = s.status === "busy";
  const blocks = useMemo(() => turnBlocks(groupOperations(items)), [items]);
  const el = useRef<HTMLDivElement>(null), column = useRef<HTMLDivElement>(null);
  const follow = useRef(new ScrollFollow()).current, touch = useRef(0);
  const [newOutput, show] = useState(false);
  useLayoutEffect(() => {
    if (follow.following) follow.toBottom(el.current!); else show(true);
  }, [items, aux.todos, follow]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => { if (follow.following) follow.toBottom(el.current!); });
    observer.observe(column.current!); observer.observe(el.current!);
    return () => observer.disconnect();
  }, [follow]);
  function row(entry: PresentationEntry, replyEnd?: string) {
    if (entry.kind === "operations") return <OperationGroup key={entry.id} tools={entry.tools} live={live} onError={onError}/>;
    const item = entry.item;
    switch (item.kind) {
      case "assistant": return <Message key={item.id} text={item.text} at={item.at} tools={item.id === replyEnd} streaming={busy && item === items.at(-1)} onError={onError}/>;
      case "user": return <div key={item.id}><Message role="user" text={item.text} at={item.at} images={item.images} imagesUnsent={item.imagesUnsent} onError={onError}/>
        {deliveryNote(item) && <small>{deliveryNote(item)?.text}</small>}</div>;
      case "next_step": return <NextStepCard key={item.id} card={item} onError={onError} enabled={live && aux.activeNextStep === item.id && canSend(view)}/>;
      case "tool": return <ToolCard key={item.id} item={item} tools={entry.children} live={live} onError={onError} presentation="history"/>;
      case "thinking": case "event": return isHeldPeerItem(item) ? <HeldPeerHistory key={item.id} item={item} phone /> : <details className="notice-msg" key={item.id}><summary>{item.kind === "thinking" ? "思考" : item.source === "session" ? "其他对话" : "后台事件"}</summary>{item.text}</details>;
      case "turn": return <div className="turn-end" key={item.id}>{[
        item.subtype !== "success" && (item.subtype === "interrupted" ? "已中断" : "本轮结束 · " + item.subtype),
        item.durationMs != null && duration(item.durationMs), item.costUsd != null ? "$" + item.costUsd.toFixed(4) : item.costUnknown && "费用未知",
        item.usage && turnUsageText(item.usage).text, !!item.sideQuestions && turnSideQuestionsText(item.sideQuestions).text,
      ].filter(Boolean).join(" · ")}</div>;
      case "compaction": return <div key={item.id} className="compaction-divider">{compactionText(item)}</div>;
      case "notice": case "error": return <div key={item.id} className={item.kind + "-msg"}>{item.message}</div>;
    }
  }
  const turn = items.slice(items.findLastIndex(i => i.kind === "turn") + 1);
  return <div className="phone-history"><div ref={el} className="phone-scroll"
    onScroll={e => { if (follow.scrolled(e.currentTarget)) show(false); }}
    onWheel={e => { if (e.deltaY < 0) follow.upward(e.currentTarget); }}
    onTouchStart={e => { touch.current = e.touches[0].clientY; }}
    onTouchMove={e => { const y = e.touches[0].clientY; if (y > touch.current) follow.upward(e.currentTarget); touch.current = y; }}>
    <div className="phone-column" ref={column}>{blocks.map((block, index) => {
      const last = block.entries.findLast(e => e.kind === "item" && e.item.kind === "assistant");
      const replyEnd = last?.kind === "item" && !(busy && index === blocks.length - 1) ? last.item.id : undefined;
      return <div key={block.key} className={'turn-block' + (block.settled ? " settled" : "")}>{block.entries.map(e => row(e, replyEnd))}</div>;
    })}
    {!!aux.todos?.length && <TodoPanel todos={aux.todos}/>}
    {aux.queueAhead !== undefined ? <p className="queued-turn">{aux.queueAhead ? "排队中，前面还有 " + aux.queueAhead + " 个" : "排队中，下一个就轮到"}</p> :
      (busy || s.status === "reconnecting" && aux.turnStartedAt !== undefined) && <p className="phone-working">{workingLabel({
        pending: pendingInteractions(items, live).length > 0, active: turn.filter(i => i.kind === "tool").filter(i => i.status === "running" || i.status === "pending"),
        compacting: turn.some(i => i.kind === "compaction" && i.state === "running"), preparing: aux.preparing,
      })}</p>}</div>
  </div>{newOutput && <button className="new-output" onClick={() => { follow.resume(el.current); show(false); }}>新输出 ↓</button>}</div>;
}
