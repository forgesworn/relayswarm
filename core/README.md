# RelaySwarm core (Rust)

Unreleased. A Rust port of RelaySwarm's protocol rules, intended to become one
engine shared by the browser loader (WebAssembly), Swift and Kotlin clients and
native shells. Nothing in the published package uses it yet.

`relayswarm-proto` holds signed segment commitment (schemas 1 to 3), scoped
delegation and revocation verification, ported from
[`segment-commitment.mjs`](../src/browser/segment-commitment.mjs). Schema 3
(`relayswarm-segment-v3`) is schema 2 plus `pieceSize` and one SHA-256 per
piece in `pieces`, for multi-holder transfer; the piece size is fixed by the
segment size (at least 64 KiB, at most 64 pieces, a multiple of 16 KiB). The
publisher signs it with `pieceCommitments`; no receiver uses its pieces yet. It performs
no I/O and reads no clock; callers pass the time. It reproduces the JavaScript
semantics the verifier relies on, including `JSON.stringify` output, strict
equality and `Number.isSafeInteger`.

`relayswarm_proto::link` is the browser data-channel protocol from
[`peer-link.mjs`](../src/browser/peer-link.mjs) as a state machine: requests
with `meta`/chunks/`eof`/`none`, timeout and abandonment with `cancel` and
bounded draining, the serialised upload queue with backpressure, and the
`have`, `contribution` and `fetching` controls. Framing 2, which is not in the
JavaScript link, adds a piece range to `want` and `meta` (`"p":[start,end]`):
`Link::request_range` asks for pieces of an object, the holder slices its
held object by the schema 3 piece size, and a `meta` that does not echo the
range with its exact length closes the link. `relayswarm_proto::pieces` holds
the offsets; `tests/link_ranges.rs` covers it, as there is no JavaScript
reference to record traces from.

`relayswarm_proto::scheduler` plans one schema 3 object across holders
(CORE-SPEC section 6). `plan` splits the needed pieces so every source is
projected to finish together, from each source's first byte and rate, with
at most `max_holders` peers; when peers alone would be late, each keeps what
it can finish in time (an untested peer at least one trial piece) and origin
takes the rest of the tail. `Transfer` issues the ranged requests, verifies each piece
against the commitment, bans a holder that sends a bad piece, reassigns
failed work, moves outstanding pieces to origin at the deadline less
`originReserveMs`, duplicates the last two pieces of a lagging source, and
delivers only when the whole object matches. An untested peer is measured by
its first verified request; once idle, a measured peer takes back pieces
origin has not yet delivered, as many as it can finish before origin is
projected to (or by the floor once origin is behind), from origin's tail and
leaving busy peers their share. Origin's request keeps running and the first
verified copy of a piece wins; when the peers cover the rest, the object is
delivered and the shell aborts the origin fetch. Fed each request's progress, it
abandons a peer early by the single-holder loader's rules: no first byte
within three recent first-byte times (and 250 ms), or a flow that cannot
finish its range by the floor even at twice its recent rate or the best
shared rate; a tick catches a flow that stops. `DEFAULT_MAX_HOLDERS` (3) and
`DEFAULT_LOOKAHEAD_SEGMENTS` (2) are the spec's proposals, not yet set from a
replayed field trace. The loader uses it only under the experimental
`multiHolder` option.

