import { systemIO } from "../../src/server/netcheck-io.js";
import { address, offlineIO } from "./netcheck.js";

Object.assign(systemIO, offlineIO());
globalThis.fetch = async () => Response.json({ ip: address });
await import("../../src/server/server.js");
