// One bounded buffer per port. The shim sends all pieces of one body synchronously,
// so no request ID supplied by a plugin is ever used for routing or cross-port lookup.
export class RequestBody {
  private body?: string;
  private bytes = 0;

  append(piece: unknown, first: boolean) {
    if (first) { this.body = ""; this.bytes = 0; }
    if (this.body === undefined || typeof piece !== "string") throw new Error();
    this.bytes += Buffer.byteLength(piece);
    if (this.bytes > 65536) { this.body = undefined; throw new Error(); }
    this.body += piece;
  }
  take() {
    const result = this.body;
    this.body = undefined;
    if (result === undefined) throw new Error();
    return result;
  }
}
