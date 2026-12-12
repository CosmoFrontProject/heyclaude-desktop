// Types for package-app.mjs (used by test/update.e2e.ts and the release tool).
export interface PackageSummary { app: string; identity: string; release: number; version: string; updateSource: boolean; electron: string; electronZip: string; sizeKiB: number; asarBytes: number; asarSha256: string }
export function packageApp(options?: { out?: string; force?: boolean; skipBuild?: boolean; platform?: "darwin" | "win32"; arch?: "x64" | "arm64"; env?: NodeJS.ProcessEnv }): Promise<PackageSummary>;
export const APP_NAME: string;
export const BUNDLE_ID: string;
export function writeWindowsBuildInfo(dir: string, build: { release: number; version: string } | null): void;
export function checkTerminalAddon(unpacked: string, platform: string, arch: string): void;
export function checkPdfFiles(unpacked: string): void;
/** Sign a packaged .app again with a named identity; resolves to its designated requirement. */
export function signApp(app: string, identity: string): Promise<string>;
