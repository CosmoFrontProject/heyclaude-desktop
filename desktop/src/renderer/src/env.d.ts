import type { PluginBridge, PluginSwitchBridge } from "../../shared/plugins";
import type { Bridge } from "../../shared/types";

declare global {
  interface Window { heyclaude: Bridge; heyPlugins?: PluginBridge; heyPluginSwitch?: PluginSwitchBridge }
}
