import { ipcRenderer } from "electron";

// Only the bundled host page gets the port. Workers never see Electron or the port.
ipcRenderer.on("plugin:port", (event, payload) => {
  window.postMessage({ type: "plugin.start", ...payload }, window.location.origin, event.ports);
});
