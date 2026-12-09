# Hot-path performance review

[Documentation](README.md) · [Status](STATUS.md) · [Changelog](../CHANGELOG.md)

Measured 24 October 2026, comparing the v0.4.3 source
`6f63fb2f8ae20a51953c80853816311f25980bf0` with the changes listed below. The
loader and publisher rows were measured against the earlier
`ed845ceccca192320f5b40b004ad54b7ffb2417c`; v0.4.3 changes neither the
loader's copy and hash paths nor the publisher. The host was a 4-vCPU x86-64 Linux VM with
Node 22.22.0 and Rust 1.94.1. The October review uses in-memory micro-benchmarks
without a browser, network, relay, device or player. Timer resolution and
shared-host noise move single runs by 10–30%. Ranges are medians from
repeated runs. Compare runs on one host before and after a change; do not
compare absolute numbers across machines.

`npm run bench:hot-paths` reproduces the link, verification, multi-holder and
native-receive rows. It does not measure playback, field networks or battery.

## Loopback whole-object transport baseline

With the repository dependencies and Chromium installed, run
`node scripts/bench-loopback-object.mjs`. Use `--chrome PATH` to select a
local browser. The default profile runs ten samples per transport and object
size and rotates transport order. The same 200,000 B, 670,000 B and 6 MiB
objects ride an ordered Chrome WebRTC channel through the committed WASM
peer link or a Noise-authenticated HyperDHT object stream. Both paths count
bytes only after the receiver verifies the complete object's SHA-256.

Each sample uses a fresh channel or stream. The report separates transport
readiness from the request-to-verified-object interval and retains every
elapsed sample, count of deadline misses and timely verified byte total.
The default request deadline is 3,000 ms. Use `--samples 1 --deadline-ms 1`
to exercise the missed-deadline accounting. Request percentiles use
successful attempts and accompany the deadline miss counts.

Add `--trace-chrome-drain` to record when the sender last queued binary
data, its actual DataChannel queue depth, native low-buffer notifications
and how often their handlers queued more data. The trace counts binary
bytes delivered to the receiver's message handler and records the last
delivery time and longest gap between deliveries. It takes a snapshot
when the peer request settles, before the SHA-256 check and the ICE witness.
The trace distinguishes a partially queued upload from a completed queue
with delayed delivery. Both endpoints share one renderer, so delayed
delivery alone cannot identify the underlying cause. Use untraced runs
for transport timing comparisons.

This profile uses one host with direct UDP and local DHT bootstrappers.
Runtime launch, DHT bootstrap and Nostr rendezvous are outside the measured
intervals. The three-second deadline applies to receiving an object.
Playback, audience buffering and public-network behaviour need their own
measurements.

