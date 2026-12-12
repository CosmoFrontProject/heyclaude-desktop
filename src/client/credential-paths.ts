// One credential inventory for bash hard rules, file approvals and search filtering.
import os from "node:os";
import path from "node:path";
import { canonicalPathNames, isPathWithin } from "./workspace-safety.js";

export const HOME_CREDENTIAL_PATHS = [
  ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".config/gh",
  // Issue #72 C: heyClaude's own secrets (server token, API key, the app's data folder with secrets.bin and session
  // credentials; the file tools refuse these outright, bash asks), more cloud CLIs, shell history and other stores.
  ".config/heyclaude", "Library/Application Support/heyClaude", "Library/Application Support/heyclaude-desktop",
  ".config/gcloud", ".azure", ".zsh_history", ".bash_history", ".cargo/credentials", ".cargo/credentials.toml", ".pgpass",
  "Library/Application Support/Firefox/Profiles", ".mozilla/firefox",
  // 2026-11-27: Claude Code's own login on this computer (where it is not in the keychain). With the home folder as
  // the workspace it was read like any other file; the local skills folder next to it (~/.claude/skills) stays readable.
  ".claude/.credentials.json",
] as const;
/**
 * Issue #72 C: credential files that also turn up inside projects (a project's .npmrc with an auth token, a checked-in
 * .netrc), matched by name anywhere, not only under the home folder.
 */
export const CREDENTIAL_FILE_NAMES = [".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass"] as const;
/**
 * Windows stores under the profile (relative to the home folder, `/`-separated): the credential vault, the DPAPI
 * master keys that decrypt it and every browser's saved passwords and cookies (any process of the user can decrypt
 * them), GitHub CLI tokens and the PowerShell command history. Checked on every platform; they only exist on Windows.
 */
