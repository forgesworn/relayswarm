import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { liveDisableFeaturesSwitch, observeLiveCadenceLaunch } from "./chrome-video-cadence.mjs";
import { launchPeerEgressRoom } from "./peer-egress-browser-room.mjs";

const [chrome, receipt] = process.argv.slice(2);
assert.ok(chrome && receipt, "Supply the Chrome executable and the output receipt path.");
const witnesses = [];
for (const displayMode of ["headless", "headed"]) {
  const signal = AbortSignal.timeout(60_000);
  const room = await launchPeerEgressRoom({ executablePath: chrome, displayMode,
    signal, loopbackUrls: [], witnessBrowserBinary: true,
    browserArgs: [liveDisableFeaturesSwitch("stock"), "--enable-automation"] });
  try {
    witnesses.push(...await Promise.all(Object.entries(room.browsers).map(async ([role, browser]) => ({
      role, browserVersion: room.browserVersions[role], chromeSha256: room.browserSha256[role],
      ...await observeLiveCadenceLaunch(browser, "stock", displayMode),
    }))));
  } finally {
    assert.equal((await room.close()).ok, true, `Chrome ${displayMode} preflight cleanup failed.`);
  }
}
await writeFile(receipt, JSON.stringify(witnesses, null, 2) + "\n");
for (const witness of witnesses) assert.equal(witness.status, "verified", `Chrome ${witness.displayMode} launch witness did not match.`);
assert.equal(new Set(witnesses.map(witness => witness.chromeSha256)).size, 1, "Chrome builds differed across display modes.");
assert.equal(new Set(witnesses.map(witness => witness.otherArgsSha256)).size, 1, "Chrome arguments differed across display modes.");
