import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

function releaseFixture(t) {
  const scratch = mkdtempSync(join(tmpdir(), "relayswarm-release-source-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, "repo");
  const hooks = join(scratch, "hooks");
  const script = join(root, "scripts/package-core-release.mjs");
  const swiftSources = join(root, "core/apple/Sources/RelaySwarmCore");
  const destination = join(root, "release-downloads");
  mkdirSync(dirname(script), { recursive: true });
  mkdirSync(swiftSources, { recursive: true });
  mkdirSync(hooks);
  copyFileSync(new URL("../scripts/package-core-release.mjs", import.meta.url), script);
  writeFileSync(join(root, "package.json"), '{"version":"0.4.4"}\n');
  writeFileSync(join(root, "scripts/ffi-android.mjs"), "// Committed recipe\n");
  writeFileSync(join(root, ".gitignore"), "/core/target/\n");
  writeFileSync(join(swiftSources, ".gitignore"), "relayswarm_ffi.swift\nignored.swift\n");
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe", timeout: 15_000 });
  git("init", "-q");
  git("add", ".");
  git("-c", `core.hooksPath=${hooks}`, "-c", "user.name=Release Fixture",
    "-c", "user.email=release@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture");
  // The valid preflight reaches mkdir and stops at this file, before npm or any compiler.
  writeFileSync(destination, "Existing local file outside the build inputs\n");
  const attempt = (platform, expected) => {
    const result = spawnSync(process.execPath, [script, platform, destination], {
      encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  };
  return { root, swiftSources, git, attempt };
}

const dirtyError = /Commit source changes before packaging native release artefacts/u;
const reachedOutput = /EEXIST:[^\n]+mkdir/u;

test("native release packaging checks the committed manifest, recipes and source files", (t) => {
  const { root, git, attempt } = releaseFixture(t);
  const manifest = join(root, "package.json");
  writeFileSync(manifest, '{"version":"0.4.5"}\n');
  attempt("android", dirtyError);
  git("restore", "package.json");

  const recipe = "scripts/ffi-android.mjs";
  writeFileSync(join(root, recipe), "// Changed recipe\n");
  git("add", recipe);
  attempt("android", dirtyError);
  git("restore", "--staged", "--worktree", recipe);

  const untracked = join(root, "core/extra.rs");
  writeFileSync(untracked, "// Untracked source\n");
  attempt("android", dirtyError);
  unlinkSync(untracked);
  mkdirSync(join(root, "core/target"));
  writeFileSync(join(root, "core/target/cached"), "Ignored build output\n");
  attempt("android", reachedOutput);
});

test("Apple release packaging only accepts the expected generated Swift input", { skip: process.platform !== "darwin" }, (t) => {
  const { swiftSources, attempt } = releaseFixture(t);
  const untracked = join(swiftSources, "Extra.swift");
  writeFileSync(untracked, "// Untracked Swift source\n");
  attempt("apple", dirtyError);
  unlinkSync(untracked);

  writeFileSync(join(swiftSources, "relayswarm_ffi.swift"), "// Previously generated Swift facade\n");
  const ignored = join(swiftSources, "ignored.swift");
  writeFileSync(ignored, "// Ignored but still visible to SwiftPM\n");
  attempt("apple", /Remove unexpected local files from the Apple package sources/u);
  unlinkSync(ignored);
  attempt("apple", reachedOutput);
});
