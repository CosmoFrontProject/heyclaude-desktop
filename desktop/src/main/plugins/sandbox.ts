import { BrowserWindow, session, type MessagePortMain } from "electron";
import { randomUUID } from "node:crypto";
import { hostAsset, hostPage, hostResponse, workerScript } from "./resources";
import { SCHEME } from "./policy";
import type { Plugin } from "./manifest";

export class Sandbox {
  readonly win: BrowserWindow;
  private readonly partition = session.fromPartition("plugin-host-" + randomUUID(), { cache: false });
  private readonly ready: Promise<void>;
  private probing = false;
  private lastReply = performance.now();
  private closed = false;

  constructor(preload: string, private failed: () => void) {
    const ses = this.partition;
    ses.protocol.handle(SCHEME, hostResponse);
    ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !hostAsset(d.url) }));
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.on("will-download", e => e.preventDefault());
    ses.on("preconnect", e => e.preventDefault());
    this.win = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, webPreferences: {
      session: ses, preload, contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInWorker: false,
      webSecurity: true, backgroundThrottling: false, disableDialogs: true, webviewTag: false, spellcheck: false,
      // Literal factories can create trusted script URLs without consulting a policy.
      disableBlinkFeatures: "TrustedTypesFromLiteral",
      devTools: process.env.HEYCLAUDE_PLUGINS_DEVTOOLS === "1",
    } });
    const wc = this.win.webContents;
    const lost = () => { if (!this.closed) this.failed(); };
    this.win.on("closed", lost);
    this.win.on("unresponsive", lost);
    wc.on("render-process-gone", lost);
    wc.on("will-navigate", e => e.preventDefault());
    wc.on("will-frame-navigate", e => e.preventDefault());
    wc.on("will-redirect", e => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    this.ready = this.win.loadURL(hostPage).then(async () => {
      const ready = await wc.executeJavaScriptInIsolatedWorld(999, [{ code: "document.documentElement.dataset.pluginHostReady === '1'" }]);
      if (!ready) throw new Error("插件宿主初始化失败");
    });
    void this.ready.catch(lost);
  }
  async attach(plugin: Plugin, port: MessagePortMain, active: () => boolean) {
    try {
      await this.ready;
      if (!this.closed && active()) {
        this.win.webContents.postMessage("plugin:port", { id: plugin.id, script: workerScript(plugin) }, [port]);
        return;
      }
    } catch { if (!this.closed) this.failed(); }
    port.close();
  }
  probe() {
    if (performance.now() - this.lastReply > 12000) { this.failed(); return; }
    if (this.probing) return;
    this.probing = true;
    void this.win.webContents.executeJavaScriptInIsolatedWorld(999, [{ code: "0" }])
      .then(() => { this.lastReply = performance.now(); }).catch(() => {}).finally(() => { this.probing = false; });
  }
  close() {
    this.closed = true;
    if (!this.win.isDestroyed()) this.win.destroy();
    this.partition.protocol.unhandle(SCHEME);
  }
}
