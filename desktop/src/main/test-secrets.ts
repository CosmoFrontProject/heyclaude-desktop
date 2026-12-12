/**
 * Issue #23: UI tests in CI have no keychain (a temporary HOME, or Linux without a keyring). Only a test
 * process (HEYCLAUDE_USER_DATA set) that also asks for it keeps secrets in memory: nothing is written to
 * secrets.bin, nothing is read from it or imported from ~/.config/heyclaude, and the keys are gone at quit.
 * Without both variables store.ts is unchanged: safeStorage or an error, never plain text on disk.
 */
export function memorySecrets(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.HEYCLAUDE_USER_DATA && env.HEYCLAUDE_TEST_SECRETS === "memory";
}
