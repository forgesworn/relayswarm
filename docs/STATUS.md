# RelaySwarm evidence and remaining work

[Documentation](README.md) · [Field-test guide](FIELD-TEST.md) ·
[Changelog](../CHANGELOG.md) · [Earlier evidence](STATUS-HISTORY.md)

## v0.6.0 prerelease (13 December 2026)

The immutable v0.6.0 tag points to `1c45e1e100b3fb801bcf29af852027e1997492cd`.
All 14 public files matched the tagged workflow and passed GitHub
attestation verification. Chrome reassembled 2,367,488 verified bytes
with the packaged loader and WASM. Swift and Android consumer checks
ran against the tagged archives. The release remains experimental.

[Release downloads](https://github.com/forgesworn/relayswarm/releases/tag/v0.6.0) ·
[Tagged CI](https://github.com/forgesworn/relayswarm/actions/runs/49056972987) ·
[Installation and verification](GETTING-STARTED.md) ·
[Paired broadcaster recovery](https://github.com/forgesworn/relayswarm/actions/runs/49055192284)

### Adaptive delivery on loopback

Two Chrome viewers played 720p, 1080p and 2160p with stock FFmpeg 8.0.1,
in-house FFmpeg 9.1 and native Sapflow `10d3caf`. The tested browser
code at `c73b8f8` is identical to the release. The final change split
the required Windows tests across runners. Each pair used the same
compressed inputs in 36-second rooms with fixed quality. The control
already used peer delivery. Only the receiving viewer enabled the
adaptive options in the adaptive rooms. All 18 rooms showed advancing video and
decoded audio with no stalls. The stock 2160p control dropped one
frame and adaptive Sapflow 2160p dropped two.

The table shows the change in observed HTTP media body bytes across
both viewers, adaptive minus control. Negative values mean fewer bytes.

| Packager | 720p | 1080p | 2160p |
| --- | ---: | ---: | ---: |
| Stock FFmpeg | −421,276 | −8,965,114 | −19,642,413 |
| In-house FFmpeg | +727,230 | +5,266,932 | −9,930,838 |
| Native Sapflow | +479,119 | +4,296,556 | +3,796,265 |

Completed range overlap was zero in all nine adaptive rooms. Overall
HTTP media bytes fell in four pairs and rose in five. The media sets
can differ near the measurement boundaries. For example, 2160p
Sapflow used 257,516 fewer HTTP bytes on the matched objects alone.
These short observations cannot establish provider savings. The adaptive
options default to off. Physical-device, public-network, sustained
playback and production qualification remain open.

### Switching from 720p to 2160p on loopback

A separate run used native Sapflow `0f2b3b8` with the same two FFmpeg
builds. A capture check found 1,740 common video packets at each
resolution and 2,719 common AAC packets. Both viewers requested 2160p 12 seconds
after the receiving viewer started. The three control rooms and three
adaptive rooms all showed progressing video and audio with no stalls
or dropped frames on the final repeat. Each adaptive receiver accepted
27 high-rendition media segments from peers. Donor and receiver delay
targets stayed at eight and eleven seconds respectively.

Earlier attempts on this shared Mac recorded stalls and dropped frames
with all three packagers. In the first paired run, both stock FFmpeg
rooms stalled. The other four rooms passed. Host load varied between
runs. This evidence leaves switch performance under load unresolved.

## v0.5.0 prerelease (12 December 2026)

The immutable v0.5.0 tag points to `26143e520c42cbccdeb527ec21db11af1a9369bb`.
All 14 public files matched the downloaded tagged CI build and passed GitHub
attestation verification. The tagged workflow passed with native publisher,
browser playback and live Nostr relay checks. The release is experimental.
Physical-device, public-network and production acceptance remain open.
[Release downloads](https://github.com/forgesworn/relayswarm/releases/tag/v0.5.0) ·
[Tagged CI](https://github.com/forgesworn/relayswarm/actions/runs/49035835632) ·
[Installation and verification](GETTING-STARTED.md).

The table below records the earlier 3 December 2026 snapshot. The dated sections list
their own sources, newest first. Evidence up to the v0.2.1
prerelease of 21 October 2026, including failures recorded then, is in
[earlier evidence](STATUS-HISTORY.md).

## Current position

| Area | Position on 3 December 2026 |
|---|---|
| Latest release | [v0.4.5](https://github.com/forgesworn/relayswarm/releases/tag/v0.4.5), an experimental GitHub prerelease of 3 December 2026: the [v0.4.4](https://github.com/forgesworn/relayswarm/releases/tag/v0.4.4) source of 24 October 2026 with only the `ws` 8.23.1 security pin, cut from the v0.4.4 tag and not from main ([release evidence](#v045-security-maintenance-prerelease-3-december-2026)). The [changelog](../CHANGELOG.md#v045-3-december-2026) records the pin and the [v0.4.4 source changes](../CHANGELOG.md#v044-24-october-2026); the [release archive](https://github.com/forgesworn/relayswarm/releases/tag/v0.4.5) lists its assets and checksums. The npm registry is unpublished. |
| Unreleased on main | The [v0.5.0 changelog](../CHANGELOG.md#v050-12-december-2026) records the changes pending at this checkpoint; neither v0.4.4 nor v0.4.5 assets contain them. v0.4.5 adds only the `ws` pin, which main also has. The last loader behaviour change merged on 1 November 2026. Since then main has taken documentation, failure-only test diagnostics, the non-gating [real-clock CI partition](#optional-real-clock-admission-ci-partition-2-december-2026) and, on 2 December, the `ws` 8.23.1 pin for a high-severity advisory affecting the Node native client and demo relay. |
| Latest field results | Private two-viewer M4 LAN runs of the deployed public page on 31 October and 1 November 2026: with `steadyPeerWindow` off on loader source `9a7437d` (PR 60), then with it on on `6e05101` (PR 63), which is still the loader source on main. Their results are kept in a private packet and are not published here. The latest published field results are private two-viewer M4 runs on 30 October 2026. Two were on source first merged in PR 57: a [4K startup failure](#current-private-4k-startup-failure-30-october-2026), RED, and a [LAN result](#private-lan-two-viewer-field-result-for-the-size-aware-build-30-october-2026) in which both viewers played 340 s with no stalls or dropped frames but the leader accepted 1.91% of its media from peers, RED against the unchanged 5% per-viewer criterion. A later run the same day of an unmerged frontier-aware election candidate also played cleanly but lowered accepted peer bytes (2.87% and 3.87%); it is recorded only on the parked [draft PR 59](https://github.com/forgesworn/relayswarm/pull/59), which notes that the two viewers started level rather than leader-ahead and that the driver cannot yet choose that regime. Later that day a run on PR 60's merge with a synthetic slow first read [started and played cleanly](#unreleased-startup-reservoir-release-at-capacity-and-in-the-late-window-30-october-2026), and its two viewers accepted 1.44% and 5.64% of their media from peers. None of the runs in this row is public-network, NAT, TLS relay route or physical-device evidence. |
| Field status of unreleased loader changes | The [startup reservoir release rules](#unreleased-startup-reservoir-release-at-capacity-and-in-the-late-window-30-october-2026) (PR 60) have the published 30 October reading and are in every unpublished run above. The opt-in [steady peer window](#unreleased-steady-peer-window-31-october-2026) (PRs 62 and 63) has only the unpublished 1 November runs with the option on. Both are unit-tested; neither is field-qualified. |
| Open acceptance gates | Physical-device and public-NAT trials, including independent-client acceptance; an independently operated public TURN-over-TLS route (at the 30 October reading, the deployed public page had no credential issuer or TURN route configured); sustained operation; broad internet scheduling and cost evidence; a full Sybil suite; an accepted NIP. See [Privacy and limits](../README.md#privacy-and-limits) and the [field gates](FIELD-TEST.md). |

## Local candidate checks on macOS (11 December 2026)

An exact archive of `fcd4607` on macOS arm64 with Node 24.21.0 passed
55 native transport checks, five fixture checks, 65 committed WASM
checks, 14 committed worker checks and 78 qualification-report checks.
Rust formatting and Clippy passed, along with 112 Rust tests and 49
checks on a fresh WASM build. The Swift C ABI and Kotlin JNI smokes
passed the shared vectors and traces. Kotlin's first run used an ASCII
JVM stdout and failed two Unicode vectors in the printed output.
The same source passed with UTF-8 stdout.

The JavaScript and committed-WASM loader suites reached local limits
of 600 and 610 seconds. The WASM run also reported failures in two
timing-sensitive fixtures. A focused rerun missed the corruption
counter in the delivery-observation fixture. Local `5464271` gives
those fixtures longer delivery budgets and checks verified shadow samples
across both timing buckets. Both focused suites then passed all six
checks each. The change only touches the test fixtures.

The macOS publisher suite passed 472 checks, failed six, cancelled
three and skipped two. The failures included filesystem inspection
deadlines, fixture startup deadlines and a presence-churn assertion.
A serial rerun passed all nine affected publisher checks and the
broadcaster writer-lock case from the launcher run. A separate serial
rerun passed the Sapflow retained-presentation reopen case after its
initial player startup timeout. The complete loader and publisher
checks remain open on the final candidate, along with hosted CI.
Evidence manifest SHA-256
`e6e412852d1ff521cca4695b3f867a03a0da520a245206d3e332118f1ff8c58b`.

## Local JavaScript and WASM package qualification (11 December 2026)

The 487-member candidate package from `999b4d8` passed offline
installation on macOS arm64 with Node 24.21.0 and 22.13.0. Each fresh
consumer imported all 13 public entry points and read package metadata.
All five locally copied build assets matched their SHA-256 entries. The
WASM in the package and both installed copies matched the tracked binary
and its source stamp.

Independent Node 24 processes transferred and verified 131,097 bytes
with zero origin requests and refused an overwrite. Node 24 and 22.13
also verified HTTP fallback and rejected corrupted origin bytes. Node
22.13 refused a peer-only request with the expected Node-API 10
requirement. The installed Sapflow fixture suite passed 24 of 24 on an
unchanged rerun after one first-start timeout. Both receipts were
retained. Final hosted CI and published-asset readback remain open.
Evidence manifest SHA-256
`8a4c4948c302924980c6230cd1cfa9d920f56274a305924ac7cd06ac3bd71922`.

## Browser ticket renewal and admission limits (11 December 2026)

RelaySwarm `bb2e9730` passed 88 Node 24.21.0 checks covering admission,
renewal, bounded HTTP and relay handling, native transfer, peer drain
and TURN credentials and lease observation. The runtime, test and
dependency files are identical at `c394870` and `bb2e9730`.

Two loopback Chrome 158 contexts on macOS arm64 loaded the candidate's
verified WASM and kept their identities, loaders and native SCTP link
through three ticket renewals. Four signed 262,144-byte test objects
arrived from the peer. Pending admission added zero upload bytes and
quota reservations. Online revocation closed the admitted link and the
fifth object verified over HTTP with zero peer bytes. Both contexts
closed with zero accepted peers and zero page errors. The browser
fixture used synthetic payloads. Field capacity, physical devices and
separate-network admission remain open. Manifest SHA-256
`9a7b7360290ebf2a8e1832efe985fa68674c43d34cd970e2f32f17ba6600c598`.

## Encrypted fMP4 with both packagers (11 December 2026)

On RelaySwarm `c394870`, loopback Chrome 158 on macOS arm64 played a
single 720p30 VOD rendition from each of native Sapflow `d917072` and
stock FFmpeg 8.0.1. Each packager produced thirty two-second fragments
from the same paced source, with matching AVC and contiguous source
AAC. The fixture applied AES-128-CBC after packaging and verified that
every ciphertext fragment decrypted to its exact input. The demo
required explicit key consent and served the key and init over HTTP.

All six players started from a trusted click and decoded video and
audio. Each receive-only player verified sequence 23 against its
signed schema 2 ciphertext commitment and fetched it from the donor
without an HTTP request for that fragment or any uploads. It received
779,664 bytes from Sapflow and 777,152 bytes from stock FFmpeg. Both
players continued decoding after accepting the peer fragment. The
observation ended before either playhead reached sequence 23.
Manifest SHA-256
`38cdd79bc2b6861b79ec6bdfee62c7c4466a9cbd56000bd631d69a4655e55453`.

The follow-up repeated the same fixture on `c394870` with Sapflow
`0b6af2d` and stock FFmpeg 8.0.1. In both receive-only players, Chrome
compositor frame callbacks advanced from 31.500 s to 32.400 s inside
the peer fragment and then to 34.267 s after it. FFprobe independently
placed the exact fragment's video at 32.000–33.967 s relative to the
first frame. Displayed frames and decoded AAC bytes advanced through
all three samples at normal speed, with zero seeks, media errors,
receiver uploads or origin requests for sequence 23. Manifest SHA-256
`396e0a3d13426fd1bf0e4c3539c14aae597df63f32321725d5cbd8d2f40b26d1`.

The advancing 720p30 playlist test used RelaySwarm `75992cf`, Sapflow
`a657089` with resident storage and stock FFmpeg 8.0.1. Both receive-only
Chrome players verified their newly published, peer-delivered sequence
15 against its author-signed ciphertext digest. The Sapflow object
was 795,712 bytes and the stock object was 793,216 bytes. Each player
displayed video inside the fragment's independently measured media
interval, kept decoding AAC and made zero receiver HTTP requests for
that fragment or uploads. The macOS loopback fixture used an eight-second
donor and eleven-second receiver target. Manifest SHA-256
`8c077831872b3ebed172bde8d29113bbd9cb017c9f2e860e19c62760f3f68985`.

The 2160p30 repeat used the same RelaySwarm source, file-backed
Sapflow `bdff065` and stock FFmpeg 8.0.1. Both packagers preserved all
1,800 source AVC frames and contiguous AAC from the same paced RTMP
input. The fixture encrypted the complete fragments after capture and
published an advancing playlist. With the demo's highest normal upload
allowance of 1.25 MB/s, both receivers displayed the new sequence 15
from HTTP, with zero accepted peer bytes. Each fragment exceeded 6 MB.

With an 8 MB/s donor allowance set for the private fixture, the
reverse-order run passed for both packagers. Each receive-only Chrome
player verified and displayed a new peer fragment at 3840 × 2160 with
advancing AAC, zero receiver uploads, and zero receiver HTTP requests
for the fragment. Sapflow delivered 6,497,200 bytes and stock FFmpeg
delivered 6,063,264 bytes. The first qualifying peer handoff followed
the receiver's Start by 15.88 s and 5.69 s respectively. The first
order also displayed peer fragments and measured 32.39 s and 5.41 s.
That run failed the strict HTTP check after all three Sapflow fixture
players received a nonfatal playlist 503, just over six seconds after
the fixture's final publication. The timing matches the shared
demo's blocking reload deadline. The reversed run had no playlist
errors. The handoff timings cover donor readiness, browser scheduling,
signalling and transfer. The individual contribution of each stage
remains open.

A subsequent private replay enabled the SDK's bounded request trace.
Sapflow displayed a signed 6,364,112-byte peer fragment. The stock
FFmpeg receiver decoded through HTTP and accepted zero peer bytes.
The shared player gave it zero peer wait on 23 of 28 requests. On
22 of the 23 requests, its measured HTTP recovery allowance was at
least as long as the two-second fragment. The receiver's target
remained eleven seconds in both runs. The three pairs establish no
repeatable packager ranking for first peer delivery.

The loopback tests used one rendition on macOS arm64 Chrome 158.
Direct encrypted ingest, other browsers and physical devices remain
open. Manifest SHA-256
`42442449932a0863d65ae0c725b0a4ffc8cb37dded3dca5c8221a9d97555aa71`.

## Encrypted 4K signed pieces and origin traffic (11 December 2026)

The Chrome loopback fixture on `999b4d8` compared schema 2 whole-fragment
commitments with schema 3 signed pieces. File-backed Sapflow `bdff065`
and stock FFmpeg 8.0.1 packaged the same paced 2160p30 RTMP source. The
republished playlist used two-second encrypted media objects over 6 MB.
Each receive-only Start opened a 24-second measurement with an
eight-second donor target, an eleven-second receiver target and the
normal 1.25 MB/s donor upload limit. Warm-ahead, buffered mixed and
the steady peer window were off in this fixture.

The clean repeat had zero stalls, fatal media errors and receiver
uploads in all four arms. Signed pieces reduced the receiver's
observed HTTP media body bytes for the same requested sequence numbers
by 3.17% on Sapflow and 3.04% on stock FFmpeg. Chrome accepted 8.45 MB
and 21.23 MB of peer bytes respectively. Some peer-assisted Sapflow
objects in that repeat fell outside the complete compositor observation
for newly published fragments. The first attempt displayed four such
Sapflow fragments and two stock fragments. Its Sapflow check tried to
read a signed event after eviction from the live window, and its stock
whole-fragment browser recorded one stall. The repeat retained the
signed event the browser actually received.

An HTTP range and a peer sometimes fetched the same bytes. On stock
sequence 16 in the first attempt, the 6,439,456-byte fragment included
2,408,448 accepted peer bytes. Chrome also received 6,324,768 bytes
from origin. The combined bodies exceeded the fragment size by
2,293,760 bytes. Those transfers used the ordinary positive-budget
scheduler, which can give an idle peer pieces from an in-flight HTTP
range. Peer contributions and origin savings therefore differ.

The separate mechanism control raised the donor cap to 8 MB/s and
delayed the receiver's HTTP media responses by 2.2 s. The stock
signed-piece receiver started HTTP within 1 ms of the browser's traced
cached race, verified and displayed five newly published peer fragments
and recorded zero stalls. The Sapflow signed-piece arm and both
whole-fragment arms stalled. The delay was only applied in the fixture.

Two further comparison blocks set the existing exclusive-origin
scheduler flag for ordinary positive-budget mixed transfers in a private
browser bundle, then reversed the arm order. The unchanged Sapflow
controls accepted 26.97 and 27.26 MB of peer bytes and displayed five
newly published peer-assisted fragments in each block, with zero
stalls. The stock controls accepted 2.87 and 26.10 MB. Both exclusive
stock arms displayed peer-assisted 4K with no observed excess body
bytes on the peer-assisted objects. For matching requested sequences,
stock origin bytes fell 6.49% in the first block and rose 23.27% in the
reverse block. Both exclusive Sapflow arms recorded one receiver stall.
Their traces show one exclusive transfer start in the first block and
zero in the reverse block. They leave the source of the stalls and the
benefit of an exclusive Sapflow transfer unproved. The range change
remains a test-bundle experiment.

These Chrome measurements cover one rendition over macOS loopback.
The peer contribution lead varied across runs. Manifest SHA-256
`4e14fa33ed8afc6e31817049af8bbf8bf5cd0a9a0e11d866c1c1c1a9af6021fb`.

## Paired alternate-audio playback and peer retention (11 December 2026)

RelaySwarm `fcd4607` served alternate-audio fMP4 in macOS arm64 Chrome
158. Native Sapflow `bdff065` via SRT and stock FFmpeg 8.0.1 packaged
the same compressed AVC and AAC inputs. The static playlists kept
each packager's actual fMP4 bodies and durations. They contained 25
video fragments at each of 240p30 and 360p30, and 50 separate audio
fragments of about one second each. Both packagers preserved all 1,500
AVC frames per rendition and the same first 2,344 AAC access units.
Sapflow also kept six valid AAC units at the tail.

Each run used a contributor for each video rendition, an origin-only
viewer and a receive-only viewer. With the default shared cache of
12 objects, both receive-only viewers obtained signed low-rendition
video from a peer and played with zero stalls or fatal errors. Both
used HTTP for their audio and missed the 25-second signed peer-audio
gate.

Changing only the object limit in private bundles to 96 and then 48
made both packagers pass in both configurations, with the packager
order reversed between runs. The receive-only browser switched from
240p to 360p, presented frames with advancing decoded audio and
accepted signed low-rendition video, audio and high-rendition video
from peers. Each accepted proof bound the media bytes to its exact
playlist, sequence and media type. A separate HTTP capture matched the
signed length and digest, and the receiving browser made no HTTP media
request for those qualifying objects. All 16 viewers in the two
override runs had zero stalls and fatal errors, and all four
receive-only viewers uploaded zero bytes.

The byte ceiling stayed at 64 MiB. With the 48-object limit, the four
contributors held 1.37–3.07 MB of segment bodies at close. The fixture
covers static loopback playback at these two renditions. The default
remains 12, and the result leaves live-stream memory and delivery
effects open. Evidence manifest SHA-256
`064fd33dc0db6d9c49945618eb2b2cc4868d522bb7bcce7e30486250dff89f25`.

## Sapflow completed-segment storage pilot (11 December 2026)

Standalone Sapflow `2efd436` stored a seven-segment window in one
anonymous backing file per segment. The same stored bytes supplied
whole segments and their low-latency parts. Sixteen macOS arm64 runs
covered HD and 4K, both native whole-segment layouts and both test
orders at each resolution. Every whole segment, part and retained init
matched the RAM control byte for byte.

For the 4K single-fragment layout, sampled process RSS was 69.42–69.44
MiB with file backing and 110.92–127.94 MiB with RAM backing. The 4K
concatenated-part difference changed direction with run order. All
file-backed arms released the charged native payload after dropping
the RAM window. Filesystem cache sits outside the process samples.
Five focused release tests passed at `d63bb5f`, which reproduced the
measured example binary. The live server still uses RAM backing. Live
request timing, slow clients and restart under file backing remain
open. Manifest SHA-256
`36851ac292bb4da7f3b64923d9ccddfb53a5ec28857cdf5e29137fe6624bb1b0`.

## Live file-backed Sapflow versus stock FFmpeg (11 December 2026)

Opt-in Sapflow `f4e5231` promoted completed segments and their parts
from the RAM window to a shared backing file. The release executable
was built on macOS arm64. Its SHA-256 was
`68b49daa127054c86155c3f3d29a8c131e1b101e3b68ac2172e2663581c5db54`.
The same executable ran in RAM and file modes. Stock FFmpeg 8.0.1
received the same paced H.264/AAC RTMP input.

Twelve runs covered 720p30 and 2160p30 in both orders. Each verified
20 complete HTTP objects over 40 seconds and passed the existing
150 ms publication bracket. Each slow response began while its
segment was listed and finished with the expected SHA-256 after the
seven-entry playlist advanced past that segment. The four file arms
logged successful promotion of all 80 scored segments. Each file-arm
slow request began after its own segment's promotion. Native RAM and
file objects were byte-identical. All arms preserved the same source
AVC and common interior AAC.

| Resolution and backing | CPU, one core | Sampled peak process RSS |
| --- | ---: | ---: |
| 720p30 Sapflow file | 0.7% | 9.1 MiB |
| 720p30 Sapflow RAM | 0.6–0.7% | 9.5–11.9 MiB |
| 720p30 stock FFmpeg | 0.8–0.9% | 14.0–19.3 MiB |
| 2160p30 Sapflow file | 1.0–1.2% | 21.1–25.4 MiB |
| 2160p30 Sapflow RAM | 0.7–0.9% | 42.5–63.9 MiB |
| 2160p30 stock FFmpeg | 1.6% | 46.1–51.8 MiB |

These RSS readings cover the packager processes. Stock FFmpeg's
separate HTTP adapter peaked at 84.3–84.5 MiB in the 4K arms. The
filesystem cache sits outside process RSS. File-backed 4K arms
reduced Sapflow's process RSS by 50–60% in the paired orders and
added 0.3 percentage points of one core to its RAM control. The 4K
95th percentile from manifest capture to verified HTTP body was
34.9–36.5 ms for file backing, 27.7–34.3 ms for RAM backing and
24.5–37.9 ms for stock FFmpeg.

Sapflow's test-only follow-up `0ecfcbf` compared a RAM control with
real loopback GET and HEAD for the init, file-backed whole segment and part.
The same URIs and bytes remained available after publisher reconnection
and a switch from AVC/AAC to AAC. They disappeared when the presentation
closed. The focused release suite passed 923 tests with 13 ignored, and
Clippy passed for both crates and all their targets. Manifest SHA-256
`7224d9295a46165d7c6c35c13f718bc7282fdfeef06ca0ef94f12f0d79590bbd`.

The local follow-up `a657089` restores the published part and
configuration struct literals, the two concrete lookup enums and the
borrowed segment byte views. The server uses the additive
`sapflow_hls::archive` API for storage and recording cut metadata.
The configured duration limit also survives an ingest reset after
late audio invalidates a provisional muxer. The focused release suite
passed 925 tests with 13 ignored, including downstream-style API use
and that reconnect transition. Scoped Clippy, rustdoc link checks and
compilation of the existing timing fuzz target passed.

The `a657089` macOS arm64 release binary repeated the 720p30 and 2160p30
comparison with one arm per configuration. All 120 HTTP objects, both
sets of source packet checks, the 150 ms publication bracket and all
six slow reads passed. Each of the 40 scored file-backed segments had
been promoted. Native RAM and file outputs matched byte for byte.

| Resolution and backing | CPU, one core | Sampled peak RSS | Manifest to verified body, p95 |
| --- | ---: | ---: | ---: |
| 720p30 Sapflow file | 0.6% | 9.8 MiB | 5.8 ms |
| 720p30 Sapflow RAM | 0.5% | 17.0 MiB | 5.4 ms |
| 720p30 stock FFmpeg 8.0.1 | 0.7% | 22.2 MiB | 5.3 ms |
| 2160p30 Sapflow file | 1.2% | 24.4 MiB | 42.7 ms |
| 2160p30 Sapflow RAM | 0.9% | 69.3 MiB | 29.0 ms |
| 2160p30 stock FFmpeg 8.0.1 | 2.0% | 52.5 MiB | 37.0 ms |

The 4K file arm used 54% less packager RSS and 40% less of one core
than the stock packager. Its verified-body p95 was 5.8 ms higher.
This screen used one order per resolution on loopback. The figures
exclude the stock HTTP adapter and filesystem cache. Manifest SHA-256
`5108b8e50db74513a598717983faf11cd5370a2178e7b63a70123e7a20d84b46`.

The same source was cross-built for Linux arm64 with binary SHA-256
`c2558d154ac508392e54e634a92ff72a340749020a8c204ad5c7ffb573e92ce6`.
An offline Ubuntu VFKit guest compared it with the authenticated Ubuntu
FFmpeg 6.1.1-3ubuntu5 package. The two resolutions each ran the stock,
RAM and file configurations. Sixteen simultaneous readers fetched each
of eight consecutive whole segments per arm. All 768 bodies had the
expected length and matched their fellow readers' hashes. Sapflow's
RAM and file bytes matched, and all 16 scored file segments had moved
to a backing file before their first request.

| Resolution and backing | CPU, one core | End process RSS | Complete HTTP body, p95 |
| --- | ---: | ---: | ---: |
| 720p30 Sapflow file | 1.84% | 10.1 MiB | 16.0 ms |
| 720p30 Sapflow RAM | 1.21% | 13.4 MiB | 13.2 ms |
| 720p30 stock FFmpeg | 2.35% | 51.1 MiB | 38.0 ms |
| 2160p30 Sapflow file | 6.31% | 31.4 MiB | 77.2 ms |
| 2160p30 Sapflow RAM | 2.77% | 67.5 MiB | 66.4 ms |
| 2160p30 stock FFmpeg | 8.59% | 69.3 MiB | 115.7 ms |

The stock packager had a separate HTTP adapter. Its process used
4.27% of one core and ended at 23.3 MiB RSS at 720p, and used 6.67%
and ended at 23.7 MiB at 4K. The screen measured a single order per
resolution with loopback readers in the same guest. It measured
complete HTTP bodies and process RSS, with filesystem cache outside
that RSS. Receipt SHA-256
`672032bbf749330bc36c73f7e25c68d340913dfc65d0b82826ff75c7bc320b74`.

RelaySwarm `75992cf` ran the same file-backed Sapflow build and stock
FFmpeg 8.0.1 through signed 720p30 and 2160p30 live playback in Chrome
158 on macOS arm64. Each paired arm used the same paced two-second-GOP
RTMP source, a natural sender exit and relaunch after 3.90–3.91 s, and a
ten-second player target. All four pages kept their publisher identity
and played decoded audio and video in the new context with zero stalls
or dropped frames. The longest observed frame gap was 50.1 ms. The
first fresh signed publication was observed 2.25–2.44 s after relaunch.

The last old segment and first fresh segment of each arm matched the
whole-body digest and ordered packet hashes of an independent origin
capture. For Sapflow, both direct boundary reads began after promotion
to a backing file. The independent browser runs also logged promotion of
both signed boundary segments. This trial used one origin-only loopback
pair per resolution. Manifest SHA-256
`be29763b6eb0d5c1de0ef9fd272b44841bf7ba27cf022a04c1270a041e0043ac`.

Sapflow `bdff065` combined the file-backed build with negotiated whole
segment waits and the attached master on the private loopback origin.
With the same RelaySwarm source and playback settings, all four 720p30
and 2160p30 restart runs again had zero stalls and dropped frames. Both
signed boundary objects in each arm matched the independent origin
bytes and packet order. Times below are measured from sender relaunch.

| Resolution and packager | First fresh publication | Chrome accepted the fresh segment | Fresh video and audio observed |
| --- | ---: | ---: | ---: |
| 720p30 Sapflow | 2.094 s | 2.180 s | 7.563 s |
| 720p30 stock FFmpeg | 2.227 s | 2.335 s | 6.751 s |
| 2160p30 Sapflow | 2.146 s | 2.297 s | 7.246 s |
| 2160p30 stock FFmpeg | 2.344 s | 3.302 s | 6.695 s |

The Sapflow browsers held 10.79 s and 10.51 s of playable media at the
cut. Stock held 10.07 s and 10.05 s. The decoded playback observation
includes the time to play through that remaining media.

Two exact mirrors then read the same Sapflow origin and measured nine
shared playlist snapshots per resolution. Negotiation reduced the
number of media playlist requests from 71 to 8 at each resolution.
After startup, the eight HD advances appeared 50–194 ms sooner. Seven
UHD advances appeared 51–223 ms sooner and one tied within 0.1 ms.
The mirrors verified the same signed media and init digests. Stock
FFmpeg used 63 and 62 polls per mirror at HD and UHD, respectively.
These are loopback tests with one run per resolution and engine. The
Sapflow macOS arm64 release binary SHA-256 was
`65fb48a0111d938172397239e4cb3bb1f76e7e1e74d062d3c7d9ba1371bd4eb1`.
Manifest SHA-256
`2ca3958e06233e138e37b0e9decacf6d2b9519eed7c68ae50fab9a76923a74b2`.

## Sapflow fMP4 fragment admission (11 December 2026)

Local Sapflow `0b6af2d` reserves the calculated byte budget before
allocating and filling each fMP4 part. In a generated test with 1 KiB
of quota remaining, median fragment rejection time fell from 212.25 µs
on `d917072` to 2.85 µs. Both builds rejected at the same frame and
returned the budget to zero after each run. The focused release suites
passed 902 tests with 13 ignored.

Nine paced macOS arm64 arms each verified 20 complete loopback HTTP
objects in a seven-segment live window and met the 150 ms publication
timing bound. Both Sapflow builds emitted byte-identical init and media
objects. Stock FFmpeg 8.0.1 preserved the same source AVC and common
interior AAC.

| Paired run | New Sapflow CPU, one core | Stock CPU, one core | New Sapflow peak RSS | Stock peak RSS |
| --- | ---: | ---: | ---: | ---: |
| 720p30 | 0.7% | 0.9% | 9.9 MiB | 33.9 MiB |
| 2160p30, first order | 1.1% | 1.7% | 31.5 MiB | 66.5 MiB |
| 2160p30, reverse order | 0.9% | 1.5% | 72.8 MiB | 57.3 MiB |

The peaks are process RSS samples taken once a second. The separate
stock HTTP adapter peaked at 85.6–86.9 MiB. Filesystem cache sits outside
these readings. Publication intervals overlap, and 4K peak memory
varied with run order. Manifest SHA-256
`fbc41bccdb5ee476559ec255022c5def72aa23d10b71ec668be756c7aea94e61`.

## Concurrent Chrome media recovery with both packagers (11 December 2026)

On RelaySwarm `c394870`, headless Chrome 158 on macOS arm64 recovered
the maintained sparse-AAC fixture in 603 ms, decoded 60 video frames
and 4,206 AAC bytes, and kept the original fatal event in its report.
It recovered from the second fragment without reloading the video-only
prefix.

Two isolated viewer contexts shared one signed 720p30 loopback origin
per arm. Both original fragment requests arrived and verified before
the test returned the damaged bodies. Each viewer recorded a real
SourceBuffer error and one fatal. Both healthy origin responses completed
before either viewer reported recovery. Each viewer then advanced its
playhead with decoded audio and video and restored the original loader.
Reporting and uploads were off and each viewer retained its 1,234-byte
durable spend. Recovery took 603 and 604 ms for native Sapflow `d917072`
and 803 and 802 ms for stock FFmpeg 8.0.1. Both fixtures used twelve
two-second fragments from the same encoded source with matching AVC and
source-matched AAC. The four timings are browser observations within
the loopback VOD fixture. Concurrent hosted and deployed restart
playback remain open. Manifest SHA-256
`d68473f1e00c17b97b5bf5739020ba5336b77326950d8b4bb9792bbcffbed302`.

## Candidate and downloaded package consumption (11 December 2026)

The exact RelaySwarm `c394870` JavaScript builder produced a 487-member
development tarball at version 0.4.4, SHA-256
`36c7848a3e1baf23897fa10ef589fe6c7eac93ac0999aaaacf92cab5db6c9b9b`.
On macOS arm64, its fresh Node 24.21.0 installation verified 131,097
bytes in an independent HyperDHT transfer with zero origin requests
and refused overwrite. The installed binary also verified HTTP
fallback and rejected corrupt and unavailable bodies. The fresh Node
22.13.0 installation verified the origin-only path without opening a
peer relay. The installed WASM matched the standalone module and its
verified source stamp. Headless Chrome 158 imported the standalone
browser loader and used the installed client with the standalone
module worker and WASM. The worker verified a 10,240-byte HTTP 206
response and freed the transfer.

The separately downloaded GitHub v0.4.5 prerelease was verified against
the fixed hashes and its release manifest. The clean Node 24.21.0
consumer passed the independent HyperDHT and verified HTTP paths. On
Node 22.13.0 the install succeeded, then the consumer exited with
`SIGSEGV` before transfer setup. All four installations resolved the
same HyperDHT, dht-rpc and udx-native versions. The local candidate and
the experimental prerelease have separate source identities. Hosted
final-source CI and downloaded final-release acceptance remain open.
Manifest SHA-256
`4f5f10ae92f2dcc326daf45b17a9bb2f141704b912413b19a8a976ffd385a191`.

A fresh readback of GitHub v0.4.5 and the exact upstream `main` build
at `5f9f66a` passed independent installed native transfer and verified
HTTP fallback on macOS arm64 Node 22.19.0. Both passed overwrite refusal
and rejected corrupt or unavailable bodies. Current `main` on Node
22.13.0 imported its public exports, verified the HTTP fallback without
opening a peer relay and returned the Node-API requirement for peer-only
requests. The downloaded v0.4.5 build reproduced the Node 22.13.0 crash
at native import, with `udx-native.node` loaded and a fault in Node's
add-on registration. The released tarball matched its published digest.
GitHub reported release ID `467443163` with `immutable: false` and an
unsigned annotated tag. Receipt manifest SHA-256
`2098a21fb343a7236aa61f90cabf8200db39766893c6574e108db8a4eb595e85`.

## RTMP buffer capacity experiment (11 December 2026)

Local Sapflow candidate `4ac6c8d` caps final RTMP message allocation
growth at the message length. Reassembling 1,920 source frames at each
resolution reduced the cumulative buffer capacity handed to ingest by
25.7% at 720p and 21.2% at 2160p compared with Sapflow `d530f7d`. The
largest UHD buffer fell from 524,288 to 292,581 bytes. All frame bytes
matched and 965 focused release tests passed. In the isolated synthetic
reassembly benchmark, median elapsed time rose from 372.5 to 395.7 ns
per message across four alternating runs per build.

The twelve paced macOS arm64 arms each verified 20 complete objects
over loopback HTTP. Both native builds produced byte-identical init and
media objects. Stock FFmpeg 8.0.1 preserved the same source AVC and
common interior AAC. The HD block and the reverse UHD block met the
strict timing bound. The forward UHD block and its repeat included
observations wider than 150 ms. The earlier Sapflow build also exceeded
the sender pacing bound on the repeat.

| Qualified block | New Sapflow CPU, one core | Stock CPU, one core | New Sapflow peak RSS | Stock peak RSS |
| --- | ---: | ---: | ---: | ---: |
| 720p30 | 0.6% | 0.9% | 16.0 MiB | 27.0 MiB |
| 2160p30, reverse order | 1.0% | 1.8% | 75.6 MiB | 35.4 MiB |

The stock HTTP adapter peaked at 81.5 MiB and 72.6 MiB, respectively,
in those two blocks. Stock's filesystem cache sits outside the process
figures. The native origin served a seven-segment playlist using the
default retention pool. Seven two-second UHD GOPs contained 41.7–44.1 MiB
of source packet payload at this bitrate. The UHD process RSS varied
across run orders. The buffer change remains a local candidate. Manifest
SHA-256 `ef117142dee3d29b760fa9d46c64d458815da1e9c67a4005e53dd855093825c1`.

## Durable reporting with both 720p packagers (11 December 2026)

On RelaySwarm `09c6c50`, Chrome 158 on macOS arm64 played the fixture
served with either native Sapflow `d917072` or stock FFmpeg 8.0.1.
Both runs verified trusted opt-in, two cumulative reports and trusted
withdrawal. The replacement collector opened the same private state and
lease. A duplicate left the acceptance timestamp intact. The records were
present at roughly 295 seconds and erased at the next observation around
302 seconds under the default five-minute retention. The restored disabled
state rejected submissions and the browser sent no reports during playback.

The 60-second loopback fixtures had the same 1,800 AVC and 2,812 common AAC
payloads. The stock fixture included one extra AAC packet at each boundary.
Manifest SHA-256
`862335d159f8a2bd062af5640ba26db4d43b99e9ec2cfb5e194182efe58468a8`.

## Signed HLS with the published Swift SDK source (11 December 2026)

RelaySwarm `09c6c50` passed 65 protocol checks and six signed-media
interoperability cases per packager on macOS arm64 loopback. Chrome
played the two-rendition fixture encoded from the same source. The
standalone Swift client built from the published RelaySwarmKit `v0.6.0`
source verified the complete 240p object in both the author and delegate
cases. The native Sapflow `6fece55` object was 111,850 bytes and the stock
FFmpeg 8.0.1 object was 109,730 bytes.

Both arms delivered zero authenticated bytes for corruption, tampered
commitments, pre-revocation and in-flight revocation. This replay covers
wire version 3 and commitment schema 2. Public routes and physical
devices have separate gates. Manifest SHA-256
`3769796d35ad363658d1725edd656746cb16d234eda449429c6c246dba04cd8a`.
[RelaySwarmKit v0.6.0](https://github.com/forgesworn/relayswarm-kit/releases/tag/v0.6.0)

## Native RTMP AVC buffer reuse (11 December 2026)

Sapflow `d530f7d` reuses the received RTMP video buffer when the
H.264 sample already has the muxer's four-byte NAL lengths and needs
no filtering. The focused release suites passed 964 tests, with
14 ignored tests. Ownership, validation and fallback checks cover
borrowed samples, parameter sets, short NAL prefixes and a truncated
tail.

The paired macOS arm64 trial supplied the same paced H.264/AAC RTMP
input to stock FFmpeg 8.0.1, Sapflow `10d3caf` and Sapflow `d530f7d`
at each resolution. The observer fetched complete bodies over loopback
HTTP and scored 20 objects in each 40-second sample with a seven-segment
window and the default retention pool.

At 720p30 the new Sapflow build peaked at 16.0 MiB RSS, the previous
build at 17.9 MiB and stock FFmpeg at 32.8 MiB. Their CPU samples were
0.6%, 0.5% and 0.6% of one core, respectively. Both native builds
produced byte-identical init and media objects. All three arms verified
the same source AVC and common interior AAC.

The first 2160p30 comparison verified the source packets in all six
arms. Four arms exceeded the original 150 ms limit for sender pacing
or the HTTP observation bracket. The repeat retained the same timing
limit and recorded the process samples independently of that gate.

All six repeat arms met the timing bound across both 2160p30 run
orders. Both native builds produced byte-identical init and media
objects. The stock control preserved the same source AVC and common
interior AAC.

| 2160p30 packager | CPU, one core | Sampled peak RSS |
| --- | ---: | ---: |
| Sapflow with buffer reuse | 0.7–0.8% | 86.7–90.0 MiB |
| Previous Sapflow | 0.7–0.8% | 96.3–97.4 MiB |
| Stock FFmpeg | 1.7% | 46.5–81.3 MiB |

Buffer reuse lowered the native process peak by 10.7 MiB in the first
order and 6.3 MiB in the reverse. The native process used more peak RSS
than the stock packager in both orders. The stock fixture's separate
HTTP adapter peaked at 86.0–86.6 MiB and the stock filesystem cache
sits outside the process figures. Publication timing intervals
overlapped. Manifest SHA-256
`471e77f1142d9655966ae1ea8b86c38b5ba03961f65e2ebb678e1a85808f4624`.

## Desktop Safari frame verification after seeking (11 December 2026)

RelaySwarm `01b3a4e` ran on Safari 17.6 on macOS arm64 with Sapflow
`10d3caf` and stock FFmpeg 8.0.1. Both arms restored origin-only playback
using the page controls, switched from 240p to 360p and performed a
trusted native seek to 24 s in buffered media. Both had zero reported
stalls, dropped frames and playback errors.

Safari reported zero for the frame-callback media timestamp in both
arms. An independent decode used markers in the video pixels to map
900 reference frames per packager to complete signed origin objects.
After the seek, each arm produced seven advancing decoded samples whose
reference times agreed with the sampled playhead within 10 ms. The
matching object bodies had reached the browser over loopback HTTP.
This is buffered origin playback evidence from decoded pixels. Hosted
peer routes, display scanout and physical-device tests have separate
gates. Manifest SHA-256
`43cc9bc70d8b31b805b78c6980d1f18845891640c792fea342e75e24063447ed`.

## Signed advertisement lifecycle (11 December 2026)

The six local publisher, delegation and discovery suites on RelaySwarm
`01b3a4e` passed 86 tests on macOS arm64 with Node 24.21.0. The Windows
ACL test was skipped. In the broadcaster CLI test, a synthetic Sapflow
origin went offline and returned. The publisher served retained media and
kept its identity across restart. It signed an ended advertisement while
the origin was stale and a new live advertisement after a fresh
presentation arrived.

The loopback relay tests verified that ended events suppressed stale live
discoveries and reached reconnecting subscribers. The durable publisher
tests verified same-second event ordering, state persistence before
publication and rejection of a foreign predecessor. Delegation checks
covered expiry and revocation. This run used a synthetic origin and local
relay fixtures. Evidence manifest SHA-256
`5ac51037af4bb923f9d84a936323b3242436d77600fc72fdd0adafe2e8b01baa`.

## Broadcaster parent recovery on macOS (11 December 2026)

On RelaySwarm `9a85b0b`, both broadcaster fixtures recovered after the
publisher parent exited on SIGKILL. The replacement in each fixture
preserved the publisher identity and permanent state lease files.

With Sapflow `10d3caf` and a paced 720p RTMP input, the original Chrome
page verified fresh signed bytes against the origin, decoded audio and
video and advanced beyond its old buffer within 5.864 s. Sapflow and
the RTMP sender kept their process identities. The replacement bound
the listener in 825 ms. It confirmed valid blocking reloads on both
sides of the crash with zero separate master requests.

With stock FFmpeg 8.0.1 and MediaMTX 1.21.2, the original 360p and 720p
Chrome pages decoded successor audio and video within 6.842 s using a
synthetic two-rendition source. The original router and producer kept
their identities and the writer audit verified retirement of the old
generation. These macOS arm64 loopback fixtures used different sources
and rendition counts. Manifest SHA-256
`4f8ea11e681e7e99f1a91a0fb9e0fa6e291c302cdc507b530876ab967f03a326`.

## Sapflow publication snapshots (11 December 2026)

RelaySwarm `9a85b0b` reads the master from the same private whole-segment
response as the media playlist with Sapflow `10d3caf`. This binds the
master to the source presentation, including when bandwidth metadata
changes during the stream.

Each mirror made four media-playlist requests after startup in the
paired 720p30 and 2160p30 loopback runs. The new mirror used zero
separate master requests at each resolution, down from five.
Both mirrors verified five signed contexts with identical asset bytes.
The stock FFmpeg 8.0.1 control used the same number of paced reads as its
baseline during the sample. The older Sapflow control used four more
reads per sample to confirm changes to the separately served master.
Across both packagers, FFprobe read the same 60 opening AVC packets per
resolution. Manifest SHA-256
`391926b395e5a386f223c3db516a3292943f93f2185b9bb0d8f2fc1aefa2da1f`.

In the paired macOS Chrome sender-restart test with one-second
keyframes, both packagers played through a 3.9 s cut at 720p30 and
2160p30 with zero stalls and dropped frames. Playable reserve at the
cut was 6.58–7.21 s. The first fresh signed publication after relaunch
took 1.056 s for Sapflow and 1.555 s for stock FFmpeg at 720p, and
1.113 s and 1.304 s at 2160p. An earlier diagnostic pass was quicker
on stock at 2160p. At each resolution the native mirror confirmed
35 blocking replies before the cut and four after it with zero
separate master requests. Each browser verified the exact signed
boundary bytes and packet sequences against its own raw source.
Manifest SHA-256
`bdb274d78624b8d1d73f1d94836ac68ca9da7a99b967891135a2964f9a734180`.

## Paired Sapflow and stock FFmpeg resource use (11 December 2026)

Sapflow `d917072` and stock FFmpeg 8.0.1 ingested the same compressed
RTMP source and served the same complete-body HTTP observer in two
orders at each resolution. Each 40-second arm verified 20 complete
objects against the source AVC and common interior AAC.

| Resolution | Sapflow CPU, one core | Stock CPU, one core | Sapflow sampled peak RSS | Stock sampled peak RSS |
| --- | ---: | ---: | ---: | ---: |
| 720p30 | 0.5–0.6% | 0.8% | 13.6–20.1 MiB | 19.5–25.1 MiB |
| 2160p30 | 0.7–1.1% | 1.4–2.0% | 50.1–106.3 MiB | 45.6–81.0 MiB |

The resource figures cover the packager processes. Stock's separate
HTTP adapter and filesystem cache sit outside those figures. Observed
publication bounds overlap. The HTTP receipt manifest SHA-256 is
`341352db83dc0df4c7449fb989b92e83062c0413b595b89f40e3ca8ed3cd9df2`.

The follow-up used Sapflow `10d3caf` and stock FFmpeg 8.0.1 at 2160p30
with a seven-segment live window and the same polling HTTP reader in
every arm. Across both run orders, Sapflow with the default retention
pool used 0.6–0.8% of one core and 69.0–83.7 MiB sampled peak RSS.
Stock used 1.2–1.5% and 69.3–69.5 MiB. The stock fixture's separate
HTTP adapter and filesystem cache sit outside those figures.

Reducing the cap for media already outside Sapflow's live window from
128 MiB to 8 MiB raised peak RSS from 69.0 to 82.6 MiB in one order
and lowered it from 83.7 to 53.0 MiB in the reverse order. All six arms
verified 120 complete objects in total. The four native arms produced
identical init and media bytes and packet timing. The trial measured listed
objects over loopback. Post-window availability and browser playback
have separate gates. Manifest SHA-256
`0e499a1d6ddcc78cec109a1b2bde3a864d728841ee7576a7ccfe7c5128aae7e8`.

## Sapflow whole-segment reloads (11 December 2026)

RelaySwarm `be3fb57` negotiates a single wait for the next completed segment
with Sapflow `558afbf` on a private loopback viewer listener. Sapflow
enables the feature through `SAPFLOW_WHOLE_RELOAD=1` in whole mode.

In matched paced RTMP tests with two-second GOPs, timed against the same
Sapflow origin, media-playlist requests fell from 31 to 4 in 7.81 s at
720p30 and from 32 to 4 in 8.19 s at 2160p30. Four subsequent playlist
advances arrived 51–90 ms earlier at 720p and 51–195 ms earlier at 2160p.
Both versions produced identical media bytes and verified five signed
contexts per resolution. Through their polling controls, legacy Sapflow
and stock FFmpeg 8.0.1 each used 31 media-playlist requests per mirror at
both resolutions. The packagers saw the same encoded AVC/AAC input and
FFprobe verified the same 60 opening AVC packets at each resolution.
This loopback sample measures source requests and publication timing.
Manifest SHA-256
`b620a9fc31d80efa849063a99aabad7545900eaaae6b411339a3d1bf2b3ad043`.

## Local JavaScript release rehearsal (11 December 2026)

The maintained release builder packaged RelaySwarm `437ef47` offline into
a 487-member development tarball at version 0.4.4, SHA-256
`a16bc75b2f1359a8f485084554b27e810cde7b968d2f5a9a52d23e0c0e7b3726`.
A fresh Node 24.21.0 consumer verified 131,097 bytes over HyperDHT with
zero origin reads and refused to overwrite an output file. A fresh Node
22.13.0 consumer verified the trusted HTTP fallback and rejected corrupt
and peer-only responses without writing output. Both consumers imported
all 13 ESM entries and read the package metadata. The independent
offline installs used the locally cached compatible dependency metadata
through 5 December 2026. The installed Sapflow pipeline suite passed all
24 tests under Node 24. Hosted candidate CI and published release
acceptance remain open. Manifest SHA-256
`64073bff64237fb90cbac0888baf9088d009d4b6a33a37c41faddd48c56ba717`.

## Sapflow broadcaster readiness (11 December 2026)

RelaySwarm `aa7ef22` wakes startup callers after installing both playlists
for a validated Sapflow publication. The regression covers concurrent
callers, a startup deadline, closing while waiting and recovery from a
failed master write.

In five paired timing phases for each packager and resolution, the first
real 720p30 and 2160p30 fMP4 objects were replayed through the mirror
under controlled playlist arrival. From the media playlist commit through
master installation and local readiness, Sapflow fixtures measured
3.65–219.04 ms on the polling baseline and 0.22–2.12 ms on `aa7ef22`.
Stock FFmpeg 8.0.1 fixtures measured 16.07–229.03 ms and 0.22–0.65 ms
through the same replay adapter. Native Sapflow `e57b915` and stock
FFmpeg received the same paced RTMP input per resolution. The two versions
published identical bytes per replay pair. The timing ends at the Sapflow
adapter's readiness signal. Manifest SHA-256
`f0c169e7a77cfef52f66a52855ec08a0510a728b16f1963209eb06cf585db2ef`.

## Integrated Sapflow publication cache (11 December 2026)

RelaySwarm candidate `b70cfa0` carries the streamed cache write from
`80d3031`. The separate memory replay measured a drop in peak broadcaster
ArrayBuffer growth from 22.50 MB to 11.81–12.46 MB across native Sapflow
and stock FFmpeg 2160p fixtures with identical published bytes per case.

Native Sapflow `e57b915` and stock FFmpeg 8.0.1 both played 720p and
2160p in loopback macOS arm64 Chrome 158 with zero drops and stalls during
the initial windows. The served commitments, byte ranges and two opening
AVC packet sequences were verified. Sapflow used paced RTMP and received
a forced sender restart. The stock FFmpeg arm used a paced file and covered
steady playback. Sapflow preserved the publisher identity and resumed
signed playback at both resolutions. Chrome counted one stall in each
restart and two drops at 720p and one at 2160p. The prior revision
`1c1d5ab` also produced a stall at each resolution, with zero drops.
The actual interruption time and the final old segment's packet count
varied between versions.

In a diagnostic repeat with the candidate's default live target, the
sender restarted after 3.91 s at each resolution. Chrome reported
42–43 ms of playable media remaining when it began waiting, about
1.02–1.08 s after relaunch. The first complete fresh segment was observed
at Sapflow after 2.03–2.04 s. Chrome completed its append after 2.20–2.22 s
and resumed playing. The first whole-segment availability dominated the
observed interval. Paired forced-restart evidence at 720p and 2160p and
sustained quality evidence are separate gates.

In a matched 1080p30 sender-restart test, native Sapflow `e57b915` and
stock FFmpeg 8.0.1 received the same AVC/AAC source with one-second GOPs
and the same cut. The sender relaunched 3.901 s after exit in each arm.
Chrome had 7.916 s of playable buffer in the Sapflow arm and 7.936 s in
the stock arm at the pre-cut checks. Both existing pages played across
the interruption with zero stalls and drops, and advanced into the next
signed media context with decoded audio. The first fresh signed segment
was observed 1.148 s after relaunch for Sapflow and 1.734 s for stock
FFmpeg. This test used RelaySwarm `b70cfa0`, an eight-second live target
and one local arm per origin. Its receipt manifest SHA-256 is
`d6377be63cffc87cb84cd217944d793ae87d0502eaa1bb688be9c056eacb4531`.

At 720p30 and 2160p30, both origins passed matched sender cuts with
two-second GOPs and a ten-second test live target. All four arms had an
outage of about 3.900 s, with zero stalls and drops and a 50.1 ms maximum
visible frame gap. At 720p, near-cut playable reserve was 10.131 s for
Sapflow and 9.818 s for stock FFmpeg. Fresh signed publication was
observed 2.606 s and 2.296 s after relaunch, respectively. At 2160p the
reserves were 10.530 s and 9.818 s, with fresh publication observed at
2.225 s and 2.294 s. The independent packet readback verified the same
terminal AAC access unit, 116 successive old AAC units and the same first
60 fresh AVC packets. Each browser arm verified its own signed old and
fresh objects against the raw reference. These are single matched loopback
pairs at each resolution. The first runs exposed test assumptions about
stock playlist duration, Sapflow AAC track runs and the mapping between
Chrome and Node clocks. The final verdict uses the corrected test harness
and keeps the earlier attempts in the receipt. Manifest SHA-256
`f850b40c6e6df88bf18bd11ee044bf7659fc0e120359d8df7a1e2f2739f765d9`.

In a follow-up on `b70cfa0`, the same packagers passed matched 720p30 and
2160p30 sender cuts with one-second GOPs and a 6.75 s test live target.
The four Chrome arms had approximately 3.90 s of sender downtime and
zero stalls, decode drops, playback waits or fatal errors. The largest
visible frame gap was 50.1 ms. At 720p the at-cut playable reserves were
6.831 s for Sapflow and 6.550 s for stock FFmpeg. The first fresh signed
segment was observed 1.326 s and 1.614 s after relaunch, respectively.
At 2160p the corresponding reserves were 6.951 s and 6.678 s. The fresh
signed segment was observed at 1.286 s and 1.368 s. Both browsers verified
the old and fresh signed media and the packet readback independently
confirmed the shared terminal AAC sample, 70 old AAC access units and
all 30 fresh AVC packets. Each resolution used one origin-only loopback
pair. Manifest SHA-256
`3731c50f4b9a721e4967db9f7283631cde2339cb05def32b48ed16520d6ec6a1`.

A separate direct RTMP test measured first complete fMP4 availability
at fixed one- and two-second keyframe intervals. Each packager received
the same encoded input at each setting and resolution, twice with order
reversed. The upper observation bounds from the first video IDR were
1.00–1.02 s with one-second GOPs and 2.00–2.01 s with two-second GOPs for
Sapflow at 720p30. At 2160p30 they were 1.01–1.03 s and 2.06–2.11 s.
Stock FFmpeg measured 1.38–1.39 s and 2.02–2.04 s at 720p, and
1.04–1.05 s and 2.07–2.09 s at 2160p. All 16 scored arms preserved source
AVC and common interior AAC packets. The initial UHD encode exceeded
Sapflow's 40 Mbit/s default input guard in a separate control. The passing
UHD inputs used the same 22 Mbit/s encoder VBV cap at both GOP lengths. The
observer read Sapflow HTTP responses and the stock muxer's local files.
Encoder quality, request load and end-to-end playback were outside this
test. Its receipt manifest SHA-256 is
`d21e7570e25e69387272ac3b2b03ca9964664b0bd1fd02a6145c00cd88b46e7c`.

An offline picture comparison decoded the first 209 frames of each
encode against its source. At 720p the one-second input was 4.98% larger
and measured 0.34 dB higher PSNR. At 2160p the one-second input was 0.07%
larger, with PSNR 0.28 dB lower and SSIM lower by 0.00045. These results
cover one seven-second excerpt per resolution. The picture comparison
manifest SHA-256 is
`458fb17c1a24d0344c7e5090cd943b85fc1e124aee1ff87e052f2c945ecd2b5e`.

A separate paired 720p wire-hold test kept the same RTMP sender and held
upstream bytes for 3.9 s. At measured forward reserves of approximately
four and seven seconds, both engines stalled once per four-second run.
All four seven-second runs had zero stalls and drops. Both Sapflow
four-second runs counted zero drops. Both stock FFmpeg four-second runs
counted drops, and one lost its transport connection after resuming.
This loopback comparison held transport on an existing connection and
covered origin playback only.

The same candidate passed local clean installation of the generated
JavaScript tarball in Node 24.21.0 and 22.13.0. Node 24 verified peer bytes
without origin reads. Node 22.13 verified the trusted HTTP fallback.
The repository's immutable release policy was disabled at this reading.
The latest published experimental v0.4.5 assets matched all 13 GitHub
digests. Candidate hosted CI and published-asset acceptance remain open.

The independently released Spry TURN v0.5.1 passed local TLS allocation
expiry and fresh allocation. Chrome passed automatic credential rollover
and natural-expiry origin fallback and explicit peer reapplication with a
disposable certificate bypass. These Chrome runs used a stock FFmpeg
fixture. A separate direct client verified scoped certificate trust.
Firefox's private-interface controls gathered no relay candidates.
Public routing, paired-media TURN tests and physical browsers remain open.

## Paired native Sapflow and stock FFmpeg qualification (10 December 2026)

The recovery and reporting runs used clean RelaySwarm runtime `74e1340` on
Linux arm64 loopback. Native Sapflow supplied the project's own RTMP ingest
and H.264/AAC packaging. Stock FFmpeg was the reference. The private receipts
retain the complete source and binary identities.

- **P05 reporting.** Both packagers passed with 68 s 720p30 VOD fixtures and
  Chrome 159. The collector reopened the same lease, preserved the timestamp
  of a duplicate report and removed the sample from disk after about 302 s.
  The disabled collector refused a replay with HTTP 403. Trusted opt-in and
  withdrawal were both exercised. The test-only overlay was `b432fc6`.
- **P07 recovery.** Both origin-only runs recovered the original Chrome pages
  after a real publisher `SIGKILL`. Stock FFmpeg's 360p and 720p pages rendered
  video and decoded audio after 8.435 s. Sapflow's fixed 720p page did so after
  4.778 s. Both retained the publisher identity and lease inodes and passed
  process cleanup. Both 720p pages counted zero drops. The stock 360p page
  counted three. The different fixtures and viewer counts limit the timing
  evidence to recovery within each run.
- **P02 MSE recovery.** Native Sapflow and stock FFmpeg both passed five cases
  on `74e1340` in macOS arm64 Chrome 158. The replay reused the separately
  packaged 720p30 fMP4 from the passing `27ec3fd` run. The first video keyframe
  matched in each of the twelve corresponding segments. Corrupting a fragment's
  track ID triggered a real append failure. Playback advanced after repair for
  VOD and a stationary live playlist. Repeated corruption, cancellation and
  lack of progress reached their expected terminal states. The first
  exact-candidate attempt stopped before Chrome because a dependency symlink
  appeared as an untracked file. The retry fixed that in the disposable clone
  and verified the served player assets, intact and corrupted media bytes,
  previous browser errors and cleanup. Concurrent hosted playback remains open.
- **P04 browser admission.** On `74e1340`, two macOS arm64 Chrome 158
  contexts used the loaded WASM and native WebRTC link to verify 1 MiB
  across four synthetic objects. Three same-identity renewals preserved the
  link. Uploads and reservations stayed flat while admission was pending.
  Revocation closed both channels. The next object arrived over HTTP with
  zero peer bytes.
  The receipt pins the served assets and verifies teardown. Field capacity
  and separate-network admission remain open.
- **P08 live advertisement ordering.** The focused suite on `74e1340` passed
  69 cases and skipped one. On loopback it exercised same-second restart,
  persist-before-publish ordering, expiry, and HTTP media service after a
  sidecar write failure. Delegated signing and external relay operation
  retain their separate evidence.
- **1080p30 live ingest.** In a separate macOS loopback test on `3c90fef`, both
  packagers played the same AVC/AAC input across an RTMP sender interruption.
  Stock FFmpeg met the playback gates. Sapflow missed the strict gate with
  one drop at the recovery checkpoint. The final frame trace counted two at
  the discontinuity, with about 3.9 s of playable media buffered. Both
  packagers emitted the same first fresh video packet sequence. The last old
  segments started with the same keyframe and contained 4 video packets in
  Sapflow and 28 in stock FFmpeg. The sender cuts left different media at the
  splice, so the run leaves the cause of the two drops unresolved.
- **Matched 1080p cut.** The source regenerated byte for byte. The prepared
  prefix ended with the same AAC tag at 37.504 s, after 15 AVC samples from
  the selected keyframe. The first capture stopped at an incorrect
  clean-checkout assertion before ingest. The retry confirmed that both
  packagers wrote all 15 selected AVC samples and the terminal AAC payload.
  The first fresh AVC sequence also matched. In Sapflow's raw fMP4 sample
  tables, the first fresh AAC DTS equalled the old terminal DTS plus its
  duration. The first two fresh audio fragments mapped to source packet
  indices 1–46 and 47–93 in Sapflow, and 0–47 and 48–94 in stock FFmpeg,
  with zero-based indexing. The test used a 3.9 s sender exit-to-relaunch
  interval and raw loopback output.
- **Matched 1080p Chrome replay.** Sapflow rendered without drops during the
  initial and 20 s sustained playback windows, but its sustained playback
  and reserve checkpoint finished 4.219 s after the sender's fixed EOF.
  Stock FFmpeg's initial playback check counted three dropped frames. The
  first replay collected no matched Chrome recovery result. Preparing the
  browser and observing signed preroll earlier allowed the second replay to
  retain the same cut, 20 s of verified visible playback and the six-second
  reserve gate. On macOS arm64 Chrome 158, Sapflow and stock FFmpeg both
  recovered the original viewer after a 3.900 s and 3.901 s sender
  exit-to-relaunch interval respectively. Both counted zero drops and stalls
  through recovery. They held 7.92 s and 7.96 s of native playable buffer at
  checkpoints 4.49 s and 5.13 s before sender EOF. Each arm's signed old and
  first fresh segments matched its raw comparison bytes. Both replays
  cleaned up.
- **Exact-candidate 1080p30 recovery.** A separate replay ran the same
  matched cut through the broadcaster and player from `74e1340` on macOS
  arm64 Chrome 158. The harness tested native Sapflow and an external stock
  FFmpeg origin through the candidate's shared origin mirror. Both original
  viewers reached 20 s of visible playback before the cut and held 8.62 s
  and 7.42 s of native playable buffer at the pre-cut checkpoint. The
  3.9 s sender exit-to-relaunch intervals differed by 1.84 ms. Both viewers
  recovered without dropped frames or stalls. The old and first fresh
  signed segments matched the raw capture bytes in each arm. The served
  WASM and hls.js worker matched the pinned asset digests. This loopback
  evidence covers origin playback, and the run verified cleanup.
- **2160p30 adaptive playback.** In 30 s Linux arm64 origin-only rooms on
  `27c1e2f`, both packagers played 720p and 2160p with software decoding. All
  four Chrome seats missed the zero-drop gate. The first counter increases
  occurred at 720p with 1.78–3.87 s of playable media buffered. The native
  audience traces leave the cause of the renderer pull gaps unresolved. In a
  separate five-minute macOS origin-only test on `6eff301`, both packagers
  cleared the strict gate with software decoding. With VideoToolbox, stock
  FFmpeg cleared the gate and the Sapflow audience dropped one frame. All
  eight viewer windows rendered UHD for more than 99% of the run without
  stalls or fatal errors. Each packager and decoder combination ran once.
- **Exact-candidate headed UHD playback.** On `74e1340`, four origin-only
  Chrome 158 windows ran for five minutes each in reversed order on a Mac
  with VideoToolbox. Sapflow release `e57b915` used its default parts
  layout. Stock FFmpeg 8.0.1 used the same AVC and common interior AAC
  payloads. All four windows accepted the same 153 object identities and
  recorded zero dropped frames, stalls or fatal errors, with 99.17–99.20%
  UHD coverage. Stock reached its first frame 55 ms sooner in the first
  pair. Sapflow reached its first frame 47 ms sooner in the reverse pair.
  UHD compositor submission and expected-display intervals stayed at or
  below 35.5 ms for both. The number of UHD animation callback intervals
  over 55 ms was around 700 per Sapflow window and zero per stock window.
  The first two HD compositor submissions were 70–76 ms apart with Sapflow and
  55–56 ms with stock.
  [Chromium callback timestamp source](https://github.com/chromium/chromium/blob/158.0.8127.108/third_party/blink/renderer/core/dom/scripted_animation_controller.cc#L178-L186)
  The original observer missed its visibility count in both Sapflow
  windows, recording 295 of the required 296 samples. Every recorded
  sample and endpoint remained foreground, with a maximum 1,067 ms
  sample interval. The original strict verdicts are retained. A
  prospective fix anchored the sample schedule to the publication clock.
  Offline replay and short headed smoke checked the corrected observer.
  The comparison seal is
  `97e611691104122ecf3a18732717ec1331090a623877ade06aa47fc98cdaa0e7`.
- **Single-fragment headed playback control.** The same binaries ran four
  matched 30-second windows with Sapflow's single-fragment layout enabled.
  The common source used the UHD prefix of the five-minute fixture and a
  rederived HD rendition shared by the two short arms. Checks verified one
  movie fragment per segment in both rungs, matching video and common AAC
  payloads, and 18 common accepted object identities in every window.
  Every window had zero drops, stalls or fatal errors and recorded 30
  foreground samples. The original 98% sustained UHD floor remained in
  the scorer. Coverage in the short windows was 91.72–92.11%, including
  the initial HD playback. During UHD playback, expected-display gaps
  stayed at or below 35.5 ms. Chromium reported animation callback gaps
  over 55 ms in both Sapflow windows and one stock window. The interval
  between the first two HD compositor submissions was 81.6–87.7 ms with
  Sapflow and 53.6–59.4 ms with stock. The layout comparison seal is
  `975263c03364136ed48af0fd7d513e077cefb4a7244ccc213dac61ecacde6cf1`.
- **HD startup clock readback.** All eight Chrome windows began with
  the same encoded HD keyframe within each comparison, and their first
  two video media timestamps were 33 ms apart. Time from first append
  to first compositor submission overlapped between packagers. The
  first rendered PTS was 8.021 s with Sapflow and 8.000 s with stock at
  the same playlist position. An offline hls.js 1.7.3 replay on a
  separate 240p fixture reproduced the offset. The Sapflow fragment's
  AAC began 21 ms before its first video sample, so hls.js anchored the
  timeline to audio. Stock anchored to video. Shifting both track clocks
  together preserved the difference. Aligning only audio to the video
  start in an in-memory copy removed it. The readback seal is
  `ce24eb0be704b26d7c685b2d83586735dc170571af6af2ef14a0bdaae6fefa89`.
- **Paired HD startup clock control.** Chrome 158 with VideoToolbox on
  macOS arm64 played matched 720p30 VOD on RelaySwarm `74e1340` from
  native Sapflow `e57b915` and stock FFmpeg 8.0.1. A third arm added
  1,008 ticks at 48 kHz to Sapflow's audio decode clock, with the same
  encoded samples and video timing. All 18 windows played through both
  fragment joins with zero drops, stalls and errors. The interval between
  the first two compositor submissions had medians of 81.9 ms for Sapflow,
  56.8 ms for the clock control and 60.8 ms for stock. Measured from Start
  to the second submission, unmodified Sapflow and stock each led three
  of six blocks. The control was
  faster than original Sapflow in every block (median paired difference
  26.1 ms) and split the six blocks against stock. The older native
  `6fece55` executable also improved in five of six blocks with the same
  adjustment (median 9.6 ms). These are loopback VOD measurements.
  The experiment changed relative audio/video timing by 21 ms. The
  separate playlist start hint preserved the exact media. It triggered
  one seek at startup and reduced the interval in five of six integrated
  Sapflow blocks by a median paired 18.0 ms across all six. Stock led the
  hint in five blocks. All 18 integrated windows again recorded zero
  drops, stalls and errors. Neither control represents a production
  change. The paired comparison seal is
  `5fd19c7ee92fb79c8ab6dfd54b654424479ef8630ceee9015d635ff4c22edf40`.
- **Paired HD and UHD live startup.** RelaySwarm `74e1340` and headed
  Chrome 158 with VideoToolbox played advancing whole-segment fMP4 from
  paced Sapflow `e57b915` and stock FFmpeg 8.0.1. Two reversed blocks
  per resolution used the same input for both packagers. All eight
  origin-only windows recorded zero drops, stalls and fatal errors while
  the packager continued to publish. The post-window readback verified
  six signed objects per viewer. The first media requests matched source
  GOPs. First submitted frames differed by 28–95 ms in media time between
  pairs. At 720p the faster packager for the first-to-second
  submission interval changed with run order. At 2160p Sapflow reached
  the first submission in 100.8 and 159.2 ms after Start, compared with
  286.2 and 233.7 ms for stock. The next frame followed in 67.3 and
  60.9 ms for Sapflow and 56.1 and 54.1 ms for stock. Sapflow therefore
  reached the second submission sooner in both UHD blocks, at 168.1 and
  220.1 ms after Start, compared with 342.3 and 287.8 ms for stock. At
  every initial requested GOP, Sapflow included the source AAC access
  unit starting 5 ms before the keyframe. Stock started with the next
  unit, 16 ms after the keyframe. Both retained the common interior AAC
  in order. After subtracting a common video epoch, the AAC clocks
  matched the source to within 0.5 ms across all eight windows.
  Every initial seek was already inside the first browser-reported
  buffered range.
  The first trial used a seven-segment retained playlist and reached
  signed verification after the first fragment expired. The passing
  trial retained eleven, with the same seven-segment starting inventory.
  The seal is
  `a813b93509b012a06a2d168417add5b30f8d427273b7bde97743c0694ebec58f`.
- **Matched-frame live replay.** An advancing playlist replayed the exact
  Sapflow `e57b915` and stock FFmpeg 8.0.1 segments in headed Chrome 158
  with VideoToolbox. Adding a playlist start hint left media bytes and
  clocks intact. The hinted viewers submitted the same fourth and fifth
  source video frames of the first GOP at both resolutions. Packet hashes
  and hls.js timeline readback verified the correspondence. Among five
  clean hinted pairs, Sapflow had the shorter interval twice and stock
  had it three times. The absolute differences were 3.7–6.3 ms. One
  hinted 720p Sapflow window recorded 33 drops. A separate eight-window
  720p repeat recorded zero drops, stalls or errors. The hint remains
  experimental. All owned contexts, profiles and fixture servers closed.
  The diagnostic seal is
  `a5c2355d6f99d5b5b1af58650f8b245108ffa08aaa023716d189f882c63d2b8a`.
- **Linux headroom preflight.** The paired CPU and playback comparison
  uses benchmark revision `2b08c12` and the retained Sapflow and stock FFmpeg
  fixture. The linked +3-second comparison uses revision `9d946d0`, which
  adds the serving-start witness. Both CPU masks opened the sealed fixture
  and passed the runner output probe. The disposable Ubuntu guest loaded veth
  and TBF. In both masks iproute2 failed while changing root mount
  propagation inside the chroot. The guest was reaped, and the +3-second
  run stopped at the headroom gate before opening Chrome.
  A subsequent attempt ended during staging with `unexpected EOF` before
  the guest booted. The next attempt built the payload, but the aggregate
  provenance check rejected a difference in source, software, provisioning
  or fixture identity before boot. The first diagnostic retry stopped during
  provisioning with an empty provision log. A second diagnostic provisioned
  successfully and found one identity difference in the installed Debian
  package inventory hash. Source, the media fixture, Chrome, Node, npm and
  the other recorded software fields matched. The earlier
  inventory was retained as a digest, so individual changed packages remain
  unknown. The next run matched the complete diagnostic inventory, source,
  provisioning and fixture hashes. Native Chrome verified 12,288 bytes in
  each direction in both the two- and four-vCPU masks, and the shaped
  interface and namespace teardown checks passed. The four-vCPU process
  witness counted 13 matching Chrome processes in the two expected browser
  namespaces. All 13 reported the intended mask, but the witness could not
  identify exactly two browser roots. Five-minute playback rooms did not
  start. The +3-second watcher recorded the closed headroom gate. The host
  verified cleanup for both jobs. The following retry matched the sealed
  source, complete software inventory, provisioning and fixture identity.
  Chrome again verified 12,288 bytes in each direction in both masks.
  The updated witness identified exactly one Playwright browser root under
  each live room worker. Both workers, both browser roots and the controller
  reported the expected mask in each cell. The browser network namespaces
  matched the qdisc receipts and the host verified guest shutdown. The smoke
  archive seal is
  `8d8d1c023e4a24a29636dcb5f42474555f83eb311e4f9beb140f4e06903b8767`.
  The first timed comparison block began at 22:59:27 UTC. Both blocks
  stopped at playlist setup. All eight arms tried to create a writable
  directory beside the immutable, read-only fixture before starting
  Chrome. Each arm verified unmounts, both VM processes were reaped and the
  host cleaned staging. The CPU terminal seal is
  `8d2fde04e90cdbb4186d46ce017f99de996a0068a901a3280f65625ebce9791f`.
  The linked +3-second watcher closed its headroom gate with terminal seal
  `1c22ba0d07c685e7c737e42d9b96b2208965f4140a5b5537349db740a0745d12`.
- **Read-only fixture retry.** The revised private harness gives each arm
  its own writable tmpfs for playlists and serves held Sapflow and stock
  FFmpeg media through a nested read-only bind. The test-only pacer was
  exercised against both exact benchmark revisions with the production
  publisher. Six helper tests passed, including signed media checks and
  cleanup. The host admission verifier accepted five synthetic boot
  profiles and rejected six altered receipts. The harness records the
  exact test overlay, fixture and native browser identities. It requires
  a probe of both real held fixtures under each CPU mask before entering
  the original timed blocks. The offline launch kit seal is
  `d1d631792d0268a81f9719b1715dee43d3c02829bccf120a7a3b6310b1544f91`.
  The local retry is queued behind the existing qualification lane. The
  separate sustained 0/+3-second controller was armed behind that exact
  CPU process. It requires two complete blocks with strict four-CPU
  playback in both packagers and a byte-for-byte replay of the paced
  receipts. The controller retains the four five-minute rooms per packager
  and the matched donor cap on delay candidate `9d946d0`. Its arm seal is
  `8578b6a96191ce67ca329eb0837ec139adf2e274843a4fd87c35d3b7e44806e6`.
  V12 provisioned the signed Ubuntu guest and matched the sealed source,
  software, provisioning and fixture identity. Native Chrome smoke passed
  in both CPU masks, including both paced fixture probes and verified guest
  teardown. Its seal is
  `681d46faa311d913dfe3f454668f4ded694d222cd4e063f59c8d5cb6a90d5f57`.
  In the first timed block, both four-vCPU arms completed their isolation
  and no-peer checks. The stock FFmpeg fixture recorded 46 donor and 56
  audience drops. The Sapflow fixture recorded 112 and 121. Both rooms
  reported zero stalls and zero fatal errors, and both missed the strict
  zero-drop gate. Chrome reported software video decoding throughout.
  A readback of the sealed four-vCPU rooms measured system-wide CPU
  pressure at 20.58% of sampled time during stock FFmpeg media playback
  and 26.98% during Sapflow media playback. This is time with work waiting
  for a CPU, measured across the guest. In each room both viewers had
  higher median pressure in one-second buckets with frame drops than in
  buckets with zero drops. The analysis required 99% CPU-sample coverage
  and omitted buckets with a boundary-spanning drop. Each engine ran
  in one sequential room, so CPU pressure and container layout still need
  separate controls. The readback seal is
  `d7b39dd7d90f55a610b27211aab68f28994577366d05609139eaa2ec00f0e71f`.
  In the final 15 s Chrome trace, the Sapflow donor and audience logged
  885 and 893 video-renderer pulls. Both stock FFmpeg viewers logged 900.
  All four viewers' samples remained at 2160p. In the trace's first
  second, each stock viewer logged 60 pulls with 12.86% aggregate guest CPU
  pressure. The Sapflow viewers logged 51 and 57 with 48.99% pressure.
  This captures renderer cadence and guest contention during the same
  clock window. Each packager still has one sequential room, with unequal
  CPU pressure and different playback exposure. The cadence seal is
  `93e3d7f4d0a22088c0140bb0bbe0f4573c158d789f92ee7a1d21fa7c9b6c3b14`.
  The first two-vCPU Sapflow room's qdisc read ended 6.334 ms outside the
  500 ms cutoff. It recorded zero shaped peer traffic and no peer
  connection in either seat. A sealed test-only overlay prearms that read
  without changing the cutoff or the existing browser and playback checks.
  Three offline tests passed. The overlay seal is
  `fa7e34ff8464d6935e4f7924fbe01a5c15d6570c4eeb73b106533719304873df`.
  The first four-room block is sealed as
  `0d65d13ca905410f927d16551857815d5fb97bf0d07c95d57cae310bd010cc2a`.
  Stock FFmpeg at two vCPUs recorded 88 donor and 100 audience drops, with
  three audience stalls. The block report found playback exposure and
  median latency unmatched between the two CPU masks in each packager.
  The qdisc timing failure stopped the second block. Host cleanup and
  guest teardown verified. The linked +3-second watcher stopped before
  playback because the headroom prerequisite failed. A sealed offline
  continuation separates safe teardown, qdisc capture, matched media
  and the strict playback verdict. It can admit collection of a reversed
  block after the exact finish-only qdisc miss while leaving that
  capture red and its matching unassessed. Five continuation checks and
  three cutoff checks passed. The seal is
  `4b9cf2ec79a15ffa12d9353826fde9ebec5a0c5c8b4305459e222129c963bf8b`.
- **P03 wider HLS with stock FFmpeg fixtures.** Chrome 158 on macOS arm64
  loopback passed on exact candidate `74e1340`. Eight signed-context tests
  passed. The 240p/360p fMP4 receiver accepted verified peer fragments at
  both levels, and the native hls.js ABR baseline downshifted and upshifted
  under Chrome bandwidth control. Alternate audio, explicit AES-128 opt-in,
  and mixed HEVC/AVC also passed. The low-latency actor accepted a real
  one-second 50,667-byte peer part and continued through a warm delta
  playlist. The host verified process and scratch cleanup. The terminal
  seal is
  `07476c5e3a40a5ae0afeef7985424c4ec20b25f2103ee8a6b93fbf2a159f307c`.
  Physical-device and other browser coverage remain open.
- **Paired prepared LL-HLS.** A staged test admits matching one-second
  prepared Sapflow and stock FFmpeg objects. The frozen browser fixture
  supplies identical playlist and warm-delta behaviour, with both
  signed peer-part checkpoints retained. Two offline controls passed.
  The staging seal is
  `bf09f73a00afc5587baacfa30fc149b7ee8a9a4ac4add2a3f676bcbc7c1a75d6`.
  A macOS arm64 replay on exact candidate `74e1340` then passed both
  packagers in Chrome 158. Each packager produced 80 complete one-second
  objects for each of the shared 240p and 360p inputs, with checked AVC
  payloads. The receiver accepted independently verified signed peer parts
  before and after the warm-delta transition, and advanced more than three
  seconds through it. Both the origin baseline and the peer receiver
  consumed the delta response. The browser used the same RelaySwarm
  playlist composer in both arms. Process and scratch cleanup verified.
  The terminal seal is
  `98ee6e16849d2992ddb8e04a62d0f09c8ec61c8ba53e74cfb1a23c5254eb652d`.
- **Native Sapflow LL-HLS origin.** A separate request to Sapflow
  `6fece55` for media sequence 9, part 0 was still pending after
  120 ms. It returned HTTP 200 at 1,213 ms, and the newly listed part
  returned 15,473 bytes of fMP4. A native `_HLS_skip=YES` request
  returned the full playlist. The separate native observation in the
  paired terminal is sealed as
  `18fa799263a8769a451c018ddb1e9961d7ef7867c69a95d8a20dbd8d6aeb809d`.
- **Paired fMP4 fixture admission.** The candidate's unpaced whole-object
  uploader admits up to 2,500,000 bytes per object at the maintained
  1,250,000 bytes/s contributor setting. All 159 retained UHD fragments per
  packager exceed that limit. The smallest Sapflow and stock FFmpeg UHD
  fragments measure 5,977,762 and 5,975,232 bytes respectively. The staged
  240p/360p comparison admitted 45 two-second media objects per rendition
  and packager. The exact-candidate stock arm accepted signed peer fragments
  at both levels and downshifted and upshifted under Chrome bandwidth control.
  The Sapflow arm rendered from origin with zero fatal errors in its three
  seats. Its low-rendition contributor stopped serving before the receiver's
  first peer-fragment check timed out. Its five-second policy validity
  interval expired about 1.48 seconds before the next accepted renewal.
  The demo withdrew upload consent and restored peer reception when policy
  returned. The upload allowance remained available and the receiver formed
  two links. The two overlapping policy fetches spent 4,479.7 ms and
  2,479.4 ms waiting for JavaScript to observe response headers. Subtracting
  the recorded body-read time from each completion places those header
  observations within 2 ms of each other. The reported server handler
  intervals were 71.5 ms and 12.0 ms. The receipt does not resolve delays
  before the handler, in transport or within the browser. The host verified
  process, container and scratch cleanup.
  The initial paired trial is sealed as
  `0861b244114d8b2c0c16e50a8ca893614764809e0c5f5519c1941e3ae63ddbae`.
  This run exercised browser delivery of separately prepared media. The
  fixture producer used native Sapflow debug RTMP ingest and HTTP output,
  and stock FFmpeg read the corresponding FLV files directly and wrote HLS
  to disk. Ranking live packaging cost requires the same paced input and
  output observation boundary for both packagers, using a Sapflow release
  build and the pinned stock FFmpeg binary.
- **Paired fMP4 retry.** The test overlay requires visible contributors
  with fresh policy and trusted upload consent before receiver playback.
  Both arms preserve the two 20-second peer checks and the five-second
  policy lifetime. The test rejects a withdrawal during either peer check.
  Four offline controls passed. The original launcher stopped before
  provision because its predecessor verifier rejected an empty CPU
  diagnostic log. The launcher seal is
  `8b2a1ef1e8ec4579a9f64429cd45f13ba18a5a79e871b5add757bc5cedee0748`.
  A separate test-only observer records browser Resource Timing for the
  same-origin policy and session routes, without additional requests.
  Three offline tests passed under seal
  `2318fbc9eb6698c5fe643576ef0163787b79195ba47dca36fb0447819881af21`.
  A separate macOS arm64 retry on exact candidate `74e1340` used
  45 two-second objects per packager and rendition, from shared 240p and
  360p source input. Both Chrome 158 arms accepted independently verified
  signed whole fragments from both renditions. Both downshifted and
  upshifted automatically with the same 83,907 bytes/s and 30 ms Chrome
  network constraint. Both donors held authority at all four checkpoints
  without a fresh Apply in either arm. The low donors' completed policy
  fetches reached JavaScript headers in at most 20.2 ms and 20.7 ms for
  Sapflow and stock FFmpeg respectively. The earlier expiry did not recur
  in this retry. All eight observers attached without evictions and the
  host verified teardown. The terminal seal is
  `5f5ccf7cfba283666bdadc615a15a78946cc0c475a4482b0ab6b468323a50a34`.
- **Matched live packager benchmark.** A separate private runner uses the
  same paced RTMP input for the exact Sapflow release build and pinned
  Darwin arm64 stock FFmpeg. The two blocks reverse the engine order at
  720p, 1080p and 2160p. A bounded sender witness and independent playlist
  observation bracket complete segment publication. The scorer checks
  AVC and AAC against the common source before computing publication and
  per-process CPU and RSS results. Twelve offline tests passed. The kit
  seal is
  `15b3615a55d6fb4c10a5f6ebf04d0bdcace17494bc18f9c5d87c157f36902c0c`.
  A standalone check compiled the exact sender trace module against a
  synthetic counter source. It verified that partial writes, duplicate
  positions and acknowledgement redistribution cannot complete a marker
  early. The check seal is
  `57c7a3abff7f1cd8b2b4fa77bf2ed2b1ecd66c0e8ebdf7aec51a658e65338630`.
  A one-shot host watcher passed four offline controls. Its seal is
  `ac15c4a018323588a89f2462a3f57da3e4ee54325e0f87143336e2e0e6b0d73d`.
  It recorded a no-start disposition when the Swift watcher declined to
  launch its retry. The earlier handoff verifier rejected a valid empty
  CPU diagnostic log. A new private launcher authenticates the original
  terminal archives and permits correctly hashed empty diagnostics.
  Its seal is
  `7d7a858956c34ed31bb6b48ed109b8f6480e2a77214bf8228562212bd7bd1d57`.
  The first direct run built the native release and prepared all three
  renditions. Its comparison guard refused its own queue lock before
  running any arm. The run verified cleanup and sealed its terminal as
  `3d29424d9055b6d935e1495aa45893ef3b866743017c76bc9b70351e626bd6b5`.
  A second direct launcher admits that exact owned lock during measurement
  and checks for other lane owners. It passed the real lock controls and
  fourteen offline checks. All four 1080p arms published media and failed
  the wall-clock alignment check. The 720p and 2160p inputs were prepared.
  The retry stopped before either rendition ran. Cleanup verified under
  terminal seal
  `775895fd48f948e507a5275e1fa81887292940330e24237037a5567ad01c5ce0`.
  A short host trace measured roughly 0.33 ms of realtime drift across
  12 seconds. A third runner uses the same Darwin monotonic counter in the
  sender and observer. It verifies eight clock replies before and after
  each arm within the 3 ms bound, and checks the observed IDRs against
  the sender's process lifetime. Fourteen Node checks and two Python
  controls passed. An individual red rendition leaves other renditions
  eligible. The first attempt stopped at the example crate's unsafe-code
  lint before any arm ran. Its clean terminal seal is
  `962acdbf146d6f60e7f8bf80e9febb2f669a88b6be08a871c613bf8056248b16`.
  The exact private timer module then compiled with a single-function
  lint exception. Two real Node-to-Rust probes enclosed all replies, with
  tightest brackets of 0.073 ms and 0.151 ms. The shipping server builds
  unchanged. All four 1080p arms of the next live run matched their
  AVC and AAC interior hashes. At 1080p, Sapflow used 0.5–0.6% of one
  CPU core and 18.9–19.1 MiB sampled peak process RSS. Stock FFmpeg
  used 0.8% and 25.8–28.1 MiB. The p95 segment readiness upper
  bounds were 25.3–27.9 ms for Sapflow and 36.6–36.7 ms for stock
  FFmpeg. The corresponding timing intervals overlap. Sapflow served
  HTTP and stock FFmpeg published final files, so these RSS
  measurements cover only the individual packager processes.
  One 720p Sapflow arm missed the sender pacing gate. One 2160p stock
  FFmpeg arm missed the publication bracket gate. These comparisons
  remain incomplete. The run finished all twelve arms, cleaned up and
  sealed the terminal as
  `5c24162cc3e85e22064aaf15d4c7340b8a3d71795a1f6a0d5b33230684356d57`.
  An exact repeat of the 720p and 2160p inputs reverses the first
  engine order and retains raw IDR and publication timing whenever
  available. It kept the original gates and executables. All four 720p
  arms passed, with matching AVC and interior AAC hashes. Sapflow used
  0.7–0.8% of one core and 9.3–17.0 MiB of sampled peak process RSS.
  Stock FFmpeg used 1.1% of one core and 17.8–32.0 MiB. The p95 readiness
  upper bounds were 26.9–45.5 ms for Sapflow and 41.7–82.1 ms for stock
  FFmpeg, with overlapping intervals in both pairs. At 2160p, two Sapflow
  arms and one stock FFmpeg arm exceeded the 150 ms publication observation
  bracket. The observed bracket includes the time to read the full object.
  This repeat left the 2160p comparison incomplete and verified cleanup
  under seal
  `85905da8abc1ad40dd9cddeface92c6cd65b19fd27caf5721923f8dc6036da02`.
  A further Darwin 2160p repeat kept the input, binaries, pacing and
  150 ms bracket limit. It recorded the time between playlist polls, the
  playlist read and the complete object capture. All four arms passed in
  opposite engine orders. All 80 scored segments matched the source AVC
  packets. Interior AAC hashes matched across engines. Sapflow used
  1.1–1.2% of one CPU core and 69.1–90.6 MiB of sampled peak process RSS.
  Stock FFmpeg used 2.1–2.3% and 62.2–65.0 MiB. The p95 readiness upper
  bounds were 51.1–51.5 ms for Sapflow and 63.0–67.0 ms for stock FFmpeg.
  The matching readiness intervals overlap. Median full object capture
  took 24.2–30.3 ms from the Sapflow HTTP origin and 16.6–17.3 ms from
  the stock FFmpeg local files. The RSS and capture measurements cover
  different output paths. FFmpeg's filesystem cache is outside its process
  RSS. The repeat verified cleanup under seal
  `c1cbf91e0128eb7abbfbff708d63369c9aec224c23cc6729a9797533cd750883`.
- **Prepared fMP4 layout.** An offline inspection verified all eight
  sampled media bodies against the sealed V12 fixture catalogue. Each
  Sapflow two-second segment contained ten `moof`/`mdat` pairs. Each
  corresponding stock FFmpeg segment contained one pair, one `styp`
  and two `sidx` boxes. Samples used media sequences 11 and 19 at
  720p and 2160p and had the same input keyframe hash in each pair.
  The inspection seal is
  `00aa33908d09aadcc709a29ff689b6564bd866dac9fcd7649efec6ba116cae0a`.
  A sealed offline control coalesces the Sapflow segments into one pair
  per segment. It validates each encoded sample's payload, timing, flags
  and interleave and pads each body to its original length. The fixture
  admission check retains both playlists and rekeys the changed body
  signatures. Five synthetic controls passed under seal
  `1c964f01968e30eb333a656f6caf47abe1684856eae6888cdbb4fef6b2119335`.
  A separate V12 replay adapter keeps the four-vCPU, two-viewer room
  and uses a fresh signed whole-segment witness in both renditions
  before each trial. The run order is original, coalesced, coalesced,
  original. Three offline controls passed under
  seal `3e77815eedb5bc3bb01e618ded98b1ea6547c5f1a68a9565c1e3aaea0f159357`.
  The exact historical 720p/2160p archive was recovered on 11 December
  from a read-only clone of the named Docker volume. Its 2,249,205,760
  bytes match the original archive SHA-256. The maintained fixture
  verifier passed for all 647 files. The recovery seal is
  `a0b22829178bc07897dffceb78325f4ee5c8d91877f69f1b056e3d9cb4929527`.
  All 318 historical Sapflow segments were then rewritten from ten
  fragment pairs to one, keeping each object's original size. The exact
  sample tables and a second packet readback with stock ffprobe agreed
  for both renditions. Both layouts passed the maintained fixture loader
  for both packagers. Stock FFmpeg's subtree and the original playlists
  and initialisation objects kept their original hashes. The derived
  archive and A/B/B/A replay controls are sealed under
  `f77c1a61648cd1f14c0d79e9fdee4d467356bf09e643e66402043f7d0dd2e971`.
  The Linux runtime was reconstructed from the read-only image clone after
  the Docker runtime export stalled. Its archive has a new SHA-256.
  The pinned V12 operating-system package inventory, Node, Chrome,
  dependency lockfile and RelaySwarm source `2b08c12` passed admission.
  The recovery seal is
  `b6ce104df74bc11030b3bdd8afa5d37039d9803ec19e653540dcb3ec96f64a81`.
  Four five-minute Ubuntu arm64 rooms replayed those held media objects
  with four vCPUs, two Chrome viewers and origin delivery. Each room
  verified fresh signed whole segments at both resolutions before either
  viewer loaded. Original Sapflow recorded 15/10 and 9/4 dropped frames
  (donor/audience). Coalesced Sapflow recorded 2/1 and 3/4. Across the
  two repeats per layout the total fell from 38 to 10. All four rooms
  had zero stalls and fatal errors, and each missed the zero-drop gate.
  This measures the offline rewrite with size padding on a historical
  loopback workload. The A/B/B/A comparison seal is
  `dd60a1b3e9a8f7cba6b0a17ca046114c3390858651fd23e754b8790d36261408`.
  Two stock FFmpeg reference rooms followed the four Sapflow rooms on
  the same reconstructed runtime and four-vCPU setting. Stock dropped
  7/7 and 11/9 frames with zero stalls and fatal errors. Its total was
  34 frames and both rooms missed the zero-drop gate. The stock and
  Sapflow runs used their original publications of the same input.
  The two stock references ran after the layout comparison. Their seal
  is `f41b4fe6422e4e31249d2767a669e4b3254496bc43e362775d2ddba36af8b2a5`.
  A separate 64-second macOS fixture used release Sapflow `6fece55` and
  stock FFmpeg 8.0.1 on matched 720p and 2160p AVC/AAC inputs. All 62
  Sapflow media objects changed from ten MP4 fragment pairs to one. The
  rewrite kept each object the same size and preserved the sample bytes,
  integer DTS and PTS, durations, flags and interleave. Independent stock
  ffprobe readback matched packet records before and after the rewrite.
  The original playlists, init segments and stock FFmpeg fixture verified
  byte for byte. The media comparison seal is
  `8fb2a37dea6f91408d8aaf80ef477eef875261b5904142c880f4f82449f1b4ee`.
  Six 20-second UHD rooms on macOS Chrome 158 used two viewers each, the
  software decoder and pre-appended media. Original Sapflow, coalesced
  Sapflow and stock FFmpeg each passed twice in opposite run orders.
  All twelve viewer windows recorded zero DOM and native frame drops.
  Appending twelve media objects took 40.8–42.3 ms per original Sapflow
  viewer and 40.1–51.2 ms per coalesced Sapflow viewer. The append-time
  ranges overlap. The V12 drops occurred in a five-minute Linux replay.
  The Chrome receipt seal is
  `6f04de7bc55c07c2a0c0fd103056f1bdc99e9cee2faa4113ab9b6c3103fa2e6d`.
  The original Docker export provisioner could not verify its container
  teardown. The separate read-only VM replay provisioner verified teardown
  for each completed arm.
- **Native Sapflow single-fragment pilot.** The opt-in server build uses
  one MP4 fragment per complete HLS segment when it can preserve decode
  time and admit the new header. Sapflow commit
  `05a4092d615ff139a2e5799564c7b9754e19d3f3` matches the bytes of the
  tested source. The macOS arm64 live RTMP pilot used
  the same Sapflow release build in both layouts and stock FFmpeg 8.0.1.
  All six arms captured 20 complete scored segments each. At both 720p
  and 2160p, the three arms matched the source AVC and common interior
  AAC. Between the two Sapflow layouts the initialisation objects and
  per-track packet bytes, DTS, PTS, durations and flags matched exactly.
  The complete Sapflow objects changed from ten `moof`/`mdat` pairs to
  one. All three 720p arms passed the sender and publication timing
  gates. Sampled packager CPU was 0.6% of one core for the single-fragment
  layout, 0.8% for the original layout and 1.0% for stock. Stock used
  local files and Sapflow used its HTTP origin for the object capture.
  In the first 2160p round, the original Sapflow publication bracket
  reached 150.642 ms and the single-fragment bracket reached 157.984 ms.
  Both exceeded the 150 ms bound. Stock passed that round. The initial
  live pilot seal is
  `969346ed84f833b15420dc6df546ba7d088e2b2d070480348fa1a1974bda7206`.
  The reverse-order 2160p repeat preserved the same binary, input and
  150 ms bound. Both Sapflow layouts passed, with maximum observation
  brackets of 122.5 ms for the original and 116.3 ms for the single
  fragment. Their process CPU samples were 1.3% and 1.1% of one core.
  The stock reference scored all 20 objects and exceeded the bound at
  185.175 ms. Media and the native packet and layout check passed again.
  Each 2160p round had a timing failure. The pilot leaves a fully
  passing paired 2160p timing round open. The repeat verified teardown
  under seal
  `d8653658df9dc710373ac2c799faa2990ae8508caa2c2f6ae725966af63a3f3c`.
- **Matched HTTP packaging repeat.** The same single-fragment Sapflow
  release binary and stock FFmpeg 8.0.1 ingested the same paced RTMP
  on macOS arm64. Both served the resulting HLS to the same complete-body
  HTTP observer. A loopback HTTP server served stock's atomic files. The sequence was
  stock, Sapflow, Sapflow, stock at 720p and the reverse at 2160p.
  All eight arms captured 20 scored objects with matching source AVC
  and common interior AAC. Each pair of Sapflow repeats produced
  byte-identical segments at its resolution. All four 720p arms
  passed the 150 ms observation-bracket gate. Packager CPU was 0.7%
  of one core in both Sapflow arms and 1.0% in both stock arms.
  At 2160p, measured packager CPU was 1.0–1.1% for Sapflow and
  2.3–2.4% for stock. Stock's separate HTTP server is excluded from
  those figures. Both stock arms and one Sapflow arm passed the
  UHD timing checks. The other Sapflow arm had a 185.47 ms bracket,
  with 163.89 ms between reading the playlist and verifying and
  spooling the full body. The 2160p repeat therefore remains timing
  red. That interval includes observer work and cannot isolate HTTP
  serving time. The compact comparison SHA-256 is
  `779318fff56073eb86a083cad93a607b169c57b11bd37313cde4acaf43ebee47`.
- **Single-pass fMP4 part headers.** Sapflow commit
  `d917072822326625df1813193d8e51ce8b17c5a0` writes the part header
  once and fills the data offsets after the header length is known.
  The frozen-writer comparisons preserved full fragment bytes,
  including recording variants. Workspace tests, Clippy and formatting
  checks passed. A serial release microbenchmark with generated sample
  sizes measured 1.77 to 1.38 μs median for the 720p-sized part workload
  (22% lower) and 0.67 to 0.39 μs for the ten-frame audio workload.
  Large-keyframe timings overlapped. The benchmark covers fragment
  construction and allocation, with no socket, decoder or player.
  The compact benchmark SHA-256 is
  `060574fcc32273686d076c2e0d30b3e7bc90e76215fac801c5de9f0425ccb4c9`.
  The new release build passed a matched HTTP smoke with one Sapflow
  arm and one stock FFmpeg arm at each resolution. All four arms
  passed the original 150 ms timing checks and all 80 scored objects
  matched the source AVC and common interior AAC. Sapflow retained
  its single-fragment layout. Packager CPU was 0.6% of one core
  for Sapflow and 0.9% for stock at 720p, and 1.1% and 2.5% at 2160p.
  The stock HTTP server is excluded from the packager CPU. The p95
  publication intervals overlapped at each resolution. This smoke
  covers one run per resolution and packager on loopback. The compact
  smoke SHA-256 is
  `abf85e83967cccca1317716d90ee83984140fc185f5c88f5cd54b24e9446ce6e`.
  The reversed-order repeat rebuilt `d917072` to the same release
  binary SHA-256. All eight matched HTTP arms passed the 150 ms
  observation-bracket gate with 20 objects each. The widest bracket
  was 103.30 ms. Both resolutions matched the encoded video and
  common interior AAC, and both Sapflow repeats produced byte-identical
  single-fragment segments at each resolution. At 720p, packager CPU
  was 0.5–0.6% of one core for Sapflow and 0.8% for stock FFmpeg.
  At 2160p it was 0.7–1.1% and 1.4–2.0%, respectively. These figures
  exclude the stock HTTP server. The p95 observation intervals overlapped
  at both resolutions. All eight arms released their processes and
  scratch. The repeat manifest SHA-256 is
  `341352db83dc0df4c7449fb989b92e83062c0413b595b89f40e3ca8ed3cd9df2`.
  Local integration `e57b915` combines `d917072` with Sapflow main
  `c930bea`. Its workspace suite passed 1,895 tests with 28 ignored.
  Clippy and formatting passed. The first test wrapper's restrictive
  umask hid the permissions on a deliberately readable replay-store
  fixture. The exact fixture and full suite passed under the normal
  test umask. The integration check manifest SHA-256 is
  `697e18539799c957344d32c4ea54f63d0646109fbae0293bf4b3cdbbb53bb94d`.
  The local end-to-end smoke passed all 21 checks across RTMP, SRT,
  WHIP, LL-HLS, callbacks and recording. The first run reached WHIP
  with stock FFmpeg 8.0.1, whose muxer lacks the required
  `whip_flags` option. The rerun used a temporary WHIP reference
  built from signed FFmpeg 8.1.4 source. The smoke manifest SHA-256
  is `2a454509ccddd3a3da040311f9fd92c58d0f20833847e80a4376190d585f8e2e`.
  Cleaning and rebuilding the Sapflow release binary from `e57b915`
  produced a byte-for-byte match to the binary used for all eight
  benchmark arms. The rebuild manifest SHA-256 is
  `d5340af2f751d065e57717acc263b2cedb0c2f2c16d1648a4e06a20cba8a4748`.
- **RelaySwarm Sapflow cache copy.** The local follow-up `80d3031`
  streams each complete media response into a bounded staging file before
  publishing it. The macOS arm64 replay compared this path with `74e1340`
  using fMP4 from Sapflow `e57b915` and stock FFmpeg 8.0.1 at 720p and
  2160p. The two packagers received the same compressed input at each
  resolution. Each packager and resolution ran twice per code revision
  with reversed order. All 16 runs preserved the exact published object
  bytes. Sampled peak Node broadcaster ArrayBuffer growth was 2.48 MB
  before and 1.74–1.75 MB after for the 720p fixtures. It was 22.50 MB
  before and 11.81–12.46 MB after for the 2160p fixtures. These are
  per-process buffer readings from loopback replay. Publication timing
  varied. The 103-test broadcaster suite passed, including actual stock
  ingest and the staging failure and retry regression. The replay seal is
  `ca9d1b8f62a4168d0d2e605cf89a2b64dc5ea38e10920567720a46c2ebc67e77`.
- **Exact-candidate UHD comparator.** The five-minute capped engine test on
  `74e1340` uses an 8-second donor target and an 11-second audience target
  in both arms. Its fixture pacer emits an MPEG-TS playlist. The offline
  check exercised the existing HTTP classifier and matched-media catalogue
  against both retained fMP4 ledgers. The classifier counts both
  initialisation objects per arm, and the catalogue refused their
  non-segment identities. The MPEG-TS catalogue control and the later
  fMP4-aware catalogue control passed. The separate audience-delay mode on
  `74e1340` uses a 30-second observation and excludes the equal-egress
  option. The preflight seal is
  `69b861d55aac01a047acdd85af87fba857d4f4d2ec3e9765e4fdc8a74f7b2126`.
  A private test adapter then exercised both fMP4 lab paths with synthetic
  data and preserved the original strict scorer. The launcher offline
  audit verified the fixture producer, both retained copy proofs, and
  refusal of altered evidence. It requires read-only held media, separate
  writable scratch, fresh cap calibration and native Chrome smoke. The
  serial launcher seal is
  `bc7729caaad4fff60db904dbd37ad338e96d874a11a9c3a4c7f0b3d724419e17`.
  An offline Ubuntu arm64 adapter preserves the same 10 Mbit/s donor cap
  and strict scorer. The exact-source provisioner and three adapter checks
  passed. It requires a separately sealed `74e1340` payload, signed Ubuntu
  images and verified release of the serial lane. Its source manifest seal
  is `f4671051aa1abbad5f91a5af03539c532b2bf50d0ed85c0d06310fe38f7cd0a1`.
  The successor watcher is armed behind the V12 delay controller. It
  verifies both terminal seals and lane availability before provisioning.
  Nine offline handoff tests passed. Its source manifest seal is
  `50cfa2e47645e55b3ef4487fbc4141f7bbec17a38fd0b5d314eed6642ca97050`.
  The recovered paired fixture passed its original byte and catalogue
  checks. The Ubuntu arm64 run completed with four vCPUs and
  Chrome 159.0.8154.58. Guest teardown, VM reaping and both evidence
  manifests verified. Chrome's frame-drop counter failed the quality
  gate in all eight windows, including the four origin-only controls.
  Per viewer, Chrome reported 99.83–99.93% drops and 27–30 frames
  submitted for composition per second over the full window.
  There were zero stalls or fatal errors. A separate hosted Chrome
  test across both packagers measured 217 drops with default frame
  throttling and zero with `OnBeginFrameThrottleVideo` disabled.
  Its lag-matched comparison SHA-256 is
  `cb7bdcdd644dbb8cd21a6d13672a89d5d485178684c5e8676fc1d56c4b83af46`.
  The cause of this VM run's drop counts remains open.
  The Sapflow arm used the retained `6fece55` fixture. Its first pair
  measured 81.23 MB less matched origin traffic and 81.68 MB verified
  audience peer bytes, with about 10 seconds added median lag.
  The second peer window missed the cap witness deadline. Its qdisc
  readback finished 947 ms after cutoff against the 500 ms bound.
  Stock FFmpeg completed both cap witnesses and measured 14.70 and
  15.30 MB less matched origin traffic, with 14.79 and 15.40 MB
  verified audience peer bytes. Only its second pair passed the lag
  comparison. Neither packager qualified for sustained delivery.
  The terminal evidence manifest SHA-256 is
  `df3637db8dcb723bcb378281622336db5bc227b7338fc7126c3db6c63087820d`.
  At the 10 Mbit/s donor cap, three seconds allow up to 3.75 MB of
  traffic at line rate. In the sealed Sapflow and stock FFmpeg fixtures,
  the median 720p object takes 0.62 seconds to serialise at that rate.
  The median 2160p object takes 5.06–5.07 seconds. All 318 UHD media
  objects exceed the three-second byte budget, and both UHD streams
  average 25.16–25.17 Mbit/s. These bounds cover serial transmission
  from one capped donor. Measured peer savings also depend on when
  transfer can start, protocol overhead and any other sources.
  A separate prepared-fMP4 adapter for `74e1340` holds the RelaySwarm
  delivery mode, eight-second donor target and calibrated 10 Mbit/s
  cap fixed. It compares eight- and eleven-second audience targets
  in two reversed five-minute pairs per packager. Eight offline test
  groups passed, including rejection of the wrong cap, target, order
  and invalid initialisation-object credit. Staging reproduced the
  pinned overlay from its read-only guest layout. The source seal is
  `35565813e781ea707a337505e89153b73d6bdde0403e5caea2504f9cf6063aff`.
  The live delay test completed all eight five-minute rooms with
  the cap and target evidence intact. With three seconds of extra
  audience delay, Sapflow's whole-room origin body traffic rose
  20.27 MB in the first pair and fell 68.94 MB in the reverse pair.
  The changes for the same accepted media were a rise of 7.32 MB
  and a fall of 67.78 MB. Stock FFmpeg's whole-room origin traffic
  rose 46.81 MB and fell 48.24 MB, while traffic for the same
  accepted media fell 9.14 MB and 22.66 MB. Summed across the
  pairs, whole-room origin traffic fell 1.30% with Sapflow and
  0.04% with stock FFmpeg. Both followed the same RelaySwarm peer
  delivery mode and neither passed the per-pair origin savings gate.
  Both Sapflow pairs passed the lag comparison. The first stock pair
  failed the absolute audience lag comparison. The second lacked a
  valid donor contrast after an intersample gap exceeded 1.5 seconds.
  All viewers recorded zero stalls and fatal errors and at least
  92.57% UHD coverage. The Chrome drop counter again failed the
  quality gate throughout. VM and guest cleanup verified under the
  terminal manifest SHA-256
  `c68b96e5671f029c53e4ba785b3313f823e50f2e40d904a82d9b357d67530973`.
  All eight audiences had one connected donor at capture. In the first
  eleven-second room for each packager, no peer decision saw a matching
  availability announcement on entry. The announcements arrived during
  the wait for 135 Sapflow decisions and 141 stock FFmpeg decisions.
  The reverse-order eleven-second rooms started with matching announcements
  on 72 and 27 decisions, respectively. Audience verified peer bytes
  rose from 15.89 MB to 79.51 MB across the two eleven-second Sapflow rooms
  and from 15.12 MB to 37.36 MB across the stock rooms. These counts
  describe availability and accepted delivery in individual rooms. The
  comparison varied audience delay and left the player buffer setting fixed.
  A separate fixed-delay comparison stages stock 20/30-second and
  six-second audience forward buffers. It retains the eight-second
  donor target, eleven-second audience target and 10 Mbit/s donor cap
  in every room. The prepared fMP4 overlay and terminal verifier passed
  eleven offline checks. The source seal is
  `456342cfb706871faa4a66c064de3e322a71ee04b9575a06a1403d665a12d20a`.
  The first Linux launch stopped before any viewer started. Its capped
  UDP median was 8.28 Mbit/s, below the 9.00 Mbit/s calibration floor.
  Calibration namespaces, guest mounts and the VM were cleaned up.
  The terminal seal is
  `08bb2c5d6cbaac3b5a8996ddbf4088fa755c42edba83af73c3c4bb530eb58e37`.
  The retry calibrated at 9.14 Mbit/s and emitted receipts for all eight
  five-minute rooms. The maintained scorer admitted no complete room.
  Seven qdisc readbacks ended after the 500 ms capture limit, and some
  viewer captures missed the same limit. The donor serving witness was
  false in three six-second rooms. The final CPU pressure sample's
  `some avg300` was 50.19%, compared with 17.03% in the earlier
  paired delay experiment. The CPU quota evidence was unchanged before
  and after the retry. The terminal classified both packagers as
  incomplete. All expected browser workers, namespaces, mounts and the
  VM were verified closed, although the stock FFmpeg arm failed the
  in-room cleanup gate after browser operation timeouts. These rooms
  establish no qualified origin or playback effect for the six-second
  buffer. The terminal seal is
  `a296aca562a34aeba1b02ac34f96b0854e6b816591bcb862eaa70bf7de63422c`.
  A separate origin-only Chrome diagnostic compares the default frame
  setting and `OnBeginFrameThrottleVideo` disabled in two reversed
  30-second pairs on the same four-vCPU guest, browser binary and stock
  fMP4 fixture. The first attempt stopped before playback in all four
  rooms. The harness discarded the returned browser arguments and the
  verifier could not reconstruct the incomplete score after JSON
  readback. The terminal evidence and teardown verified under manifest
  SHA-256 `fc5d9a9165a6f7c45836fa84bb89a88970df4882e13c295c114e5703d8433cae`.
  The revised harness checks argument parity across seats and rooms
  before playback. It also reconstructs and verifies the sealed failure
  score. Those tests passed offline under input manifest SHA-256
  `bcbc38828b4258502a9a3c22ce8a867b92bc5d761311e66a817838cbe5eae3cd`.
  The revised live diagnostic completed all four rooms. Both comparisons
  matched the signed publication clock, accepted media and origin body
  bytes for each seat, with lag differences smaller than 168 ms at p50
  and p95. Disabling the feature changed terminal drop counts by +1 and
  0 in the first pair and by −3 and −2 in the reverse pair. Chrome still
  reported 885–890 drops and 887–892 frames submitted for composition
  over 30 seconds per viewer, with no stalls or fatal errors. Both
  settings failed the original quality gate on this guest. The counts
  describe browser-reported events. Physical display output and the cause
  of the counts remain open. Guest teardown and VM reaping passed under
  terminal manifest SHA-256
  `805aa0a7cc05017d479a3c2e2af3319ba36d79721036d2b9f54817e0e1ed014f`.
  A follow-up stock-origin room traced one Chrome renderer while the
  other seat used the original instrumentation. Both seats accepted the
  same objects and origin body bytes as both prior stock rooms. Over
  the fixed 10-second donor trace, Chrome selected 299 distinct video
  timestamps and submitted 298 to its software compositor. All 297
  page frame callbacks matched submitted timestamps exactly. In that
  interval the browser drop counter rose by 297 and the native renderer
  emitted 299 one-count drop events. The native event carries a count
  and player identity. It supplies no media timestamp for the reported
  drop. [Chromium 159 renderer source](https://github.com/chromium/chromium/blob/159.0.8154.58/media/renderers/video_renderer_impl.cc#L788)
  Both seats still failed the strict drop gate, with zero stalls or
  fatal errors. Physical display evidence remains open. The exact
  scoring replay, guest unmount, Chrome worker exits and VM reaping
  passed under terminal manifest SHA-256
  `19433c768728a01f69ba69476af6af0d5dc65c7bed9543287da6ea371f2941db`.
  The three-layout follow-up used paced 720p30 and 2160p30 inputs through
  Sapflow `e57b915` in its parts and single-fragment layouts and through
  stock FFmpeg 8.0.1. All six playlists supplied 31 complete two-second
  objects. The native layouts preserved the media payloads and per-track
  sample clocks. Stock matched the source video and the common interior
  AAC payloads. The first complete capture stopped before playback because
  the fixture adapter expected the wrong filename extension. The revised
  adapter passed checks with the real capture manifest and rejected a
  corrupted media object in the offline integration test. The subsequent
  203-file media seal is
  `44e74714f3b3e69e5d7d6bd1be302e7216de3dcb6d862972c4e33e52127737b4`.
  That guest stopped before starting Chrome. The capped UDP receiver
  measured 8.75 Mbit/s against the 9.0 Mbit/s floor. Both calibration
  namespaces and all guest mounts closed, and the host reaped the VM.
  The terminal seal is
  `44ef150a0fb19dd437ff4e3946405466af096e499f30d4b4ad9f53363217e662`.
  The next guest kept the same calibration thresholds and passed on its
  first probe at 9.24 Mbit/s. All six origin-only Chrome rooms completed
  their individual trace and cleanup checks. The planned comparison
  across both run orders failed because the first stock FFmpeg donor
  stayed at 720p. The full guest seal is
  `e5d982f39cf1e811dcf639894725d84af8ccfa5880d4ac775519731931210921`.
  A separate analysis of the reverse-order rooms kept the same lag,
  origin attribution, UHD exposure and source timestamp checks. Across
  the 9.633 s common interval, Chrome selected and submitted all 290
  matched UHD source frames in each layout. Sapflow parts, Sapflow
  single-fragment and stock recorded 290, 284 and 287 matching page
  callbacks respectively. All three still failed the browser drop-counter
  gate. Both seats in each room recorded zero stalls and fatal errors.
  This one matched run order shows identical compositor coverage for
  the three layouts. The reverse-order analysis seal is
  `cfc2adfb236da50f54dd3633c1c91094e176c84bc6390888476da82d8c9dabd2`.
- **P12 desktop Firefox startup.** Stock Firefox 152.0.6 on macOS arm64
  passed independent local playback at 240p and 360p in both packager
  arms on `74e1340`. All four cases used a trusted visible Start and
  verified the media served over HTTP. Each decoded audio, advanced
  playback by 3.02–3.12 s and presented 69–70 new frame callbacks,
  with zero stalls, fatal or native media errors. Both arms matched all
  240 source AVC packets per rendition and the shared interior AAC
  packets. The packagers differed by one AAC access unit at each edge.
  Test browsers, profiles and scratch were removed under terminal seal
  `4301e19251d7d1a97fead5182c4de9a97856d4a716fffa93380d8fc8c72a4c1b`.
  The separate desktop controls replay below covers local quality
  switching, seek and the origin kill control.
- **P12 Firefox peer delivery.** Firefox 152.0.6 received zero peer bytes
  in six loopback rooms on `74e1340`. The Sapflow release and stock
  FFmpeg 8.0.1 arms both played 240p from origin for 19.0–20.1 s,
  with 402–442 frame callbacks and zero stalls, fatal or native media
  errors. Direct mode timed out twice per Firefox receiver. With Spry
  TURN 0.2.1 over TCP, the Chrome contributors selected a relay pair
  in every room and both Firefox receivers gathered zero candidates.
  Enabling Mozilla's offline ICE loopback preference in a disposable
  profile also yielded zero candidates at the application's deadline
  in both arms.
  [Mozilla's test preference](https://github.com/mozilla/gecko-dev/blob/master/modules/libpref/init/all.js#L263)
  A standalone native Firefox peer connection reproduced the local
  TURN/TCP failure without the media player. The default profile
  completed gathering with zero candidates and ICE error 701. The
  offline profile was still gathering at a four-second cutoff.
  [ICE error reference](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnectionIceErrorEvent/errorCode)
  The hosted peer journey remains open. Browser profiles, relays,
  listener sockets and media scratch were closed and removed. The paired receipts and
  standalone control are sealed under SHA-256
  `75c3fe6346def94b126c81e5caefde212f052ce2ae9c779477b5d71af84a6c11`.
- **P12 desktop controls.** On candidate `74e1340`, native Sapflow
  `e57b915` and stock FFmpeg 8.0.1 supplied matching 30 s VOD fixtures
  with 900 source AVC samples and 1,406 common interior AAC access units
  per rendition. At the 8 s and 24 s video boundaries, the same AAC
  sample starts the next Sapflow fragment and ends the preceding stock
  fragment. Sapflow's audio DTS stays continuous across both cuts. The
  exact Firefox 152.0.6 foreground gate stopped on both arms because
  the visible documents lacked desktop focus. A
  separate visible-document replay used trusted Start and origin-only
  controls. Both arms switched 240p to 360p to 240p and restored the
  origin loader with zero peers. After a 1.90 s backward seek, the
  first rendered frame's media timestamp was within 13 ms of the seek
  target in both arms. Both fetched fresh origin media after
  disabling the peer loader, and signed object checks verified the
  served bytes. Both counted zero stalls, fatal or native media errors.
  Stock recorded one nonfatal startup buffer-gap jump. The strict
  foreground gate, hosted peer journey and upload quota remain open.
  The diagnostic seal is
  `3995448d8d383ae7fbbf00dc99248568ef8c68b9002a5ab5c623450d5c08ca73`.
  On installed Safari 17.6, both arms reached the ready player while the
  Mac was at the login window. Both documents remained hidden, and the
  diagnostic click yielded zero trusted Start events or media requests.
  Safari playback and seek still need a foreground run. The sessions,
  drivers, profiles and fixture servers were closed. The Safari seal is
  `74bc50e732172e826c919938002ec017f1722897a6953b7d3902e9f7e168fc29`.
- **P12 Safari foreground seek witness.** The exact candidate ran both
  packagers with freshly matched media in visible Safari 17.6 documents.
  The Sapflow document received no trusted Start event and made zero
  media requests. Stock FFmpeg reached 360p, recorded 64 ms seek recovery
  to 24 seconds and played through to the end without reported drops,
  stalls or media errors. The browser returned zero for the frame
  callback's media timestamp while callbacks and decoded-frame counts
  advanced. The original timestamp-based seek assertion failed. Both
  test sessions, drivers and fixture servers closed and scratch was
  removed under seal
  `79c76b0decb8a429e5b7ae908cadef8c7f102b54e92a6e1f81def170cea0c916`.
  A follow-up on the same source used hit-tested trusted clicks. Both
  arms decoded 240p and 360p and restored the origin loader. Each fetched
  29 signed origin fragments. Native seek events, decoded-frame counters
  and an advancing playhead confirmed recovery after a seek to 24 s.
  Safari still returned zero for both frame callback media timestamps.
  It reported one dropped frame for Sapflow and zero for stock FFmpeg.
  Both recorded zero stalls or media errors. The follow-up kept the
  original timestamp assertion red and verified session and scratch
  cleanup under seal
  `e9ac24bee7e25d837eb94b9a709e484684a54d7c38bea77f4ebadf1253316fa1`.
- **P12 Firefox HD and UHD controls.** On the same RelaySwarm candidate,
  Firefox 152.0.6 on macOS arm64 rendered 720p, switched to 2160p and
  returned to 720p with native Sapflow `e57b915` and stock FFmpeg 8.0.1.
  Both 26 s VOD fixtures used the same encoded input and shared 1,218
  interior AAC access units per rendition. Trusted controls started the
  peer-first wrapper and restored the origin loader. Each viewer fetched
  fresh origin media, verified three author-signed object contexts and
  bodies, and advanced after a 1.90 s backward seek. Both reported audio,
  zero dropped frames, zero stalls and no media errors through the final
  checkpoint. Both documents were visible without desktop focus and had
  zero connected peers. Both owned Firefox sessions, profiles and fixture
  servers closed. The diagnostic seal is
  `18c5cafdb314ceb9b87d9e3c6efa1dfd52b21c10f5764b11de69df54d5ebca2c`.
- **Installed package.** A local JavaScript package built from `74e1340` passed
  installation and entry-point checks in a separate macOS arm64 consumer.
  Identical native build inputs were confirmed for the Apple and Android
  archives in the earlier hosted build. Its Apple archive passed SwiftPM
  vectors and a verified range transfer, and its Android AAR contained all 25
  Java native methods across the three expected ABIs. A separate Kotlin 2.2
  consumer compiled against that AAR and Android API 35. The maintained
  packaging scripts then built and verified private Apple XCFramework and
  Android AAR archives from exact `74e1340`. A separate macOS arm64 SwiftPM
  consumer of those Apple archives matched the committed vectors and link
  traces and verified a 263,144-byte range transfer. An independent Swift
  consumer also compiled and linked for arm64 iOS and arm64 iOS Simulator
  with Xcode 16.2 and the iOS 18.2 SDKs, targeting iOS 16.0. Each unsigned
  build linked 32 objects from its byte-identical archived XCFramework
  slice. The executable and link map verified the ABI version, call,
  range-request and transfer-start symbols. Build scratch was removed.
  The linkage evidence seal is
  `678d7b33d3290e337fb30293d46c8ed6e2ea435efb1058395bafb97393e64f8f`.
  The maintained Swift consumer then ran against the archived arm64 slice
  on an iPhone 16 Simulator with iOS 18.3.1 (22D8075). It passed all 140
  commitment vectors, 48 link traces, selection, discovery, peer budget and
  startup policy vectors. It also verified holder and origin transfers
  and a 263,144-byte piece range. The owned simulator and scratch were
  removed. The runtime seal is
  `7d64be4de09764519a513d152b665c327d49c851142d42775c9475773616ceda`.
  Physical iPhone execution and downloaded release acceptance remain open.
  A separate consumer of that Android AAR compiled against API 35 using
  Kotlin 2.2 language and API
  settings and emitted Java 11 bytecode. A separate minified Android
  consumer reached the Gradle dependency gate. Its cached AGP 9.1.1 toolchain
  lacked the required Kotlin plugin JARs. The direct Android SDK retry
  timed out during R8 minification. An offline retry using Gradle 8.13 and
  AGP 8.13.1 stopped during resolution of the
  `com.android.application` plugin marker, before packaging. Its terminal
  seal is
  `19e3cebe652b812335e7557eab23ba954be0a8477838bd2d304b88c46baa866b`.
  Those attempts verified scratch cleanup. The two-worker SDK retry then
  completed the R8 command and failed the output inventory check before
  APK assembly. It verified scratch cleanup. Its terminal seal is
  `e76ef78e284228535f1a5044b2aa86d796144c3d4fafb956bfb2254d3ce3bd61`.
  The staged Gradle retry maps the plugin ID to the cached AGP module. Its
  offline check found all 54 direct AGP dependencies. The exact AAPT2 cache
  entry is absent. The staged override identifies a separately hashed AAPT2
  executable with the same build number from the AGP 8.13.0 cache. The
  independent SDK retry preserves the complete R8 output inventory and
  requires one valid DEX containing the app activity before the original
  native library and alignment checks. Both adapters passed offline tests.
  Their respective input seals are
  `041603f750905f24c2686aae7f5a92a16b651062fd84f56a49a60be8991601f1` and
  `42bc4434ceb0804f8171303cb2e2daf860dca83a9998a1963751b43192247b83`.
  The independent Android launcher authenticates the exact Swift and
  packager terminal archives and uses the direct SDK path only after a
  verified clean Gradle failure. Five offline controls passed. Its seal is
  `e1395b351fe20b3eb736bdbafc6b964b8966f7f80e749b1b958273fe09b9825f`.
  A separate one-shot observer passed four offline controls. It refused
  before starting Android because the previous Swift and packager watchers
  had reported no-start outcomes. Its seal is
  `308402b432b90876c91f20a3b47835066149e9a166a355f62aa4ffee3145e404`.
  The independent observer verified the second packager's cleanup and
  released the Android adapter. Offline Gradle reached
  `processReleaseResources` before failing to locate the staged AAPT2
  executable. The direct SDK fallback produced DEX and stopped at the
  output inventory because R8 also copied a Java 9 module descriptor
  from the pinned Kotlin input. Both paths verified cleanup. The
  combined terminal seal is
  `66e4067998438e7bfe9c25dfaff65f4309b14342244a9949c094cd200de55a58`.
  The next Gradle run passed resource processing and stopped at offline
  lint dependency resolution. The SDK fallback passed and produced an
  independent minified unsigned APK for arm64-v8a, armeabi-v7a and x86_64.
  Its exact inventory retains DEX, the FFI and JNI libraries and eight
  Kotlin built-ins. The two-arm terminal seal is
  `8bbcbf57533a8f381fc51cf8da51ac5dfe4dde23b95e764dce88e18c636fa523`.
  A disposable Android 15 API 35 arm64 emulator installed a locally signed
  copy of that exact APK. The installed APK digest matched the signed copy,
  the consumer activity finished, and JNI returned the expected maximum
  of three holders and 2,000 ms origin reserve. The guest had 4 KiB pages.
  The test used an isolated loopback ADB server with USB and mDNS disabled.
  The signed test and JNI receipt seal is
  `f38d2f513624895ff0c8c1c013a31891e32ed43dd8917632c5f518eee15696f3`.
  The terminal flagged a third PID during its cleanup scan. A separate
  readback verified all three PIDs were absent, all three private ports
  were free, the scratch AVD and lock were removed, and the existing ADB
  server had the same process identity. The teardown seal is
  `447f386b2f5be79b92f0c07593b70e77978df9b797fea06e975a08fe77160947`.
  The same APK payload passed on an official Android 15 API 35 arm64
  16 KiB emulator image. In the repeat, both the guest and the target
  process reported 16,384-byte pages before and after JNI with page-size
  backcompat disabled. Both arm64 libraries and the signed APK passed
  16 KiB alignment checks. The installed APK digest matched the locally
  signed copy, and the JNI result matched the earlier 4 KiB run.
  Both disposable guests, private ADB instances and the downloaded image
  were removed. Physical-device playback remains open. The 16 KiB
  comparison seal is
  `099c40fc485ca66afff983426aeb8bf12abc9abaffd355bb97c490af1cfcd61c`.
  [Hosted native package](https://github.com/forgesworn/relayswarm/actions/runs/48260659583)
- **Stock container lifecycle.** Offline Compose rendering on `74e1340`
  passed for the base stack, the disabled HTTPS profile and the enabled
  HTTPS and forwarding configuration. Checks covered loopback listener
  bindings, the internal ingest network, the state volume and the read-only
  forwarding credential mount. An isolated Ubuntu arm64 guest built and ran
  the exact base stack with Node 24.21.0, MediaMTX 1.21.2 and Debian FFmpeg
  5.1.9. The waiting page and authenticated health check transitioned when
  a local RTMP source arrived. The initial app, recreated app and earlier
  image from `911ad91` each served signed 360p and 720p MPEG-TS segments
  whose HTTP bodies matched the committed SHA-256 digests. The restart
  and rollback advanced both sequence and discontinuity counters on the
  same state volume while preserving the publisher identity, operator token
  and SQLite lease inodes. The guest verified clean app stops and released
  the Compose resources, sender, listeners and VM scratch. Production
  deployment remains open. The terminal
  manifest SHA-256 is
  `a4a6db29f4089a415175c4723d0687041a37e70c6f5c585b120c61b66391f686`.
- **Paired private HTTPS.** Standalone Caddy 2.11.7 on macOS arm64 served
  the exact `74e1340` runtime with native Sapflow `e57b915` and stock
  FFmpeg 8.0.1. The candidate Caddyfile used loopback listeners and an
  ephemeral private issuer. Both paths passed TLS 1.3, HTTP/1.1, private
  client trust, the waiting-to-live transition, signed WSS event and EOSE
  delivery and alternate-origin rejection. Signed media and byte ranges
  matched the origin for stock 360p and 720p MPEG-TS and the native
  single-rendition fMP4 stream with separate initialisation. All owned
  listeners and processes closed. Public certificate and deployment
  remain open. The receipt seal is
  `7268733da3723bde89269d64269e7d36ccb22dc6accc45a0752023ab5322c8ea`.
- **Exact stock HTTPS container overlay.** The unmodified Compose base,
  Caddy overlay and Caddyfile from `74e1340` ran in a disposable Ubuntu
  arm64 guest with the pinned Caddy 2.11.7 image. The run verified the
  selected arm64 manifest, TLS 1.3, the localhost certificate, HTTP/1.1
  and the HTTP-to-HTTPS redirect. The client supplied the private CA
  for this test. The waiting session returned 503 with Retry-After
  3, then the live session delivered a signed WSS event and EOSE and
  refused an alternate-origin upgrade. Stock Debian FFmpeg 5.1.9
  published signed 360p and 720p MPEG-TS. Full bodies and 206 ranges
  matched. The guest released its Compose resources, actors, images
  and listeners. The primary client proof seal is
  `7d50e4be98cabb1edde109fe048eb945f008b21ba11ad91ba53dcffa76a31aa9`.
  The first recreation readback stopped on a test lookup of the removed
  container. The supplemental trial verified a new container ID, the
  same two named volumes and identical root and leaf fingerprints.
  The publisher identity, signed WSS event, both full media bodies and
  byte ranges passed again. The terminal seal is
  `1a61e4c363cef4583c4b56415992021c2ab3467a34c0b07049fb09c035a1dea9`.
  All owned VMs exited and their scratch was removed. Public DNS,
  certificate issuance and deployment remain open.
- **Local source replay.** A serial 14-file run on `065f89b`, which adds
  fixture corrections to the same runtime, passed 2,228 tests, skipped two
  and failed none. It exercised both JavaScript and WASM loader paths.
- **P10 Swift interoperability.** RelaySwarmKit `f312c0a` received and verified
  all 108,347 bytes of a signed object from two independent Chrome holders
  on runtime `74e1340`. The Swift client fetched zero origin bytes. The
  macOS arm64 loopback run exercised native framing-2 WebRTC object transfer.
  The separate signed-HLS playback run installed the pinned dependencies
  offline, then exceeded the process-observation deadline before Chrome
  started. The terminal receipt confirms cleanup and keeps signed-HLS
  playback open. Its seal is
  `d46fdc47a53d5aa9d8204c145ee225325b0c7c912d52470cbe3311e9682a6917`.
  The staged retry allows 30 seconds for process observation and one retry
  after a timeout. It retains the exact six cases and requires clean,
  verified serial release before launch. Eleven offline tests passed. Its
  input seal is
  `ca54e6b987693254b5f1fdb0dbaae845b0b10f74b243c7ad7e7bd24cdb39aa96`.
  A passive successor is armed behind the exact P03 watcher. Four offline
  checks passed, and the successor registered the P03 exit event. It
  requires four clean linked terminal receipts before invoking the
  existing P10 retry. Its seal is
  `96edee039a61834e8219ca2a41ece8af53e0864346e0106079ea21242ed56be1`.
  A host-only retry completed the maintained signed-HLS suite on the same
  RelaySwarm `74e1340` and RelaySwarmKit `f312c0a` sources, with Chrome
  158 on macOS arm64 and the pinned stock FFmpeg fixture. Author and
  delegate cases played media and transferred the same verified
  108,909-byte fMP4 object. The corrupt-media, tampered-commitment,
  prior-revocation and in-flight revocation cases each returned the
  expected rejection and accepted zero bytes. The run verified process
  and scratch cleanup. Its terminal seal is
  `db13b2c40d1701c32a95800971cb369128c3cfd4370e38dfbac89c1eeae58b87`.
  A paired host-only repeat passed all six cases for Sapflow `6fece55`
  and stock FFmpeg 8.0.1, using the same Chrome build, Swift executable
  and encoded 240p and 360p source inputs. The private fixture provider
  kept the maintained case file unchanged and verified the media bytes
  before and after each arm. Each rendition matched 240 ordered AVC
  packets and 374 contiguous AAC-LC access units. The packagers produced
  different AAC configuration bytes. Sapflow omitted one AAC access unit
  at each edge of the eight-second window. Exact configuration admission
  first refused the fixture under seal
  `033883626cf1396c22216725a4db5dadaab7e009e3336b50cf5dbfb9e77322e0`.
  The repeat checked both observed configurations as AAC-LC, 48 kHz and
  mono and verified the shared audio packets. Author and delegate each
  verified the actual low-rendition object in Swift, 109,555 bytes with
  stock FFmpeg and 111,675 with Sapflow. All four negative cases accepted
  zero bytes in both arms. Process and scratch cleanup passed under seal
  `2c7a3a65bc433e65cb78aff5063580ddad1a7b92cf940034d7cc9a796772b302`.
  Physical and public-network playback remain open.

## Live delivery qualification (8 December 2026)

- **Extra audience delay.** Two paired hosted Chrome runs measured 3.095 s
  and 2.962 s of additional audience lag. All four rooms met the playback
  and verified sharing gates. Origin response bodies for the same accepted
  media totalled 437,337,200 B in each arm across both pairs. Whole-room origin
  bodies rose from 438,918,656 B to 465,427,784 B (+6.04%), entirely outside
  the common accepted media. [PR 137 and receipts](https://github.com/forgesworn/relayswarm/pull/137)
- **Live restart.** Killing the broadcaster parent left the original Chrome
  viewers stuck at the buffer boundary in the first run. The fix retries
  failed same-origin live rendition playlist requests that received no HTTP
  response within the existing retry budget. On the passing run, the encoder
  retired after 0.893 s, HTTP recovered after 3.964 s and both original 360p
  and 720p viewers rendered successor video and decoded audio after 9.987 s.
  The publisher identity and lease inodes matched across restart.
  [PR 138 and receipts](https://github.com/forgesworn/relayswarm/pull/138)
- **Durable reporting.** Hosted Chrome stayed silent before trusted opt-in
  and after withdrawal. The second collector reopened the same private state
  and lease. Replaying an accepted sample preserved its timestamp. The sample
  was present at 295.138 s and absent from the persisted store at 302.045 s
  under the normal five-minute expiry. With reporting switched off, replay
  returned HTTP 403 and a fresh viewer sent zero reports.
  [PR 140 and hosted result](https://github.com/forgesworn/relayswarm/pull/140)
- **Live engine comparison.** The first complete hosted comparison used one
  30 s window per engine. All six viewer windows met the 90% visible UHD floor
  with zero stalls, dropped frames or fatal errors. Both roles' lag percentiles
  were within 72 ms of plain HLS. Across 38 common accepted objects, RelaySwarm
  used 1,769,472 B less origin traffic than plain HLS. That saving matched its
  verified peer payload and lowered whole-room origin bodies by 0.76%. Stock
  Novage 4.0.0 connected the peers and delivered zero peer media. Its origin
  bodies for common accepted media matched plain HLS. Whole-room origin traffic
  rose by 2.81%, all due to work outside the common set. RelaySwarm's donor used
  a 1.25 MB/s application allowance and Novage's stock donor had no rate cap.
  The receipt covers this profile and leaves comparative performance under equal
  network limits open.
  [PR 139 and hosted receipt](https://github.com/forgesworn/relayswarm/pull/139)
- **Rotated repeats.** On merged source `57b38ea`, RelaySwarm saved
  1,556,480 B of origin bodies in each of three repeats (0.66% of whole-room
  bodies), all for media in the common accepted set. In each repeat the
  RelaySwarm donor dropped one frame and failed the zero-drop playback gate.
  Plain HLS and Novage dropped none. All 18 viewer windows met the visible
  UHD floor with zero stalls and fatal errors. Lag percentiles remained
  within 95 ms of plain HLS for both roles. Novage again connected the peers
  and delivered zero peer media under the stock settings. The cap difference
  from the first comparison applies to these repeats as well.
  [Hosted run and receipts](https://github.com/forgesworn/relayswarm/actions/runs/48068466221)
- **Frame timing rerun.** An opt-in probe sampled the Chrome drop counter
  during playback. All 18 viewer windows cleared the visible UHD gate with
  zero drops, stalls and fatal errors, so there was no increase to bracket.
  RelaySwarm again saved 1,556,480 B of origin bodies per room. This run used
  a different encode and included the playlist revalidation fix. The earlier
  drops remain unexplained.
  [Hosted frame timing run](https://github.com/forgesworn/relayswarm/actions/runs/48072723094)
- **Matched peer link.** One hosted comparison verified a 10 Mbit/s ceiling
  on all outbound traffic on each donor's private peer interface. Calibration
  measured 9.66 Mbit/s forward UDP payload, 16.00 Mbit/s reverse UDP and
  31.99 Mbit/s on a separate donor loopback TCP connection. All six viewer
  windows cleared the UHD gate with zero drops, stalls and fatal errors. Both
  engines' lag percentiles were within 62 ms of plain HLS. RelaySwarm saved
  1,556,480 B of origin bodies (0.66%) across 38 common accepted objects,
  matching the audience's verified peer media. Stock Novage connected peers
  and took zero media from them. Its whole-room origin bodies were 6,539,868 B
  higher, entirely outside the common accepted set. The stock and RelaySwarm
  application upload policies still differed under the shared link ceiling.
  [Hosted capped comparison](https://github.com/forgesworn/relayswarm/actions/runs/48075063727)
- **Capped repeats.** The pull-request smoke displaced 229,376 B of matched
  origin bodies with all six viewer windows passing the UHD gate. Three
  separate rotated repeats under the verified cap displaced 327,680 to
  1,556,480 B of matched origin bodies per room. Lag percentiles stayed within
  164 ms of plain HLS and all 18 viewer windows had zero stalls and fatal errors.
  RelaySwarm's donor dropped one frame in each of two rounds and reached only
  85.31% visible UHD in one round against the 90% floor. Plain HLS and Novage
  each recorded one dropped frame. The strict playback quality gate remains open.
  [Pull-request smoke](https://github.com/forgesworn/relayswarm/actions/runs/48076286848)
  · [Capped rotated repeats](https://github.com/forgesworn/relayswarm/actions/runs/48076325138)
- **Capped startup timing.** Three rotated repeats added a second RelaySwarm
  room that held peer admission for 3.5 s. All 24 viewer windows requested one
  HD fragment before switching to UHD. All six held seats requested UHD before
  admission was released. The held audiences rendered their first frames
  83–108 ms earlier and their first UHD frames 82–92 ms earlier than audiences
  with immediate admission. Held rooms read 114,688–1,359,872 B more from origin
  and audiences accepted 114,688–1,245,184 B less verified peer media. The
  previous extra HD step did not recur. All six immediate-admission RelaySwarm
  windows cleared the UHD floor without stalls, drops or fatal errors. Plain
  HLS dropped one frame on each seat in the second repeat, leaving two of
  three immediate-admission comparisons with clean playback on both sides.
  [Hosted startup timing run](https://github.com/forgesworn/relayswarm/actions/runs/48081997116)
- **Audience fetch timing.** Three comparisons under the verified 10 Mbit/s
  peer cap held the donor and audience live targets at 8 s and 11 s. A 6 s
  audience forward-buffer limit moved median fragment requests 3.40–3.59 s
  closer to the playhead. The SDK found a matching peer at its first
  eligibility check on 11–15 requests per candidate room, up from 0–1. All
  measured lag percentiles stayed within 91 ms of stock. The third pair met
  every gate and used 1,228,800 B less origin traffic for the same media
  (0.54%) and 7,781,540 B less across the room (3.33%). The first two pairs
  missed the 90% visible UHD floor on the stock audience (88.33%) and on
  the candidate donor (85.33%), respectively. The stock donor also dropped
  one frame in the second pair. The candidate moved requests into a more
  favourable peer window, with the all-repeat playback gate still open.
  [Hosted audience fetch timing run](https://github.com/forgesworn/relayswarm/actions/runs/48083848540)
- **Five-minute capped comparison.** One hosted Chrome pair on clean source
  `6a3e713` compared plain HLS first and RelaySwarm second. Both arms accepted
  the same 308 media objects. With a verified 10 Mbit/s donor link cap,
  RelaySwarm used 22,560,768 B less for those objects and across the whole
  room (1.15%). The audience accepted the same amount as verified peer media.
  All four seats spent 99.22–99.56% of their windows rendering visible UHD,
  with zero stalls or fatal errors. Lag percentiles stayed within 86 ms of
  plain HLS. RelaySwarm's donor dropped three frames and its audience dropped
  one. Plain HLS dropped zero, so the strict playback gate failed.
  [Hosted five-minute run and receipt](https://github.com/forgesworn/relayswarm/actions/runs/48093925608)
- **Instrumented five-minute repeat.** A second hosted pair on clean
  `2ea9379` passed the strict gate. Lag percentiles differed by at most 20 ms.
  Both arms rendered 99.23–99.58% visible UHD with zero dropped frames, stalls
  or fatal errors. RelaySwarm used 2,654,208 B less matched and whole-room
  origin traffic (0.13%). The two five-minute runs used Ubuntu FFmpeg
  6.1.1-3ubuntu5 but ran on different hosts and used different media digests.
  [Hosted frame timing receipt](https://github.com/forgesworn/relayswarm/actions/runs/48097228647)

These runs use synthetic media and a single hosted machine per run. Physical devices,
public NAT paths, sustained field rooms and provider egress remain under the
[field gates](FIELD-TEST.md).

## Hosted Swift and Chrome object transfer (8 December 2026)

The [first hosted transport-only run](https://github.com/forgesworn/relayswarm/actions/runs/48180832906)
used RelaySwarm `778e73ca7298a2b9f661fe290dcb751a11e6a26a`, RelaySwarmKit
`f312c0a0229397050dd115aa4c854d31477f665d` and Chrome 159.0.8154.59 on
macOS arm64. Swift verified 108,347 synthetic bytes using schema 3 and native
framing-2 WebRTC. Two independently observed Chrome holders contributed
65,536 B and 42,811 B, each through its own accepted native channel. The
Swift receiver recorded zero origin bytes. Both Chrome holders were seeded
by loopback HTTP.

The [receipt](https://github.com/forgesworn/relayswarm/actions/runs/48180832906/artifacts/16228631819)
archive has SHA-256 `f5c67161292150f3fbbc5591253cd8a19ccddf03bdb926be5a8c71f016f94fa7`.
Its 35 recorded source hashes matched the pinned Git blobs and an independent
regeneration matched the fixture digest. The run measures synthetic object
transport on loopback. Media decoding, playback and physical-device acceptance
have separate evidence requirements.

## v0.4.5 security maintenance prerelease (3 December 2026)

[v0.4.5](https://github.com/forgesworn/relayswarm/releases/tag/v0.4.5) is an experimental GitHub prerelease cut
from the v0.4.4 tag, not from `main`. Its source commit
[`5ad0877`](https://github.com/forgesworn/relayswarm/commit/5ad087755d20c4418971e547b40a709359bc3a8e) is the
v0.4.4 source (`fdebc64`) plus one commit that pins `ws` to 8.23.1 for
[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) and
names v0.4.5 in the release-time documentation. v0.4.4 pinned `ws` 8.21.3,
which the advisory covers, and its shipped Node native client and native
journey import it. With the pin, `npm audit --audit-level=high` reports no
vulnerabilities in the release tree.

- Before tagging, three dispatches on `release/v0.4.5` at that commit passed:
  [e2e](https://github.com/forgesworn/relayswarm/actions/runs/47064294625) (12 jobs),
  [Realtime transport](https://github.com/forgesworn/relayswarm/actions/runs/47064304335) and the
  [native packaging dry run](https://github.com/forgesworn/relayswarm/actions/runs/47064299311), which built and
  verified the Apple and Android artefacts.
- The JavaScript/WASM assets were built on an M4 with `npm run release:build`.
  The browser bundle (sha256 `43736e69…`) and Core WASM (`cb67128f…`) are
  byte-identical to v0.4.4's; only the tarball and build metadata differ. A
  fresh install of the tarball resolved `ws` 8.23.1 and imported the main and
  `native-client` exports.
- The [tag workflow](https://github.com/forgesworn/relayswarm/actions/runs/47066726466) built, verified and
  attached the Apple and Android assets. All 13 assets were downloaded without
  credentials and passed `SHA256SUMS`, `SHA256SUMS-apple`, `SHA256SUMS-android`
  and the SwiftPM checksum. Every build metadata file names `5ad0877`, and the
  asset names match v0.4.4's.
- Tag workflow attempt 1 failed only the Chrome playback job, with a
  `TimeoutError` before any checkpoint; the same job had passed in the
  rehearsal on the same commit. Its single rerun passed, and
  [attempt 2](https://github.com/forgesworn/relayswarm/actions/runs/47066726466/attempts/2) is green with 16
  successful jobs and the optional soak skipped. The tag and assets were not
  changed.

No loader, Core, wire, commitment, metrics, field or physical-device evidence
changes: v0.4.4's open gates apply to v0.4.5 unchanged. `main` keeps package
version 0.4.4 and does not contain the tag commit.

## Real Core warm contrast joins the optional partition (3 December 2026)

The real-clock `real Core contrasts legacy warm whole source with otherwise
eligible genuine mixed ranges` test no longer gates CI. It failed on hosted
macOS on 2 December (a target HTTP row ended incomplete) and on 3 December in
the two macOS runs of PRs 77 and 78. In both 3 December runs, the genuine
mixed demand reached the 25 ms setup check 27 ms after entry. That was after
the Core transfer start but before the first origin range, so the demand fell
back to the whole object. Each passed on rerun with no change. The
`optional real-clock setup` job now runs it, non-gating. Its required
counterpart is a logical-controller twin
([PR 78](https://github.com/forgesworn/relayswarm/pull/78)). The twin runs the
same contrast and holds policy time through the warm-ahead setup and from the
genuine demand's load to its first origin invocation. It must pass the same
strict-range assertions. Required jobs no longer prove that the genuine mixed
setup in this contrast fits the 25 ms bound in real time.

## Six-MiB buffered mixed real-clock cells join the optional partition (3 December 2026)

Five real-clock cells of the `buffered mixed six-MiB object retains exact206
assembly or proven bounded setup decline` tests no longer gate CI: the four
assembly cells (known and untrained flow, main thread and Worker) and the
Worker held-allocation cell. On 3 December two of them failed on hosted macOS,
three times in all, and each time passed on rerun with no change: the Worker
held-allocation cell twice and the untrained main-thread assembly cell once.
Their failure-only records show the 25 ms setup bound expiring 25 to 37 ms
after entry, before any transfer start. The other three assembly cells have no
recorded failure; they moved because they depend on the same real-time bound.
The non-gating job, renamed `optional real-clock setup`, now runs them
alongside the two admission tests, in JavaScript and committed-Core mode on
Ubuntu, macOS and Windows. Local `npm run test:swarm` still runs every cell,
and their assertions are unchanged.

In the required jobs, four logical-controller twins
([PR 74](https://github.com/forgesworn/relayswarm/pull/74)) hold policy time
from the demand load to its first origin invocation and must assemble
exact206. `buffered mixed ignores a late real worker allocation reply after the
fixed setup cutoff` covers the held-allocation decline. The real callback pause
cell still gates, because no logical test asserts its setup-scope proof on a
live trace. Required jobs no longer prove that buffered mixed setup fits the
25 ms bound in real time; only the optional job does.

## Optional real-clock admission CI partition (2 December 2026)

The two `owned steady warm real-clock admission` tests (main thread and Worker)
no longer gate CI. Between 1 November and 2 December they failed three times
on hosted runners, twice on Windows and once on macOS, and each time passed on
rerun with no change. Required steps set `RELAYSWARM_SKIP_OPTIONAL_REAL_CLOCK=1`.
A separate non-gating job runs both tests in JavaScript and committed-Core mode
on Ubuntu, macOS and Windows, and reports a failure as a warning with the
test's failure-only record. Local `npm run test:swarm` still runs them, and
their assertions are unchanged. Logical-controller tests in the required jobs
cover the strict-206 outcome for the main thread and the Worker, and the Worker
setup decline. The main-thread setup decline has no logical counterpart, so the
required jobs no longer prove that path. Other CI failures seen in the same
period remain gating; [PR 68](https://github.com/forgesworn/relayswarm/pull/68)
records them.

## Unreleased steady peer window (31 October 2026)

The opt-in `steadyPeerWindow` option is implemented and unit-tested; it is not
field-qualified, and no field measurement of it is published here (private
LAN runs on 1 November 2026 are noted under [Current position](#current-position)). It targets the two
mechanisms that capped steady-state sharing in the private two-viewer runs:
both viewers fetching the same object at once (the second demand had a zero
peer budget, and the 2,000 ms FETCH lease was neither renewed nor consulted),
and a held object yielding only a one-piece probe plus a short source-held tail
because the link model had expired. With the option, an origin claim's lease
is renewed every 1,000 ms and withdrawn only after its HAVE; a genuine
zero-budget demand with buffer headroom waits, inside a buffer-funded window,
only on a live exact-key lease from a serving candidate; and an exact HAVE is
taken through the existing peer-only Core transfer with no concurrent source
lane, re-learning an unknown link model from real flow. Every miss falls back
to whole source on the remaining parent budgets; lapsed leases and failed
take-ups cool the link for 10 s. No wire, Core or WASM change; hash
verification, startup reservoir rules and warm caps are unchanged. A viewer
with the option off sends what it sent before; in a mixed room, renewed leases
it receives keep its budget-positive coordinated wait live for the whole
announced fetch, within its own peer deadline. Controlled fixtures with the
real Core and logical clocks cover renewal and withdrawal order, the window
arithmetic, lease waits, lapses, window ends, cooldowns, peer-only delivery,
integrity bans, the startup terminal, optional-future yield and
reconsideration, and an owner refusing a third viewer. An amendment the same day
makes the optional-future yield depend on the viewer's own funded buffer, keeps
a reconsidered row warming from origin when its take-up sends no request, and
lets a link model thinner than one whole object probe instead of refusing. A
further amendment (1 November) stops a take-up cut by its window end from
blanking the link's timing model: the link keeps its usefulness and the
verified flow moved up to the cut becomes a flow sample, so a later
zero-budget demand can still ask that holder, unless the link was never
useful and verified nothing meeting the 300 ms and 32 KiB floors before the
cut: that link still restarts its refresh clock and can read
`cooldown-blocked` for the rest of that interval. It also adds two counters,
`leaseYields` and `leaseYieldsLapsed`, that separate lease yields from
election yields. The option remains implemented and unit-tested, not
field-qualified. Field sharing,
continuity and source savings have no published measurement.

## Unreleased startup reservoir release at capacity and in the late window (30 October 2026)

A smoke run on a deployed public page, with two viewers prepared and only the
first viewer started, failed to start. A transient 5.4 second first read of a
6.47 MB fragment raised the measured recovery requirement to 8073.75 ms (p90 of
the origin samples, with the usual 25 % and 100 ms margin). The reservoir then
held four verified two-second objects covering eight seconds of media from the
room target, the four-object limit, so it could neither admit a fifth object
nor reach 8.07 seconds of headroom. At the twelve-second deadline the manager
discarded all of it and reported a loader error, every retry received the same
error, and the host stopped playback with a source error. A start with eight
seconds of verified media in hand therefore failed outright.

Two additional rules in the release check now apply before the deadline. The
headroom rule is unchanged and still evaluated first. **Capacity:** when every
held future contributes to the contiguous verified coverage of the fresh target,
all four residency slots are taken and no request is in flight, no slot can
change until the target passes a row and waiting cannot add headroom, so the
reservoir releases. This covers a reservoir of the original response plus three
covering futures, and a late joiner whose target is already past the original
response (three covering futures, the original holding a slot outside the
coverage). **Late window:** when the hold is within its last three seconds (or
half of a parent window shorter than six seconds) and verified coverage
includes the fresh target, the reservoir releases with whatever headroom it has.
**Hook guard:** before an unstarted commit hook, either rule also needs coverage
headroom strictly greater than the time left to the deadline, so that a target
advancing from acknowledgement until the deadline stays inside coverage; without
a hook the release is simply withheld until a later poll. Both rules run the same
validation, optional commit hook, revalidation and delivery sequence as before,
inside the original deadline. Both call sites of the check apply the same rules
and the hook guard keeps the target inside coverage through the acknowledgement.
`metrics().startupBuffer` additively reports `releaseBasis` (`headroom`,
`capacity` or `late-window`, `null` before a release), `releases` (a count per
basis) and `limits.releaseLeadMs`; `reason` stays `null` on a release.

Unchanged: the four-object limit, the twelve-second or parent deadline, the
recovery formula and `startupRecovery`, the byte allowances, and every
authority, context and coverage check. Nothing is released after the deadline.
A reservoir whose verified coverage does not include the fresh target at the
deadline still fails with `deadline`, and a host acknowledgement that has not
settled by the deadline still fails there. A release by either new rule carries
less headroom than the measured requirement by design, so a player that then
needs more media than the reservoir holds may rebuffer; whether that trade is
acceptable on real devices is not measured beyond the one reading below.

Measured privately on 30 October 2026 after a paired site adopted this merge
(`9a7437d`): two headless viewers on one Mac played the public 4K page with
host candidates and controlled signalling, no TURN, with a synthetic 6 s hold
on the first viewer's first segment (about 7 s as the browser saw it). The
first viewer's requirement rose to 8832.5 ms (8918.75 ms in the 30 s smoke),
above the four-slot reservoir, and the reservoir released by the late-window
rule with two verified fragments (three in the smoke); its first 4K frame came
10.9 s after the click, and the 340 s observation had zero stalls, player
errors, dropped frames or waits. The unthrottled second viewer released by
headroom and showed its first frame 2.8 s after its click. Accepted peer media
was 1.44 % and 5.64 %, 3.54 % for the room. Before this change the same kind
of slow first read (5.4 s) on the previous deployed build gave no first frame
within 25 s and a stopped player. This is a private LAN reading with a
synthetic delay, not public-network, NAT, TURN or physical-device
qualification, and it does not measure the rebuffer trade above.

## Private LAN two-viewer field result for the size-aware build (30 October 2026)

One authorised private attempt ran the exact b102ff4 SDK and worker on the
unchanged public site, as two headless Chrome contexts on one M4 with native
host candidates, controlled in-process signalling and a cold browser cache. No
TURN, operator or public rendezvous was involved; the owner deferred the
TURN-over-TLS route gate to a separate test and left every other gate as it was.
Viewer 0 reached a trusted 3840x2160 frame in 3.899 s and the late joiner in
10.613 s. Both played 340 s with zero stalls, player errors, dropped frames or
waits, advanced 339.29 s of media each, passed a natural wrap with 83 s observed
after it, and kept native sample gaps at or below 1.02 s. The late joiner
accepted 13.63 % of its media from the leader (146,257,386 bytes) over a
host-to-host link measured at 12.7 MB/s; its planner-selected startup futures
were won by the existing cached and late peer races because the leader already
held them. The leader accepted 1.91 % (21,021,971 bytes) from the late joiner,
below the unchanged 5 % per-viewer gate, so the combined audit is RED on that
one criterion and PASS on playback, observation and route evidence.

An earlier labelled smoke under heavier machine and link load failed the late
joiner's 12 s startup at 1.5 to 1.9 MB/s from the origin with zero peer bytes:
peer-first has no wait budget during startup and the leader then held only the
fragments the planner had to skip. That structural lead (peer-aware startup
admission, link-aware upload pacing) is recorded with the packet; it is not
built. This result is one Mac behind one link; it is not public, NAT, TLS
relay route, physical phone or merge qualification.

## Unreleased size-aware startup admission (30 October 2026)

The private 4K failure below followed a request order of SN1, SN4, SN6 and
SN7 under an advancing room target. The scalar planning lead treated every
candidate as costing the last whole-load time, so the planner skipped two
smaller reachable fragments, admitted the largest one, and its longer service
raised the measured recovery requirement beyond what the remaining lifetime
could cover. Startup now keeps one frozen same-origin service profile (first
byte and body time of a verified complete source body, reported as
`startupBuffer.sourceProfile`) and, when a candidate's origin has one, defers
the skip decision until that candidate's own signed size is freshly authorised,
projecting its service from the measured profile. Peer-delivered, cached
same-instant, partial, aborted, non-200 or different-origin responses form no
profile, and a later verified future without valid timing clears it, returning
admission to the previous scalar rule. Parsed identity is still checked before
authority; frozen windows, contiguous extensions, the one-hop-per-poll budget,
reservations, release headroom and the original deadline are unchanged.

An offline replay of the retained viewer-1 capture, using its catalogue sizes
and measured SN1 timing, now requests SN1, SN5 and SN6 and releases before the
deadline under the named conditional service rates; the scalar seed's earlier
adverse scenario stays green, the slowest observed rate remains an honest
failure, and the invalid-timing, peer, cache, mutation and other-origin
controls preserve the previous policy. Unobserved fragment service costs are
still assumptions. This is a logical scheduling change with synthetic bodies and
always-current permits; it is not field throughput, decoded playback,
contribution or device evidence, and fresh CI plus a new private field run
remain required.

## Unreleased refresh after whole-object capacity rejection (30 October 2026)

A measured peer rate can fit one signed piece while remaining too slow for a
whole object. That case previously kept rejecting peer-only work until the
measurement expired, even after the existing refresh cooldown had elapsed.
Genuine demand can now use that existing refresh opportunity on one captured
holder. Stored measurements remain intact; the per-transfer trace explicitly
identifies the calibration. Warm speculation is excluded, source HTTP still
starts immediately, and the original cooldown, absolute peer deadline, resource
limits, integrity checks and deferred credit remain unchanged.

A controlled regression first failed on the previous source. With actual signed
pieces and the committed Core, a simulated paced channel establishes a slow
measurement, becomes faster, then refreshes after the original ten-second
cooldown. Only the fully verified six-MiB winner earns accepted credit, and the
following request uses its newly measured flow. This uses a logical controller
clock and simulated channel pacing; it is not native-network throughput, a
field contribution result, or a fix for the startup failure below. Fresh CI
and field acceptance remain required for this source change.

## Current private 4K startup failure (30 October 2026)

At `f2ca77f`, all 21 required main CI jobs and both realtime jobs passed,
including browser transport against live relays. A fresh two-viewer private M4
field run on that exact SDK remains **RED**. Viewer 0 reached a trusted
3840×2160 frame in 5.593 seconds. Viewer 1 never reached its first frame: its
original twelve-second startup-manager deadline expired, followed by
`fragLoadError`. The sustained observation and contribution tests never began.

Viewer 1 verified 20,414,494 bytes, but these bodies did not form enough
contiguous video ahead of the advancing room target. At two retained checkpoints,
forward coverage was 717ms and 1089ms; both fall below even the original
two-second minimum, as well as the measured 5496.25ms recovery requirement.
Reducing that estimate would not justify release. The live future-ownership path
did execute (`sourceYielded: 3`), but field performance benefit is unproved.
The measured peer model also rejected whole-object transfers that did not fit;
no faster peer capacity is established by this capture. A bounded manager replay
reproduces the observed request order and deadline failure. Seeding the forecast
with the first body's service duration conditionally helps, but another explicit
rate scenario makes that candidate regress. Unobserved fragment service costs
remain unknown, so that heuristic has not been adopted as a product fix.

Both automatic private credential requests returned successful, valid leases.
This does not qualify public visitors: the deployed public page has no issuer or
TURN route configured, and its older SDK does not include the candidate's local
candidate retry API. An independent authorised operator and actual public TLS
connectivity, lease renewal and recovery checks remain necessary. The owner's
paired Archy relay stays private; the temporary listener did not change it.

All 32 sealed files were independently rehashed (1,805,381 bytes total; 622,958
largest). Owned browser profiles, host and browser stages, rendered credentials
and the archive were removed, with the paired relay and firewall unchanged.
The new rejection is retained alongside all 22 earlier failed or incomplete
receipts. Older physical iPhone evidence does not qualify this revision. No
candidate has been deployed, and the full goal remains incomplete.

## Unreleased fixture operation and metadata boundaries (30 October 2026)

At `24bb6a7`, 15 required main jobs and both realtime jobs passed; five main
jobs failed, including two dependent aggregates, and the required live-relay
job skipped. The new late-NEW control conflated an original warm allocation
with a later genuine cache-recovery allocation. A separate ordinary native
positive safely declined at 26ms and completed six MiB from HTTP200, failing
its strict206 assertion. Windows also failed complete-client-body and later
cooperative source-path assertions. Its exact extra source row was not
recorded, so the route and cause remain unknown. This run and all earlier
failures remain RED; nothing is rescored.

The setup proof now closes at the existing verified warm-body boundary before
another genuine request begins. It retains the original timer, load, geometry
and source-budget values, full current trace/RPC/I/O and original baseline.
Ordinary native cases gain no wait or loader call. The strict validator stays
byte-identical, and unresolved records still fail. The controlled NEW reply
remains held through complete body verification, then is released before the
subsequent genuine and repeat consumers. All later body/hash, deadline,
callback, source-byte and accepted-once credit assertions remain mandatory.
This is an operation-scoped setup proof, not a claim that the entire later
session has no independent recovery work.

The native comparison fixture now prepares real publisher signatures for its
exact fixed context identities before loading/calibration. It preserves event
content, identifiers and original expiry, calls the provider on each request,
and retains native client key hashing, verification and Core work. It seeds no
media, HAVE, timing model or SDK authorisation verdict. The actual public demo still
signs commitments locally per request; this prepared supplier is a functional
fixture, not a reproduction of that signing workload or a native performance
benchmark. Publisher signing was measured separately on a local M1, not at the
CI failure; it is not an established unique cause of the 26ms decline.

Logical policy controls share the existing bounded segment-key digest observer:
only exact-namespace SHA-256 inputs of at most 4096 bytes hold logical time while
the real digest completes. Real inputs, results and rejections are retained;
payload hashes and ordinary native clocks are unchanged. The original two-second
native-work bound and forced 25ms decline/cancellation controls remain. A fixed
40ms native key-delivery control first produced excess source-plus-peer bytes
under the old logical clock, then passed with that metadata phase observed.
This is a controlled scheduling contrast, not reconstruction of Windows' missing
source row. Current `f2ca77f` CI passed; private field, public-operation and physical
iPhone acceptance remain required. No candidate has been deployed.

## Unreleased live future ownership (30 October 2026)

The previous optional source election required a parsed VOD playlist. The demo's
recorded-live playlist generator emits rolling windows without ENDLIST. A new
two-SDK regression using the actual Hls parser first reproduced both viewers
starting the same future whole-source request for `live: true`, while its VOD
control elected distinct owners. Optional election now accepts explicitly
parsed boolean live state, retaining ordinary loading when that state is unknown.
Genuine live rendezvous, startup, source deadlines, resource bounds and credit
rules are unchanged. The focused control verifies opposite future owners,
actual HAVE reconsideration and mixed Core consumption after a live parser
refresh. Its source/RTC are simulated and its controller clock is logical;
this is functional evidence, not a field throughput or physical-phone result.

An earlier actual private M4 field used preceding source `bdf0e80`, whose 21
required main CI jobs and both realtime jobs passed. Both trusted 4K first frames
arrived in 4.798s / 3.918s, but the field is **RED**: accepted peer media was
4,038,216 / 98,304 bytes (0.392668% / 0.008865%), below the original 5% and eight-MiB
requirements. Viewer 0 also recorded five stalls (12.5663s), six player errors,
36 dropped frames and only 326.677077s media advance; viewer 1 advanced
339.306767s with zero health events. Actual observation was 340000.164ms
monotonic / 340035ms wall, with natural wrap plus 79.305s. Both observed HTTP
captures are complete. Succeeded selected relay/TLS pairs existed at both
boundaries, but connections changed; full-window route retention is unproved.
Temporary resources and credentials were removed and the paired private relay
and firewall were unchanged. The failed capture is retained without rescoring.

Retained diagnostics show one mixed load finishing about 34ms beyond its fixed
mixed-completion deadline; that reserve remains intact. No source yields or
HAVE reconsiderations were observed in that field. These facts motivate the
live-playlist correction but do not establish a unique stall cause or prove
the correction improves field playback. Fresh current-source CI and private
field qualification, independent public TURN operation and physical iPhone
acceptance remain open. No new candidate has been deployed.

## Unreleased reachable startup window (29 October 2026)

Startup forecast skipping now preserves the last parsed future reachable within
the original remaining lifetime at normal room-clock speed. Two already
verified contiguous futures ahead of the target can use the existing fourth
slot when their start remains reachable and their span is shorter than measured
recovery. Admission estimates never substitute for fresh actual-target coverage
and authority at release. Byte limits, serial requests and the original
twelve-second/shorter-parent deadline remain unchanged. A host lookahead that
changes the queued context cancels before authorisation or source loading.

A logical scheduling regression first fails on the preceding source in all
three feasible cases. It retains the later private test's observed geometry,
SN1/4/8/9 service scalars and recovery requirement. Only the previously
unrequested SN7 completion is hypothetical; the bodies are four-byte fixtures,
not decoded media. Slow SN7 cases must still fail at the original deadline.
All 216 warm/startup checks pass, including unverified/gapped/unreachable
windows, aggregate byte and reservation refusal, and callback cancellation.
Two earlier scheduling expectations now describe the intentional reachable
window/fourth-slot behaviour while retaining their original parent limits
and explicit actual-target recovery assertions.
These controller checks do not establish throughput, useful peer contribution
or physical-device playback. The subsequent private field observation below
records the current runtime's measured result.

## Private reachable-startup field observation (29 October 2026)

Full [e2e CI](https://github.com/forgesworn/relayswarm/actions/runs/40964038776)
and [realtime CI](https://github.com/forgesworn/relayswarm/actions/runs/40964038705)
passed at `399ab4f`. Its runtime objects equal the compiled `a85f8134` candidate.
The previously intermittent HTTP-renewal and browser credential-rollover checks
passed in this run; their earlier failures remain unexplained.

One fresh, restricted private Spry test on the M4 produced trusted 3840×2160
first frames in 4.93 and 7.95 seconds. Both viewers completed 340.002 seconds
of monotonic observation and 340.015 seconds of wall observation, advancing
339.29 and 339.23 seconds through natural track wrap and another 79.8 seconds.
Neither recorded post-qualification waiting, stalls, player errors or dropped
frames. Automatic credentials and literal selected succeeded local relay/TLS
and remote-relay pairs were observed at both original boundaries.

The overall verdict remains **RED**. Accepted peer media was 294,912 and
5,544,673 bytes: 0.02645% and 0.5054% of accepted peer plus loaded source media,
below the original 5% and eight-MiB requirements. Viewer 1 also exceeded the
HTTP recorder's 131,072 data-event cap; later body events were not aggregated,
so its inclusive HTTP total remains unknown. These observations establish
neither traffic savings nor a physical-phone, public-default or NAT result.
The original failed receipt remains unchanged. All 32 sealed files were
reverified; temporary relay, browser profiles, raw credential input and rendered
secrets were removed, with the paired private relay and firewall unchanged.

## Unreleased exact-HAVE reconsideration (29 October 2026)

A focused two-SDK/Core fixture reproduces a missed optional opportunity:
the elected owner verifies an object and delivers its exact HAVE, but an idle
viewer that previously skipped that future starts no warm work. The same
object then completes on genuine demand using 327,680 verified peer bytes and
720,896 source-range bytes, with no duplicate whole GET. This uses simulated
source and native RTC; it proves the source-policy opportunity, not field
causality or throughput.

Skipped futures now retain at most two metadata-only routing descriptors.
An exact added HAVE can reconsider each once within its original deadline,
through fresh context, authority, holder and resource checks. Deferred work
keeps the one-shot marker. This adds no timer, source wait or playback credit;
genuine demand remains independent. A fresh field measurement is still needed
to establish whether this change meets the original contribution requirement.
All 15 manager guards and the complete 231-test manager suite pass. Eight
scoped SDK/Core controls pass, including idle mixed assembly with deferred
credit, pause and constructor-time supply withdrawal, the earlier reciprocal
owner case, full six-MiB main/Worker positives and capability fallbacks. These
are functional controller/protocol checks, not native throughput measurements.

The subsequent `cc6df86` e2e run remains failed: macOS passed 939 of 940
checks, and the Windows mixed partition passed 46 of 47. A native local
reproduction exposed a purely speculative HAVE retry falling back to a whole
GET after its original 25 ms setup decline. The reciprocal protocol fixture
deliberately held that unexpected whole body, so genuine demand later joined
it and reached the unchanged parent timeout. That reproduction establishes
the local mechanism; the original Windows log lacks that internal trace.

Purely speculative reconsiderations now abandon work on mixed admission
failure instead of duplicating the owner's completed body. Cancellation marks
the outer row retired before abort callbacks can reenter genuine demand.
Controlled tests first observed one unwanted whole GET, then zero with this
change. Genuine promotion keeps normal fallback with the original reduced
parent; callback-reentered genuine demand starts its own ordinary source path.
Six focused cancellation controls and all 237 manager checks pass.

The macOS failure records allocation replying before the setup cutoff, no
START RPC or optional I/O, and the original timer firing afterwards. A separate
strict captured-input proof recognises that ordering; the existing pending-RPC
proof is unchanged. Its 54 hostile controls reject incomplete or contradictory
inputs. An unchanged native Worker check subsequently completed exact mixed
assembly and the original whole-body/hash/callback assertions. Neither that
run nor the classifier rescored the earlier CI failure; its internal scheduling
delay remains unknown.

The reciprocal owner/mixed protocol fixture now uses an explicitly functional
controller with its original payloads, deadlines and assertions. Its logical
clock is installed before its SDK sessions so callback-driven stop can clean
up those same timers. All six native six-MiB cases and both ordinary native
warm callsites remain unchanged. The final 22-case selection passes, including
those native cases, mandatory main/Worker assembly and the ownership/proof
controls. These results still require fresh CI and field qualification.

## Setup-proof and native CI scheduling correction (29 October 2026)

The `a007c07` hosted run passed its reciprocal future-owner and existing
main/Worker warm mixed positives. Its required CI verdict still failed:
macOS rejected a protected setup decline that allocated and freed a Core
transfer before any start or I/O; Ubuntu reached its ten-minute job limit
although all reported test steps had passed. Those original failed/cancelled
results remain unchanged.

The test-only proof classifier now recognises that exact same-load pre-start
allocation-abort shape. It still requires the original setup cutoff, all other
current predicates, zero transfer starts, attempted ranges, peer requests and
accepted credit, plus correctly reduced source deadlines. An immutable CI-input
regression first fails with the old helper; 14 focused controls then pass,
including 34 rejecting mutations, all six real-clock six-MiB cases and the
mandatory actual Core/Worker mixed positive. Application code, clocks, budgets
and the required actual range-transfer assertions are unchanged.

Publisher tests now run separately on each original Ubuntu/macOS platform.
The required per-platform checks require both the original native suite and
publisher job to succeed, rejecting failed, cancelled, skipped or missing jobs.
Original commands, platform coverage and job caps are retained; Windows
partitions remain unchanged. In the `897927f` hosted run, Ubuntu and Windows
required gates passed, along with both publisher jobs, browser playback,
Core/package checks and realtime transport. The overall e2e verdict failed:
one macOS warm/Worker positive required mixed admission even though its
optional 25 ms setup timer had already selected whole-source recovery. That
capture lacks enough timer and invocation metadata to prove a protected
decline; it remains failed. No field result is qualified by these CI checks.

The follow-up test-only correction separates mandatory mixed assembly from
optional real-clock admission. Full six-MiB main/Worker positives still use
the actual warm manager, commitments, Core and HTTP206, and require exact
disjoint assembly with deferred once-only credit. Their explicitly functional
controller clock yields to actual setup I/O before advancing policy timers;
it is not elapsed-time or throughput evidence. Two separate real-clock cases
require either full mixed assembly or complete same-load setup-decline proof,
zero attempted ranges/peer requests/credit and an exact whole-source body
within reduced original deadlines. A separate functional control holds an
actual Worker reply and advances its logical scheduler to the original 25 ms
boundary, checking fallback and rejecting 28 altered receipts. It makes no
native elapsed-time claim. The incomplete original macOS input remains a
rejecting fixture; six existing real-clock six-MiB tuples are unchanged.

The `a85f8134` full hosted run failed two new test assumptions: macOS passed
921 of 922 checks but its forced native-time control never observed the START
reply it expected to hold; that optional setup window does not guarantee a
START. Its exact internal branch is unknown. Windows base passed 601 of 602
checks; checkout CRLF conversion changed the immutable JSON receipt's hash.
The forced control now uses the explicitly functional scheduler described
above, while ordinary real-clock checks remain unchanged. One file-specific
Git attribute preserves the original LF receipt bytes and expected hash; an
actual Git checkout with `core.autocrlf=true` reproduces the old mismatch and
passes after that correction. The three affected controls, immutable negative
and two mandatory assembly positives pass locally. The original hosted failures
remain failed; a new full CI run is required. Product code and timing, original
fixture timeouts and field thresholds are unchanged.

The later `1206505` macOS run passed 921 of 922 checks. An older ACK controller
fixture mixed mocked timers with real monotonic time and never observed its
commit signal. A native delayed-timer specimen reproduces that fixture failure;
a separate real-time guard control correctly rejects an expired 25 ms startup
without calling the hook or renewing through late completion. Five logical
short-deadline fixtures now advance their timer and monotonic clocks together.
Their original parents and assertions remain; the ACK case additionally checks
that ownership is live at 24 ms and aborted at 25 ms. All five controls and
216 manager checks pass locally. These are controller and unit-level deadline
proofs; the failed hosted verdict and field acceptance remain separate.

At `39e28b1`, the complete macOS native gate passed. Two other hosted cases
failed: Windows policy/session renewal was not fresh at its original issuance
checkpoint, and the browser TURN-rollover journey observed refreshed credentials
but no accepted peer media in its latest swarm generation. Each unchanged local
journey subsequently passed once. Those runs do not explain or rescore either
hosted failure, and no product correction is claimed. Bounded test diagnostics
now retain native request/renewal timing and redacted per-generation demand,
media-state and pending-source history. Original authority, delays, media,
predicates and supervisor limits remain unchanged; hosted diagnosis is pending.

## Unreleased cooperative VOD futures (29 October 2026)

When both warm-ahead and buffered mixed ranges are enabled on explicit main
VOD, optional future source work now chooses a per-key contributor rather than
always starting the same whole fetch on every viewer. Only current connected,
serving, admitted range peers participate; unavailable local Core/Worker paths
retain the existing warming behaviour. Exact cached holders can still feed
mixed delivery. Startup coverage and genuine or already-promoted demand do
not wait for owner agreement, and all original budgets and credit rules remain.

A two-SDK regression first records both viewers starting the same future whole
source before either has advertised that object. With the new policy, distinct
future owners supply reciprocal actual Core mixed transfers, with disjoint
source slices and verified peer bytes, exact object hashes and no duplicate
whole future source or repeated accepted credit. Source and native transport
are simulated; sessions, commitments, protocol bytes, Core verification and
consumption are real. Genuine zero-wait eligibility comes from actual delayed
source callbacks and measured recovery, without seeding rates or clocks.
The full warm-manager suite passes 199 checks; 20 focused SDK checks also pass,
including existing framing and main/Worker mixed positives. These local checks
are not a field-throughput or public/physical-device qualification.

## Latest private playback and contribution result (29 October 2026)

The later `a007c07` cooperative-futures candidate failed its fresh private
two-browser test during startup. Viewer A reached a trusted 3840x2160 frame in
4.51 seconds. Viewer B exhausted its original twelve-second startup barrier
without presenting a frame; the required 340-second observation never began.
Its source GETs completed, but verified media did not safely cover the moving
target plus recovery headroom. The cooperative owner policy is excluded while
startup is buffering, so this is not evidence that source ownership caused the
failure. The immutable capture and strict audit remain failed. Temporary
credentials, profiles and services were cleaned; the paired private relay was
preserved. No sustained contribution, TURN-route or physical-phone acceptance
is claimed for that run.

### Earlier sustained private test

The `f5c0760` runtime candidate completed a real two-browser private test with
340.001 seconds of wall observation and 340.001 seconds of monotonic observation
(rounded). Each player advanced 339.278 seconds. First 3840x2160 frames arrived
in approximately 4.8 and 6.0 seconds. Both recorded zero post-qualification
waiting, stalls, errors and dropped frames, including a natural wrap followed
by 79.5 seconds of playback. Both initially selected local relay/TLS and literal
remote-relay candidates with succeeded pairs.

The overall result remains failed. Accepted peer media was 5,788,148 bytes
(0.519%) and 884,736 bytes (0.0802%), below the unchanged 5% and 8 MiB per-viewer
requirements. One final selected pair was `in-progress`, failing the required
final succeeded-pair proof despite its connected PC/ICE/SCTP/DTLS. The driver
therefore failed its final assertion after the observation. These results are
private desktop-browser evidence, not public operator, physical iPhone or
source-traffic savings qualification. Temporary test resources were removed;
the paired private relay was preserved.

Both viewers completed real range responses, so the low contribution does not
show a global range-transfer failure. Of 109 matching first whole-source
objects, 97 started on both viewers before either response completed. Incomplete
retained HAVE and warm-reuse history prevents a complete causal attribution.
The next local candidate coordinates optional future source ownership while
preserving immediate genuine demand and the original deadlines. Its local
policy controls do not qualify the field contribution target.

## Unreleased local-candidate retry notification (29 October 2026)

An explicit host notification can retry remembered local no-candidate gather
failures after the host makes a new configuration available to its future
connection factory. The bounded one-shot API retains ordinary current
admission, capacity and discovery checks. It does not update existing peers or
release unrelated cooldowns, and it adds no timer or automatic presence retry.

A regression first fails for the missing API after a real SDK no-candidate
gather failure. Twenty-four focused signalling controls then pass, including
future-constructor configuration, incoming and outgoing failures, same-millisecond
generic cooldown replacement, repeated notification, connected links,
admission revocation, timeout/refusal preservation and stop across an awaited
admission. Two additional regressions first reject the old treatment of an
unreadable native description as a definite empty gather; after correction,
both retain the ordinary cooldown and exact original SDP read count. Native RTC
and relay transport boundaries are simulated; signed and
encrypted SDK/session handling is real. This unit proves local lifecycle
behaviour, not browser ICE, field playback, useful contribution or release
qualification. Earlier fixture setup failures and field failures remain retained.

## Unreleased cached setup diagnostics (29 October 2026)

Cached mixed setup now identifies a missing exact captured HAVE and an
unavailable range engine at their existing pre-Core return branches. Cached
handoff load IDs link to their earlier mixed owner. The change adds bounded
local diagnostic fields only; transport, authority, scheduling, deadlines,
selection and accepted credit retain their existing behaviour.

Regressions first fail for the missing refusal row and initial claim counts.
Ten focused Core controls pass after the diagnostic repair, including
main/Worker actual HTTP206 assembly, absent versus withdrawn exact-HAVE claims,
refusal without a new transfer, unchanged cached deadlines, and existing
getter/throwing-sink checks. A repaired private capture preserves the warm role,
initial predicate counts and linked load history within its original byte limits;
its 13 controls pass. These checks establish observation behaviour, not a field fix.

## Current-source private field diagnostic (29 October 2026)

One further full-context Core run passes 876 checks with zero failures and one
Core-inapplicable JavaScript-selection skip. Both warm main-thread and Worker
HTTP206 positives pass. The earlier intermittent Worker whole-source failure
does not recur; its cause remains unexplained and its failed receipt is retained.

A fresh private two-viewer trial uses the exact current build. Both browsers
verify all four substituted module bodies and reach actual 3840x2160 frames in
4.97 and 5.04 seconds. Both receive separate short-lived credentials and connect
native ICE/SCTP within 0.92 seconds. The strict readiness stage nevertheless
fails: one transport-selected remote candidate remains `prflx`, while the
required type is `relay`. Its local relay/TLS path, DTLS and candidate pair
succeed; this does not satisfy the unchanged remote-relay gate. SDP messages
were sent with one candidate before gathering completed, but no retained
candidate-membership evidence proves why the native type differs.

The 340-second observation never starts. Final reports record zero accepted
peer bytes on both viewers, and both complete HTTP captures contain no Range
requests or HTTP206 responses. One viewer records a 47.5 ms seek-associated wait
while 5.009 seconds remain buffered; it resumes before the nearby source body
completes. The other records no health event. There is no reproduced eight-second
discard/refetch episode. A retained mixed entry omits the warm-owner role and
some refusal rows, so it cannot establish that warm-owned mixed delivery ran.
No coordination or underflow cause is inferred from those missing observations.

All 32 captured files and 17 run inputs reverify within the original limits.
Cleanup removes the temporary relay/issuer, exact browser profiles and stages,
rendered private material and archive, while preserving the paired relay and
firewall. This is a failed private diagnostic, not sustained playback,
public-operator, physical-phone or traffic-saving qualification. The next
measurement must retain the existing warm-role/refusal fields and privately
compare candidate membership without publishing addresses or SDP.

## Draft steady warm mixed delivery (29 October 2026)

The draft now lets eligible steady future work choose disjoint source ranges
and verified peer pieces before a whole GET starts, when both existing opt-ins
are enabled. Startup work keeps its existing transport. The internal work owner
retains the original speculative expiry and cancellation signal; promotion
keeps the original parent deadline. Accepted peer credit waits for genuine
consumption of the complete verified object.

All 193 warm/startup checks pass. Controlled passing main-thread and
committed-WASM Worker warm mixed runs use 688,128 verified peer
bytes and 5,603,328 HTTP206 body bytes per 6 MiB target, with no whole GET. Credit remains zero
before genuine consumption and is not duplicated by repeated reuse. The legacy
whole-source versus genuine-mixed comparison also passes. Explicit synthetic
pacing and separately accounted calibration/lead bodies make these policy
checks, not a sustained playback, physical-device or public-operator result.

Eighteen additional SDK controls pass on the main thread and committed Worker.
They cover lost ownership during authority waits, expiry, pause, abort,
revocation, stale range replies, missing capability, valid promotion beyond the
speculative deadline and shorter original parents. The internal descriptor is
modelled in those controls; actual warm-engine and HTTP assembly proofs are
separate. Twenty-five existing mixed fallback/deadline controls also pass.

Review exposed a late-promotion bug: if JavaScript delayed the timer callback,
a first genuine request at or after eight seconds could clear an expired
speculative timer. Both exact-boundary and boundary-plus-one regressions fail
before the warm-engine correction. The SDK also rejects late promotion
provenance. Valid earlier promotion preserves the original parent timeout.
The original Linux CI reservation assertion is retained as failed evidence;
its fixture now holds the next future explicitly, checks its reservation and
verifies zero reservations after pause instead of assuming global quiescence.

The first broad Core swarm run records 874 passes, two scope-proof failures
and one JavaScript-selection-only skip. Ordinary loads were emitting an extra
warm-only trace field; the strict scope validator correctly rejected that
shape. The SDK now emits that field only for actual warm owners. Both failing
cases and the warm checks pass in a new 28/28 selection without changing the
validator. The complete corrected-source rerun records 875 passes, one
failure and that same skip: its warm Worker target unexpectedly starts whole
HTTP instead of ranges. The failure has no branch trace, so its cause remains
unknown. A bounded assertion payload now retains scope/transfer/HTTP and Worker
RPC evidence without relaxing the HTTP206 requirement or deadlines. One isolated
diagnostic run passes actual assembly; it neither explains nor rescinds the
full-run failure. No further blind reruns were used to claim a fix. A fresh
finite field run, physical-device acceptance and a public operator remain
pending. No experimental SDK is deployed; this PR is not ready to merge.

## Unreleased promoted-source admission (29 October 2026)

A promoted genuine source no longer automatically admits a second speculative
HTTP request. Its consumer must have measured recovery headroom. Admission
rechecks after authority and reservation callbacks; missing context, unavailable
headroom and lifecycle changes leave new speculation deferred. The existing
source keeps its parent deadline. Deferred metadata retains its original
eight-second expiry and recovers the current parsed loader fields before
transport starts. Genuine completion or cancellation resumes admission without
polling. Cache, object and reservation limits remain unchanged.

Two low-headroom regressions fail before this correction and pass afterwards.
A separate actual-SDK regression catches missing loader fields during deferral
and passes after restoring them from current parsed metadata. The final focused
selection passes 20/20; all 171 warm/startup checks pass with the committed Core
selected where applicable. Direct engine controls remain JavaScript policy
tests. Current main-thread and committed-WASM Worker controls both complete
actual disjoint HTTP206 and verified peer assembly.

A controlled real-Core comparison retains the legacy whole-source control:
with mixed ranges disabled, the warm/coalesced target uses one 6 MiB whole GET
and accepts no peer bytes;
the otherwise eligible genuine target uses 5,603,328 HTTP206 body bytes plus
688,128 verified peer bytes, with no target whole GET. Both arms use the same
explicit synthetic pacing, media geometry and deadlines; calibration and lead
traffic are accounted separately. This is policy evidence, not a field speed or
traffic-saving qualification. Warm mixed planning must own its source ranges
before a whole GET starts. The draft implementation described above addresses that path; it does not
establish a sustained playback improvement. The draft remains unqualified.

## Unreleased moving-room startup admission (29 October 2026)

Additional composition controls exercise steady warming after startup release,
deferred consumption credit, cached reuse and pause cancellation. A separate
combined-options integration case explicitly asserts the committed Core is
ready and verifies a warmed object's HAVE advertisement, upload and local reuse.
The focused eight-control selection passes with the correct Core environment;
direct warm-engine controls remain JavaScript policy tests. This is not a new
full-suite run or mixed-transfer performance qualification.

A further actual-Core overlap control waits for the exact future object's peer
request before completing HTTP. On an explicitly ordered, reliable fixture
channel it verifies one HTTP success, the matching peer cancellation and drain
boundary, continued HAVE advertisement and local reuse without peer credit.
The focused nine-control selection passes. A separate unknown-reliability
fixture closes deliberately when its active request is aborted: HTTP warming
still verifies, but that closed link cannot receive HAVE. This explains the
controlled diagnostic's missing announcement; the original timing is not
retained, and its failed result remains unchanged. No runtime change or field
performance improvement is established by these controls.

When the original fragment is obsolete, merely selecting metadata ahead of the
room target no longer freezes a window before it passes the existing recovery
and verified-service projection. Freezing follows successful reservation and
current ownership; a cancellation during that check stops before future HTTP.
Verified original coverage, contiguous fourth-slot extensions and already
admitted windows retain their behaviour. Deadlines and capacity limits are
unchanged.

A controlled moving-target regression fails the original twelve-second deadline
before the fix and releases at 9.91 seconds afterwards. Captured scalar inputs
are identified separately from synthetic one-second services for unrequested
fragments; this is not a field counterfactual. All 149 warm/startup tests pass.
Four older fixture starting positions now make their claimed windows genuinely
admissible; their recovery requirements, durations, budgets and assertions remain.
The existing logical-policy held-allocation test also now requires a matching
real Worker reply before advancing its policy clock, then verifies the exact
25 ms fallback, unchanged budgets and retirement without credit or a leaked lease.
This is policy coverage, not elapsed-performance evidence.

Hosted checks on the preceding `b77f9c4` head passed the macOS and Linux native
jobs, Rust and interoperability checks. The low-latency browser job failed,
the Windows native job was cancelled, and dependent live-relay coverage was
skipped. The browser capture stalls even with peers disabled and
later records playlist HTTP500s; the first stall precedes those responses, and
the underlying server exception was not retained. Warm/startup and mixed ranges
were disabled in that fixture. Its failure remains unresolved.

A fresh mixed-disabled control of the admission fix reached both first 4K
frames in 7.1 and 5.6 seconds, but sustained playback failed badly: the final
reports record 30/25 stalls totalling 167.1/95.6 seconds and no accepted peer
media. Initial Hls underflows preceded automatic native-HLS fallback. Both
players then used recorded VOD without a RelaySwarm adapter, so later HTTP206s
are not evidence of SDK mixed transfers. This is a failed field result, not a
performance qualification. Physical-device and public-operator gates remain.

A subsequent private two-viewer candidate enables both steady warming and
buffered mixed ranges against the updated website. First 4K frames arrive in
4.7 and 8.1 seconds; cumulative native observations record zero waits, stalls,
player errors or dropped frames, including a track wrap and at least 79 seconds
afterwards. Both retain the Hls/MediaSource adapter. This is an unmatched
diagnostic, so it does not isolate which option or source conditions produced
that healthy playback.

The overall candidate still fails. Accepted peer media is only 0.044% and
0.118%, with maximum reported verified TLS-route media of 0.47 and 1.22 MiB,
below the unchanged 5% and 8 MiB requirements. The start route capture records
nominated, connected relay/TLS pairs still in the ICE `in-progress` state;
the final pairs succeed, but the required start proof is missing. Monotonic
observation is 340002 ms while wall observation is 339996 ms, below its separate
340000 ms minimum. The failed capture remains unchanged. The temporary issuer,
relay, browser profiles and rendered credentials were removed, and the paired
private relay and firewall are unchanged. No experimental SDK was deployed.

A separate forty-second diagnostic retains bounded channel-control and warm
cache observations. Both start TLS proofs succeed; one ordered, reliable
channel per viewer stays open. Three observed cancellations receive matching
EOF within 393, 543 and 2241 ms. This does not explain the earlier closures.
Warm reuse reaches about 110/155 MB, with no verified or consumed peer bytes
from warming. Of 29/34 SDK loads, 22/27 are marked warm-ahead, including the
held startup originals. Every retained transfer finish is peer-only, and the
HTTP captures contain no ranges: no origin-backed mixed transfer ran in this
episode, although peer piece probes and refills did run.

The forty-second run still records two stalls, two player errors and fifteen
dropped frames on one viewer; the other records zero. Both accept no peer
media. One speculative source request reaches its eight-second cap after
receiving 5.44 MB, then a genuine whole-object refetch overlaps a stall. That
observed duplication warrants a controlled ownership and scheduling test; it
does not justify increasing the cap or identify a complete field fix. The
diagnostic stops intentionally and cannot pass the original 340-second gate.
Its temporary resources are removed and its evidence remains separate from
the earlier full observation.

## Unreleased room-start publication boundary (29 October 2026)

An optional startup commit hook now requires verified coverage strictly above
the measured recovery requirement before publication, including after awaited
authority checks. Exact equality cannot survive a positive acknowledgement
delay once the room clock advances. No-hook and post-acknowledgement validation
retain their existing minimum-headroom rule and original deadlines.

A controlled regression reproduces the prior twelve-second startup failure and
releases once at 7.91 seconds after the correction. Its first two source service
times reproduce captured timings; subsequent one-second services and a ten-ms
acknowledgement are explicit synthetic inputs. All 146 warm/startup checks pass.
This is local regression evidence, not a new field or physical-device result.

The latest sustained two-viewer private 4K diagnostic still fails acceptance:
one viewer recorded four waits totalling 0.877 seconds, three player errors and
2.16% accepted peer media; the other accepted none. A later mixed-disabled
control failed startup and motivated this boundary correction. A fresh
mixed-disabled control with the correction started one viewer in 6.4 seconds,
but that viewer recorded three waits totalling 5.159 seconds and the other
reached the unchanged startup deadline without a frame. This does not isolate
the remaining problem to mixed transfers or establish sufficient source cadence.

The test classifier now recognises the exact Core-reply setup rejection before
any transfer command is applied. An immutable actual CI receipt and 32 hostile
mutations cover this zero-I/O branch; the original failed run remains failed.
The bounded integration selection remains red at 14/15: its held-allocation
case did not observe the required RPC before its fixture timeout, and fallback
completion was not captured. The branch remains draft; sustained playback,
useful contribution, independently operated public credential issuing and
physical iPhone acceptance remain open. Production and the paired private
relay are unchanged.

A subsequent diagnostic-only attempt retains that held-case failure and records
setup expiry before allocation, zero RPCs/ranges/peer requests, and one successful
whole-source fallback callback. It explains that attempt without satisfying the
required held-RPC coverage or changing its original timeout.

A separate source-only Chrome probe on the same test Mac fetched four complete,
catalogue-hash-verified objects over HTTP/3 in 0.68–1.50 seconds each, totalling
24,331,115 bytes. It used no SDK, player or video decoding. Different objects,
request order and run time prevent a matched comparison with playback; this
point-in-time observation does not identify the field bottleneck.

## Unreleased first-candidate SDP gathering (28 October 2026)

The browser loader retains its 1.2-second gathering soft cap when local offer
or answer SDP already contains a candidate. An empty description at that cap
keeps waiting for the first candidate or native completion, bounded by the
existing negotiation cancellation and original dial deadline. Native completion
without a candidate fails closed. Admission and publication ownership remain;
there is no new hard timer, trickle message or public default.

A passive browser diagnostic observed an answer with no candidates at the
1.2-second boundary, followed by a relay candidate about 982 ms later. This
identifies a publication-order problem; it does not establish successful media
delivery after the change. The earlier failed 4K attempt remains failed and is
not rescored. Eight focused signalling cases failed on the previous runtime
and pass after the correction. The local JavaScript loader suite passes 736
tests; the committed WASM-backed hardening suite passes 524, with one
JavaScript-prototype-specific case skipped there and covered by the JavaScript
suite. These are local correctness checks. Renewed sustained playback and
physical-phone qualification remain pending.

## Unreleased XHR progress/success ownership compatibility (28 October 2026)

The installed hls.js 1.7.3 XhrLoader calls final body progress before synchronous
HTTP success. Immediate peer cancellation at progress disposed of the partial
usefulness proof before that success could validate it. The wrapper now claims
HTTP immediately and queues one guarded microtask for genuine binary progress's
unproven peer retirement. Positive nonbinary progress still cancels immediately,
even after an earlier binary claim; the payload length decision is read once.
Owned positive-body success observed before queued retirement can validate
before lease release, including a success already queued before progress.
Nonterminal progress, failure or success after retirement cannot. Late proof validation
retains every existing context/admission/deadline predicate while distinguishing
HTTP ownership from peer-handoff eligibility.

This corrects a callback-order compatibility gap. It creates no rate or Hls peer
credit and extends no peer window or deadline. Actual-XhrLoader and committed-Core
fixtures exercise the callback sequence; they do not qualify sustained playback,
source savings or explain each cancellation in the previous failed field run.

## Unreleased partial-usefulness correction (28 October 2026)

The correction retains physical usefulness from fresh verified pieces in the
current peer-only transfer when its own successful positive binary HTTP response
wins. Proof binds the transfer, link, request controller and current authority,
connection, media, generation and worker state. It is consumed before releasing
the still-owned lease; no usefulness is restored afterwards. The timestamp is
anchored to actual verified credit, and a newer zero-credit abort still clears it.
The bounded `core.multiHolder.peerFlow.partialUsefulnessPreserved` counter records
actual applications without identities or new timing fields.

This changes which later genuine demands can use the existing unknown-flow
continuation. It adds no Hls credit or rate, lowers no observation floor, extends
no deadline and changes no cooldown duration or initial unknown-flow piece bound.
Stop, seek/replacement, expiry, failure, corruption and stale worker results do
not qualify. The prior capture measured partial credit followed by refusals, but
did not record each transfer's cancellation owner. Local checks passed 702 swarm
tests, 31 focused regressions and 20 Core integration checks. Field-causality
and playback-performance qualification remain open.

## Unreleased peer-flow and fit-model diagnostics (28 October 2026)

`metrics().core.multiHolder.peerFlow` now counts emitted verified short-flow
batches and the existing link-model decisions, with only the latest numeric
model and no-model rejection snapshot. Model evaluations are not requests;
verified estimator samples are not consumed Hls media or traffic savings.
Snapshots are copied and contain no peer identity or payload. The field exposes
whether the estimator trained and why a candidate model was retained or refused;
it does not change usefulness, cooldowns, admission, callbacks or deadlines.
This diagnostic addition is not a performance fix or a new playback qualification.
Previously captured reports that omit it cannot establish short-batch training
or the exact cause of a per-load model refusal.

## Unreleased verified short-piece flow observations (28 October 2026)

A slow qualifying piece can leave a pessimistic throughput estimate in place
when every later piece is individually faster than the 300 ms observation
floor. Recording those completions alone does not provide a new rate sample.
The browser loader now accumulates newly verified peer bytes separately for
each existing transfer and connection. A batch qualifies only after both the
unchanged 300 ms and 32 KiB floors. It includes elapsed gaps and verification
time, excludes origin and duplicate bytes, and never combines other links or
transfers. Published batches do not reuse bytes; failure, cancellation or
invalidation discards pending observations. Existing qualifying long-piece
handling remains unchanged, and no first-byte timing sample is invented.

This changes host measurement inputs through existing JavaScript and committed
WASM APIs. It adds no requests, timers, wire messages or playback credit, and
does not change the Rust/WASM binary. Source regressions establish estimator
behaviour; sustained 4K playback, traffic savings and device qualification
remain separate gates. The preceding deployed 330-second two-browser check
still recorded stalls and is not reclassified by this correction.

## Unreleased explicit startup byte allowance (27 October 2026)

`startupBufferMaxBytes` lets a host explicitly choose an encoded startup
reservoir between 24 MiB (the unchanged default) and 32 MiB. A source-only
4K check still missed its late-join deadline after the contiguous-admission
fix. Its sampled 21,136,364 held bytes match the original fragment plus two
verified futures; the next signed successor would require 27,195,621 bytes,
exceeding the old aggregate cap. The exact refusal branch was not captured.
An audit of the pinned recording's catalogue gives a conservative maximum
of 30,602,204 bytes for any original plus three contiguous futures, below
32 MiB. These sizes establish a capacity requirement, not playback success.

The chosen allowance must fit the host's shared held budget before HTTP.
Future bytes alone retain their separate 24 MiB cap, including reservations,
so startup cannot leave a larger steady cache after releasing its original.
Per-object limits, four-object startup residency, serial future loading,
authority, recovery and deadlines remain unchanged. This is an encoded
reservoir bound; decoding, transport copies and other browser memory are
additional. Real-source and physical-device qualification remain open.

## Unreleased contiguous startup admission (27 October 2026)

After the moving target reaches a selected future window, the admission
horizon can skip the fourth-slot successor even when it would extend two
verified futures covering that target. The previous future's measured service
time can trigger this independently of available buffer capacity. This
contiguous extension now retains its place; selecting a new forward window still
uses the existing horizon. Release still requires fresh verified coverage
and recovery headroom within the same authority, capacity and deadline
checks. Encoded-loader regressions cover the selection error; sustained
real-source playback and physical-device acceptance remain separate gates.

## Unreleased parsed-timestamp round-off (27 October 2026)

A playlist refresh can represent the same fragment start as `10.64` and
`10.640000000000004`. Strict equality incorrectly treats that arithmetic noise
as changed media and cancels pending startup. Geometry comparisons now accept
only bounded machine precision, with a hard one-nanosecond ceiling. Media keys
and scope stay exact. Regressions preserve the original response, statistics
and context exactly once across a harmless refresh, while real start/duration
changes and a large-timeline case still cancel. Recovery, capacity, authority,
ACK and absolute deadline checks remain unchanged. This correctness fix alone
does not establish sustained playback, traffic savings or device acceptance.

## Unreleased startup load budget (27 October 2026)

The one-shot startup reservoir now has twelve seconds from the original
first-fragment load entry, clipped to the shorter parent load deadline.
Ordinary speculative requests still expire after eight seconds. A cold browser
4K check of the preceding eight-second policy decoded no frames: its initial
two overlapping fragment requests took about six seconds each, and the fourth
fragment was still arriving at expiry. All four pinned catalogue object sizes fit the
existing 24 MiB budget. The cancelled response's eventual completion time is
unknown; allowing a longer bounded wait does not establish that it would have
succeeded. Four startup objects, serial future requests, measured recovery
headroom, fresh authority checks and the original ACK deadline are retained.
Source regression checks distinguish safe completion after eight seconds,
absolute expiry and a shorter parent deadline. Real-source startup, sustained
playback and physical-device qualification remain separate acceptance gates.

## Unreleased SDP object capability (27 October 2026)

The existing encrypted offer/answer exchange advertises optional object framing
2 while range support is enabled. An admitted current negotiation records it
after remote SDP installation. A two-factory signed-session fixture reproduces
a late viewer missing the holder's initial presence: the old positive-budget
whole-object peer path still works, but the cold cached-range race falls back
to HTTP. With the capability, verified peer bytes win the unchanged single HTTP
backstop before its payload; both directions work without another presence.
Missing/invalid capability, unadmitted offers and stale answers do not grant
range eligibility. These are committed-Core tests with ordered transport
substitutes. A separate native loopback Chrome/WASM check completes its first
verified 6 MiB peer receipt while signed presence remains withheld, aborting
the one partially received HTTP backstop. After presence release, the original
HTTP-win and reused-peer cases still pass. This is synthetic protocol evidence,
not real 4K startup, traffic savings or device qualification.

## Unreleased origin availability handoff (27 October 2026)

When an owned whole-origin response completes and its key is already known,
the loader retains eligible source bytes and announces HAVE before withdrawing
its FETCH claim. This preserves the handoff across hls.js's synchronous loader
disposal in ordinary, cached-race and late-race paths. Playback does not wait
for another key hash. Cache limits, serving permission, receiver verification,
wire messages and lease duration remain unchanged. Actual hls.js 1.7.3
regressions reproduce the old withdrawal-before-availability ordering.
This correctness change does not establish traffic savings, increased peer
contribution, smooth playback or physical-device qualification.

## Unreleased startup buffer capacity (27 October 2026)

A startup target can need more recovery headroom than its verified window
provides, including when it has passed the original first fragment. After the
first body and both planned futures verify, startup may retain the useful
contiguous future prefix and admit one parsed successor before retiring that
prefix. The original response remains held unchanged even when its interval
is obsolete. Startup is bounded to four objects and the same 24 MiB; steady
warm-ahead stays at three, future requests stay serial, and the then-current
eight-second/parent deadline, authority and ACK checks were unchanged.
Source fixtures cover feasible completion, an obsolete first interval, byte
refusal, cancellation and fresh target checks. The additional request must finish within the original deadline;
byte capacity alone does not guarantee time to complete it. These checks do not
establish decoded playback, device qualification or a performance benefit.

## Unreleased accepted-peer stats disposal (27 October 2026)

An accepted verified peer object's known `aborted: false` now survives disposal
of its losing HTTP loader. The actual hls.js 1.7.3 FragmentLoader and XhrLoader
regressions reproduce the old mutation during synchronous success cleanup and
check cached and late peer wins, retained stats identity, late HTTP suppression,
ordinary HTTP, pending/caller aborts, unsafe flags and disposal exceptions.
The change adds no transfer policy and claims no performance improvement or
new physical-device, public-NAT or release qualification.

## Measured startup and recording wrap (26 October 2026)

The paired site at `a0db0e63`, using SDK `bea813a`, passed real 60-second and
330-second full-4K runs on two fresh visible M4 Chrome contexts. Browser HTTP
caching was disabled; CDN state was not asserted cold. Both viewers had zero
post-first-frame stalls and dropped frames. The separate whole-window 0.75-second sync audit
passed; maximum drift in the long run was 0.343 and 0.116 seconds. Actual
programme rollover and CC0-to-CC1 transitions were followed by over 61 seconds
of clean periodic samples. This used startup-only buffering with steady
`warmAhead` disabled; it does not qualify steady speculation.

The first room prepared verified media locally before publishing its start;
the later viewer joined the advancing epoch. Accepted peer shares were
11.08%/19.72% in the short run and 12.02%/6.65% in the long run. The unchanged
harness qualifies its selected receiver, not every viewer above 10%. Peer
share is not net HTTP saving, wire cost or a competitor comparison. Both
viewers used native host-to-host UDP on one Mac; physical iPhone, public-NAT
and independently operated public TURN acceptance remain separate.

The [privacy-safe measurement summary](https://github.com/forgesworn/forgesworn.dev/blob/main/docs/evidence/prepared-room-4k-20261026.json)
records source and raw-receipt hashes, protocol scope and per-viewer results.
Earlier failures below remain historical evidence rather than the latest
startup-only qualification result. Release assets remain version 0.4.4;
these opt-in source changes are not substituted into existing release files.

## Unreleased per-connection timing and bounded recovery (25 October 2026)

An M4 comparison with steady speculation disabled still had one 0.88-second
startup interruption; its other viewer had none. Both received useful peer
media, but the interrupted viewer failed the shared-clock audit. Its first
freshly aligned position left 0.68 seconds of buffered media while the next
whole-fragment source request took 1.73 seconds. No peer wait or subsequent
clock seek caused that underflow. The experimental, default-null
`startupBufferTarget` contract therefore holds the first encoded callback
until verified upcoming media covers a fresh host target plus measured
recovery headroom, within the existing reservoir and deadlines. This is
unreleased work; at that stage real continuity, shared-clock and physical-device
acceptance remained pending.

The first startup-buffer M4 run kept one viewer playing for 73 seconds with
zero waits or dropped frames and at most 0.283 seconds of room drift. The
other viewer never presented a frame: a required future HTTP request could
not use a peer accepted after load entry, and its first verified short peer
transfer did not establish link usefulness until player consumption. That
formed a startup dependency cycle. The media gate remained RED and overall
sync was unqualified. The follow-up changes distinguish owned startup-buffer
dependencies and verified transport usefulness from actual HLS consumption,
with the original memory, rate and deadline limits. Fresh real playback
qualification was still required before the later results above.

The next M4 run failed before the first viewer presented a frame; a second
viewer never joined. All three contiguous bodies (18.27 MB) completed, but the
first room's clock had advanced before media preparation. At the last coverage
check, the verified tail provided 2.388 seconds ahead of the target against
3.076 seconds of measured recovery headroom. The original eight-second startup
deadline expired. This remains RED, with no observation samples and unqualified
sync. Follow-up work adds an optional bounded host acknowledgement hook so a
new room can prepare before publishing its start, without reanchoring an
existing room or changing the media acceptance gates. Real playback was still
pending before the later results above.

The experimental `warmAhead` option is disabled by default. Signed-commitment
loader tests using actual hls.js 1.7.3 parsed Fragment objects cover future
object verification, exact-demand reuse/coalescing, current-authority refusal,
cache/reservation limits, cancellation and the untouched default path. Its
speculative map shares the existing held byte budget, and local reuse is
reported separately from accepted peer payload. Sustained cold-cache 4K,
useful peer contribution, shared-clock behaviour and physical iPhone acceptance
require fresh browser/device measurements before enabling it in a deployment.
An initial 60-second public-4K candidate run remained RED despite local cache
reuse. Promoting an in-flight warm object to actual demand now frees the
speculative slot for its successor, with aggregate reservations and an
independent buffer-bounded source recovery path. These causal source fixes
still require another unchanged cold-cache playback comparison.
The subsequent M4 comparison also remained RED. Its trace identified an
in-buffer clock alignment cancelling needed loads, and promoted current
requests still using the eight-second speculative cap. Source regressions
now retain useful work for buffered seeks and preserve the original parent's
deadline/error callback on promotion. A subsequent 60.269-second M4 run retained
both peer-assisted players with no dropped frames, but remained strictly RED:
buffered shared-clock seeks produced one 13 ms and one 39 ms wait. Accepted
peer shares were 14.5% and 16.9%. Partial-inclusive HTTP bodies were 5.61% and
7.27% below accepted media bytes; this is not a matched origin-only comparison,
wire savings or production/device acceptance. The trace showed initial
alignment using a manifest-time target about two seconds behind the room clock.
The SDK now also retains an exact already-tracked, same-scope warm interval
when a seek enters it before append. Real parsed-fragment regressions cover
verified/in-flight reuse and invalid or unrelated seek cancellation. This
paired SDK/site startup-alignment candidate subsequently passed a 60-second
continuity gate with no stalls/drops and 16.1% receiver peer contribution.
The unchanged 330-second gate remained RED with early interruptions, despite
82.2% receiver peer contribution. The short pass does not establish close
room synchronisation or physical-phone acceptance. Its startup trace also
showed a seek inside the completed genuine first fragment, before append,
discarding a verified next object and downloading its full body again.
Source regressions now retain only that last genuine fragment's unchanged
parsed next window, retiring it on incompatible metadata, unsuccessful
termination or lifecycle changes. This additional fix remains unmeasured.

The longer trace also exposed concurrent asynchronous worker admissions
selecting the same free-looking link, followed by token-bucket refusal during
piece upload. High-level source regressions now reserve link ownership before
the worker await and permit only bounded warm contention waiting. The new
default-off `uploadPacing` option defers canonical-piece refill in a bounded
250 ms FIFO without increasing rate, burst or quota. Tests exercise actual
committed-Core worker/provider contracts and unchanged cancellation framing;
they do not establish smooth full-track playback or close room synchronisation.

The subsequent 60-second M4 candidate with these retention, admission and
pacing changes remained RED on continuity and whole-window synchronisation:
one viewer had two waits totalling 2.49 seconds and seven dropped frames; the
other had none. Accepted peer shares were approximately 36% and 1.9%.
Pacing reported no refusal or expiry. The trace instead showed a needed HTTP
object starting before a peer connected, then continuing through an underflow
while that peer completed the same object. Its exact HAVE arrival was not
captured. A newly implemented, default-off `latePeerRace` permits only a first
peer arm for such genuine demand, with fresh authority and the original HTTP
left running. Source tests cover late accepted exact-HAVE adoption, bounded
windows, stale context and cancellation; actual playback and synchronisation
with this option remain unmeasured. No wire-savings, public-NAT, production or
physical-device pass is claimed.

Cold-cache physical diagnostics exposed two distinct timing errors: a
holder's completion rate already included startup, yet the piece planner
also added a viewer-wide first-byte delay from another connection; HTTP
service timing could borrow that peer delay too. Large ranged origin loads
did not refresh the earlier whole-origin estimate. The working source now
keeps per-connection startup and qualifying payload flow separately, uses
HTTP service timing independently, and scales substantial HTTP ranges by
their actual bytes for rendition-specific recovery estimates.

A pessimistic or stale connection may get one explicit canonical-piece
probe per ten seconds on a real matching HAVE demand. Origin starts the
remainder immediately. Another route's fast rate cannot enlarge the probe;
only fresh verified data can unlock ordinary bounded requests. Accepted
short-flow recovery can discard an older pessimistic rate without creating
a retained rate below the 300 ms/32 KiB observation floor. A newer
unsuccessful request invalidates that useful-delivery allowance. The
optional WASM capability is additive, with safe origin/known-holder fallback
for older modules and unchanged existing native start signatures.

SHA-256 uses the throughput-oriented optimisation override; the remaining core retains its size-oriented release profile. These
source changes are unreleased. Focused tests cover actual verified small
fractions, origin-winning cancellation, corrupt and late probes, old-module
compatibility, per-lane silence and replay of the bounded-probe inputs.
The matching Rust workspace passes. The complete real-WASM loader sweep
passes 315 tests with one expected JavaScript-prototype-only skip; the
protocol/ABI/source-stamp suite passes all 46 checks. Initial fixture failures
are retained: two quiet-peer controls needed explicitly unknown startup,
one new test accidentally terminated its transfer through an origin failure,
and the loader replay needed the new start input. The repeated-contribution
fixture now verifies a 65,536-byte piece in 750 ms against its unchanged
800 ms deadline before testing later useful fractions; its whole-object
projection remains late. Its integrity and byte-accounting assertions remain.
Cold-cache sustained contribution, complete device playback continuity and
net network benefit remain open field gates.

## Cached mixed admission and fetch-backed waits (24 October 2026)

A fresh slow partial-flow estimate could reject an entire large object before
the schema-3 mixed planner ran, although a contributor held the requested
media and could supply a smaller useful fraction. Eligible already-HAVE
framing-2 holders now reach that planner after commitment verification. The
planner, sustainable deadline and origin reserve still bound peer work;
valid schemas 1/2 retain their whole-object projection. The 300 ms estimator
floor, integrity verifier, wire and committed WASM bytes are unchanged.

For known-VOD main media, an unavailable object is waited for only while a
fresh same-rendition serving contributor advertises a live FETCH lease for
that exact key. A contributor behind a recorded-media prefetch leader no longer
causes a wait merely by serving or ranking ahead. VOD is the exact demanded
main level's explicit `details.live === false`, rather than `currentLevel`;
live, unknown, alternate-audio and invalid-level contexts retain the previous
bounded coordination. A lying or expired lease cannot move the deadline.

Twenty focused real-WASM checks cover repeated mixed delivery after an actual
slow partial flow, both valid legacy schemas, missing/wrong/expired leases,
valid availability, a bounded lying lease, live/unknown compatibility and
exact-level/track-family classification. The same corrected fixture on
the previous `6f63fb2` source fails the mixed-admission and missing-lease
controls. Test channels model native reliable/ordered SCTP and allow losing
EOF frames to drain before the next eligible demand.
The initial candidate's complete WASM loader sweep passed 301 tests with one expected
JavaScript-prototype-only skip (302 total). Syntax and authored/generated
documentation checks passed. The first parallel JavaScript loader sweep had
four timed holder-accounting failures; the same four passed on both previous
and candidate source in quiet isolation without changing their assertions.
Its complete serial JavaScript loader rerun then passed all 370 tests with
zero failures in 125.875 seconds.

The initial hosted broadcast fixture exposed a synchronous live-release race:
donor HAVE arrived 29–58 ms after the consumer's decision, while the first
candidate admitted waits only after observing FETCH. The recorded-media scope
above preserves the prior live coordination and the unchanged strict peer
playback assertion; that failed initial attempt remains recorded.

Physical candidate checks used original 2160p HLS on Pixel/Vanadium and an
M4 browser, actual Nostr signalling and the owner's existing Archy Spry TLS
service with private expiring credentials. Selected DTLS fingerprints and
native data-channel byte counts establish the paired transport. With separate
website clock/first-frame fixes, the final staged 45.5-second window passed:
both decoded 3842×2160, Pixel accepted 6,553,600 verified peer bytes, M4 recorded
7,602,176 uploaded media bytes, and both reported zero post-first-frame stalls
and zero dropped frames. This is bounded physical application evidence.
An earlier 100-second run accepted 24,739,840 peer bytes but retained clock-seek
and recording-loop interruptions; those failures remain recorded.
Some ordinary HTTP responses were served from browser cache, so accepted
origin media bytes are not wire traffic or net network savings. Cold-follower
and default-buffer observations remain distinct from cached and tiered trials.
Phone privacy settings and the existing service were preserved; profiles
stayed private. Sustained continuity and net network benefit remain open.
A later cold-consumer window verified each HTTP response's network/cache
classification but delivered only about 245 KiB of peer media: its usable
native link arrived about 67 seconds into the 100-second observation. That
qualification remains failed and reliable cold discovery remains open.

## Sustainable peer waits and range-sized WASM uploads (24 October 2026)

The opt-in `sustainablePeerWait` bounds serial peer waits and multi-holder
extensions by the requested fragment/part duration minus measured p90
whole-origin recovery with a 25% and 100 ms margin. A two-second segment
with a 1,300 ms measured origin load leaves 275 ms for serial peer work.
The independent cached-peer race retains its window alongside immediate
HTTP. Existing buffer reserves, integrity checks and defaults remain intact.

The matching WASM upload ABI accepts only the requested range. Previously a
512 KiB ranged upload could first copy a roughly 6 MiB held object into the
module and clone it before slicing. This removes that repeated whole-object
input work without changing peer messages, range validation or upload charges.
It is not a measured throughput, CPU-time or smooth-playback claim.

The focused Node loader sweep passed 32 tests covering the new measured
deadline, complete verified cached-peer contribution, cancellation and the
existing origin-recovery reserve. It uses real committed WASM and simulated
browser connections. The combined `npm run test:swarm:core` sweep against the
rebuilt module passed 291 tests, with one expected skip and zero failures
(292 total). That skip patches JavaScript selection's prototype, which the
WASM selection path does not use. The protocol/ABI suite passed 42 tests;
13 Rust range tests also passed. The actual WASM allocation regression sends
the same 6 MiB object in 16 ranges: boundary input falls from 96 MiB
with the legacy ABI to 6 MiB with the new ABI. This is a byte-copy measurement
using synthetic links, not a device or streaming throughput comparison.
These checks do not establish actual iPhone/iPad,
Pixel/Vanadium, varied-NAT or sustained distributed continuity. The v0.4.2
failed hosted-browser attempts below remain historical RED.

## Admission-renewal overlap release (24 October 2026)

v0.4.2 also exposes accepted peer connection identities with
`peerConnectionDetails()` for distinguishing retained links from replacements.
No service or pilot deployment is part of this library prerelease.

A media request arriving during a peer's changed-ticket admission check could
close the live link: the upload checked the old ticket while the new ticket
already owned the per-peer check. Uploads now join that bounded online decision
before reserving allowance or sending media. Rejection, timeout and shutdown
still prevent delivery; subsequent requests check authority online again.

`npm run test:ticket-renewal:browser` exercises two independent Chrome contexts,
local Nostr signalling, real HTTP admission, native SCTP and the committed WASM
core. Three ticket rotations on each side retain the exact accepted connection,
peer identity, loader, held bytes, host upload opt-in and spent allowance. One
real admission response is held while media is requested: no bytes or quota are spent before
acceptance. Four verified 256 KiB loads use the retained connection; later online
revocation sends zero peer bytes and the loader falls back to HTTP. The JavaScript
and WASM hardening regressions also cover refusal, timeout and late acceptance
after stop or channel closure. See the
[source and local evidence](../spikes/results/core-ticket-renewal-20261024.json).

This is a synthetic-byte loopback protocol check. R70 remains RED: its retained
diagnosis attributed the lost link to far-end neighbour replacement during the
renewal observation window. Distributed retention, TURN renewal, physical devices,
public NAT and sustained playback remain open.

## Cached-peer race release (24 October 2026)

v0.4.1 includes the opt-in `zeroBudgetPeerRace` loader option. It starts the
normal HTTP request immediately and races only an object already advertised
by an eligible cached schema-3 peer. A complete verified winner owns delivery;
progressive loads skip the race. Stopping the swarm leaves pending HTTP
running, while loader cancellation stops both arms. The default remains off.
The multi-holder origin tail also retains the measured per-load recovery
reserve, with bounded range-outcome diagnostics.

The native Chrome fixture checks both winners, exact verified bytes, one
whole HTTP request per load and reuse of the same connection. It uses two
contexts on one machine with synthetic protocol data. Accepted peer bytes do
not prove net savings: an aborted HTTP arm may already have transferred bytes.
No public service or pilot is deployed. The field and device gates below
remain open; publishing these libraries does not close them.

### Cached-peer fixture readiness correction (24 October 2026)

The [v0.4.2 tag workflow](https://github.com/forgesworn/relayswarm/actions/runs/40100436726)
failed the HTTP-before-key-hash assertion on both attempts. Those historical
failures remain RED; the later renewal and broadcast steps were skipped.
An instrumented local run reproduced the assertion on the first receiver load:
the native channel advertised all three objects, but no cached-peer race ran.
An incoming connection can deliver HAVE before the holder's next presence
supplies its framing-2 capability. The ordinary zero-budget HTTP fallback
then legitimately hashes its accounting key before starting the HTTP loader.

Current main's fixture requires framing-2 presence from the accepted peer's
identity as well as connected/HAVE readiness. It withholds actual signed
presence frames while allowing real SDP and native SCTP through, asserts that
HAVE alone is insufficient, then releases those unchanged frames and runs the
original three-load assertions. The old readiness predicate fails this control;
the corrected fixture passes two verified 6 MiB peer wins, one HTTP win and
same-connection reuse. Failures now retain the offending load, HTTP/hash order,
eligibility diagnostics and loader trace. See the
[local evidence](../spikes/results/cached-race-readiness-20261024.json).
This changes test readiness, not the loader, wire protocol, core or immutable
v0.4.2 release assets. The original CI logs lack per-load diagnostics, so their
missing prerequisite cannot be read back directly from those logs.

## Integrated library release (24 October 2026)

v0.4.0 integrates holder recovery with Rust/WASM/native discovery, accepted
connection snapshots and verified-media observations, partial-progress retention,
reliable-channel cancellation draining and first-healthy-relay recovery. Native
real-time source support added after v0.3.0 is included. No public service or
pilot deployment is part of this library release. Operators choose media,
relays, upload consent and transport policy.

The old JavaScript R70 qualifier at `20693ea` passed 15 of 16 gates: in-place
renewal failed, with a thin high-quality delivery margin. Those historical
results are retained. The integrated source has not rerun that distributed
profile. Physical devices, public NAT, sustained quality and net benefit remain
unproved; local/CI regressions do not close those gates.

## Shared-core release checkpoint (24 October 2026)

PRs [14](https://github.com/forgesworn/relayswarm/pull/14),
[15](https://github.com/forgesworn/relayswarm/pull/15),
[16](https://github.com/forgesworn/relayswarm/pull/16),
[17](https://github.com/forgesworn/relayswarm/pull/17),
[18](https://github.com/forgesworn/relayswarm/pull/18) and
[19](https://github.com/forgesworn/relayswarm/pull/19) merged after their
required CI jobs passed. Integration also advances the peer link's wall clock
with the loader's virtual clock in the deadline regression; both pinned
outcomes pass without loosening byte accounting or deadline assertions. The
hint regression holds commitment delivery until its idle-HAVE snapshot has
been observed, so key-resolution timing cannot make the holder busy first.

Native packaging's [dispatch dry run](https://github.com/forgesworn/relayswarm/actions/runs/40051822407)
built and verified both platforms on its packaging PR source; attachment was
skipped. Release downloads carry the actual tagged source commit in their
metadata. The packaging guide describes exact-source verification; a dry run
is not tagged-release or physical-device evidence.

The core, multi-holder path and peer supply hint remain opt-in. The hint is
advisory and reports known HAVE supply. Signature checks remain in the core
following the [measured comparison](CORE-SIGNATURE-BUDGET.md). The scheduler
keeps the 32 KiB/s floor and three-holder default. RelaySwarmKit v0.6.0 adopts
the released core for verification, framing and explicit schema-3 scheduling.
A separate native application and physical-device/public-NAT acceptance remain
open. Publishing the libraries does not deploy or qualify a pilot.

## Swift core adoption (24 October 2026)

[Kit v0.6.0](https://github.com/forgesworn/relayswarm-kit/releases/tag/v0.6.0)
consumes the v0.3.0 XCFramework by URL/checksum and retains its unedited UniFFI
wrapper and exact 140 verifier vectors and 48 link traces. Swift retains the
application's author/admission gates, exclusive channel ownership, timers,
cancellation and host-supplied origin policy. Native buffered amount and
low-water callbacks pace opt-in uploads; no synthetic empty queue is used.

The 54-test Kit suite passes with one opt-in public-relay test skipped. It
includes a real 3 MiB ranged upload over multiple native queue windows, corrupt
holder bans, exact origin ranges, final trust checks and joined cancellation.
The current-SDK Chrome fixture covers both schema-2 whole-object reception and
schema-3 two-holder assembly. Author/delegate cases deliver verified generated
H.264/AAC fMP4 bytes. Corruption, signature tampering and both pre-request and
in-flight revocation return zero media. No Swift wire adapter is used.
The piece fixture labels its controlled timing estimates; they are not measured
network rates. CI pins the SDK source and retains receipts with source hashes.

This is macOS arm64/Chrome loopback evidence. It does not prove physical Apple
devices, public NAT, sustained field quality or net hosting benefit. Kit's
transport binary remains macOS arm64 only despite the core's iOS slices.
RelaySwarm and Kit are libraries and require no ForgeSworn-hosted backend.
Applications supply their own media, relays and policy. Test fixtures are
temporary loopback listeners; no public pilot is required or deployed here.

## Experimental core supply hint, 24 October 2026

The next-source loader has an opt-in `peerSupplyHint` advisory command through
WASM and UniFFI. It reports eligible linked HAVE holders and estimated
peer-plus-origin completion duration per rendition's next segment, without
assigning a player level. Hosts may use it only to break ties between
origin-sustainable levels. Discovery retains one playing context per media
type; target-rendition preparation is not implemented. Unknown sizes or timing
remain explicit. Shared Rust/WASM replay and loader on/off tests exercise the
contract; physical devices, public NAT and field acceptance remain open.
See [integration details](../INTEGRATION.md#experimental-peer-supply-hint).

## Silent-holder deadline classification, 24 October 2026

The silent-holder regression now pins two timer orders using virtual time.
The loader registers its floor timer before issuing link requests. At an
integer clock time it cancels the silent request at the floor (`abort`).
With a fractional start, the link truncates its remaining duration separately
from the transfer's floored absolute deadline; the link can time out one
millisecond earlier (`timeout`). Both paths preserve verified delivery, origin
fallback, source accounting and zero early-abandonment charges.

Origin take-back adds verified deliveries and re-arms the transfer timer as
work moves. Those extra callbacks can change timer registration phases under
host load; the relative frequency of either ending is not a scheduler
invariant. The two deadline contracts are unchanged.
The regression asserts the request outcome and trace ordering/timestamps for
each phase, advancing `Date.now()` with `performance.now()` and timers so
the core link and loader share the controlled clock. This is an in-process
clock/ordering check, not a field timing or physical-device result.
