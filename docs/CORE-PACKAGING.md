# Native core release packaging

This workflow prepares the native core release assets. The release operator
creates the tag and GitHub release. `core/apple/Package.swift` uses `path:`.
A binary URL dependency remains a separate release decision.

## Triggers and permissions

The existing [test workflow](../.github/workflows/test.yml) calls
[native packaging](../.github/workflows/core-packages.yml) on a tag push, or
when explicitly dispatched with `core_packages: true`. Ordinary branch pushes
and pull requests do not run the release-packaging jobs. Their existing
validation jobs retain their normal behaviour.

The packaging-only dispatch skips the ordinary test matrix, builds Apple,
Android and JavaScript artefacts, and uploads the checked files to Actions.
The native verifier checks checksums and source commit for both platforms.
Build/download jobs have read-only repository permission.
The attachment job requires **both** a tag-push event and the caller's publish
flag; a dispatch cannot attach assets, including when dispatched at a tag.

On a tag push, the attachment job requires an existing GitHub release draft
for that tag. A missing or published release fails the job. Uploads omit
`--clobber` and preserve existing assets. Native attachment
waits for Apple and Android to pass combined verification and for the clean
JavaScript consumer checks on both Node versions. The caller grants write
permission only to the reusable workflow; only its attachment job uses that
permission.

## Dry run

From the candidate checkout:

```sh
gh workflow run test.yml --ref <candidate-branch> -f core_packages=true
gh run view <run-id>
gh run download <run-id> --pattern 'relayswarm-core-*' --dir artifacts/core-release-download
node scripts/package-core-release.mjs verify artifacts/core-release-download
```

The entry point already exists on the default branch, so the dispatch can test
a new reusable-workflow file on an unmerged candidate branch. Use a fresh
empty download directory and check out the exact dispatched commit before
verification. The verifier rejects mismatched source commits or package
versions, missing or unexpected assets and invalid checksums. Actions
artefacts from a dispatch are retained for 30 days.

## Assets

| File | Content |
|---|---|
| `relayswarm-core.xcframework.zip` | The binary XCFramework at the archive root, arm64 for iPhone, iOS simulator and macOS |
| `relayswarm-core.xcframework.zip.checksum` | Actual `swift package compute-checksum` result for that archive |
| `relayswarm-core-swift-bindings.zip` | Handwritten Swift facade and unchanged local-path `Package.swift` |
| `relayswarm-core.aar` | Kotlin bindings and native libraries for arm64-v8a, armeabi-v7a and x86_64 |
| `SHA256SUMS-apple`, `SHA256SUMS-android` | Digests of each platform's assets and metadata |
| `BUILD-METADATA-apple.json`, `BUILD-METADATA-android.json` | Source commit, package version, Node and Rust versions |

Extract both Apple archives into one directory to obtain the existing local
Swift package. Its minimums are macOS 14 and iOS 16. The build compiles the
Swift wrapper against the actual XCFramework before archiving it.
The SwiftPM checksum describes the binary archive, not the bindings archive.

The Android minimum is API 26 and consumers need Kotlin 2.2 or later; JNA is
not required. Each ABI contains Rust and JNI shared libraries. The builder
checks each library's machine, 16 KiB load alignment for 64-bit libraries and
system-library dependencies. Packaging checks the manifest, classes, consumer
rules and all six libraries.

## Local build and scope

Commit changes to build inputs before packaging. Existing ignored build outputs
can stay in place. In the Apple package's `Sources` directory, the only
untracked file allowed is the Swift facade that the build regenerates.

```sh
npm ci
node scripts/package-core-release.mjs apple
node scripts/package-core-release.mjs android
node scripts/package-core-release.mjs verify
```

Apple needs macOS/Xcode and the three Rust Apple targets. Android needs the
SDK/NDK, SDK platform 36, cargo-ndk 4.1.2, Kotlin and the three Rust Android
targets, as the existing builders require. Each build uses the worktree's own
`core/target`; it sets no separate target directory or incremental policy.
Source paths are remapped for native builds and checked before archiving.
Source commits and hashes bind each platform's outputs to the same checkout.

These checks cover build/packaging and local or CI consumption. They do not
prove physical-device, mobile battery, public-NAT or field acceptance, and add
no native WebRTC adapter, client application or transport dependency.

## JavaScript and WASM downloads

The packaging workflow builds these downloads from a clean commit with Node
24. It checks the committed WASM source stamp, audits the npm package file
list, bundles the browser loader without external imports and writes the
tarball, separate modules, source metadata and `SHA256SUMS` under
`artifacts/release`. For a local build, run `npm ci` and `npm run release:build`.

On macOS, the workflow installs the same checksum-verified tarball in a clean
npm project under Node 24 and another under Node 22.13.0. The installed CLI
must fetch and verify peer bytes without contacting the origin on Node 24.
On Node 22.13.0 it must verify the trusted HTTP fallback, reject corrupt bytes
and decline a peer-only request without opening a relay connection. The logs
record the tarball digest, package and source version, runtime and resolved
native dependencies. For a local check, run `node test/native-package-consumer.mjs peer`
with Node 24 and `node test/native-package-consumer.mjs legacy` with Node 22.13.0.

## Immutable release publication

1. After the owner authorises publication of the candidate, confirm that
   immutable releases are enabled. Create the draft with the intended tag
   and exact candidate commit before pushing the tag. Confirm the pushed tag
   resolves to that commit. [GitHub immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)
2. Download the `relayswarm-core-*` and `relayswarm-javascript` Actions
   artefacts from the successful run for that exact tag commit into separate
   empty directories. In the matching checkout, run
   `node scripts/package-core-release.mjs verify <native-directory>` against
   the native downloads. In the JavaScript directory, run
   `shasum -a 256 -c SHA256SUMS` and check the `sourceCommit` and
   `packageVersion` in `BUILD-METADATA-javascript.json` against the candidate.
   The tag workflow attaches the native files. Upload the verified JavaScript
   files to the draft manually, omitting `--clobber`.
3. Keep the release in draft until attachment succeeds and you have downloaded
   every draft asset and checked its name and SHA-256 against the independently
   verified Actions downloads, including the checksum manifests. Publish the
   verified draft. If a native upload only attached some files, verify those
   files against the Actions downloads, then attach only the missing files.
4. Confirm the published tag and immutable state with
   `gh release view "$tag" --json tagName,isDraft,isImmutable`. Download all
   published assets into an empty directory and compare their names and
   SHA-256 digests with the verified Actions downloads. Verify the release
   attestation with `gh release verify "$tag"` and check each downloaded file
   with `gh release verify-asset "$tag" "$file"`. [GitHub release integrity verification](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/verify-release-integrity)
