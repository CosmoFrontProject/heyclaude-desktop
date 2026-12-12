import { useId } from "react";

export function SettingsToggle({ label, hint, checked, disabled, onChange, testId }: {
  label: string; hint?: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void; testId?: string;
}) {
  const id = useId();
  return <div className="settings-row">
    <div><label htmlFor={id}>{label}</label>{hint && <p className="hint" id={id + "-hint"}>{hint}</p>}</div>
    <input className="settings-switch" type="checkbox" id={id} aria-describedby={hint ? id + "-hint" : undefined}
      data-testid={testId} checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
  </div>;
}
