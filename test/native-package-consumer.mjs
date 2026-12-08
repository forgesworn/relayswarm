// Install the exact release tarball and invoke its deployed npm executable.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { checkNativeCliOriginFallback } from "./support/native-cli-origin.mjs";

const exec = promisify(execFile);
const json = async path => JSON.parse(await readFile(path, "utf8"));

async function checkPeerTransfer(directory, run, requireConsumer) {
  const { startNativeTestInfrastructure } = await import("./support/native-fixture.mjs");
  const { createNativeObjectSeeder } = await import(pathToFileURL(requireConsumer.resolve("relayswarm/native-client")).href);
  const bytes = Buffer.from(Array.from({ length: 131097 }, (_, index) => index % 251));
  let requests = 0;
  const origin = createServer((_request, response) => {
    requests++;
    response.end(bytes);
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  try {
    const { relay, dht } = await startNativeTestInfrastructure();
    let seeder;
    try {
      seeder = await createNativeObjectSeeder({ bytes, swarmId: "installed-native-client-test",
        relayUrls: [relay.url], bootstrap: dht.bootstrap, allowLoopback: true,
        originUrl: `http://127.0.0.1:${origin.address().port}/object` });
      const descriptor = join(directory, "object.json");
      const output = join(directory, "object.bin");
      await writeFile(descriptor, JSON.stringify(seeder.descriptor));
      const args = ["--descriptor", descriptor, "--output", output, "--allow-loopback", "--peer-timeout", "5000",
        ...dht.bootstrap.flatMap(address => ["--bootstrap", address])];
      const receipt = JSON.parse((await run(args)).stdout);
      assert.equal(receipt.source, "hyperdht-v1");
      assert.equal(receipt.sha256Verified, true);
      assert.equal(receipt.sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(receipt.objectBytes, bytes.length);
      assert.deepEqual(await readFile(output), bytes);
      assert.equal((await stat(output)).mode & 0o777, 0o600);
      await assert.rejects(run(args), { code: 1, signal: null, stdout: "" });
      assert.deepEqual(await readFile(output), bytes);
      assert.equal(requests, 0);
    } finally {
      try { await seeder?.close(); }
      finally { await Promise.all([relay.close(), dht.close()]); }
    }
  } finally {
    origin.closeAllConnections();
    await new Promise(close => origin.close(close));
  }
}

const [profile, releaseDir = "artifacts/release"] = process.argv.slice(2);
assert.ok(profile === "legacy" || profile === "peer", "Use profile legacy (Node 22.13.0) or peer (Node 24)");
if (profile === "legacy") {
  assert.equal(process.versions.node, "22.13.0");
  assert.equal(process.versions.napi, "9");
} else {
  assert.match(process.versions.node, /^24\./u);
  assert.ok(Number(process.versions.napi) >= 10);
}
const out = resolve(releaseDir);
const { sourceCommit, packageVersion } = await json(join(out, "BUILD-METADATA-javascript.json"));
assert.equal(sourceCommit, (await exec("git", ["rev-parse", "HEAD"])).stdout.trim());
assert.equal(packageVersion, (await json(new URL("../package.json", import.meta.url))).version);
const tarball = join(out, `relayswarm-${packageVersion}.tgz`);
const sha256 = createHash("sha256").update(await readFile(tarball)).digest("hex");
const checksums = (await readFile(join(out, "SHA256SUMS"), "utf8")).trim().split("\n");
assert.ok(checksums.includes(`${sha256}  ${basename(tarball)}`), "Release tarball checksum mismatch");

const directory = await mkdtemp(join(tmpdir(), "relayswarm-package-consumer-"));
try {
  const manifest = join(directory, "package.json");
  await writeFile(manifest, JSON.stringify({ private: true }));
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}` };
  const options = { cwd: directory, env, timeout: 120000 };
  const { stdout: npm } = await exec("npm", ["--version"], options);
  await exec("npm", ["install", "--omit=dev", "--engine-strict", "--no-audit", "--no-fund", tarball], options);
  const requireConsumer = createRequire(manifest);
  const installedManifest = requireConsumer.resolve("relayswarm/package.json");
  assert.equal((await json(installedManifest)).version, packageVersion);
  const binary = join(directory, "node_modules/.bin/relayswarm-native");
  assert.equal(await realpath(binary), join(dirname(installedManifest), "scripts/native-client.mjs"));
  const { packages } = await json(join(directory, "package-lock.json"));
  const transports = Object.fromEntries(Object.entries(packages)
    .filter(([path]) => /\/node_modules\/(?:hyperdht|dht-rpc|udx-native)$/u.test(`/${path}`))
    .map(([path, { version }]) => [path, version]));
  console.log(JSON.stringify({ profile, sourceCommit, packageVersion, sha256, platform: process.platform,
    architecture: process.arch, node: process.version, napi: process.versions.napi, npm: npm.trim(), transports }));
  const run = args => exec(binary, args, { ...options, timeout: 15000 });
  if (profile === "legacy") await checkNativeCliOriginFallback(directory, run);
  else await checkPeerTransfer(directory, run, requireConsumer);
  console.log(`Installed CLI ${profile} checks passed.`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
