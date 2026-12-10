import test from "node:test";
import assert from "node:assert/strict";
import { createBroadcastRetainedFiles } from "../src/broadcast-retained-files.mjs";

function fixture({ maxEntries = 8, checkpoint = null } = {}) {
  let at = 1_000, content = checkpoint, failSave = false;
  const options = {
    load: async () => content,
    save: async (next) => {
      if (failSave) throw new Error("Injected checkpoint failure.");
      content = next;
    },
    isAssetName: (name) => /^(init|seg)[0-9]+\.mp4$/u.test(name),
    maxEntries,
    now: () => at,
  };
  return {
    start: () => createBroadcastRetainedFiles(options),
    elapse: (ms) => { at += ms; },
    stored: () => content,
    failSave: () => { failSave = true; },
  };
}

test("broadcast grace starts on actual removal and honours the longest observed hold", async () => {
  const clock = fixture(), ledger = await clock.start();
  await ledger.beforePublish(new Map([["seg1.mp4", 26_000], ["init1.mp4", 26_000]]));
  ledger.observePublished(["seg1.mp4", "init1.mp4"]);
  await ledger.beforePublish(new Map([["seg1.mp4", 20_000], ["init1.mp4", 20_000]]));
  ledger.observePublished(["seg1.mp4", "init1.mp4"]);
  await ledger.beforePublish(new Map([["seg2.mp4", 20_000], ["init2.mp4", 20_000]]));
  clock.elapse(40_000);
  for (const name of ["seg1.mp4", "init1.mp4", "seg2.mp4", "init2.mp4"]) assert.equal(ledger.mayRemove(name), false, name);
  ledger.observePublished(["seg2.mp4", "init2.mp4"]);
  clock.elapse(25_999);
  assert.deepEqual([...ledger.protectedNames()].sort(), ["init1.mp4", "init2.mp4", "seg1.mp4", "seg2.mp4"]);
  clock.elapse(1);
  assert.equal(ledger.mayRemove("seg1.mp4"), true);
  assert.equal(ledger.mayRemove("init1.mp4"), true);
  assert.equal(ledger.mayRemove("seg2.mp4"), false);
  assert.equal(ledger.mayRemove("init2.mp4"), false);
});

test("recovery protects both checkpointed sides across an interrupted two-playlist switch", async () => {
  const clock = fixture(), ledger = await clock.start();
  await ledger.beforePublish(new Map([["seg1.mp4", 8_000], ["seg2.mp4", 8_000]]));
  ledger.observePublished(["seg1.mp4", "seg2.mp4"]);
  await ledger.beforePublish(new Map([["seg3.mp4", 6_000], ["seg4.mp4", 6_000]]));
  for (const live of [["seg1.mp4", "seg2.mp4"], ["seg2.mp4", "seg3.mp4"], ["seg3.mp4", "seg4.mp4"]]) {
    const reopened = await clock.start();
    for (const name of ["seg1.mp4", "seg2.mp4", "seg3.mp4", "seg4.mp4"]) assert.equal(reopened.mayRemove(name), false, name);
    reopened.observePublished(live);
    clock.elapse(8_000);
    assert.deepEqual([...reopened.protectedNames()].sort(), [...live].sort());
  }
});

test("capacity and save failures leave the published checkpoint protected", async () => {
  const clock = fixture({ maxEntries: 2 }), ledger = await clock.start();
  await ledger.beforePublish(new Map([["seg1.mp4", 8_000]]));
  ledger.observePublished(["seg1.mp4"]);
  await ledger.beforePublish(new Map([["seg2.mp4", 6_000]]));
  ledger.observePublished(["seg2.mp4"]);
  const before = clock.stored();
  await assert.rejects(ledger.beforePublish(new Map([["seg3.mp4", 6_000]])), /capacity/u);
  assert.equal(clock.stored(), before);
  assert.equal(ledger.mayRemove("seg1.mp4"), false);
  assert.equal(ledger.mayRemove("seg2.mp4"), false);
  assert.equal(ledger.mayRemove("seg3.mp4"), true);
  clock.elapse(8_000);
  clock.failSave();
  await assert.rejects(ledger.beforePublish(new Map([["seg3.mp4", 6_000]])), /Injected checkpoint failure/u);
  assert.equal(clock.stored(), before);
  assert.equal(ledger.mayRemove("seg1.mp4"), true);
  assert.equal(ledger.mayRemove("seg2.mp4"), false);
});

test("checkpoints refuse undeclared, duplicate, oversized or malformed retention entries", async () => {
  for (const files of [
    [["../seg1.mp4", 6_000]],
    [["seg1.mp4", 6_000], ["seg1.mp4", 8_000]],
    [["seg1.mp4", 0]],
    [["seg1.mp4", 6_000], ["seg2.mp4", 8_000], ["seg3.mp4", 8_000]],
  ]) {
    const clock = fixture({ maxEntries: 2, checkpoint: JSON.stringify({ v: 1, files }) });
    await assert.rejects(clock.start(), /Invalid broadcast media checkpoint/u);
  }
  const clock = fixture(), ledger = await clock.start();
  assert.throws(() => ledger.observePublished(["seg1.mp4"]), /missing its checkpoint/u);
});
