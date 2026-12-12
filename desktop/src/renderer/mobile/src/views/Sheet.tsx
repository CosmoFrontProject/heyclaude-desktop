import { useEffect, useRef, type ReactNode } from "react";
export function Sheet({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const el = ref.current!; el.showModal(); return () => el.close(); }, []);
  return <dialog ref={ref} className="phone-sheet" aria-label={title} onCancel={close}
    onClick={e => { if (e.target === ref.current && e.clientY < ref.current!.getBoundingClientRect().top) close(); }}>
    <header><h2>{title}</h2><button onClick={close}>关闭</button></header>{children}
  </dialog>;
}
