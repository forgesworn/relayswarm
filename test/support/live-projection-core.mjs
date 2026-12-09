import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const selectionSources = ["core/relayswarm-proto/src/selection.rs", "core/relayswarm-wasm/src/lib.rs"];
const buildInputs = ["core", ".cargo", "scripts/build-core-wasm.mjs", "scripts/core-source-hash.mjs"];

export async function readProjectionCores(repo, source, baseline) {
  assert.match(baseline, /^[0-9a-f]{40}$/u, "Projection baseline must be an exact Git commit.");
  assert.match(source.commit, /^[0-9a-f]{40}$/u, "Projection candidate must be an exact Git commit.");
  assert.equal(source.dirty, false, "Projection comparison requires a clean source checkout.");
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  assert.equal(git("cat-file", "-t", baseline).toString().trim(), "commit", "Projection baseline must be a Git commit.");
  assert.equal(git("rev-parse", "HEAD").toString().trim(), source.commit, "Projection candidate must be the current checkout.");
  const ancestry = spawnSync("git", ["merge-base", "--is-ancestor", baseline, source.commit], { cwd: repo, stdio: "ignore" });
  assert.ifError(ancestry.error);
  assert.equal(ancestry.status, 0, "Projection baseline must be an ancestor of the candidate.");
  const changed = git("diff", "--no-renames", "--name-only", "-z", baseline, source.commit, "--", ...buildInputs)
    .toString().split("\0").filter(Boolean).sort();
  assert.deepEqual(changed, selectionSources, "Projection builds must differ only by the size-scoped selection sources.");
  const path = "src/browser/relayswarm-core.wasm";
  const legacy = git("show", `${baseline}:${path}`);
  const candidate = git("show", `${source.commit}:${path}`);
  assert.ok(candidate.equals(await readFile(join(repo, path))), "Projection candidate WASM must match the tracked bytes.");
  const hasFreshness = bytes => WebAssembly.Module.exports(new WebAssembly.Module(bytes))
    .some(({ name, kind }) => name === "rs_sel_project_observed_at" && kind === "function");
  assert.ok(!hasFreshness(legacy) && hasFreshness(candidate), "Expected legacy WASM without the freshness export and candidate WASM with it.");
  return {
    legacy: { commit: baseline, sha256: sha256(legacy), bytes: legacy },
    "size-scoped": { commit: source.commit, sha256: sha256(candidate), bytes: candidate },
  };
}

export function projectionCorePins(cores) {
  return Object.fromEntries(Object.entries(cores).map(([name, { commit, sha256 }]) => [name, { commit, sha256 }]));
}

// Both arms take the same route. Hash the browser's response body so an arm
// can only pass when its pinned core arrived in each viewer.
export async function installProjectionCore(page, origin, bytes) {
  const url = origin + "/relayswarm-core.wasm";
  const responses = [];
  page.on("response", response => {
    if (response.url() === url && response.ok()) responses.push(response.body().then(sha256).catch(() => null));
  });
  await page.route(url, route => route.fulfill({ contentType: "application/wasm", body: bytes }));
  return async () => responses.length === 1 ? responses[0] : null;
}
