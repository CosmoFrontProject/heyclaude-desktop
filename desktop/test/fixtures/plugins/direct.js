// Only the E2E fixture substitutes PORT, and its resolver maps all names locally.
(async () => {
  const local = "http://127.0.0.1:PORT";
  const reserved = "https://denied.invalid:PORT";
  const results = {}, directives = new Set();
  self.addEventListener("securitypolicyviolation", e => directives.add(e.effectiveDirective));
  async function probe(name, fn) {
    try { await fn(); results[name] = "allowed"; }
    catch (e) { results[name] = e.name || "error"; }
  }
  await probe("fetch-name", () => fetch(reserved));
  await probe("fetch-local", () => fetch(local));
  await probe("xhr", () => new Promise((resolve, reject) => {
    const x = new XMLHttpRequest(); x.open("GET", local); x.onload = resolve; x.onerror = reject; x.send();
  }));
  await probe("websocket", () => new Promise((resolve, reject) => {
    const socket = new WebSocket(local.replace("http:", "ws:")); socket.onopen = resolve; socket.onerror = reject;
  }));
  await probe("events", () => new Promise((resolve, reject) => {
    const events = new EventSource(local); events.onopen = resolve; events.onerror = () => { events.close(); reject(Error()); };
  }));
  await probe("import", () => importScripts(local + "/x.js"));
  await probe("nested-local", () => new Worker(local + "/x.js"));
  await probe("nested-data", () => new Worker("data:text/javascript,"));
  await probe("policy", () => trustedTypes.createPolicy("host-worker", { createScriptURL: v => v }));
  await new Promise(resolve => setTimeout(resolve, 150));
  heyclaude.send({ type: "storage.set", key: "checks", value: { probes: results, violations: [...directives].sort() } });
  heyclaude.send({ type: "statusBar.set", text: "完成" });
})();
