import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export async function buildNovageControl(fixture, signal) {
  const client = fileURLToPath(new URL("../../../demo/client.mjs", import.meta.url));
  const original = await readFile(client, "utf8");
  const marker = "hls = mountedHls = new Hls({";
  assert.equal(original.split(marker).length, 2, "Expected one demo player construction for the Novage test overlay.");
  const overlay = `import { createNovageHls } from "../test/support/novage/browser.mjs";\n` +
    original.replace(marker, "hls = mountedHls = createNovageHls(Hls, {");
  const bundle = await build({ entryPoints: [client], bundle: true, format: "esm", platform: "browser", write: false, minify: true,
    define: { RELAYSWARM_PLAYBACK_QUALIFICATION: "true", RELAYSWARM_INLINE_POLICY_ENDPOINT: "null" },
    plugins: [{ name: "qualification-only-novage", setup(builder) {
      builder.onLoad({ filter: /[/\\]demo[/\\]client\.mjs$/u }, () => ({ contents: overlay, loader: "js", resolveDir: fileURLToPath(new URL("../../../demo/", import.meta.url)) }));
    } }],
  });
  const objects = {};
  for (const [pathname, id] of fixture.objectIdsByPath) {
    const digest = createHash("sha256");
    const relative = pathname.slice("/media/".length);
    for await (const bytes of createReadStream(join(fixture.directory, relative), { signal })) digest.update(bytes);
    objects[pathname] = [id, fixture.media.objects[id][2], digest.digest("hex")];
  }
  return { body: bundle.outputFiles[0].text, objects };
}

export async function fenceComparisonNetwork(context, base, tracker, unexpected) {
  const httpOrigin = new URL(base).origin;
  const relayOrigin = "ws://" + new URL(base).host;
  const allows = (url, protocol) => protocol === "http" ? new URL(url).origin === httpOrigin :
    (url === tracker || new URL(url).origin === relayOrigin);
  await context.route("**/*", route => {
    if (allows(route.request().url(), "http")) return route.continue();
    unexpected.push("Unexpected HTTP origin " + new URL(route.request().url()).origin);
    return route.abort();
  });
  await context.routeWebSocket("**/*", socket => {
    if (allows(socket.url(), "ws")) { socket.connectToServer(); return; }
    unexpected.push("Unexpected WebSocket origin " + new URL(socket.url()).origin);
    socket.close();
  });
}
