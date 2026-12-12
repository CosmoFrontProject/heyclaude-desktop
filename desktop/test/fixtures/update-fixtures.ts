// Issue #15 test fixtures: throwaway Ed25519 release keys, fake app bundles (a shell script that answers the
// self-check switch), zips made with ditto, signed release.json, and a mock update source on 127.0.0.1.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { ENVELOPE_FORMAT, NAMESPACE, type Manifest } from "../../src/main/update/manifest";
import { keyFingerprint, rawPublicKey, signSshSig } from "../../src/main/update/sshsig";
import { SELF_CHECK_FLAG } from "../../src/main/update/build-info";

export const BUNDLE_ID = "com.aipipedream.heyclaude.test";

export function makeKey(): { privateKey: KeyObject; pub: Buffer; blob: string; fingerprint: string } {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pub = rawPublicKey(privateKey);
  const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), pub]).toString("base64");
  return { privateKey, pub, blob, fingerprint: keyFingerprint(pub) };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A minimal .app: Info.plist with our keys and an executable that prints `selfCheck` for the self-check switch. */
export function fakeApp(app: string, o: { release: number; version: string; selfCheck?: string; bundleId?: string; marker?: string }): string {
  mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
  const keys: Record<string, string> = { CFBundleIdentifier: o.bundleId ?? BUNDLE_ID, CFBundleExecutable: "heyClaude", CFBundlePackageType: "APPL",
    HeyClaudeRelease: String(o.release), HeyClaudeReleaseVersion: o.version };
  writeFileSync(path.join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${Object.entries(keys).map(([k, v]) => `<key>${esc(k)}</key><string>${esc(v)}</string>`).join("")}</dict></plist>
`);
  const line = o.selfCheck ?? `release=${o.release} version=${o.version} source=no`;
  writeFileSync(path.join(app, "Contents/MacOS/heyClaude"), `#!/bin/sh
if [ "$1" = "${SELF_CHECK_FLAG}" ]; then printf '%s\\n' '${line}'; exit 0; fi
exit 3
`);
  chmodSync(path.join(app, "Contents/MacOS/heyClaude"), 0o755);
  writeFileSync(path.join(app, "Contents/marker"), o.marker ?? `${o.release}`);
  return app;
}

export const selfCheckFor = (release: number, version: string, url: string, fingerprints: string[]) =>
  `release=${release} version=${version} source=yes url=${url} keys=${[...fingerprints].sort().join(",")}`;

/** ditto -c -k --keepParent, as the release tool makes the update file. */
export function zipApp(app: string, zip: string): { size: number; sha256: string; bytes: Buffer } {
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip]);
  const bytes = readFileSync(zip);
  return { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
}

export function manifest(o: Partial<Manifest> & { release: number; version: string; file?: { name: string; size: number; sha256: string } }, now = Date.now()): Manifest {
  return {
    release: o.release, version: o.version,
    published: o.published ?? new Date(now - 3600_000).toISOString(),
    expires: o.expires ?? new Date(now + 60 * 86400_000).toISOString(),
    rollout: o.rollout ?? ["*"],
    files: o.files ?? (o.file ? { "darwin/arm64": o.file } : {}),
    ...(o.source ? { source: o.source } : {}),
  };
}

export function envelope(m: unknown, key: KeyObject, o: { namespace?: string; raw?: Buffer } = {}): Buffer {
  const raw = o.raw ?? Buffer.from(JSON.stringify(m));
  return Buffer.from(JSON.stringify({ format: ENVELOPE_FORMAT, manifest: raw.toString("base64"), signature: signSshSig(key, raw, o.namespace ?? NAMESPACE) }));
}

export interface MockSource {
  url: string;
  requests: string[];
  /** The Range header of each request ("" without one), in request order. */
  ranges: string[];
  routes: Map<string, (res: http.ServerResponse, req: http.IncomingMessage) => void>;
  /** Files answer a Range request "bytes=<n>-" with 206 (issue #72 G), unless ranges is false. */
  serve(name: string, body: Buffer, status?: number, o?: { ranges?: boolean }): void;
  close(): Promise<void>;
}

/** An update source on 127.0.0.1 (plain http, which only test builds and tests accept). */
export async function mockSource(): Promise<MockSource> {
  const requests: string[] = [], ranges: string[] = [];
  const routes = new Map<string, (res: http.ServerResponse, req: http.IncomingMessage) => void>();
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? "");
    ranges.push(req.headers.range ?? "");
    const route = routes.get((req.url ?? "").split("?")[0]);
    if (route) route(res, req);
    else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/hc/`, requests, ranges, routes,
    serve(name, body, status = 200, o = {}) {
      routes.set(`/hc/${name}`, (res, req) => {
        const from = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
        if (from && status === 200 && o.ranges !== false && Number(from[1]) < body.length) {
          const start = Number(from[1]);
          res.writeHead(206, { "content-length": body.length - start, "content-range": `bytes ${start}-${body.length - 1}/${body.length}` });
          res.end(body.subarray(start));
          return;
        }
        res.writeHead(status, { "content-length": body.length });
        res.end(body);
      });
    },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
