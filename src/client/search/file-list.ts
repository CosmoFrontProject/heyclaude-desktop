// Adapted from clouddev-base src/tools/file-list.ts (MIT; see LICENSE.clouddev-base).
import type { SEARCH_FILE_LIMITS } from "../../limits.js";
import type { createGitIgnore } from "./gitignore.js";
import type { createGitIndex } from "./git-index.js";
import type { CredentialSearchRules } from "../credential-paths.js";

export interface FileListPolicy {
  boundary: string;
  protectedPaths: string[];
  credentialRules: CredentialSearchRules;
  skipCredentials: boolean;
  fileLimits: typeof SEARCH_FILE_LIMITS;
}

// Self-contained factory: no imports or closure values survive into the eval worker.
export function createFileList(
  ignore: ReturnType<typeof createGitIgnore>,
  index: ReturnType<typeof createGitIndex>,
  policy: FileListPolicy,
  nodeRequire: NodeJS.Require,
) {
  const { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } = nodeRequire("node:fs") as typeof import("node:fs");
  const { homedir } = nodeRequire("node:os") as typeof import("node:os");
  const { dirname, isAbsolute, join, relative, resolve, sep } = nodeRequire("node:path") as typeof import("node:path");
  type Stats = import("node:fs").Stats;
  type Dirent = import("node:fs").Dirent;
  type IgnoreFile = ReturnType<typeof ignore.parseIgnoreFile>;
  const { configValue, IGNORE_CASE, isIgnored, parseIgnoreFile } = ignore;
  const { readIndexPaths } = index;
  const isInside = (file: string, root: string) => file === root || file.startsWith(root + sep);
  const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");
  const protectedPath = (file: string) => policy.protectedPaths.some((root) => isInside(file, root));
  const credentialPatterns = policy.credentialRules.patterns.map(({ source, flags }) => new RegExp(source, flags));
  const credentialPath = (file: string) => credentialPatterns.some((pattern) => pattern.test(file.split(sep).join("/")))
    || policy.credentialRules.directories.some((root) => isInside(file, root));

// Everything here is synchronous: it runs on the search worker thread, where
// blocking calls stall nothing else and a stuck call cannot hold a slot of
// libuv's thread pool, which the main thread shares.

/** Folders skipped outside Git repositories, where no .gitignore says what to skip. */
const DEFAULT_IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__",
  ".next", ".nuxt", ".turbo", ".cache", "dist", "build", "target", "coverage",
]);

const { ignoreBytes: MAX_IGNORE_FILE_BYTES, configBytes: MAX_CONFIG_FILE_BYTES, indexBytes: MAX_INDEX_BYTES } = policy.fileLimits;

// O_NONBLOCK keeps a FIFO from stalling the open. Files from the searched tree
// are also opened with O_NOFOLLOW, so a symlink is never read through.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const OPEN_FLAGS_NOFOLLOW = OPEN_FLAGS | (constants.O_NOFOLLOW ?? 0);

interface FileList {
  /** Paths relative to the listed folder, always with forward slashes. */
  files: string[];
  capped: boolean;
  /**
   * Folders that could not be read (permission denied and the like), relative like `files` ("" for the listed
   * folder itself). Whatever they hold is missing from `files`, so a search should say so.
   */
  unreadable: string[];
  credentials: string[];
  warnings: string[];
}

/** A regular file and its contents, as tryReadRegularFile read it. */
interface RegularFile {
  data: Buffer;
  stats: Stats;
}

/** Why tryReadRegularFile did not read a file. */
type ReadFailure =
  /** Gone: deleted, or a folder on the way replaced by a file, since it was listed. */
  | { reason: "missing" }
  /** A symlink (unless followed), folder, FIFO, socket or device. */
  | { reason: "not-regular" }
  /** Over `maxBytes`. `head` holds its first bytes when the caller asked for them, to tell what kind of file it is. */
  | { reason: "too-large"; size: number; head?: Buffer }
  /** There, but it could not be opened or read: permission denied, an I/O error. */
  | { reason: "unreadable"; code: string };

