import { useEffect, useState } from "react";
import type { PluginList } from "../../../shared/plugins";

export function usePlugins(refresh = false) {
  const [list, setList] = useState<PluginList>();
  const [error, setError] = useState("");
  useEffect(() => {
    const api = window.heyPlugins!;
    let active = true;
    const read = (scan = false) => {
      void api.list(scan).then(value => { if (active) setList(value); })
        .catch(() => { if (active) setError("无法读取插件列表"); });
    };
    const off = api.onChange(() => read());
    read(refresh);
    return () => { active = false; off(); };
  }, [refresh]);
  return { list, error, setError };
}
