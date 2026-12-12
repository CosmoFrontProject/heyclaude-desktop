// Issue #15: the values a release build writes into the app (electron.vite.config.ts `define`, read by
// src/main/update/build-info.ts). A build without HEYCLAUDE_RELEASE (npm run dev, plain npm run build) gets null and
// never updates itself. Checked here so that a typo fails the build instead of producing an app that cannot update.
//
//   HEYCLAUDE_RELEASE          release number, 1..9999999999 (YYYYMMDDNN), only ever grows
//   HEYCLAUDE_RELEASE_VERSION  label for people, [A-Za-z0-9][A-Za-z0-9._-]{0,63}
//   HEYCLAUDE_UPDATE_URL       https://<host>[:port]/<path>/ or github:<owner>/<repo> for GitHub Releases
//   HEYCLAUDE_UPDATE_KEYS      trusted release keys: ssh-ed25519 public key lines or their base64 blobs, comma separated
//   HEYCLAUDE_UPDATE_TEST_LOOPBACK=1  test builds only: also accept http://127.0.0.1:<port>/<path>/ (a mock source)
//
// URL and keys go together: both or neither. Without them the build has a release number (the managed server's
// version carries it, issue #15 item 6) but no update source.

const RELEASE_RE = /^[1-9][0-9]{0,9}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BLOB_RE = /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}=?$/; // "ssh-ed25519" + 32-byte key

export function updateBuildFromEnv(env = process.env) {
  const release = env.HEYCLAUDE_RELEASE ?? "";
  const version = env.HEYCLAUDE_RELEASE_VERSION ?? "";
  const url = env.HEYCLAUDE_UPDATE_URL ?? "";
  const keys = env.HEYCLAUDE_UPDATE_KEYS ?? "";
  const testLoopback = env.HEYCLAUDE_UPDATE_TEST_LOOPBACK === "1";
  if (!release) {
    if (version || url || keys || testLoopback) throw new Error("HEYCLAUDE_RELEASE_VERSION / HEYCLAUDE_UPDATE_URL / HEYCLAUDE_UPDATE_KEYS need HEYCLAUDE_RELEASE");
    return null;
  }
  if (!RELEASE_RE.test(release)) throw new Error("HEYCLAUDE_RELEASE must be 1..9999999999 (YYYYMMDDNN)");
  if (!VERSION_RE.test(version)) throw new Error("HEYCLAUDE_RELEASE_VERSION must be 1-64 of [A-Za-z0-9._-] starting with a letter or digit");
  if (!!url !== !!keys) throw new Error("HEYCLAUDE_UPDATE_URL and HEYCLAUDE_UPDATE_KEYS go together");
  if (url) parseBaseUrl(url, testLoopback);
  const blobs = keys ? keys.split(",").map((k) => k.trim()).filter(Boolean).map((k) => {
    const f = k.split(/\s+/);
    const blob = f.length === 1 ? f[0] : f[0] === "ssh-ed25519" ? f[1] : "";
    if (!BLOB_RE.test(blob)) throw new Error("HEYCLAUDE_UPDATE_KEYS: not an ssh-ed25519 public key");
    return blob;
  }) : [];
  if (url && (blobs.length < 1 || blobs.length > 8)) throw new Error("HEYCLAUDE_UPDATE_KEYS must list 1..8 keys");
  return { release: Number(release), version, url, keys: blobs.join(","), testLoopback };
}

export function parseBaseUrl(raw, testLoopback = false) {
  if (raw.startsWith("github:")) {
    const match = /^github:([a-zA-Z0-9-]{1,39})\/([a-zA-Z0-9._-]{1,100})$/.exec(raw);
    if (!match || match[0] !== raw || /^-|--|-$/.test(match[1]) || [".", ".."].includes(match[2])) {
      throw new Error("update source must be github:<owner>/<repo>");
    }
    return new URL(raw);
  }
  let u;
  try { u = new URL(raw); } catch { throw new Error("HEYCLAUDE_UPDATE_URL is not a URL"); }
  const loopback = testLoopback && u.protocol === "http:" && u.hostname === "127.0.0.1";
  if (!(u.protocol === "https:" || loopback) || !u.hostname || u.username || u.password || u.search || u.hash
    || !u.pathname.endsWith("/") || /\s/.test(raw) || u.href !== raw) {
    throw new Error("HEYCLAUDE_UPDATE_URL must be https://<host>[:port]/<path>/ without user info, query or fragment");
  }
  return u;
}
