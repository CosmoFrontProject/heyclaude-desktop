// The plugin switch (`window.heyPluginSwitch`, always) and `window.heyPlugins` (only when the main process started the
// window with --heyclaude-plugin-host, i.e. plugins are on), top frame only. Bundled into the main window's preload (index.ts).
import { contextBridge, ipcRenderer } from "electron";
import type { PluginBridge, PluginSwitchBridge } from "../shared/plugins";

export function exposePluginBridge() {
  if (!process.isMainFrame) return;
  const call = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);
  // The switch itself is there with plugins off too: it is how a user turns them on.
  const switchBridge: PluginSwitchBridge = { get: () => call("plugins:switch"), set: on => call("plugins:set-switch", on), relaunch: () => call("plugins:relaunch") };
  contextBridge.exposeInMainWorld("heyPluginSwitch", switchBridge);
  if (!process.argv.includes("--heyclaude-plugin-host")) return;
  const plugins: PluginBridge = {
    list: refresh => call("plugin:list", refresh),
    action: (action, id, hash) => call("plugin:action", action, id, hash),
    setOfficial: (id, on) => call("plugin:official", id, on),
    keepWarm: (sessionId, on, limitMs) => call("plugin:keep-warm", sessionId, on, limitMs),
    onChange: listener => {
      const fn = () => listener();
      ipcRenderer.on("plugin:changed", fn);
      return () => ipcRenderer.removeListener("plugin:changed", fn);
    },
  };
  contextBridge.exposeInMainWorld("heyPlugins", plugins);
}
