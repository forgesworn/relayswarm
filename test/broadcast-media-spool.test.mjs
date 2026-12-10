import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { broadcastMediaAssetName, createBroadcastMediaSpool } from "../src/broadcast-media-spool.mjs";

const run = "run-1700000000000-000000000001";
const legacy = "run-1700000000001-000000000002";
const asset = (seq, level = "low", entry = run) => `${entry}/${level}/segment-${String(seq).padStart(19, "0")}.ts`;
const legacyAsset = asset(1, "low", legacy);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "relayswarm-broadcast-spool-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const level of ["low", "high"]) {
    await mkdir(join(root, run, level), { recursive: true });
    await mkdir(join(root, run, ".encoder", level), { recursive: true });
  }
  const publicPath = (name) => join(root, name);
  const stagedPath = (name) => join(root, name.replace("/", "/.encoder/"));
  const start = (options) => createBroadcastMediaSpool({ root, maxFiles: 8, maxBytes: 512 * 1024, mayRemove: () => false, ...options });
  return { root, publicPath, stagedPath, start };
}

test("only exact generated relative media paths are eligible", () => {
  assert.equal(broadcastMediaAssetName(asset(1)), true);
  assert.equal(broadcastMediaAssetName(`${run}/high/segment-3.ts`), true);
  for (const value of [
    null, `/${asset(1)}`, `${asset(1)}\n`, `${asset(1)}?x`, `${run}/.encoder/low/segment-3.ts`,
    `${run}/low/../high/segment-3.ts`, `${run}/mid/segment-3.ts`, `${run}/high/segment-3.m4s`,
    `${run}/high/segment-10000000000000000000.ts`, "run-1-ABCDEFABCDEF/low/segment-3.ts",
  ]) assert.equal(broadcastMediaAssetName(value), false, String(value));
});

