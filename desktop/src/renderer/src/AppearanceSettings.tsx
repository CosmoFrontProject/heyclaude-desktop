import { THEME_CHOICES, type ThemeChoice } from "../../shared/types";
import { Icon } from "./Icon";
import { SettingsToggle } from "./SettingsToggle";

const themeLabels = { system: "跟随系统", light: "浅色", dark: "深色" };

function ThemeSample({ scheme }: { scheme: "light" | "dark" }) {
  return <span className={`theme-sample scheme-${scheme}`}>
    <span className="sample-question">换个问候语</span>
    <span>可以这样写。</span>
    <code><span className="hljs-keyword">const</span> hi = <span className="hljs-string">"你好"</span></code>
    <span className="diff"><span className="del">− 早安</span><span className="add">+ 你好</span></span>
  </span>;
}

function DensitySample({ compact, selected }: { compact: boolean; selected: boolean }) {
  return <div className={`density-sample ${compact ? "dense" : "standard"}${selected ? " selected" : ""}`}>
    <div className="density-label">{compact ? "紧凑" : "标准"}{selected && <Icon name="check" size={14} />}</div>
    <div className="density-chat"><p>今天改了哪些内容？</p><small>思考 · 2 秒</small>
      <p>完成了两项调整。</p><ul><li>更新问候语</li><li>补充使用示例</li></ul>
      <small>后台任务已完成</small></div>
  </div>;
}

export function AppearanceSettings({ theme, onTheme, saving, compact, onCompact }: {
  theme: ThemeChoice; onTheme: (choice: ThemeChoice) => void; saving: boolean; compact: boolean; onCompact: (enabled: boolean) => void;
}) {
  return <>
    <h4 id="settings-theme">主题</h4>
    <div className="theme-choices" role="radiogroup" aria-labelledby="settings-theme">{THEME_CHOICES.map(choice =>
      <label key={choice} className="theme-card">
        <span className={`theme-preview${choice === "system" ? " split" : ""}`} aria-hidden="true">
          {choice !== "dark" && <ThemeSample scheme="light" />}{choice !== "light" && <ThemeSample scheme="dark" />}
        </span>
        <span className="theme-caption"><input type="radio" name="theme" value={choice} data-testid={`theme-${choice}`}
          checked={theme === choice} disabled={saving && theme !== choice} onChange={() => onTheme(choice)} />{themeLabels[choice]}</span>
      </label>)}</div>
    <SettingsToggle label="紧凑对话" hint="缩小段落和列表间距，收起后台事件的留白。" checked={compact}
      testId="compact-chat-toggle" onChange={onCompact} />
    <div className="density-previews" aria-hidden="true">
      <DensitySample compact={false} selected={!compact} /><DensitySample compact selected={compact} />
    </div>
  </>;
}
