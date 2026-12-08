import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

export async function checkNativeCliOriginFallback(directory, run) {
  const bytes = Buffer.from("known native object");
  let body = bytes;
  let requests = 0;
  let upgrades = 0;
  const origin = createServer((_request, response) => {
    requests++;
    response.end(body);
  });
  origin.on("upgrade", (_request, socket) => {
    upgrades++;
    socket.destroy();
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  try {
    const address = `127.0.0.1:${origin.address().port}`;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const descriptor = { v: 1, swarmId: "native-cli-origin-test", sha256, size: bytes.length,
      trustedSeeders: ["a".repeat(64)], relayUrls: [`ws://${address}/relay`] };
    const descriptorPath = join(directory, "object.json");
    const fetchObject = output => run(["--descriptor", descriptorPath, "--output", output,
      "--allow-loopback", "--peer-timeout", "1000", "--bootstrap", "127.0.0.1:1"]);
    await writeFile(descriptorPath, JSON.stringify({ ...descriptor, originUrl: `http://${address}/object` }));
    const output = join(directory, "verified.bin");
    const { stdout } = await fetchObject(output);
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.source, "http-loopback-origin");
    assert.equal(receipt.sha256Verified, true);
    assert.equal(receipt.sha256, sha256);
    assert.deepEqual(await readFile(output), bytes);
    assert.equal(requests, 1);

    body = Buffer.alloc(bytes.length, 1);
    const corrupt = join(directory, "corrupt.bin");
    await assert.rejects(fetchObject(corrupt), { code: 1, signal: null, stdout: "" });
    await assert.rejects(stat(corrupt), { code: "ENOENT" });
    assert.equal(requests, 2);

    await writeFile(descriptorPath, JSON.stringify(descriptor));
    const unsupported = join(directory, "unsupported.bin");
    await assert.rejects(fetchObject(unsupported), { code: 1, signal: null, stderr: /native peers require Node-API 10/u });
    await assert.rejects(stat(unsupported), { code: "ENOENT" });
    assert.equal(requests, 2);
    assert.equal(upgrades, 0);
  } finally {
    origin.closeAllConnections();
    await new Promise(resolve => origin.close(resolve));
  }
}
