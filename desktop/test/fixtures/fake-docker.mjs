#!/usr/bin/env node
import { runRuntime } from "./fake-container-runtime.mjs";
await runRuntime("docker");
