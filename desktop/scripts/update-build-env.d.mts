// Types for update-build-env.mjs (used by electron.vite.config.ts, package-app.mjs and the tests).
export interface UpdateBuildValues { release: number; version: string; url: string; keys: string; testLoopback: boolean }
export function updateBuildFromEnv(env?: Record<string, string | undefined>): UpdateBuildValues | null;
export function parseBaseUrl(raw: string, testLoopback?: boolean): URL;