Add the optional native QUIC arm with Go 1.27 or later and the pinned
[quic-go v0.66.0](https://github.com/quic-go/quic-go/releases/tag/v0.66.0)
module. The helper is a development fixture without a runtime dependency
for RelaySwarm users.

~~~sh
mkdir -p artifacts
go -C test/support/quic-loopback build -mod=readonly -trimpath -o "$PWD/artifacts/quic-loopback" .
node scripts/bench-loopback-object.mjs --quic-binary "$PWD/artifacts/quic-loopback"
~~~

QUIC uses a fresh TLS-authenticated QUIC v1 connection and one bidirectional
stream per request, with no session resumption. The helper uses its own
monotonic clock, excluding subprocess launch and command IPC. Its UDP
endpoint binds to 127.0.0.1. Chrome requires a nominated host-to-host UDP
path and HyperDHT requires a remote address on the same machine. Each arm
uses its own framing and hashing path. In particular, HyperDHT also checks
the sender's source during the request and Chrome hashes the complete
received buffer. The comparison measures these implementations on one host.
Browser WebTransport, reusable streams and mixed network conditions are
separate benchmark profiles.

On 8 December 2026, the Apple M1 baseline used Node 24.21.0, Chrome
158.0.8127.108 and HyperDHT 6.33.2. In the first summarised run, Chrome met
28 of 30 request deadlines and HyperDHT met 30 of 30. Chrome missed one
670,000 B request and one 6 MiB request. Both met all 30 deadlines in the
instrumented rerun. Median successful 6 MiB requests took 241.6/250.51 ms
for Chrome/HyperDHT in the first run and 152.2/111.12 ms in the second.
The cause of the misses remains open. The 1 ms control credited zero
verified bytes on either path at all three sizes.

The three-arm run on the same Apple M1 used Go 1.27.4, quic-go v0.66.0,
Chrome 158.0.8127.108 and HyperDHT 6.33.2. It ran 12 attempts per object
size and transport with the 3,000 ms deadline.

| Transport | Requests on time, all sizes | 6 MiB request median | 6 MiB request p90 |
|---|---:|---:|---:|
| Native QUIC | 36/36 | 30.00 ms | 68.14 ms |
| Chrome WebRTC and WASM | 35/36 | 343.50 ms | 390.30 ms |
| HyperDHT | 36/36 | 508.60 ms | 722.25 ms |

The Chrome miss reached 4,636,672 B of the 6 MiB object before the deadline
and credited zero verified bytes. The 1 ms control credited zero bytes on
all three paths at all three sizes. The first attempt at this comparison
stopped because Chrome's immediate stats sample lacked the required ICE
witness. The fixture now waits for a nominated host-to-host UDP pair after
measuring the request, keeping that wait outside the timed interval.

A follow-up two-arm drain trace on the same host met 35 of 36 Chrome
deadlines and 36 of 36 HyperDHT deadlines. In its 6 MiB Chrome miss the
sender queued 3,850,240 B by 73.2 ms. Its 30th native low-buffer event
refilled the queue to 140,036 B. At the 3,001.4 ms request result, the
same amount was buffered and the sender had seen no further low-buffer
event. The receiver delivered 3,538,944 B by 2,973.5 ms, with a longest
gap of 857.1 ms. Both channels were open. This sample ran out of time
during the transfer and credited zero bytes. The trace cannot identify why
Chrome's native queue stayed above its low threshold. A separate 55 ms
control delivered 1,835,008 B and also credited zero bytes.

### Chrome DataChannel control

Run `node scripts/bench-loopback-object.mjs --compare-chrome-raw-datachannel --samples 30`
to alternate the committed WASM PeerLink with a minimal JavaScript sender and
receiver on the same Chrome WebRTC path. Both use ordered, reliable channels,
fresh connections, the same synthetic objects, 16 KiB chunks and 128/32 KiB
send-buffer thresholds. The measured request includes independent SHA-256
verification. An incomplete or late object earns zero verified bytes.

On 9 December 2026, exact `47d313c` used Chrome 158.0.8127.108 and Node
24.21.0 on an Apple M1. Each arm made 30 attempts per size, alternating which
arm started each pair. The deadline was 3,000 ms from the object request
on each open channel.

| Object | On time, WASM / control | Median successful request, WASM / control | p90 successful request, WASM / control |
|---|---:|---:|---:|
| 200,000 B | 30 / 30 | 13.3 / 13.2 ms | 18.4 / 17.6 ms |
| 670,000 B | 30 / 29 | 32.1 / 36.8 ms | 44.1 / 48.9 ms |
| 6 MiB | 29 / 28 | 336.8 / 327.7 ms | 408.3 / 403.5 ms |

In the 6 MiB misses, the WASM arm received 4,767,744 B and the control
received 5,210,112 B and 4,390,912 B. The control's 670,000 B miss stopped
before its sender observed the request. In a separate 1 ms deadline check,
all 12 attempts credited zero bytes. The control preserves the normal
request, metadata and EOF geometry with a smaller test-only receive path.
This same-renderer run measures two implementations over Chrome WebRTC.

The hosted Linux run on `57d0edc` repeated the control with Chrome
159.0.8154.58. It alternated the two arms inside each of four loopback
profiles, with 0, 12, 12 and 0 ms of egress delay. UDP calibration measured
approximately 24.05 ms RTT in the delayed profile. All 144 transfers met the
3-second deadline, and both connections reported reciprocal nominated host
routes through the shaped loopback interface. The qdisc recorded zero drops.

| 6 MiB condition | Median successful request, WASM / control | p90 successful request, WASM / control |
|---|---:|---:|
| Zero added delay | 190.25 / 170.20 ms | 212.00 / 203.70 ms |
| Approximately 24.05 ms RTT | 797.10 / 835.00 ms | 1,045.50 / 1,519.70 ms |

Each cell has 12 attempts per arm.
[First hosted timing, route and cleanup receipt](https://github.com/forgesworn/relayswarm/actions/runs/48202008519)

The repeat at `47a2d56` used identical benchmark code and the same Chrome
version on a different hosted runner kernel. The delayed profile measured
approximately 24.18 ms RTT. The repeat met 120 of 144 deadlines. All 24
misses occurred at 6 MiB under delay, 12 in each arm. Every missed request
received metadata and began delivering the object. At the deadline the WASM
arm had received 5,701,632–6,111,232 B and the control had received
5,668,864–5,881,856 B. Every miss earned zero verified bytes and the qdisc
recorded zero drops. Across the two runs, each arm met 24/24 zero-delay
6 MiB deadlines and 12/24 delayed ones. The deadline failure appeared in
both implementations on the second host. The next comparison uses separate
network namespaces. Physical-host behaviour and loss tolerance remain open.
[Repeat timing, route and cleanup receipt](https://github.com/forgesworn/relayswarm/actions/runs/48202786973)

### Object delivery between separate network namespaces

On Linux, use `node scripts/bench-split-object.mjs --chrome PATH` for the two
Chrome DataChannel arms. Supply `--webtransport-binary PATH` for the third arm
using the pinned Go helper built from `test/support/webtransport-loopback`.
The `splitObjectTransport` dispatch of the Realtime transport workflow runs all
three arms on two hosted runners.

The receiver is always Chrome in the audience namespace. The two DataChannel
arms use Chrome in the donor namespace. The WebTransport arm uses the local
Go donor in that namespace and pins its ephemeral certificate. Fixture HTTP,
browser control and WebRTC signalling cross the namespace boundary through
local control channels. Object data crosses the owned `peer0` link. Both ends
read back the same netem delay and prove link traffic. WebRTC also verifies
the selected reciprocal host UDP pair before and after each measured request.

The delay order is 0, 12, 12 and 0 ms per egress. An independent UDP echo
calibrates each profile. The hosted three-arm run uses each of the six arm
orders for every object size in every profile. The request timer starts on
the audience side after connection readiness and includes object integrity
verification. Matched object sizes are 200,000 B, 670,000 B and 6 MiB, each
with a 3-second deadline and zero verified credit for a miss. Connections are
fresh for each request.

A valid receipt confirms measurement, route and cleanup. Deadline counts
give the delivery result. The transport arms compare implementations and a
deployment topology on one host. Physical hosts, packet loss, sustained
media playback and public network acceptance require separate evidence.

On 9 December 2026, two Ubuntu runners measured source `7a9c1f0` with Chrome
159.0.8154.58. Both built the donor from the same source with Go 1.27.4,
quic-go v0.66.0 and WebTransport v0.13.0. One runner used kernel
7.0.0-1018-aws and the other used
7.0.0-1020-azure. Both produced valid receipts with 216 attempts each, zero
qdisc drops while measuring and clean teardown of both namespaces. UDP echo
measured 24.12–24.29 ms RTT under the delayed profile.

| Object at 24 ms RTT | RelaySwarm WebRTC on time / p95 | Raw DataChannel on time / p95 | WebTransport on time / p95 |
| --- | ---: | ---: | ---: |
| 200,000 B | 24/24 · 155.3 ms | 24/24 · 154.4 ms | 24/24 · 81.0 ms |
| 670,000 B | 24/24 · 388.0 ms | 24/24 · 408.3 ms | 24/24 · 124.6 ms |
| 6 MiB | 24/24 · 2,815.5 ms | 21/24 · 2,854.4 ms | 24/24 · 208.5 ms |

The table pools the two runners and uses nearest-rank p95 among verified,
on-time requests. All three misses were partial raw DataChannel transfers,
with one on the first runner and two on the second. Every zero-delay attempt
met the deadline. For 6 MiB at zero delay, the RelaySwarm WebRTC, raw
DataChannel and WebTransport p95s were 174.4, 163.0 and 42.1 ms respectively.
Each runner reproduced on-time 6 MiB delivery for RelaySwarm WebRTC and
WebTransport in all 12 delayed attempts. WebTransport's lower request time
in this fixture leaves more deadline headroom for a large-object delivery
path. The measurements cover fresh connections, one recipient per transfer
and a private route within each Linux host.
[Hosted runs and receipts](https://github.com/forgesworn/relayswarm/actions/runs/48205050899)

### Repeated object requests on one connection

Use the same split fixture with `--reuse` and the pinned WebTransport helper,
or dispatch the `reusedObjectTransport` workflow input. This compares
RelaySwarm's WASM WebRTC PeerLink with WebTransport. Each trial sends the
matching six-object sequence on one connection per arm. The 200,000 B,
670,000 B and 6 MiB objects repeat once, with six trial pairs per delay phase.
Each of the three size rotations occurs with both arm orders. Each hosted
receipt covers 48 sessions and 288 scheduled object positions over the four
phases.

The first request measures an established connection's initial object.
Requests two through six use the same connection. The receiver starts each
request after the preceding integrity check, with no deliberate pacing.
On timeout, the existing PeerLink must finish its cancellation drain or the
WebTransport request must cancel its stream before demand resumes. The
receipt records cleanup time separately from request time. If a PeerLink
closes at the end of its cancellation drain, the missed request receives
zero credit and later positions on that session are counted as blocked.
The matched schedule still runs on subsequent sessions. The link counters
attest aggregate session traffic. The three-second deadline and verification
rule apply to every object. The fixture measures serial synthetic requests
with one recipient and shaped delay inside one Linux host.

The first hosted attempt at `2babed9` stopped on both runners after the
first 6 MiB request on a WebRTC session missed the deadline in a delayed
phase. Chrome had received 3,997,696 B on one runner and 3,588,096 B on the
other. Each receiver closed at the end of the cancellation drain with
`request-abort`. The receipts retain both misses and confirm fixture
teardown. The interrupted run did not complete the comparison.
[Initial hosted attempt](https://github.com/forgesworn/relayswarm/actions/runs/48207510312)

The completed repeat at `be08132` measured 576 requests across 96 sessions
on two Ubuntu runners. Both used Chrome 159.0.8154.58 and kernel
7.0.0-1018-aws. The delayed profiles measured UDP RTTs of 24.11–24.65 ms.
There were zero qdisc drops during the measured sessions. Both runners
removed their two owned namespaces.

| Object at about 24 ms RTT | WebRTC requests 2–6 on time / p95 | WebTransport requests 2–6 on time / p95 |
| --- | ---: | ---: |
| 200,000 B | 40/40 · 103.6 ms | 40/40 · 25.7 ms |
| 670,000 B | 40/40 · 380.1 ms | 40/40 · 78.1 ms |
| 6 MiB | 39/40 · 2,929.5 ms | 40/40 · 118.0 ms |

The table pools both runners and uses nearest-rank p95 among on-time
verified requests. For 6 MiB as the first object on an open session, both
arms met all eight deadlines. Their p95s were 2,463.0 ms for WebRTC and
206.9 ms for WebTransport. Every zero-delay request met its deadline.
The only miss in the completed repeat received 5,799,936 B of a 6 MiB
WebRTC object in position five. The cancellation drained in 78.6 ms and the
following 200,000 B object verified on the same channel. No positions were
blocked in the completed repeat.
[Completed hosted repeat and receipts](https://github.com/forgesworn/relayswarm/actions/runs/48208473614)

### Chrome low-buffer threshold comparison

Run `node scripts/bench-loopback-object.mjs --compare-chrome-drain --samples 30`
to compare 32 KiB (stock) and 96 KiB (earlier notification) on fresh Chrome
channels. Each arm uses the same committed WASM, object, independent SHA-256
and request deadline. The arm order alternates. The fixture reads back the
sender threshold for every sample and checks for nominated UDP host
candidates at both endpoints after the timed interval.

The experiment changes when Chrome can notify the sender to refill. The
WASM still uses a 128 KiB high-water mark and sends 16 KiB chunks. Add
`--trace-chrome-drain` in a separate run to observe the number of refills
and peak queued bytes immediately after a binary send. The trace measures
sender queue depth while sending and at request settlement.

On 8 December 2026, the untraced run on the Apple M1 used Chrome
158.0.8127.108 and Node 24.21.0. Each arm had 30 attempts per size at the
3,000 ms request deadline.

| Object | On time at 32 KiB | On time at 96 KiB | Successful request p90, 32 / 96 KiB |
|---|---:|---:|---:|
| 200,000 B | 30/30 | 30/30 | 16.6 / 16.1 ms |
| 670,000 B | 30/30 | 30/30 | 30.7 / 35.2 ms |
| 6 MiB | 29/30 | 29/30 | 819.1 / 694.7 ms |

Each 6 MiB arm credited 182,452,224 B. The 32 and 96 KiB misses delivered
4,669,440 B and 5,439,488 B, respectively, and each earned zero verified
byte credit. A separate 1 ms control credited zero verified bytes in both
arms at all three sizes.

In a separate traced run, both arms met all 90 deadlines. The 6 MiB
transfers averaged 45.5 refills from native events at 32 KiB and 48.5 at
96 KiB. Peak queue depth after a binary send was 147,490 B in both arms.
The 6 MiB p90 was 261.3 ms at 32 KiB and 308.8 ms at 96 KiB. The higher
threshold produced no additional timely verified bytes in either run,
and the p90 moved in opposite directions. These measurements leave the
shipping threshold at 32 KiB.

### WebRTC and WebTransport in Chrome

Run the two browser arms against the same three objects with Go 1.27 or
later and the pinned [webtransport-go v0.13.0](https://github.com/quic-go/webtransport-go/releases/tag/v0.13.0)
and [quic-go v0.66.0](https://github.com/quic-go/quic-go/releases/tag/v0.66.0)
helper.

~~~sh
mkdir -p artifacts
go -C test/support/webtransport-loopback build -mod=readonly -trimpath -o "$PWD/artifacts/webtransport-loopback" .
node scripts/bench-loopback-object.mjs --webtransport-binary "$PWD/artifacts/webtransport-loopback" --samples 20
~~~

The WebRTC arm uses two Chrome peer connections and the committed WASM.
The WebTransport arm uses one Chrome client and a Go server bound to
`127.0.0.1`. The server accepts the fixture origin and requires a fresh
QUIC v1 connection. Chrome uses a dedicated session and pins an ephemeral
certificate through [`serverCertificateHashes`](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport/WebTransport).
The harness verifies that Chrome rejects a different hash before timing
samples. Each object uses one stream and a fresh session.

Both arms use the same Chrome renderer and WebCrypto SHA-256 verification.
Readiness ends when the WebRTC channels or WebTransport session open. The
request interval ends at whole-object verification and includes the
timed WebTransport stream open. The two arms use different sender runtimes
and framing. WebRTC confirms host UDP candidates after timing, while the
WebTransport helper requires IPv4 loopback. Compare the measured
implementations on this host. Public-network traversal, fan-out and
playback qualification need separate evidence.

On 8 December 2026, the Apple M1 ran two comparisons at 30 attempts per
size and arm, using Node 24.21.0, Chrome 158.0.8127.108 and Go 1.27.4.
The deadline was 3,000 ms after readiness. WebTransport completed 180/180
objects on time, and WebRTC completed 179/180. The only miss was a 6 MiB
WebRTC request that delivered 5,521,408 B before abort and credited zero
verified bytes.

| Object | WebRTC request p90, runs 1 / 2 | WebTransport request p90, runs 1 / 2 |
|---|---:|---:|
| 200,000 B | 6.7 / 9.0 ms | 3.2 / 3.1 ms |
| 670,000 B | 18.7 / 23.0 ms | 7.0 / 7.3 ms |
| 6 MiB | 183.3 / 347.1 ms | 45.6 / 99.9 ms |

For the two 6 MiB runs, median readiness was 4.1 / 5.1 ms for WebRTC
and 15.7 / 18.6 ms for WebTransport. The separate 1 ms control credited
zero bytes on both arms at every size. Chrome rejected a changed
certificate hash, and the receiver rejected an entire WebTransport object
when given the wrong expected SHA-256.

#### Fixed delay on Linux loopback

The [9 December hosted run](https://github.com/forgesworn/relayswarm/actions/runs/48195535828)
used Chrome 159.0.8154.58 on a single Linux host. The four profiles applied
0, 12, 12 and 0 ms of packet delay in order inside an isolated network
namespace, with alternating transport order in each profile. The UDP echo
probe measured at least 24.05 ms of added round-trip time. The receipt
records reciprocal WebRTC host candidates, both transports' loopback routes
and queue counters for every sample. The queue recorded zero drops, and
the run removed the namespace without forcing any process to stop.

Each cell is the median of four verified requests, measured after readiness.
All 48 requests met the 3,000 ms deadline.

| Object | WebRTC, baseline | WebTransport, baseline | WebRTC, added delay | WebTransport, added delay |
|---|---:|---:|---:|---:|
| 200,000 B | 14.4 ms | 3.1 ms | 150.2 ms | 81.2 ms |
| 670,000 B | 37.9 ms | 6.1 ms | 213.4 ms | 124.2 ms |
| 6 MiB | 336.4 ms | 52.7 ms | 977.8 ms | 209.9 ms |

For 6 MiB with added delay, median readiness was 101.8 ms on WebRTC and
60.4 ms on WebTransport. The WebRTC requests ranged from 770.9 to 1,237.6 ms
and WebTransport ranged from 208.4 to 210.4 ms. This measures a Chrome peer
sender and a Go server sender with different framing. The link had fixed
delay and no configured bandwidth cap, packet loss or jitter.

#### Chrome WebRTC refill threshold under fixed delay

The [Chrome-only follow-up](https://github.com/forgesworn/relayswarm/actions/runs/48198224308)
changed the sender's low-buffer threshold from 32 to 96 KiB. It kept the
128 KiB queue ceiling, 16 KiB messages, object digest and 3,000 ms deadline.
The untraced comparison ran six pairs per size and profile in the same
0/12/12/0 ms sequence. With about 24 ms of added round-trip time, the median
paired 6 MiB request difference for 96 KiB was 98.9 ms slower in one block
and 166.9 ms faster in the other. Of 72 requests per threshold, 32 KiB met
all deadlines and 96 KiB met 71. The one miss was a 6 MiB baseline request
that received 4,833,280 B and earned zero verified bytes.

The separate trace run collected two pairs per size and profile. For 6 MiB
with delay, 96 KiB produced 49–57 refills from low-buffer events and 32 KiB
produced 44–46. The median last enqueue moved 333.4 ms earlier in one
delayed block and 139.7 ms later in the other. All 48 traced requests met
their deadlines. The shipping threshold stays at 32 KiB.
[Timing and trace receipts](https://github.com/forgesworn/relayswarm/actions/runs/48198224308/artifacts/16233824084)

### HTTP/2 and WebTransport origin fan-out

Use the same pinned Go helper to serve an identical 6 MiB object from
one process over HTTP/2 (TCP/TLS) and WebTransport (QUIC v1). The following
commands use one or four isolated Chrome contexts, each with its own warmed
connection and an independently verified SHA-256. Each receiver requests one
object every two seconds for twelve rounds. Completion includes verification
and is measured from the round's scheduled start against a 1,500 ms deadline.

~~~sh
for receivers in 1 4; do
  node scripts/bench-loopback-origin.mjs --webtransport-binary "$PWD/artifacts/webtransport-loopback" --receivers "$receivers"
  node scripts/bench-loopback-origin.mjs --webtransport-binary "$PWD/artifacts/webtransport-loopback" --receivers "$receivers" --webtransport-first
done
~~~

The fixture listens only on IPv4 loopback. Chrome witnesses HTTP/2 using
[`nextHopProtocol`](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceResourceTiming/nextHopProtocol)
and requires fresh response bytes on the same connection as its warmup.
WebTransport reuses one dedicated QUIC connection and opens one stream per
object. The Chrome HTTP/2 profile accepts the ephemeral certificate's
[exact SPKI](https://chromium.googlesource.com/chromium/src/+/8402d3c5bc13e018fa75eba650ed881755e0223b)
and the WebTransport profile pins the ephemeral certificate's leaf digest.
Chrome must reject a different pin for each path before timing begins.

The receipt records each deadline outcome, scheduled launch offset and
verified bytes. It reads the Go process's cumulative CPU clock and
[Chrome's cumulative per-process CPU clocks](https://chromedevtools.github.io/devtools-protocol/tot/SystemInfo/#method-getProcessInfo)
before and after the timed window. It reports Chrome CPU only when the
observed process set is stable at both snapshots. The separate two-second
idle window is reported without subtracting it from the work window.
The benchmark measures implementation cost and verified delivery on one
host with equal application payloads. Playback, origin displacement and
public-network behaviour require separate evidence.

On 8 December 2026, an Apple M1 with Chrome 158.0.8127.108, Node 24.21.0
and Go 1.27.4 ran both arm orders at one and four viewers. Each transport
verified all 120 scheduled objects by 1,500 ms. The largest recorded launch
offset was 2.3 ms. The 1 ms control credited zero bytes on both transports.

| Viewers | First arm | HTTP/2 p90 (ms) | WebTransport p90 (ms) | HTTP/2 Go CPU (s) | WebTransport Go CPU (s) | HTTP/2 Chrome CPU (s) | WebTransport Chrome CPU (s) |
|---:|---|---:|---:|---:|---:|---:|---:|
| 1 | HTTP/2 | 56.0 | 55.1 | 0.11 | 0.56 | 4.38 | 0.77 |
| 1 | WebTransport | 38.8 | 155.0 | 0.13 | 0.49 | 4.32 | 3.37 |
| 4 | HTTP/2 | 81.9 | 173.8 | 0.36 | 1.80 | 6.00 | 7.51 |
| 4 | WebTransport | 69.5 | 130.6 | 0.33 | 1.83 | 4.88 | 6.71 |

At four viewers, HTTP/2 used 80–82% less Go CPU to deliver the same 288 MiB
per arm and order. The Chrome CPU readings varied with load and arm order.
The comparison includes each implementation's protocol stack, framing and
browser receive API.

## 4K playback qualification

Generate one synthetic H.264/AAC HLS asset with 720p and 2160p renditions, then
run the same asset and player in origin-only, peer-first with `steadyPeerWindow`
off, and peer-first with it on. The browser harness uses isolated contexts,
the local origin and Nostr relay, and automatic rendition selection. It covers a
cold start, a delayed first segment request, simultaneous starts and a join
after the leader establishes a media-time lead. The mode order rotates between
repetitions. The programmatic demo profile sets the other experimental loader
options consistently and uses the committed WASM on the browser thread.

With the repository dependencies, Chrome and FFmpeg with `libx264` installed,
run the smoke used in CI or collect more samples on one reference machine.

```sh
npm run test:playback:qualification -- --repeats 1 --observation-ms 5000 --first-read-delay-ms 1000 --warm-ahead both
npm run test:playback:qualification -- --repeats 20 --warm-ahead off
npm run test:playback:qualification -- --repeats 20 --warm-ahead both
npm run test:playback:qualification -- --repeats 1 --warm-ahead off --origin-media both --regime simultaneous --regime ahead-seeder
npm run test:playback:qualification -- --headed --repeats 1 --regime cold
npm run test:playback:runtime -- --attempts 3
```

Use `--chrome PATH` for a non-default browser path. Headless Chromium is the
default. Use `--headed` for a single-viewer desktop control in the cold or
delayed-first-read regime. The harness uses a fixed 1280 × 1440 CSS viewport and
records the video intersection and document visibility at Start and capture.
It writes receipts under `artifacts/playback-qualification/` and keeps failing
arms. Each viewer must submit a video frame to the browser compositor within
the startup deadline and advance through at least 90% of the observation
window in media time. Receipts identify the source, encoded asset and browser,
and use video frame callbacks to measure Start to first submitted frame, time
to 4K and time to sustained 4K. They also record stalls and verified peer media
accepted by the player.

Version 4 receipts also measure navigation to the first time Start is enabled,
before the harness configures playback. Chromium Resource Timing records when
the demo JavaScript response ended relative to navigation, and the encoded and
decoded body sizes in bytes. These measurements use a fresh context with the
cache disabled. They appear separately from click-to-frame timings and HTTP
media bytes in the paired report. Each viewer in a completed version 4 attempt
must have a navigation sample.

Receipts retain Chromium's raw dropped and total video-frame counters and
report their ratio as `rawDroppedFrameShare`. The paired drop-rate check needs
the full video inside the viewport and both documents visible at both samples.
Missing or clipped visibility evidence makes that comparison incomplete.
These are browser pipeline counters with two sampled visibility checks.

The paired 4K viewing-share check uses the same media-time horizon from the
first submitted frame in each arm. The harness allows up to 100 ms to collect
the frame interval that spans the endpoint, keeping the original wall-time
capture for timing, stalls and frame counters. A short capture or an older
receipt without this horizon leaves the share comparison incomplete. Receipts
also report first-frame-to-4K timings alongside the Start-to-4K checks.

Chrome records media body bytes received from HTTP, including
observed partial bodies. The receipt distinguishes failed and incomplete
requests from completed ones, counts overlap at known byte offsets, and records
bytes without a known offset separately. The room sample captures every viewer
together once the last observation ends, before teardown. It includes any seeder
traffic after that seeder's own playback sample. Read `summary.rooms` for the
total media-body bytes and paired differences. A negative peer-minus-origin
difference means less observed HTTP media traffic. Check the paired playback
quality before interpreting the difference. Version 3 receipts require a room
sample for every completed attempt.

Version 5 adds the diagnostic `summary.matchedMedia`. For each paired role it
compares received HTTP media bytes for the exact fixture objects accepted by
both players. The fixture catalogue uses opaque indices for rendition, HLS
sequence and payload size. The stock hls.js callback ledger must be complete
and unchanged across the room sample. Chrome counts every observed body byte
for those objects, including partial, failed and retried requests. Bytes for
all other objects stay in the residual. A player can accept another segment
ahead of the measured 4K horizon, so the matched-object and whole-room deltas
can differ.

An ambiguous callback, missing room, empty intersection or unmatched HTTP
counter leaves that comparison incomplete. Older versions show the diagnostic
as unavailable. It describes HTTP response bodies on the shared synthetic
fixture. Whole-room traffic and provider savings require separate measurements.

Peer-first viewer samples include `peerTimeline` with transport, eligibility
and request diagnostics from the active swarm. Their `atMs` values share the
same monotonic clock, starting at swarm construction. Compare accepted channel
opens with nearby eligibility decisions and request outcomes in that viewer.
Each series retains up to 64 records and reports how many older records it
dropped. Use the drop count before drawing conclusions from missing events.

The hosted smoke uses `--warm-ahead both` to interleave the on and off profiles
against one encoding, with a separate receipt for each profile and the same
asset hash. Use `--warm-ahead off` to match the SDK and demo defaults, or
`--warm-ahead on` to measure the opt-in behaviour. VOD live latency and
transport-level wire bytes are unavailable in this fixture.

Use `--origin-media both` to pair unpaced and paced HTTP against the same
encoding, or `--origin-media paced` to run the paced profile alone. The default
is unpaced. The paced profile uses a Chromium DevTools rule for the fixture's
HTTP `.ts` segment URLs. It sets a 60 ms minimum response latency and an
aggregate download cap of 8,000,000 bytes/s on matching requests. Playlists,
commitments, relays and WebRTC keep their normal timing. Each viewer's room
capture checks the applied rule and records headers, first data and completion
times for its largest completed media body. Each origin-only viewer records
a pacing `witness` from a completed response with at least 500,000 bytes after
the first data event. The delayed-first-read regime requires a witness from a
different media object so the injected hold stays outside the latency check. Read
each profile's receipt separately when comparing playback and byte outcomes.
The HTTP rule models a slower origin on loopback.

The initial healthy-cohort targets are p95 first frame within 2,000 ms and a
p95 matched peer-minus-origin difference within 100 ms. The comparison also
tracks regressions in stalls, dropped frames and 4K viewing time, and the
existing 5% minimum per participating viewer in the designated sharing cohorts.
Fewer than 20 complete paired runs per cohort give an observation. Read
`summary.cohorts` in the receipt for paired startup, quality and sharing results.
By default the exit status reports `summary.execution`, which checks whether the
runner completed its playback and measurement work. To require the paired targets
for a chosen mode, run all four regimes with at least 20 repetitions:

```sh
npm run test:playback:qualification -- --repeats 20 --warm-ahead off --origin-media paced --require-paired-gates peer-first-steady-off
```

Use `peer-first-steady-on` to check that mode instead. Each selected profile must
complete execution and pass its applicable startup, quality, sharing and origin
HTTP targets for the chosen mode against origin-only playback. In each sharing
regime, both whole-room and matched-object HTTP body bytes must be lower at the
p95 of the paired differences. Both measurements require all planned pairs.
Every observed whole-room media body remains in that comparison, including
partial downloads and retries. The matched comparison requires valid attribution
for the accepted objects recorded by each viewer. Failed or incomplete targets
appear under `summary.pairedGates`. A loopback result applies to its recorded
fixture and host.

The paired 4K share check compares the candidate with origin-only playback. To
also require an absolute share, set `--min-4k-share` with `--require-paired-gates`
before recording the runs. The fraction must be greater than zero and at most
one. Every viewer in every trial must meet it in both origin-only playback and
the chosen mode. The share uses the complete fixed media-time window from the
first frame and requires the video to be fully in view at Start and capture.
Missing or incomplete observations fail this gate. For a 90% UHD target, use a
30-second window so the observation includes sustained playback after ABR
startup.

```sh
npm run test:playback:qualification -- --repeats 20 --warm-ahead off --origin-media paced --observation-ms 30000 --require-paired-gates peer-first-steady-off --min-4k-share 0.9
```

The receipt records `plan.min4kShare`, and `summary.thresholds` repeats the
validated target. Read `summary.cohorts` for each role's `absoluteFourKShare`
result and `summary.pairedGates` for failures in the two selected arms.

The runtime command writes to `artifacts/playback-runtime-qualification/`. It
runs the real-clock six-MiB cases with committed WASM serially and requires each
unforced case to invoke the first HTTP range loader within 25 ms and assemble
the object from verified peer bytes and exact 206 bodies. Two controls force a
held Worker allocation or a busy callback. Recovery must pass the reduced
first-byte budget to the source loader and finish within the original parent
deadline. Run it while the reference machine
is otherwise idle, preserve each attempt, and report a missed bound even when
fallback succeeds. These timings end at the loader call in a Node fixture.

For release acceptance, use an exact candidate on physical Android and iPhone,
desktop Safari and Firefox, separate networks and TURN over TLS. Compare
complete rooms at matched displayed quality and live-edge lag. Include the
two-hour churn and credential-expiry window and verify recovery through peer,
relay and origin interruptions. Collect origin and TURN provider traffic at
matching boundaries for the whole run, including cancelled transfers, and
record the applicable billing tiers. Compare cost per matched viewer-hour.
Local media counters provide diagnostics for that comparison. See the
[production delivery checklist](PRODUCTION-READINESS.md#delivery-checklist)
and [field test guide](FIELD-TEST.md#collect-comparable-receipts).

### Live audience-delay comparison

Run the paired loopback experiment with two-second live HLS segments, a
consenting donor and a receive-only audience viewer. Both arms use the same
synthetic 720p and 2160p encode and automatic rendition selection. The donor
targets eight seconds behind the live edge in each arm. The audience targets
eight seconds in the control and eleven seconds in the candidate. The two
viewers start together and the arm order reverses in the second repetition.

```sh
npm run test:playback:qualification -- --live-audience-delay --repeats 2 --observation-ms 30000 --warm-ahead off
```

Read `live-audience-delay.json` in the run directory. `summary.execution`
reports whether the harness captured the planned arms. `summary.comparison`
reports achieved live lag, visible 4K share, stalls and drops, verified peer
payload and the change in origin media response bodies across both viewers.
The 30-second window starts at fixture publication, so startup time earns no
4K credit. HTTP counts include bytes in incomplete responses. SDK upload
reservations are reported separately. The loopback measurement covers two
viewers and excludes TURN, internet paths and provider costs.

Version 2 receipts also compare the origin bodies for media objects accepted
in both arms by the same viewer role before the shared cutoff. An object must
match the encoded rendition, sequence and size. The remaining body bytes
include work for objects unique to an arm and requests for unaccepted
objects. Read both the matched and whole-room deltas. A lower matched total
can coexist with higher traffic overall when the delayed player fetches more
media. Version 1 receipts carry only the whole-room comparison.

### Live audience acquisition horizon

In the **Matched live peer egress** workflow, select **audienceHorizon** and
three repetitions. Each pair uses the same encode, consenting donor,
receive-only audience and 10 Mbit/s donor peer-link cap. Both arms target eight
seconds at the donor and eleven at the audience. The control keeps the
player's configured 20/30-second forward buffer limits. The treatment sets
both limits to six seconds at the audience only. Playback uses automatic
rendition selection in each arm.

Read `live-audience-horizon.json`. Harness execution and the comparison
verdict are independent. A positive comparison needs more exact HAVEs at the
SDK's first eligibility check, less media acquired ahead of the audience
playhead, more verified audience bytes, and lower matched and whole-room HTTP
body bytes in each pair. Both roles must preserve visible 4K and comparable
measured live lag. The HAVE counts describe SDK decisions at browser capture.
The HLS acquisition events separately report playhead distance at demand and
the loader's recorded start where available. Each arm's `matchedDemand`
summary reports signed audience-minus-donor demand times by rendition for the
same discontinuity and segment sequence. It includes an object only when both
roles were playing and each recorded one demand. A negative value means the
audience asked first. The summary uses hls.js demand events and leaves
network request timing and donor possession unmeasured. This synthetic run
covers two viewers on direct links with loopback origin and signalling.

### Five-minute capped live comparison

In the **Matched live peer egress** workflow, select **sustainedComparison**
and one or two repetitions. The first pair plays plain hls.js HLS first and
RelaySwarm second. A second pair reverses the order on the same host and
reuses the same encode and Chrome build. Each room uses synthetic 720p and
2160p media, two-second segments, automatic rendition selection, eight-second donor and eleven-second
audience targets, and a calibrated 10 Mbit/s cap on donor peer-link traffic.
RelaySwarm shares from one consenting donor to a receive-only audience.

Open `sustained-comparison/live-engine-comparison.json`. The 300-second window
starts at publication, so startup time earns no UHD credit.
`summary.execution` reports whether every arm produced the required evidence.
Each pair records its own `sustainedOutcome`. The summary passes when every
pair passes. A pair passes when publication and measured lag match,
each seat renders visible 4K for at least 90% of the window with zero stalls,
decoder drops or fatal errors, the audience receives verified peer bytes, and
both matched and whole-room origin body bytes fall. Match lag within one second
at both p50 and p95 for each seat. Whole-room bytes include incomplete
responses. The receipt separately shows the shaper's packet drops. The pairs
measure a synthetic direct path with loopback origin and signalling.
Select **frameDropDiagnostics** to add per-frame timing brackets around any
increase in Chrome's decoder-drop counter. The probe stores up to 16 brackets
per viewer and reports omitted brackets and changes after its last sample.

For encoder qualification, run the same cases with stock FFmpeg and the
in-house build. Give each run a separate results directory and pass the exact
executable with `--ffmpeg /path/to/ffmpeg`. The receipt records the encoder's
version line, executable SHA-256 and encoded media SHA-256. Each encoder
gets a full plain HLS and RelaySwarm comparison on its own output. The public
workflow uses Ubuntu's packaged FFmpeg.

## Changes and measurements

### Peer links and the WebAssembly boundary

| Path | Before | After |
|---|---:|---:|
| Core-backed link moving one 4 MiB object, both ends on one thread | 6.6–9.7 ms | 4.7–5.4 ms |
| Core module memory after two (or four) 4 MiB receives | 29.6 MiB | 17.3 MiB |
| Serving one 4 MiB schema-3 object as 16 piece ranges | 6.6–7.2 ms, 2.5 MiB module memory | 5.2–5.9 ms, 2.2 MiB |
| Multi-holder piece hashing in the core | 8.4–8.7 ms/MiB | 3.7 ms/MiB |
| Final whole-object check of a 4 MiB multi-holder transfer | 35–38 ms | 15–16 ms |

The JavaScript reference link moved the same object in 2.0–2.7 ms before and
after; it was not changed. v0.4.3 already passes only a requested range into
the module when serving; the range row shows the remaining frame copies.

- A link frame is moved, not copied, into the module's result buffer, and a
  resolved object is written into it once. The browser shell reads each event
  out of module memory separately, so a resolved object is copied once into a
  buffer of its exact size instead of copying the frame and then the object.
  The frame format is unchanged, so either module works with either shell.
- A receive whose size the caller expected from a signed commitment reserves
  that size once, on the first byte. A size only the remote declared still
  grows as bytes arrive, so `meta` alone holds no memory.
- The `sha2` crate is compiled at `opt-level = 3` while the rest of the module
  stays at `"z"`. The module grew from 411,690 to 415,896 bytes (152.0 to
  153.4 KB gzip), including the verdict memory below.
- The multi-holder transfer output is copied once, from module memory into its
  own buffer.

### Commitment verification

| Fresh commitment per segment, same stream event | Before | After |
|---|---:|---:|
| JavaScript verifier, author-signed | 3.6–6.1 ms | 1.8–2.0 ms |
| WebAssembly verifier, author-signed | 0.80 ms | 0.51 ms |
| JavaScript verifier, delegate-signed with four revocations | 14.3–15.0 ms | 2.0–2.3 ms |
| WebAssembly verifier, delegate-signed with four revocations | 2.7–2.9 ms | 0.63–0.67 ms |

Both verifiers recheck the unchanged stream event, delegation and every
supplied revocation for every segment. Each now remembers up to 512 Schnorr
signatures it has proved, keyed by the recomputed event hash, public key and
signature. The hash is recomputed on every call, so a changed field is a
different key, and every other check (size bound, kind, tags, times, scope and
revocation matching) still runs on every call. Only proofs are remembered; a
failed signature is checked again. Both verifiers pass all 140 shared vectors
cold and again with every accepted signature remembered.

### Signalling and the native path

- `RelaySwarmSession` derives each peer's NIP-44 conversation key once, in a
  256-entry least-recently-used map cleared by `close()`. Fifty signals to one
  peer took 333 ms before and 162 ms after; the remainder is event signing.
  Signals stay pairwise encrypted.
- `RelayPool` gains `readyOnFirstRelay`. The installed native client uses it,
  so a relay that accepts TCP but never answers no longer holds discovery for
  the whole peer deadline. With one such relay and one healthy relay, a native
  fetch with a 4 s peer deadline completed over HyperDHT in about 0.2 s;
  before, it exhausted the deadline and the peer attempt failed.
- In reconnecting pools, a relay that repeatedly opens and drops its
  WebSocket advances the same capped, jittered backoff as a failed handshake.
  A connection that stays open for 10 seconds restores the initial retry
  interval. Each relay advances independently, so the pool continues using a
  healthy relay during another relay's backoff.
- The native client starts Nostr discovery while the DHT bootstraps, and waits
  for both before dialling.
- The native receiver fills one buffer of the trusted size and hashes as bytes
  arrive, instead of keeping every chunk and joining them. A 16 MiB object in
  1,452-byte reads took 88–94 ms before and 23–24 ms after; in whole frames
  it took 22–24 ms before and 19 ms after, and peak memory is one object, not two.
  The size, chunk budget and digest checks are unchanged.

### Browser loader

Synchronous `load()` time per segment, with every counter identical before
and after:

| Case | Before | After |
|---|---:|---:|
| Shadow mode, unsampled, not serving, 2 MiB / 8 MiB | 1.92 / 3.90 ms | 0.12 / 0.14 ms |
| Peer-first HTTP fallback, not serving, 2 MiB / 8 MiB | 0.68 / 1.90 ms | 0.23 / 0.19 ms |

- Shadow mode copies origin bytes only for a sampled comparison or when
  serving is enabled (`serve: true`), and hashes them only for a sampled
  comparison. With the default 0.25 sample rate and serving off, three in four
  segments previously paid a copy and a SHA-256 they never used.
- Peer-first skips whole-segment copies when serving is not enabled or the
  object is already held. With serving enabled, bytes are still copied and the
  held-segment store decides when it runs, so a load that starts on cellular
  or without allowance and finishes with serving allowed is still held.
- The core-backed neighbour discovery keeps its decoded candidate list until
  a hint or clear changes it. With 64 candidates, `hinted` fell from 123–428 µs
  to 45–52 µs and `choose` from 150–399 µs to 70–78 µs.
- Trace-only clones are skipped when request tracing is off.

### Publisher and demo origin

| Path | Before | After |
|---|---:|---:|
| Catalogue refresh, live, two renditions of 12 segments | 1.1–1.3 ms | 0.8–0.9 ms |
| Catalogue refresh, two renditions of 1,800 segments | 12.8–13.7 ms | 0.9–1.0 ms |
| Commitment, 1,800-segment renditions with cache churn | 31–32 ms | 5.5–6.1 ms |
| 16 / 32 / 64 simultaneous requests for one new segment, limit 8 | 8 / 24 / 56 refused (503) | none refused, one signature |
| Account-allowance reservation at capacity (CPU) | 65 ms | 40 ms |
| Demo page assets, first visit / revalidation | 1.27 MB / 1.27 MB | 385 KB / 0 bytes (304) |
| Demo relay fan-out, 64 clients with two subscriptions | 430 µs per event | 53 µs per event |

- Media playlists are read concurrently, each read sized from its stat size,
  and a refresh whose master and media playlists are byte-identical to the
  previous read returns the previous parse. Every refresh still reads and
  stat-checks every playlist; a playlist with `EXT-X-SKIP` is always parsed,
  because a delta depends on the previous catalogue.
- Identical concurrent commitment requests join the one in flight without
  taking a slot. Each joined caller is then checked against a catalogue read
  and a file stat made after it arrived, as a separate request would be, so a
  context that left the playlist or a replaced segment is refused rather than
  answered from the earlier check. Each caller receives its own copy, and a
  failure reaches every joined caller and is not kept. The demo's
  240-per-10-second request budget is unchanged and still counts joined and
  cached requests.
- Account-allowance validation builds its account and grant indexes once,
  making it linear in the bounded state.
- The demo serves its page, style sheet, client bundle and WebAssembly module
  with Brotli or gzip, a strong ETag per encoding, `cache-control: no-cache`
  and 304 revalidation. Every other route keeps `no-store`, and the security
  headers are sent on 200 and 304 responses.
- The demo relay serialises each event once per fan-out, with byte-identical
  frames, and evicts history without copying it.

## Not changed

These were measured or reviewed and left alone, with the reason.

- Per-chunk link overhead is 5–9 µs in the core-backed link and 2–4 µs in the
  JavaScript link, about 1–2 ms per 4 MiB at both ends.
- Peer selection takes about 2 µs per choice with six links, and scheduler
  ticks about 13 µs.
- Incoming relay events are deduplicated before signature verification, and
  every bounded map in the session and relay pool stays bounded.

## Later changes (25 October 2026)

Measured on the same host against `5ed12be` (main after the changes above),
with in-memory or local-filesystem harnesses rather than a real encoder or
browser.

| Path | Before | After |
|---|---:|---:|
| Encoder playlist rename to republished playlist, both renditions | mean 135 ms, max 216 ms | mean 6 ms, max 28 ms |
| Allowance reservations, 8 at once | 571/s, slowest tenth 16 ms | 2,770/s, 5 ms |
| Allowance reservations, 32 at once | 436/s, slowest tenth 65 ms | 1,985/s, 20 ms |
| Allowance reservations, 64 at once | 399/s, slowest tenth 149 ms | 1,426/s, 56 ms |

- The broadcast publisher watches the current generation's rendition
  directories and publishes when the encoder renames `index.m3u8` into place.
  A new generation wakes it so the watch is in place before the first
  playlist. Events only wake the loop, which rereads and validates the files
  as before; segment events are ignored, events without a filename wake it at
  most every 10 ms, and the 250 ms interval remains the fallback. Blocking
  playlist reloads already watch the published playlists, so they release
  correspondingly sooner. The figures include the harness's own writes.
  `close()` during a publication no longer waits for another interval.
- The allowance ledger still applies operations one at a time in arrival
  order, each on its own copy of the state and checked for cancellation
  before and after it applies. Operations that queue while a write is in
  flight now share the next durable write and its two fsyncs. Once one of
  them has changed the state, every later outcome in the batch, refusals and
  reads included, is held until the write completes and released in arrival
  order; if that write fails, every operation in it is refused and none is
  kept. This host's fsync is fast, so slower storage gains more. A single
  reservation is unchanged.

## Follow-ups

Ranked by expected effect. None is implemented here.

1. Count only signatures, not joined or cached requests, against the demo's
   commitment budget, which otherwise caps a server near 48 viewers.
2. Reduce per-reservation CPU at large ledger states: each operation still
   clones and validates the whole state.