interface Folder {
  path: string;
  /** Relative to the listed folder, "/"-separated ("" for the folder itself). */
  rel: string;
  /** Set inside a Git repository. */
  repo: RepoState | undefined;
  /** Outside repositories: whether DEFAULT_IGNORED_DIRS are skipped. */
  skipDefaults: boolean;
}

interface Repo {
  /** Ignore files every folder of the repository starts with: global excludes, then info/exclude. */
  rules: IgnoreFile[];
  /** Files tracked in the index, read on first use. */
  tracked(): Tracked;
}

interface Tracked {
  /** Tracked regular files, as trackedKey()s of their paths from the repository root. */
  files: Set<string>;
  /** Every folder holding a tracked file, in the same form. */
  dirs: Set<string>;
}

interface RepoState {
  repo: Repo;
  /** The folder relative to the repository root; lower-cased when IGNORE_CASE. */
  rel: string;
  /** Ignore files in force, lowest precedence first. */
  rules: IgnoreFile[];
  /** Inside an ignored folder, where only tracked files are listed. */
  trackedOnly: boolean;
}

/**
 * List the regular files below `root` without running Git or any other program.
 *
 * Inside a Git repository the files Git would show are listed: tracked files
 * (read from .git/index), and untracked ones unless .gitignore files (also
 * those above `root`), .git/info/exclude or the user's global excludes file
 * ignore them. Nested repositories and submodules are entered and follow their
 * own rules. Outside repositories, DEFAULT_IGNORED_DIRS are skipped. Symlinks
 * are neither followed nor listed, and neither are folders, sockets, FIFOs or
 * devices. Folders that cannot be read are named in `unreadable`.
 *
 * `root` itself is always listed, even when ignored: a search of
 * "node_modules/pkg" covers all of it, minding only .gitignore files inside.
 * `workspaceRoot` bounds that check outside repositories.
 */
function listFiles(root: string, workspaceRoot: string, limit: number): FileList {
  let globalLoaded = false;
  let globalExcludes: IgnoreFile | undefined;

  const openRepo = (repoRoot: string): Repo => {
    if (!globalLoaded) {
      globalExcludes = readGlobalExcludes();
      globalLoaded = true;
    }

    let tracked: Tracked | undefined;

    return {
      rules: [globalExcludes, readInfoExclude(repoRoot)].filter((file) => file !== undefined),
      tracked: () => (tracked ??= readTracked(repoRoot)),
    };
  };

  const files: string[] = [];
  const unreadable: string[] = [];
  const credentials: string[] = [];
  let considered = 0;
  const pending: Folder[] = [startFolder(root, workspaceRoot, openRepo)];

  while (pending.length > 0) {
    const folder = pending.pop()!;
    // One realpath/lstat per directory, never per child: Dirents cannot introduce links.
    // The open of each file also uses O_NOFOLLOW and fstat. As with other file tools,
    // an external process replacing an ancestor after this check remains a TOCTOU boundary.
    try {
      if (!lstatSync(folder.path).isDirectory()) continue;
      const real = realpathSync.native(folder.path);
      if (real !== folder.path || !isInside(real, policy.boundary) || protectedPath(real)) continue;
    } catch (error) {
      if (!isMissing(error)) unreadable.push(folder.rel);
      continue;
    }
    const entries = readEntries(folder.path);

    if (entries === undefined) {
      unreadable.push(folder.rel);
      continue;
    }

    let state = folder.repo;

    // A nested repository or submodule starts over with its own rules (unless
    // it sits in an ignored folder, where only the outer tracked files count).
    if (folder.rel !== "" && !state?.trackedOnly && entries.some((entry) => entry.name === ".git")) {
      const repo = openRepo(folder.path);
      state = { repo, rel: "", rules: repo.rules, trackedOnly: false };
    }

    if (state && !state.trackedOnly && entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      const gitignore = readIgnoreFile(join(folder.path, ".gitignore"), state.rel);
      if (gitignore) state = { ...state, rules: [...state.rules, gitignore] };
    }

    const subfolders: Folder[] = [];

    for (const entry of entries) {
      const name = entry.name;
      const isDir = entry.isDirectory();

      // .git is never listed; symlinks and special files are neither listed nor followed.
      if (name.toLowerCase() === ".git" || (!isDir && !entry.isFile())) continue;
      if (entry.isFile() && considered++ >= limit) return { files, capped: true, unreadable, credentials, warnings: [...metadataWarnings] };
      const absolute = join(folder.path, name);
      if (protectedPath(absolute)) continue;
      if (policy.skipCredentials && credentialPath(absolute)) {
        credentials.push(absolute);
        continue;
      }

      const rel = folder.rel === "" ? name : `${folder.rel}/${name}`;
      let childRepo: RepoState | undefined;

      if (state) {
        const key = IGNORE_CASE ? name.toLowerCase() : name;
        const repoRel = state.rel === "" ? key : `${state.rel}/${key}`;
        let trackedOnly = state.trackedOnly;

        if (trackedOnly || (state.rules.length > 0 && isIgnored(state.rules, repoRel, key, isDir))) {
          // Git still lists tracked files with ignored names or in ignored folders.
          const tracked = state.repo.tracked();
          if (!(isDir ? tracked.dirs : tracked.files).has(trackedKey(repoRel))) continue;
          trackedOnly = true;
        }

        if (isDir) childRepo = { repo: state.repo, rel: repoRel, rules: state.rules, trackedOnly };
      } else if (isDir && folder.skipDefaults && DEFAULT_IGNORED_DIRS.has(name)) {
        continue;
      }

      if (isDir) {
        subfolders.push({ path: join(folder.path, name), rel, repo: childRepo, skipDefaults: folder.skipDefaults });
      } else {
        files.push(rel);
      }
    }

    // Depth first, in name order, so a capped listing is predictable.
    for (let i = subfolders.length - 1; i >= 0; i--) pending.push(subfolders[i]!);
  }

  return { files, capped: false, unreadable, credentials, warnings: [...metadataWarnings] };
}

