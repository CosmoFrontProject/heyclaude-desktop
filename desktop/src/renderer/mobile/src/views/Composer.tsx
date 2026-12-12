import { useLayoutEffect, useRef, useState } from "react";
import type { MobileImage } from "../../../../shared/mobile-protocol";
import { Icon } from "../../../src/Icon";
import { slashMenu } from "../../../src/composer-extras";
import { withSideCommand } from "../../../src/SideQuestionCard";
import type { Controller } from "../state/controller";
import type { View } from "../state/store";
import { composerState } from "../state/selectors";
import { compressImage } from "../platform/image";

export function Composer({ view, controller, options, tasks, onError }: {
  view: View; controller: Controller; options(): void; tasks(): void; onError(e: unknown): void;
}) {
  const [text, setText] = useState(""), [images, setImages] = useState<MobileImage[]>([]);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null), picker = useRef<HTMLInputElement>(null);
  const s = view.snapshot, { aux, key } = s;
  const controls = composerState(view, text, images.length);
  const commands = /^\/[^\s]*$/.test(text) ? slashMenu(withSideCommand(aux.commands, s), aux.localSkills, text.slice(1)) : [];
  useLayoutEffect(() => {
    const el = input.current!;
    el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight + 2, 148) + "px";
  }, [text]);
  async function send() {
    if (busy || !controls.send) return;
    setBusy(true);
    try {
      await controller.send({ key, text, ...(images.length ? { images } : {}) });
      setText(""); setImages([]);
    } catch (e) { onError(e); } finally { setBusy(false); }
  }
  async function attach(files: File[]) {
    if (!files.length) return;
    setBusy(true);
    try {
      if (files.length + images.length > 20) throw new Error("一次最多发送 20 张图片");
      const added: MobileImage[] = [];
      for (const file of files) added.push(await compressImage(file));
      setImages([...images, ...added]);
    } catch (e) { onError(e); } finally { setBusy(false); }
  }
  return <section className="phone-composer">
    {aux.queueAhead !== undefined && aux.queueTicket && <button className="link" disabled={busy} onClick={async () => {
      setBusy(true);
      try { const result = await controller.call("session.cancelQueued", { key, ticket: aux.queueTicket! });
        if (result?.text) setText(prev => [prev, result.text].filter(Boolean).join("\n"));
      } catch (e) { onError(e); } finally { setBusy(false); }
    }}>撤回排队消息</button>}
    {!!images.length && <div className="phone-images">{images.map((img, i) => <button key={i} disabled={busy}
      aria-label={'移除第 ' + (i + 1) + ' 张图片'} onClick={() => setImages(images.filter((_, index) => index !== i))}>
      <img src={"data:image/jpeg;base64," + img.data} alt="待发送图片"/><span>×</span></button>)}</div>}
    {!!commands.length && <div className="phone-commands">{commands.map(c => <button key={c.name} onClick={() => setText("/" + c.name + " ")}>
      <strong>/{c.name}</strong> {c.description}</button>)}</div>}
    <textarea aria-label="消息" ref={input} rows={1} placeholder={view.suggestion || (controls.busy ? "追加消息，Claude 会在下一步读到" : "给 Claude 发消息…")}
      readOnly={busy} value={text} onChange={e => setText(e.target.value)}/>
    {view.suggestion && !text && <button className="suggestion" onClick={() => setText(view.suggestion!)}>{view.suggestion}</button>}
    <div className="phone-tools">
      {aux.images && <><input hidden ref={picker} type="file" accept="image/*" multiple disabled={busy} onChange={e => {
        const files = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ""; void attach(files);
      }}/><button disabled={busy} aria-label="添加图片" title="添加图片" onClick={() => picker.current?.click()}><Icon name="plus"/></button></>}
      {s.live && <><button aria-label="会话选项" onClick={options}><Icon name="settings"/></button>
        <button aria-label="后台任务" onClick={tasks}><Icon name="tasks"/></button></>}
      <span className="spacer"/>
      {controls.busy && <button onClick={() => void controller.call("session.interrupt", { key }).catch(onError)}>停止</button>}
      {controls.resumeTurn ? <button className="primary" disabled={busy} onClick={() => void controller.call("session.continueTurn", { key }).catch(onError)}>继续</button>
        : <button className="primary" disabled={busy || !controls.send} onClick={send} aria-label="发送">发送</button>}
    </div></section>;
}
