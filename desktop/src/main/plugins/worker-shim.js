(() => {
  const deliver = self.postMessage.bind(self);
  const listeners = new Set();
  self.addEventListener("message", event => {
    if (event.data?.ping) {
      deliver("pong:" + event.data.ping);
      return;
    }
    for (const fn of listeners) fn(event.data);
  });
  const encoder = new TextEncoder();
  function send(message) {
    const json = JSON.stringify(message);
    if (message?.type !== "net.fetch" || typeof message.body !== "string" || encoder.encode(json).length <= 16384
        || encoder.encode(message.body).length > 65536 || !message.body.length) {
      deliver(json);
      return;
    }
    // Even 2,000 JSON-escaped control characters fit in a 16 KiB frame.
    const { body, ...request } = message;
    for (let at = 0; at < body.length;) {
      let end = Math.min(at + 2000, body.length);
      const last = body.charCodeAt(end - 1);
      if (end < body.length && last >= 0xd800 && last <= 0xdbff) end--;
      deliver(JSON.stringify({ type: "net.body", first: at === 0, piece: body.slice(at, end) }));
      at = end;
    }
    deliver(JSON.stringify({ ...request, chunkedBody: true }));
  }
  self.heyclaude = Object.freeze({
    send,
    on: fn => listeners.add(fn),
  });
})();