function startFolder(root: string, workspaceRoot: string, openRepo: (repoRoot: string) => Repo): Folder {
  const repoRoot = findRepoRoot(root);

  if (repoRoot === undefined) {
    const insideSkipped = pathParts(workspaceRoot, root).some((part) => DEFAULT_IGNORED_DIRS.has(part));

    return { path: root, rel: "", repo: undefined, skipDefaults: !insideSkipped };
  }

  const repo = openRepo(repoRoot);
  const parts = pathParts(repoRoot, root);
  const keys = parts.map((part) => (IGNORE_CASE ? part.toLowerCase() : part));
  const rel = keys.join("/");
  let rules = repo.rules;
  let dir = repoRoot;

  // Apply the .gitignore files from the repository root down to `root`, and
  // check that no folder on the way is ignored.
  for (let i = 0; i < parts.length; i++) {
    const gitignore = readIgnoreFile(join(dir, ".gitignore"), keys.slice(0, i).join("/"));
    if (gitignore) rules = [...rules, gitignore];

    if (isIgnored(rules, keys.slice(0, i + 1).join("/"), keys[i]!, true)) {
      // Asked for by name though ignored: list all of it, minding only .gitignore files inside.
      return { path: root, rel: "", repo: { repo, rel, rules: [], trackedOnly: false }, skipDefaults: false };
    }

    dir = join(dir, parts[i]!);
  }

  return { path: root, rel: "", repo: { repo, rel, rules, trackedOnly: false }, skipDefaults: false };
}

/** The nearest folder at or above `start` that has a .git entry (folder, or file for submodules and worktrees). */
function findRepoRoot(start: string): string | undefined {
  for (let dir = start; ; dir = dirname(dir)) {
    try {
      if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return dir;
    } catch {
      // Unreadable: treat as no repository here.
    }

    if (dirname(dir) === dir) return undefined;
  }
}

/** The path segments leading from `from` down to `to`, or none when `to` is not below `from`. */
function pathParts(from: string, to: string): string[] {
  const rel = relative(from, to);

  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return [];

  return rel.split(sep);
}

