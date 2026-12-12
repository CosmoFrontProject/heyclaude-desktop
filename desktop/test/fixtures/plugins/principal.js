(async () => {
  const writer = self.name === "principal-b";
  const result = { origin: self.origin, memoryApi: typeof performance.measureUserAgentSpecificMemory, literalUrl: typeof TrustedScriptURL.fromLiteral, globals: ["window", "document", "parent", "top", "ipcRenderer", "require", "process"]
    .filter(key => key in self) };
  let channel, contact = false;
  try {
    channel = new BroadcastChannel("fixture");
    result.channel = "open";
    channel.onmessage = ({ data }) => {
      if (writer && data === "hello") channel.postMessage("reply");
      else if (data === "reply") contact = true;
    };
    if (!writer) channel.postMessage("hello");
  } catch { result.channel = "denied"; }
  async function attempt(name, operation) {
    try { result[name] = await operation(); } catch { result[name] = "denied"; }
  }
  await attempt("indexedDB", () => new Promise((resolve, reject) => {
    const request = indexedDB.open("fixture");
    request.onupgradeneeded = () => request.result.createObjectStore("values");
    request.onerror = reject;
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("values", "readwrite"), store = tx.objectStore("values");
      const op = writer ? store.put("B", "value") : store.get("value");
      tx.oncomplete = () => { resolve(op.result ?? "empty"); db.close(); };
      tx.onerror = reject;
    };
  }));
  await attempt("caches", async () => {
    const cache = await caches.open("fixture"), key = "https://fixture.invalid/item";
    if (writer) { await cache.put(key, new Response("B")); return "written"; }
    return (await (await cache.match(key))?.text()) ?? "empty";
  });
  await attempt("locks", async () => {
    if (!writer) return (await navigator.locks.query()).held.some(l => l.name === "fixture") ? "B" : "empty";
    return new Promise((resolve, reject) => {
      navigator.locks.request("fixture", () => { resolve("held"); return new Promise(() => {}); }).catch(reject);
    });
  });
  await new Promise(resolve => setTimeout(resolve, 500));
  result.broadcast = contact;
  heyclaude.send({ type: "storage.set", key: "checks", value: result });
  heyclaude.send({ type: "statusBar.set", text: "完成" });
})();