test("materialisation copies both sealed assets independently and reuses a copy after encoder unlink", async (t) => {
  const f = await fixture(t), low = asset(1), high = asset(1, "high");
  const data = Buffer.alloc(140 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  await writeFile(f.stagedPath(low), data);
  await writeFile(f.stagedPath(high), "high-segment");
  const spool = await f.start();
  await spool.materialise([low, high, low]);
  const original = await lstat(f.publicPath(low), { bigint: true });
  assert.notEqual(original.ino, (await lstat(f.stagedPath(low), { bigint: true })).ino);
  assert.equal(original.nlink, 1n);
  assert.deepEqual(await readFile(f.publicPath(low)), data);
  assert.equal(await readFile(f.publicPath(high), "utf8"), "high-segment");
  await rm(f.stagedPath(low));
  await writeFile(f.stagedPath(high), "different encoder bytes");
  await spool.materialise([low, high]);
  assert.equal((await lstat(f.publicPath(low), { bigint: true })).ctimeNs, original.ctimeNs);
  assert.equal(await readFile(f.publicPath(high), "utf8"), "high-segment");
});

test("scan counts owned copies, cleans only exact regular temporaries, and skips legacy generations", async (t) => {
  const f = await fixture(t), old = asset(1), next = asset(2);
  await mkdir(dirname(f.publicPath(legacyAsset)), { recursive: true });
  await writeFile(f.publicPath(legacyAsset), "legacy");
  await writeFile(f.publicPath(old), "old");
  await writeFile(f.stagedPath(next), "new");
  const stale = join(dirname(f.publicPath(old)), ".segment-3.ts.0123456789abcdef.spool-tmp");
  const unrelated = join(dirname(f.publicPath(old)), ".segment-3.ts.abc.spool-tmp");
  const unsafe = join(dirname(f.publicPath(old)), ".segment-4.ts.0123456789abcdef.spool-tmp");
  const legacyTemporary = join(dirname(f.publicPath(legacyAsset)), ".segment-5.ts.0123456789abcdef.spool-tmp");
  await Promise.all([stale, unrelated, legacyTemporary].map((path) => writeFile(path, "temporary")));
  await symlink(f.publicPath(legacyAsset), unsafe);
  await symlink(join(f.root, run, ".encoder"), join(f.root, legacy, ".encoder"));
  const removable = new Set();
  const spool = await f.start({ maxFiles: 1, maxBytes: 4, mayRemove: (name) => removable.has(name) });
  await assert.rejects(lstat(stale), { code: "ENOENT" });
  await assert.rejects(spool.materialise([next]), /capacity/u);
  await assert.rejects(spool.materialise([legacyAsset]), /generation/u);
  removable.add(old);
  await spool.materialise([next]);
  await assert.rejects(lstat(f.publicPath(old)), { code: "ENOENT" });
  assert.equal(await readFile(f.publicPath(next), "utf8"), "new");
  assert.equal(await readFile(f.publicPath(legacyAsset), "utf8"), "legacy");
  assert.equal(await readFile(legacyTemporary, "utf8"), "temporary");
  assert.equal(await readFile(unrelated, "utf8"), "temporary");
  assert.ok((await lstat(unsafe)).isSymbolicLink());
});

test("candidate and protected retired copies survive pressure, while reap removes only eligible copies", async (t) => {
  const f = await fixture(t), listed = asset(1), retired = asset(2), next = asset(3);
  const removable = new Set([listed]);
  const spool = await f.start({ maxFiles: 3, maxBytes: 10, mayRemove: (name) => removable.has(name) });
  for (const name of [listed, retired, next]) await writeFile(f.stagedPath(name), "four");
  await spool.materialise([listed, retired]);
  await assert.rejects(spool.materialise([listed, next]), /capacity/u);
  assert.equal(await readFile(f.publicPath(listed), "utf8"), "four");
  assert.equal(await readFile(f.publicPath(retired), "utf8"), "four");
  await assert.rejects(lstat(f.publicPath(next)), { code: "ENOENT" });
  removable.add(retired);
  await spool.materialise([listed, next]);
  await assert.rejects(lstat(f.publicPath(retired)), { code: "ENOENT" });
  await spool.reap();
  await assert.rejects(lstat(f.publicPath(listed)), { code: "ENOENT" });
  assert.equal(await readFile(f.publicPath(next), "utf8"), "four");
});

test("missing, changing or unexpected destinations cannot publish a pending batch", async (t) => {
  const f = await fixture(t), old = asset(1), low = asset(2), high = asset(2, "high");
  await writeFile(f.stagedPath(old), "old");
  await writeFile(f.stagedPath(low), "low");
  const spool = await f.start();
  await spool.materialise([old]);
  await assert.rejects(spool.materialise([low, high]), /missing/u);
  await assert.rejects(lstat(f.publicPath(low)), { code: "ENOENT" });
  await writeFile(f.stagedPath(high), "high");
  await writeFile(f.publicPath(high), "untracked");
  await assert.rejects(spool.materialise([low, high]), /already exists/u);
  assert.equal(await readFile(f.publicPath(high), "utf8"), "untracked");
  await rm(f.publicPath(high));

  const pressured = await f.start({ maxFiles: 2, mayRemove: (name) => {
    assert.equal(name, old);
    writeFileSync(f.stagedPath(high), "source changed after preflight");
    return true;
  } });
  await assert.rejects(pressured.materialise([low, high]), /changed during/u);
  assert.deepEqual(await readdir(dirname(f.publicPath(low))), []);
  assert.deepEqual(await readdir(dirname(f.publicPath(high))), []);
});

test("forgetGeneration drops accounting after guarded whole-directory removal", async (t) => {
  const f = await fixture(t), next = asset(1, "low", legacy);
  await writeFile(f.stagedPath(asset(1)), "old");
  const spool = await f.start({ maxFiles: 1 });
  await spool.materialise([asset(1)]);
  await rm(join(f.root, run), { recursive: true });
  spool.forgetGeneration(run);
  for (const path of [f.publicPath(next), f.stagedPath(next)]) await mkdir(dirname(path), { recursive: true });
  await writeFile(f.stagedPath(next), "new");
  await spool.materialise([next]);
  assert.equal(await readFile(f.publicPath(next), "utf8"), "new");
});