/** A folder's entries in name order: none once it is gone, undefined when it cannot be read. */
function readEntries(path: string): Dirent[] | undefined {
  try {
    return readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (error) {
    // Deleted (or replaced by a file) since its parent was listed: nothing was lost. Any other error, such as
    // permission denied, hides files the caller should hear about.
    return isMissing(error) ? [] : undefined;
  }
}

function readIgnoreFile(path: string, base: string, follow = false): IgnoreFile | undefined {
  const file = readRegularFile(path, MAX_IGNORE_FILE_BYTES, follow);
  if (!file) return undefined;

  const parsed = parseIgnoreFile(file.data.toString("utf8"), base);

  return parsed.rules.length > 0 ? parsed : undefined;
}

const metadataWarnings = new Set<string>();
const metadata = new Map<string, { gitDir: string; commonDir: string } | undefined>();

/** Metadata has a small fixed cost; reject links and protected aliases before reading any bytes. */
function safeMetadataPath(file: string): boolean {
  if (protectedPath(file) || credentialPath(file)) return false;
  try {
    const real = realpathSync.native(file);
    return real === file && !protectedPath(real) && !credentialPath(real) && !lstatSync(file).isSymbolicLink();
  } catch { return false; }
}

function gitMetadata(repoRoot: string): { gitDir: string; commonDir: string } | undefined {
  if (metadata.has(repoRoot)) return metadata.get(repoRoot);
  const marker = join(repoRoot, ".git");
  const incomplete = () => {
    metadataWarnings.add(`Could not safely load the Git index for ${relative(policy.boundary, repoRoot) || "."}; tracked files matching ignore rules may be omitted.`);
    metadata.set(repoRoot, undefined);
    return undefined;
  };
  if (!safeMetadataPath(marker)) return incomplete();
  let gitDir = marker;
  try {
    if (!lstatSync(marker).isDirectory()) {
      const file = readRegularFile(marker, MAX_CONFIG_FILE_BYTES);
      const match = file && /^gitdir: (.+)\r?\n?$/.exec(file.data.toString("utf8"));
      if (!match) return incomplete();
      gitDir = resolve(repoRoot, match[1]!.trim());
      // A repository cannot nominate arbitrary metadata outside this workspace.
      if (!isInside(gitDir, policy.boundary) || !safeMetadataPath(gitDir) || !lstatSync(gitDir).isDirectory()) return incomplete();
    }
    let commonDir = gitDir;
    const common = readRegularFile(join(gitDir, "commondir"), MAX_CONFIG_FILE_BYTES);
    if (common) {
      commonDir = resolve(gitDir, common.data.toString("utf8").trim());
      if (!isInside(commonDir, policy.boundary) || !safeMetadataPath(commonDir) || !lstatSync(commonDir).isDirectory()) return incomplete();
    }
    const found = { gitDir, commonDir };
    metadata.set(repoRoot, found);
    return found;
  } catch { return incomplete(); }
}

/** Worktrees and submodules may use metadata elsewhere within this workspace. */
function readInfoExclude(repoRoot: string): IgnoreFile | undefined {
  const meta = gitMetadata(repoRoot);
  return meta ? readIgnoreFile(join(meta.commonDir, "info", "exclude"), "") : undefined;
}

/** Index contents are only compared with enumerated regular files, never used as paths to open. */
function readTracked(repoRoot: string): Tracked {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const meta = gitMetadata(repoRoot);
  let paths: string[] | undefined;

  try {
    if (meta) {
      const indexPath = join(meta.gitDir, "index");
      const index = readRegularFile(indexPath, MAX_INDEX_BYTES);
      paths = index && readIndexPaths(index.data);
      // An unborn repository legitimately has no index. Any existing but unusable index is disclosed.
      if (!paths && lstatSync(indexPath, { throwIfNoEntry: false })) {
        metadataWarnings.add(`Could not read the Git index for ${relative(policy.boundary, repoRoot) || "."}; tracked files matching ignore rules may be omitted.`);
      }
    }
  } catch {
    // No usable index: nothing counts as tracked.
  }

  for (const path of paths ?? []) {
    const key = trackedKey(IGNORE_CASE ? path.toLowerCase() : path);
    files.add(key);

    // Folders are added deepest first, so one already present has its parents too.
    for (let slash = key.lastIndexOf("/"); slash > 0; slash = key.lastIndexOf("/", slash - 1)) {
      const dir = key.slice(0, slash);
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }

  return { files, dirs };
}

const NON_ASCII = /[^\x00-\x7f]/;

/** Git stores paths precomposed (NFC) on macOS while the disk may not; compare them in one form. */
function trackedKey(path: string): string {
  return NON_ASCII.test(path) ? path.normalize("NFC") : path;
}

function readGlobalExcludes(): IgnoreFile | undefined {
  const path = globalExcludesPath();

  return path === undefined ? undefined : readIgnoreFile(path, "");
}

/**
 * The global ignore file Git reads: core.excludesFile from the user's own Git
 * config (~/.gitconfig or $XDG_CONFIG_HOME/git/config, or $GIT_CONFIG_GLOBAL),
 * else $XDG_CONFIG_HOME/git/ignore, which defaults to ~/.config/git/ignore.
 */
function globalExcludesPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = homedir();
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  const configs = env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : [join(configHome, "git", "config"), join(home, ".gitconfig")];
  let setting: string | undefined;

  for (const config of configs) {
    const file = readRegularFile(config, MAX_CONFIG_FILE_BYTES);
    const value = file && configValue(file.data.toString("utf8"), "core", "excludesfile");

    if (value !== undefined) setting = value;
  }

  if (setting === undefined) return join(configHome, "git", "ignore");
  if (setting.startsWith("~/")) return join(home, setting.slice(2));

  return isAbsolute(setting) ? setting : undefined;
}

/**
 * Read a regular file of at most `maxBytes`. Returns undefined for anything
 * else: missing, too large, unreadable, a folder, FIFO or device, or (unless
 * `follow`) a symlink. Never blocks on a FIFO.
 */
function readRegularFile(path: string, maxBytes: number, follow = false): RegularFile | undefined {
  if (!safeMetadataPath(path)) return undefined;
  const file = tryReadRegularFile(path, maxBytes, follow);

  return "reason" in file ? undefined : file;
}

/**
 * readRegularFile, saying why when it reads nothing. For a file over `maxBytes`, `headBytes` asks for its first
 * bytes, read from the same open file, so they belong to the file that was found too large.
 */
function tryReadRegularFile(path: string, maxBytes: number, follow = false, headBytes = 0): RegularFile | ReadFailure {
  let fd: number;

  try {
    fd = openSync(path, follow ? OPEN_FLAGS : OPEN_FLAGS_NOFOLLOW);
  } catch (error) {
    return openFailure(error);
  }

  try {
    const stats = fstatSync(fd);

    if (!stats.isFile()) return { reason: "not-regular" };

    if (stats.size > maxBytes) {
      return headBytes > 0
        ? { reason: "too-large", size: stats.size, head: readStart(fd, Math.min(headBytes, stats.size)) }
        : { reason: "too-large", size: stats.size };
    }

    return { data: readStart(fd, stats.size), stats };
  } catch (error) {
    return { reason: "unreadable", code: errorCode(error) };
  } finally {
    closeSync(fd);
  }
}

/** The first `length` bytes of the open file `fd`: fewer when it has shrunk since its size was taken. */
function readStart(fd: number, length: number): Buffer {
  const data = Buffer.allocUnsafe(length);
  let filled = 0;

  while (filled < length) {
    const read = readSync(fd, data, filled, length - filled, filled);
    if (read === 0) break;
    filled += read;
  }

  return data.subarray(0, filled);
}

function openFailure(error: unknown): ReadFailure {
  if (isMissing(error)) return { reason: "missing" };

  // O_NOFOLLOW refuses a symlink with ELOOP.
  const code = errorCode(error);

  return code === "ELOOP" ? { reason: "not-regular" } : { reason: "unreadable", code };
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? String(error);
}


return { listFiles, tryReadRegularFile, readRegularFile };
}
