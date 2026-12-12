// Only preloaded by the release CLI test. Every HTTPS request goes to the loopback fixture.
const https = require("node:https");
const http = require("node:http");
const assert = require("node:assert/strict");
https.request = (url, options, callback) => {
  assert.ok(["github.com", "release-assets.githubusercontent.com"].includes(url.hostname));
  assert.equal(options.minVersion, "TLSv1.2");
  assert.equal(options.headers.authorization, undefined);
  assert.equal(options.headers.cookie, undefined);
  return http.request({ hostname: "127.0.0.1", port: Number(process.env.HC_FIXTURE_PORT),
    path: url.pathname + url.search, ...options }, callback);
};
