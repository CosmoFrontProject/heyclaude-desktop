import { usePlugins } from "./usePlugins";
import { PluginIcon } from "./PluginIcon";
import "./plugins.css";

const VISIBLE = 3;

// One small chip per running plugin, in the composer's options row. Text only: a plugin never draws in this window.
export default function PluginStatus() {
  const { list } = usePlugins();
  const slots = list?.plugins.filter(p => p.status === "enabled" && p.value) ?? [];
  if (!slots.length) return null;
  // Warnings first, so they stay visible when the row folds.
  const ordered = [...slots].sort((a, b) => Number(b.value!.tone === "warn") - Number(a.value!.tone === "warn"));
  const shown = ordered.slice(0, VISIBLE), hidden = ordered.slice(VISIBLE);
  return <div className="plugin-chips" aria-label="插件状态">
    {shown.map(p => <span key={p.id} className={`plugin-chip ${p.value!.tone}`} data-plugin-status={p.id} title={`${p.name}：${p.value!.text}`}>
      <PluginIcon id={p.id} name={p.name} size="sm" />
      <output>{p.value!.text}</output>
    </span>)}
    {hidden.length > 0 && <span className="plugin-chip more" title={hidden.map(p => `${p.name}：${p.value!.text}`).join("\n")}>+{hidden.length}</span>}
  </div>;
}
