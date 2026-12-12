// The same sliding window runs on both sides of the plugin's port.
export class MessageBudget {
  times = [];
  encoder = new TextEncoder();
  check(message, now = performance.now()) {
    this.times = this.times.filter(t => now - t < 1000);
    if (this.times.push(now) > 50) return "消息超过每秒 50 条";
    if (typeof message !== "string" || message.length > 16384 || this.encoder.encode(message).length > 16384) return "消息格式错误或超过 16 KiB";
  }
}

// A separate deadline avoids waiting an extra ping interval when a pong arrived just after a tick.
export class WorkerHeartbeat {
  constructor(ping, expired) {
    this.expired = expired;
    this.arm();
    this.ticker = setInterval(() => {
      const nonce = crypto.randomUUID();
      this.expected = "pong:" + nonce;
      ping(nonce);
    }, 2000);
  }
  arm() {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => { this.close(); this.expired(); }, 6000);
  }
  acknowledge(data) {
    if (!this.expected || data !== this.expected) return false;
    this.expected = undefined;
    this.arm();
    return true;
  }
  close() {
    this.expected = undefined;
    clearInterval(this.ticker);
    clearTimeout(this.deadline);
  }
}
