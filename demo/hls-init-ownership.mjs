import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const entry = new URL(import.meta.resolve("hls.js"));
const originalDigest = "11e668e41247b44b5807a10264f36e2edd9eaaa681167c46c9a681bd3757059b";
const guardedDigest = "7a27be940cb1c6e494df6daf3596e164ffc9d38ea33ab9de3141e4dffaec3c55";
const original = `return initPromise.catch(reason => {
        if (this.state === State.STOPPED || this.state === State.ERROR) {`;
const guarded = original.replace("State.ERROR)", "State.ERROR || this.fragContextChanged(mediaFrag))");
const levelLoaded = `var _curLevel$details;
    const {
      levels,
      startFragRequested
    } = this;
    const newLevelId = data.level;`;
const restartSelection = `var _curLevel$details;
    const { levels } = this;
    let { startFragRequested } = this;
    const newLevelId = data.level;`;
const abortOtherRendition = `if (fragCurrent.level !== data.level && fragCurrent.loader) {
        this.abortCurrentFrag();
      }`;
const abortOtherRenditionBeforeStart = `if (fragCurrent.level !== data.level && fragCurrent.loader) {
        this.abortCurrentFrag();
        if (!this._hasEnoughToStart) {
          // The pending fragment advanced the cursor before buffering media.
          // Recompute the startup target after aligning the selected playlist.
          this.startFragRequested = startFragRequested = false;
        }
      }`;
const sha256 = data => createHash("sha256").update(data).digest("hex");
const notice = "/*! hls.js 1.7.3 (Apache-2.0). RelaySwarm modifies fMP4 init error cleanup and startup rendition selection. See /hls-transmuxer-1.7.3.LICENSE.txt. */";

export const hlsInitOwnership = {
  name: "relayswarm-hls-init-ownership",
  setup(build) {
    let loaded = false;
    build.onResolve({ filter: /^hls\.js$/ }, () => ({
      path: fileURLToPath(entry), namespace: "relayswarm-hls",
    }));
    build.onLoad({ filter: /.*/, namespace: "relayswarm-hls" }, async ({ path }) => {
      const input = await readFile(path);
      if (sha256(input) !== originalDigest) {
        throw new Error("Unexpected hls.js module. Requalify the cold fMP4 rendition switch before upgrading hls.js.");
      }
      // An old rendition's init rejection may arrive while the new rendition
      // already owns the shared media loader. Keep the active-init retry path.
      const contents = input.toString("utf8")
        .replace(original, guarded)
        .replace(levelLoaded, restartSelection)
        .replace(abortOtherRendition, abortOtherRenditionBeforeStart);
      if (sha256(contents) !== guardedDigest) throw new Error("The expected hls.js cold-switch corrections did not apply.");
      loaded = true;
      return { contents: `${notice}\n${contents}`, loader: "js", resolveDir: dirname(path) };
    });
    build.onEnd(result => {
      if (result.errors.length === 0 && !loaded) {
        return { errors: [{ text: "The demo client bundle did not load the verified hls.js module." }] };
      }
    });
  },
};
