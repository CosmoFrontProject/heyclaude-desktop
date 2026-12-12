// Also embedded in the remote auth worker. Keep these functions self-contained.
import type * as Fs from "node:fs";

export function readOAuthToken(fs: typeof Fs, dir: string): string | undefined {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return;
    fd = fs.openSync(dir + "/heyclaude-oauth-token", fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7177) !== 0 || stat.size > 16384) return;
    const contents = fs.readFileSync(fd, "utf8");
    return /^(sk-ant-oat01-[A-Za-z0-9_-]{20,})\n?$/.exec(contents)?.[1];
  } catch (error) {
    if (["ENOENT", "ELOOP", "ENXIO"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function writeOAuthToken(fs: typeof Fs, dir: string, token: string, nonce: string) {
  if (!/^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/.test(token) || token.length >= 16384) throw Error("invalid_token");
  if (!fs.lstatSync(dir).isDirectory()) throw Error("unsafe_path");
  fs.chmodSync(dir, 0o700);
  const dest = dir + "/heyclaude-oauth-token";
  const previous = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw Error("unsafe_path");
  const temp = dest + ".tmp-" + nonce;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, token + "\n");
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, dest);
  } finally { fs.rmSync(temp, { force: true }); }
}
