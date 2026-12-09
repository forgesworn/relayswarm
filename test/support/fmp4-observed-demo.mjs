// Serve a test-only observed build on the same owned HTTP server. No browser
// routing/cache override; production source files and all other routes unchanged.
import assert from "node:assert/strict";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { startDemoServer } from "../../demo/server.mjs";
export function observedFmp4Client(original, { includeMediaPath = false } = {}) {
  const marker = "      initialLoader = hls.config.fLoader;", videoMarker = 'const video = document.querySelector("video");';
  assert.equal(original.split(marker).length, 2, "The exact test observation seam must be unique");
  assert.equal(original.split(videoMarker).length, 2, "The exact video observation seam must be unique");
  const observeMediaPath = includeMediaPath ? ", undefined, true" : "";
  return 'import { installFmp4StartupObserver } from "../test/support/fmp4-startup-observer.mjs";\n' +
    original.replace(videoMarker, videoMarker + '\nconst startupObserver = installFmp4StartupObserver(() => hls, video, byId("quality")' + observeMediaPath + ');').replace(marker, marker + '\n      startupObserver.attach(hls, Hls.Events);') +
    '\nObject.defineProperty(window, "relaySwarmFmp4Startup", { value: () => startupObserver.snapshot() });\n';
}
export async function startObservedFmp4Demo(options, { useDemoDefines = false, includeMediaPath = false } = {}) {
  const path = fileURLToPath(new URL("../../demo/client.mjs", import.meta.url));
  const original = await readFile(path, "utf8"), contents = observedFmp4Client(original, { includeMediaPath });
  const define = useDemoDefines ? {
    RELAYSWARM_PLAYBACK_QUALIFICATION: options.playbackQualification === true ? "true" : "false",
    RELAYSWARM_INLINE_POLICY_ENDPOINT: JSON.stringify(options.policySessionSnapshot === false ? null : "/delivery-policy.json?session=1"),
  } : undefined;
  const built = await build({ stdin: { contents, resolveDir: dirname(path), sourcefile: path }, bundle: true, format: "esm", platform: "browser", write: false, minify: true, logLevel: "silent", define });
  const bytes = built.outputFiles[0].contents;
  let server, demo; const create = http.createServer;
  try {
    http.createServer = (...args) => { assert.equal(server, undefined); server = create(...args); return server; }; syncBuiltinESMExports();
    demo = await startDemoServer(options);
  } finally { http.createServer = create; syncBuiltinESMExports(); }
  try {
    assert.equal(server.address().port, Number(new URL(demo.base).port));
    const handlers = server.listeners("request"); assert.equal(handlers.length, 1); server.removeListener("request", handlers[0]);
    server.on("request", (req, res) => {
      if (new URL(req.url, demo.base).pathname === "/client.js") {
        const end = res.end, writeHead = res.writeHead;
        // The replacement body is unencoded and has no production validator.
        delete req.headers["accept-encoding"]; delete req.headers["if-none-match"];
        // The observed bundle has its own length; preserve all other server headers.
        res.writeHead = function (status, headers) {
          if (status !== 200) return writeHead.call(this, status, headers);
          const replaced = { ...headers, "content-length": bytes.byteLength }; delete replaced.etag;
          return writeHead.call(this, status, replaced);
        };
        res.end = function (body, ...rest) { return end.call(this, this.statusCode === 200 ? req.method === "HEAD" ? undefined : bytes : body, ...rest); };
      }
      handlers[0](req, res);
    });
    return { ...demo, observation: { productionClientSHA256: createHash("sha256").update(original).digest("hex"), observedClientSHA256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength, insertion: "one passive listener attachment after Hls construction plus private test snapshot accessor", productionSourceEdited: false } };
  } catch (error) { await demo?.close(); throw error; }
}
