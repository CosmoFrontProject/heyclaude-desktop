// The start page before a session exists: the server's command list (the / menu) and model list (the model menu),
// from GET /catalog (src/server/server-catalog.ts) through the same loopback endpoint the sessions use. 0.4.0 servers
// only answer GET /commands, older ones neither (404: no lists). Display data only, cleaned again here.
import http from "node:http";
import { cleanCommands, cleanModelChoices, type ModelChoice, type SlashCommandInfo } from "../../../../src/protocol";

/** The server may start a short-lived Claude Code process to answer; that can take a while on a cold host. */
export const CATALOG_FETCH_TIMEOUT_MS = 100_000;
const MAX_BODY = 256 * 1024;

export interface ServerLists { commands: SlashCommandInfo[]; models: ModelChoice[] }

export async function fetchCatalog(wsUrl: string, token: string, timeoutMs = CATALOG_FETCH_TIMEOUT_MS): Promise<ServerLists> {
  const url = /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})(\/.*)?$/.exec(wsUrl);
  if (!url) return { commands: [], models: [] };
  const host = url[1].replace(/^\[|\]$/g, ""), port = Number(url[2]);
  let answer = await getJson(host, port, "/catalog", token, timeoutMs);
  if (answer === 404) answer = await getJson(host, port, "/commands", token, timeoutMs);
  const value = typeof answer === "object" && answer ? answer as { commands?: unknown; models?: unknown } : {};
  return { commands: cleanCommands(value.commands), models: cleanModelChoices(value.models) };
}

/** The parsed body of a 200 answer, 404 for an older server, undefined for anything else. */
function getJson(host: string, port: number, path: string, token: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: unknown) => { if (settled) return; settled = true; clearTimeout(timer); request.destroy(); resolve(value); };
    const request = http.request({ host, port, path, method: "GET", agent: false, headers: { Authorization: `Bearer ${token}` } }, (response) => {
      if (response.statusCode !== 200) { response.resume(); return finish(response.statusCode === 404 ? 404 : undefined); }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; if (body.length > MAX_BODY) finish(undefined); });
      response.on("error", () => finish(undefined));
      response.on("end", () => { try { finish(JSON.parse(body)); } catch { finish(undefined); } });
    });
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    request.on("error", () => finish(undefined));
    request.end();
  });
}
