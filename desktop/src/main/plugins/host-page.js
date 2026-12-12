import { MessageBudget, WorkerHeartbeat } from "./budget.js";

// Create the host's sole URL factory before tightening the document policy.
// Each data worker inherits the tightened CSP and has no existing policy of its own.
if (typeof TrustedScriptURL.fromLiteral === "function") throw new Error("插件宿主无法限制脚本来源");
const urls = trustedTypes.createPolicy("host-worker", { createScriptURL: value => value });
const lock = document.createElement("meta");
lock.httpEquiv = "Content-Security-Policy";
lock.content = "trusted-types 'none'; require-trusted-types-for 'script'";
document.head.append(lock);

window.addEventListener("message", event => {
  if (event.source !== window || event.data?.type !== "plugin.start") return;
  const port = event.ports[0];
  const { id, script } = event.data;
  let worker, heartbeat;
  function stop(reason) {
    heartbeat?.close();
    worker?.terminate();
    if (reason) port.postMessage({ stopped: reason });
    port.close();
  }
  try {
    worker = new Worker(urls.createScriptURL(script), { name: id });
    heartbeat = new WorkerHeartbeat(ping => worker.postMessage({ ping }), () => stop("无响应"));
    const budget = new MessageBudget();
    worker.onmessage = ({ data }) => {
      if (heartbeat.acknowledge(data)) return;
      const reason = budget.check(data);
      if (reason) stop(reason);
      else port.postMessage(data);
    };
    worker.onerror = event => { event.preventDefault(); stop("后台脚本错误"); };
    worker.onmessageerror = () => stop("消息格式错误");
    port.onmessage = event => {
      if (event.data?.type === "host.stop") stop();
      else worker.postMessage(event.data);
    };
    port.onclose = () => stop();
  } catch { stop("后台启动失败"); }
});
document.documentElement.dataset.pluginHostReady = "1";
