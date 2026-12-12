export function Toast({ text }: { text?: string }) {
  return <div role="status" aria-live="polite" className="phone-toast" hidden={!text}>{text}</div>;
}