The module exposes it as `rs_xfer_new`, `rs_xfer_call` and `rs_xfer_free`
(commands as JSON, a delivered object's bytes after them), and ranged link
requests as `rs_link_call` operation 14. `core.transfer()` and the `range`
option of `CorePeerLink.request` wrap them; `test/core-transfer.test.mjs`
drives a transfer between core links through the module. The shell sends what it emits,
answers its serve requests and reports timers and channel draining. The native
HyperDHT framing in `object-transfer.mjs` stays with the Node adapter.

`relayswarm_proto::selection` (from `peer-selection.mjs`) chooses a link and
projects transfer times from recent first-byte times, rates and completions,
with the same double-precision arithmetic. `relayswarm_proto::discovery` (from
`neighbour-discovery.mjs`) keeps demand, hints, holder misses and the single
replacement window, with IDs where the JavaScript compares object identity.

`relayswarm_proto::budget` (from `peer-budget.mjs`) is the arithmetic of the
peer-first wait budget: the rounded percentile, the origin recovery reserve,
the sustainable wait and the buffered and unattached budgets, on values the
shell has read from its player. It follows JavaScript's `Math.max`,
`Math.min` and `Math.round`, including NaN, infinities and signed zero. The
browser loader uses it when a host passes `coreWasm`.

`relayswarm_proto::startup` (from `startup-policy.mjs`) is the arithmetic of the
warm-ahead startup reservoir: contiguous coverage of the room target, the
headroom, hook-wait and late-window release tests, the rolling and ahead-window
extensions, the fourth-slot extension rule, the candidate skip rule's tests and
the projected service time. The shell reads the player, playlist and clock and
passes the values in. The browser loader uses it when a host passes `coreWasm`.

The contracts are [`vectors/commitments.json`](vectors/commitments.json) and
[`vectors/link-traces.json`](vectors/link-traces.json), the second recorded by
driving the real `PeerLink` with a fake channel and clock. Both are
generated from the JavaScript by `npm run proto:vectors`. Both
`npm run test:proto` and `cargo test` must reproduce every recorded result,
including the link's events and state after each step. Selection and
discovery are checked against seeded random and scripted operation sequences
that `npm run proto:traces` regenerates deterministically under
`core/target/js-traces/`; they are too large to commit. Without that file the
Rust test skips locally; CI sets `RELAYSWARM_REQUIRE_JS_TRACES` so it cannot.
[`vectors/peer-budget.json`](vectors/peer-budget.json) holds the budget's
inputs and JavaScript outputs, from hand-picked edge cases and a seeded sweep;
`npm run proto:budget` rewrites it byte for byte, and `npm run test:proto`
fails if it differs from the script's current output.
[`vectors/startup-policy.json`](vectors/startup-policy.json) does the same for the
startup policy, through `npm run proto:startup`.
Change the JavaScript first, regenerate, then make Rust agree.
[`vectors/warm-ahead-traces.json`](vectors/warm-ahead-traces.json) records
scripted runs of the JavaScript warm-ahead engine with a fake loader, host and
clock, including hosts that clear, stop, abort a player, start a load, change
the target or geometry, or throw from inside one of their own calls. It records
the host calls and player callbacks of each step in order, the counted
`allowed()` and `next()` calls, the snapshot fields that changed and the
pending timers. `npm run proto:warm` rewrites it deterministically and
`npm run test:proto` replays every trace twice, once with the JavaScript
startup policy and once with the core's; Rust does not replay these yet. They
characterise the job lifecycle before any of it moves into the core.

Known difference: a JSON string containing an unpaired UTF-16 surrogate escape
fails to parse in Rust, so such an event is rejected and such a control
message closes the link as `protocol`; JavaScript parses both.

`relayswarm-wasm` builds the commitment verifiers as a WebAssembly module with
no imports and a plain C ABI, so any WebAssembly host can call it without
generated glue: `rs_alloc` and `rs_free` manage input bytes, `rs_call(op, ptr,
len)` takes `[event, options, atMs]` as JSON and returns the result's length
(-1 for rejection), and `rs_result_ptr` locates the result.

Peer selection uses plain numbers instead, so doubles and infinities cross
unchanged and NaN stands for JavaScript `null`: `rs_sel_observe`,
`rs_sel_record`, `rs_sel_forget`, `rs_sel_select` (little-endian u32 link
handles in, the chosen handle or -1 out), `rs_sel_project`, `rs_sel_minimum`
and `rs_sel_estimate` return a double, and `rs_sel_state` and
`rs_sel_summary` return the address of six doubles. Each instance holds one
selection state, so each swarm instantiates its own. The caller filters
links for open, idle, untried and holding the key; the core does the rest.

The peer wait budget (`rs_budget_*`) is stateless and also takes plain
numbers, but NaN is a value there: an argument that JavaScript may pass as
`null` comes with a flag (0 for `null`). `rs_budget_reserve`,
`rs_budget_duration` (NaN for `null`, which it never otherwise returns) and
`rs_budget_unattached` return a double; `rs_budget_sustainable`,
`rs_budget_buffered` and `rs_budget_percentile` (little-endian doubles in)
return the address of six doubles, with a presence flag first where the
result may be `null`. The loader binds them through `core.peerBudget()`,
which is null for a module built before them.

The startup policy (`rs_startup_*`) is stateless in the same way, with the
same flags. Its tests return 1 or 0, `rs_startup_headroom` and
`rs_startup_projected` return a double (the projection NaN where the
JavaScript would return its fallback), and `rs_startup_coverage` takes
little-endian (start, duration) pairs and returns the address of whether the
target is covered, the start, the end, the count of intervals used and their
indices. The loader binds them through `core.startupPolicy()`, null for a
module built before them, and passes the result to warm-ahead, which reads it
at each decision.

Peer links live behind handles that are never reused: `rs_link_new` and
`rs_link_free`, and `rs_link_call(handle, op, now, channel, a, b, ptr, len)`
for every input, where `channel` carries whether the channel is open (bit 0)
and ordered and fully reliable (bit 1), read before each call as
`peer-link.mjs` reads them. A call returns a frame: thirteen doubles (state
version, closed, busy, transferring, uploads in flight, bytes in and out,
opened, last served and last delivered times, next deadline, a new request's
ID and whether an upload waits for the channel to drain), then events as a
tag, a u32 length and a payload. The shell copies the frame out before
running any callback, since a callback may call in again.

Neighbour discovery takes JSON: `rs_disc_call(op, now, ptr, len)` reads an
array of arguments and returns the length of a JSON result. Queries answer a
bare value; changes answer `{"r": result, "s": state}`, where the state lists
every context, the open window and its attempt, and the three counters the
core keeps (checks, replacements, verified). Contexts, windows and attempts
are numeric IDs. A host's eligibility and need checks run before the call and
cross as lists of public keys and media types, and `begin` starts from the
latest `choose` or `hinted` result. Each instance holds one discovery state.

The browser loader is `src/browser/core-wasm.mjs`; hosts opt in with
`coreWasm` (see `INTEGRATION.md`). Its `PeerSelection` stand-in replays
the seeded selection sequences through the committed module and matches the
JavaScript at every step. `src/browser/core-peer-link.mjs` is a `PeerLink`
that owns the channel, the one timer and the callbacks and leaves the
protocol to the core; all 48 committed link traces match through it.
`src/browser/core-discovery.mjs` is a `NeighbourDiscovery` that keeps one
JavaScript object per context, window and attempt, updated in place, so the
swarm's identity checks and its own fields on them (a window's timer, an
attempt's dial and negotiation) hold; the seeded and scripted discovery
sequences match through it, apart from holder entries, which the core keeps to
itself and which `stale` reports.

Known differences in the link: the core counts a response in `bytesOut` as
it emits the chunks, so a channel that refuses a chunk leaves the closed
link's `bytesOut` higher than `peer-link.mjs` would; and the core paces
uploads by the bytes it has sent since the channel last reported its queue,
resuming at once when the channel reports little queued, which matches
`peer-link.mjs` whenever `bufferedAmount` grows with each send.

`npm run core:wasm` builds it with the release profile and writes
`src/browser/relayswarm-core.wasm`, which is committed so Git installs need no
Rust. Source paths are remapped, and the script fails if the module names a
local directory, and appends a `relayswarm-source` custom section holding
the SHA-256 of the Rust sources it was built from. `npm run test:proto` runs
all 140 vectors through the committed module and fails if that hash no
longer matches `core/`; CI also builds a fresh one and runs them through
that. A fresh module's bytes may differ by host; its verdicts may not.

Measured on 22 and 23 October 2026:

| Build | Raw bytes | gzip -9 |
|---|---|---|
| `relayswarm-core.wasm` with selection, links, discovery and the scheduler (committed, no `wasm-opt`) | 400,116 | 147,914 |
| With selection, links and discovery, before the scheduler | 315,803 | 122,029 |
| The same after `wasm-opt -Oz` (version 133, current features enabled) | 253,619 | 120,570 |
| With selection and links, before discovery | 274,837 | 112,644 |
| With selection and links after `wasm-opt -Oz` | 223,262 | 109,259 |
| With selection, before links | 227,541 | 94,900 |
| With selection after `wasm-opt -Oz` | 186,384 | 92,203 |
| Verifiers only (committed before selection) | 200,458 | 87,373 |
| Verifiers only after `wasm-opt -Oz` | 165,047 | 84,193 |
| Earlier `wasm-bindgen` build after `wasm-opt`, for comparison | 159,136 | 81,720 |
| Demo client bundle (esbuild, minified), before the loader change | 787,462 | 250,814 |

The module is fetched separately rather than inlined: inlining it as base64
measured 1,002,411 bytes (352,844 gzip) for the demo client.

`relayswarm-ffi` is the native facade (spec step 4) for Swift and Kotlin.
A versioned C ABI joins the Rust core to a thin JNI Kotlin facade and a direct
C-import Swift facade; binding generators and JNA are not required.
It exposes the commitment verifiers, taking the event and the options
`segment-commitment.mjs` takes as JSON text and returning the verified content
as JSON or nothing; the schema 3 piece helpers; the multi-holder `Transfer`;
`PeerLink`, the data channel protocol; `PeerSelection`, which chooses a
link from the shell's numeric link handles; and `NeighbourDiscovery`, the
demand, hint and replacement-window state. Objects take and return typed
records. Each `PeerLink` call returns the events to act on in order, the
request ID it assigned, and the link's scalar state; `sets()` returns what the
remote has announced and need be read only when `version` changes. Request
keys are the object's SHA-256 in lowercase hex; a holder ignores a `want`
with any other key. The shell
reports the channel's state with `set_channel_open` and `set_reliable`, sets
its low-water threshold from `link_limits()`, and closes the link with
`close_link(reason)`; in Kotlin, `close()` frees the object instead. The facade restores the
loader's key order in the fragment context's `media` and `encryption` before
verifying, because the core compares `encryption` as `JSON.stringify` text and
a host serialising a dictionary may reorder it. Discovery takes media types
as the strings HLS uses and has no context for any but `main` and `audio`, as
in JavaScript; contexts and attempts are numeric IDs, and `begin` starts an
attempt on the holder the latest `choose` or `hinted` returned, as the
WebAssembly bridge does; a call that finds no holder clears it, and each
result begins at most once. `default_transfer_settings()` and `link_limits()`
return the core's values.
The peer wait budget is six plain functions (`budget_percentile`,
`origin_recovery_reserve_ms`, `duration_ms_of`, `sustainable_wait`,
`buffered_peer_budget` and `unattached_peer_budget`); through the C ABI
their doubles cross as text, so NaN and infinities survive, and
`cargo test` replays every budget vector through it. The startup policy is
eleven more (`contiguous_coverage` with `StartupInterval` and
`StartupCoverage`, `headroom_ms`, `headroom_releases`, `hook_can_wait`,
`in_late_window`, `headroom_short`, `ahead_window_extends`,
`extension_admits`, `candidate_clears_recovery`, `candidate_last_reachable`
and `projected_service_ms`), with the same encoding and replay. No native
shell calls either yet.

`cargo test` runs the shared vectors and every recorded link trace through
the facade, and replays a scripted transfer and a piece range exchange through
both the facade and the core, expecting the same commands and events.
`npm run test:ffi:swift` and `npm run test:ffi:kotlin` build the debug
library, compile the handwritten facades with a small program and check every
vector, every link trace, one transfer and a piece range exchanged between two
links, that a full send buffer holds the range's data until a drain, that the
channel's open and reliable flags change what the link sends and how an abort
ends, every seeded selection and discovery sequence that
`npm run proto:traces` records from the JavaScript (the script records them
first if they are missing), every peer budget vector and every startup policy vector; CI runs both on Linux. The Kotlin check compiles
the thin JNI shim with the host C compiler and JDK.

`npm run build:ffi:apple` packages the facade for Apple platforms as the
Swift package in `core/apple`: arm64 release static libraries for iPhone,
the iOS simulator and macOS, for iOS 16 and
macOS 14 as RelaySwarmKit requires, in `relayswarm_ffiFFI.xcframework`, with
the handwritten Swift facade as the `RelaySwarmCore` library. Both are built into
`core/apple` and git-ignored, so run the script before using the package; it
needs Xcode and the three Rust targets it names. It refuses a library with an
object built for a newer OS than the package declares.
`npm run test:ffi:apple` also links the smoke program against the package
with `xcodebuild` for iPhone, the simulator and macOS, and runs the same
checks on macOS and in an iPhone simulator;
CI runs it on macOS. The iPhone build is only linked: nothing here runs on a
phone. There are no Intel slices, so an app's release build for the
simulator or macOS must build arm64 alone (`ARCHS=arm64` or
`EXCLUDED_ARCHS=x86_64`). The package sits in a subdirectory, so it is used
by local path, not by Git URL. RelaySwarmKit does not use the package yet.

`npm run build:ffi:android` packages the facade for Android as
`core/target/android/relayswarm-core.aar`: release shared libraries for
arm64-v8a, armeabi-v7a and x86_64, built with `cargo-ndk` for API 26 and
later, with a JNI shared library for each and the handwritten Kotlin facade
compiled against `android.jar`. It needs the Android SDK and an NDK
(`ANDROID_HOME` and `ANDROID_NDK_HOME`, or their defaults under
`~/Library/Android/sdk`), `cargo-ndk`, `kotlinc` and the three Rust targets it
names. It refuses a library built for the wrong machine, a 64-bit library
without 16 KB page alignment, and one that needs a library beyond Android's
own and the packaged Rust library. The AAR names no dependencies and needs
Kotlin 2.2 or later; its R8 rules keep the facade and native entry-point
class. `npm run test:ffi:android` also builds a
throwaway app against the AAR with the Android Gradle plugin, and
`node scripts/ffi-android.mjs --device` runs that app's code through
`app_process` on the device or emulator adb reaches and checks it the same
way. CI builds the AAR and the app on Linux; the device run is local, and it
has passed on an API 35 arm64 emulator. Nothing here has run on a phone.

The C ABI validates UTF-8 and pointers, returns a per-call error buffer and
contains Rust panics with `catch_unwind` in debug and release builds. Returned
buffers have one matching free call, and objects are opaque reference-counted
handles. Production libraries export no test entry points.

```sh
cd core
cargo test
cargo build --target wasm32-unknown-unknown -p relayswarm-proto
cd .. && npm run core:wasm
npm run test:ffi:swift
npm run test:ffi:kotlin
npm run test:ffi:apple
npm run test:ffi:android
```

The toolchain is pinned in `rust-toolchain.toml`. Builds use `core/target/`.
