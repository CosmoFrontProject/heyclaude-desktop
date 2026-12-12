export class Backoff {
  private delay = 1000;
  constructor(private random = Math.random) {}
  next() {
    const ms = Math.min(15000, Math.round(this.delay * (0.9 + this.random() * 0.2)));
    this.delay = Math.min(15000, this.delay * 2);
    return ms;
  }
  reset() { this.delay = 1000; }
}