export const WINDOWS_CREDENTIAL_PATHS = [
  "AppData/Roaming/Microsoft/Credentials", "AppData/Local/Microsoft/Credentials", "AppData/Roaming/Microsoft/Protect",
  "AppData/Roaming/Microsoft/Vault", "AppData/Local/Microsoft/Vault", "AppData/Roaming/GitHub CLI",
  "AppData/Local/Google/Chrome/User Data", "AppData/Local/Microsoft/Edge/User Data",
  "AppData/Local/BraveSoftware/Brave-Browser/User Data", "AppData/Roaming/Mozilla/Firefox/Profiles",
  "AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine",
] as const;
export const PRIVATE_KEY_NAMES = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"] as const;
export const ENV_EXAMPLE_SUFFIXES = ["example", "sample", "template"] as const;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A space inside an entry may be written escaped in a command (`Application\ Support`).
const homeEntries = HOME_CREDENTIAL_PATHS.map((entry) => escape(entry).replaceAll(" ", String.raw`\\? `)).join("|");
const credentialFile = new RegExp(`^(?:${CREDENTIAL_FILE_NAMES.map(escape).join("|")})$`, "i");
const dockerConfig = /(?:^|\/)\.docker\/config\.json$/i;
const privateKeys = PRIVATE_KEY_NAMES.map(escape).join("|");
const envName = String.raw`\.env(?:\.(?!(?:${ENV_EXAMPLE_SUFFIXES.join("|")})\b)[\w.-]+)?`;
const envFile = new RegExp(`^${envName}$`, "i");
const privateKey = new RegExp(`\\b(?:${privateKeys})\\b`, "i");
// The home folder as a command may spell it: ~, $HOME, Windows' USERPROFILE in Git Bash, cmd and PowerShell syntax,
// and literal profile paths (C:/Users/<name>, Git Bash's /c/Users/<name>; Windows names may contain spaces).
const homeAlias = String.raw`(?:~|\$HOME|\$\{HOME\}|\$USERPROFILE|\$\{USERPROFILE\}|%USERPROFILE%|\$env:USERPROFILE|/Users/[^/\s]+|/home/[^/\s]+|(?:[A-Z]:|/[A-Z])/Users/[^/]+)`;
const homeCredential = new RegExp(String.raw`${homeAlias}/(?:${homeEntries})\b`, "i");
// APPDATA is <home>/AppData/Roaming and LOCALAPPDATA <home>/AppData/Local; either base may precede any entry. A space
// inside an entry may be written escaped (`GitHub\ CLI`) or, after judgeBash turns backslashes into slashes, `/ `.
const windowsBase = String.raw`(?:${homeAlias}/AppData/(?:Roaming|Local)|\$\{?(?:APPDATA|LOCALAPPDATA)\}?|%(?:APPDATA|LOCALAPPDATA)%|\$env:(?:APPDATA|LOCALAPPDATA))`;
const windowsEntries = [...new Set(WINDOWS_CREDENTIAL_PATHS.map((entry) => entry.replace(/^AppData\/(?:Roaming|Local)\//, "")))]
  .map((entry) => escape(entry).replaceAll(" ", String.raw`[\\/]? `)).join("|");
const windowsCredential = new RegExp(String.raw`${windowsBase}/(?:${windowsEntries})(?=$|[\s/\\'";|&)<>])`, "i");

export interface CredentialSearchRules {
  patterns: Array<{ source: string; flags: string }>;
  directories: string[];
}

/** Same inventory as credentialPathReason, prepared once instead of resolving each file. */
export function credentialSearchRules(home = os.homedir()): CredentialSearchRules {
  const patterns = [
    new RegExp(`(?:^|/)${envName}(?:/|$)`, "i"),
    new RegExp(`(?:^|/)(?:${CREDENTIAL_FILE_NAMES.map(escape).join("|")})$`, "i"),
    /(?:^|\/)\.docker\/config\.json$/i,
    privateKey,
    /Library\/Keychains(?:\/|$)/i,
    homeCredential,
    windowsCredential,
  ];
  return {
    patterns: patterns.map(({ source, flags }) => ({ source, flags })),
    directories: credentialDirectories(home).flatMap((directory) => canonicalPathNames(directory)),
  };
}

export const CREDENTIAL_COMMAND_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [homeCredential, "涉及凭据文件"],
  [windowsCredential, "涉及凭据文件"],
  [/(?:^|[\s;&|(/"'])(?:cmdkey|vaultcmd)(?:\.exe)?(?=$|[\s"';&|)])/i, "读取 Windows 凭据"],
  [/\bkeymgr(?:\.dll)?\b/i, "读取 Windows 凭据"],
  [privateKey, "涉及 SSH 私钥"],
  [/\bsecurity\s+(find|dump|export|delete)-/, "读取钥匙串"],
  [/Library\/Keychains/i, "读取钥匙串"],
  [new RegExp(String.raw`(^|[\s/'"=<>])${envName}(?=$|[\s'";|&)<>])`, "i"), "涉及 .env 凭据文件"],
  // Issue #72 C: a wildcard after .env (`cat .env*`) reaches the same files.
  [/(^|[\s/'"=<>])\.env[\w.-]*[*?[]/i, "涉及 .env 凭据文件"],
  [new RegExp(String.raw`(^|[\s/'"=<>])(?:${CREDENTIAL_FILE_NAMES.map(escape).join("|")}|\.docker/config\.json)(?=$|[\s'";|&)<>])`, "i"), "涉及凭据文件"],
  // Issue #72 C: commands that print stored tokens or the whole environment.
  [/\bgh\s+auth\s+(?:token\b|status\b[^;&|]*(?:\s-t\b|--show-token))/, "读取登录凭据"],
  [/(?:^|[;&|(]\s*)(?:[^\s;&|()'"=:]*\/)?(?:printenv|env)\s*(?:$|[;&|>)])/, "读取全部环境变量"],
  [/(?:^|[;&|(]\s*)(?:[^\s;&|()'"=:]*\/)?printenv\s+[^;&|]*(?:KEY|TOKEN|SECRET|PASS|CRED|AUTH)/i, "读取环境变量里的凭据"],
  [/(?:^|[;&|(]\s*)export\s+-p\s*(?:$|[;&|>)])/, "读取全部环境变量"],
];

/** The caller checks both the requested path and its resolved target. No file contents are read. */
export function credentialPathReason(file: string, home = os.homedir()): string | undefined {
  const abs = path.resolve(file.replace(/^~(?=\/|$)/, home));
  const parts = abs.split(path.sep);
  if (parts.some((part) => envFile.test(part))) return "涉及 .env 凭据文件";
  if (parts.some((part) => privateKey.test(part))) return "涉及 SSH 私钥";
  if (credentialFile.test(path.basename(abs)) || dockerConfig.test(abs.split(path.sep).join("/"))) return "涉及凭据文件";
  if (/Library\/Keychains(?:\/|$)/i.test(abs)) return "读取钥匙串";
  if (homeCredential.test(abs) || windowsCredential.test(abs) || credentialDirectories(home).some((directory) => isPathWithin(abs, directory))) return "涉及凭据文件";
  return undefined;
}

/** Credential folders on this machine: the home entries, and the Windows ones under the profile and under APPDATA /
 * LOCALAPPDATA when Windows points those somewhere else (redirected or roaming profiles). */
function credentialDirectories(home: string): string[] {
  const directories: string[] = [...HOME_CREDENTIAL_PATHS, ...WINDOWS_CREDENTIAL_PATHS].map((entry) => path.join(home, entry));
  if (process.platform === "win32") {
    for (const [variable, prefix] of [["APPDATA", "AppData/Roaming/"], ["LOCALAPPDATA", "AppData/Local/"]] as const) {
      const base = process.env[variable];
      if (!base || !path.isAbsolute(base)) continue;
      for (const entry of WINDOWS_CREDENTIAL_PATHS) if (entry.startsWith(prefix)) directories.push(path.join(base, entry.slice(prefix.length)));
    }
  }
  return [...new Set(directories)];
}
