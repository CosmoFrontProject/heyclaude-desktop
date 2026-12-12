// Loaded into every desktop test process (package.json `test` script uses --import) and by fake-ssh.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const fixtures = path.dirname(fileURLToPath(import.meta.url));
const RUNTIMES = ['podman', 'docker'];
/** The "remote" host must only see the fixtures' fake runtimes. A runner with real podman/docker on PATH
 *  (GitHub's Ubuntu image has both) would otherwise start real rootless containers under the test HOME.
 *  Each PATH directory holding a real one is replaced by a cached copy (in the temp dir, outside the test HOME)
 *  made of symlinks to everything else. */
export function hideHostRuntimes(value) {
  return (value || '').split(path.delimiter).filter(Boolean).map((dir) => {
    const real = RUNTIMES.filter((name) => {
      try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); } catch { return false; }
      try { return !fs.realpathSync(path.join(dir, name)).startsWith(fixtures + path.sep); } catch { return true; }
    });
    if (!real.length) return dir;
    const shadow = path.join(os.tmpdir(), `hc-fake-ssh-path-${process.getuid?.() ?? 0}`, Buffer.from(dir).toString('hex'));
    if (!fs.existsSync(path.join(shadow, '.complete'))) {
      fs.mkdirSync(shadow, { recursive: true });
      for (const entry of fs.readdirSync(dir)) {
        if (RUNTIMES.includes(entry)) continue;
        try { fs.symlinkSync(path.join(dir, entry), path.join(shadow, entry)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      fs.writeFileSync(path.join(shadow, '.complete'), '');
    }
    return shadow;
  }).join(path.delimiter);
}

process.env.PATH = hideHostRuntimes(process.env.PATH);
