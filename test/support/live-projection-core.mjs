import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export async function readProjectionCores(repo, source, baseline) {
  assert.match(baseline, /^[0-9a-f]{40}$/u, "Projection baseline must be an exact Git commit.");
  assert.equal(source.dirty, false, "Projection comparison requires a clean source checkout.");
  const path = "src/browser/relayswarm-core.wasm";
  const legacy = execFileSync("git", ["show", `${baseline}:${path}`], { cwd: repo });
  const candidate = await readFile(join(repo, path));
  const hasFreshness = bytes => WebAssembly.Module.exports(new WebAssembly.Module(bytes))
    .some(({ name, kind }) => name === "rs_sel_project_observed_at" && kind === "function");
  assert.ok(!hasFreshness(legacy) && hasFreshness(candidate), "Expected legacy WASM without the freshness export and candidate WASM with it.");
  return {
    legacy: { commit: baseline, sha256: sha256(legacy), bytes: legacy },
    "size-scoped": { commit: source.commit, sha256: sha256(candidate), bytes: candidate },
  };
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
