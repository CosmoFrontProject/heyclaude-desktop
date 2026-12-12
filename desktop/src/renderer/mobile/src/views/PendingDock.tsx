import { useEffect, useState } from "react";
import { PlanCard, QuestionCard } from "../../../src/InteractionCard";
import type { pendingInteractions } from "../state/selectors";
import { ApprovalCard } from "./ApprovalCard";

export function PendingDock({ items, onError }: { items: ReturnType<typeof pendingInteractions>; onError(e: unknown): void }) {
  const [selected, select] = useState(items[0]?.id);
  const item = items.find(i => i.id === selected) ?? items[0];
  const [armed, arm] = useState<string>();
  useEffect(() => {
    if (!item) return;
    select(item.id);
    arm(undefined);
    const timer = setTimeout(() => arm(item.id), 600);
    return () => clearTimeout(timer);
  }, [item?.id]);
  if (!item) return null;
  const index = items.indexOf(item);
  return <section className="phone-dock" aria-label="需要处理"
    onKeyDownCapture={event => {
      // 即使外接键盘已通过 Tab 选中按钮，回车和空格也不能代替用户点按。
      if ((event.key === "Enter" || event.key === " ") && (event.target as Element).closest("button")) event.preventDefault();
    }}>
    <header><strong>需要处理</strong>{items.length > 1 && <>
      <button aria-label="上一个" onClick={() => select(items[(index + items.length - 1) % items.length].id)}>‹</button>
      <span>{index + 1}/{items.length}</span>
      <button aria-label="下一个" onClick={() => select(items[(index + 1) % items.length].id)}>›</button></>}</header>
    <fieldset key={item.id} disabled={armed !== item.id}>
      {item.name === "ask_user" ? <QuestionCard item={item} live onError={onError}/>
        : item.name === "exit_plan_mode" ? <PlanCard item={item} live onError={onError}/>
        : <ApprovalCard item={item} onError={onError}/>}
    </fieldset>
  </section>;
}
