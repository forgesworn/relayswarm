# RelaySwarm evidence and remaining work

[Documentation](README.md) · [Field-test guide](FIELD-TEST.md) ·
[Changelog](../CHANGELOG.md) · [Earlier evidence](STATUS-HISTORY.md)

The summary below is the 3 December 2026 snapshot. The dated sections list
their own sources, newest first. Evidence up to the v0.2.1
prerelease of 21 October 2026, including failures recorded then, is in
[earlier evidence](STATUS-HISTORY.md).

## Current position

| Area | Position on 3 December 2026 |
|---|---|
| Latest release | [v0.4.5](https://github.com/forgesworn/relayswarm/releases/tag/v0.4.5), an experimental GitHub prerelease of 3 December 2026: the [v0.4.4](https://github.com/forgesworn/relayswarm/releases/tag/v0.4.4) source of 24 October 2026 with only the `ws` 8.23.1 security pin, cut from the v0.4.4 tag and not from main ([release evidence](#v045-security-maintenance-prerelease-3-december-2026)). The [changelog](../CHANGELOG.md#v045-3-december-2026) records the pin and the [v0.4.4 source changes](../CHANGELOG.md#v044-24-october-2026); the [installation guide](GETTING-STARTED.md) lists its JavaScript/WASM and native assets and checksums. The npm registry is unpublished. |
| Unreleased on main | Changes merged after the v0.4.4 tag are listed under [Unreleased](../CHANGELOG.md#unreleased); neither v0.4.4 nor v0.4.5 assets contain them. v0.4.5 adds only the `ws` pin, which main also has. The last loader behaviour change merged on 1 November 2026. Since then main has taken documentation, failure-only test diagnostics, the non-gating [real-clock CI partition](#optional-real-clock-admission-ci-partition-2-december-2026) and, on 2 December, the `ws` 8.23.1 pin for a high-severity advisory affecting the Node native client and demo relay. |
| Latest field results | Private two-viewer M4 LAN runs of the deployed public page on 31 October and 1 November 2026: with `steadyPeerWindow` off on loader source `9a7437d` (PR 60), then with it on on `6e05101` (PR 63), which is still the loader source on main. Their results are kept in a private packet and are not published here. The latest published field results are private two-viewer M4 runs on 30 October 2026. Two were on source first merged in PR 57: a [4K startup failure](#current-private-4k-startup-failure-30-october-2026), RED, and a [LAN result](#private-lan-two-viewer-field-result-for-the-size-aware-build-30-october-2026) in which both viewers played 340 s with no stalls or dropped frames but the leader accepted 1.91% of its media from peers, RED against the unchanged 5% per-viewer criterion. A later run the same day of an unmerged frontier-aware election candidate also played cleanly but lowered accepted peer bytes (2.87% and 3.87%); it is recorded only on the parked [draft PR 59](https://github.com/forgesworn/relayswarm/pull/59), which notes that the two viewers started level rather than leader-ahead and that the driver cannot yet choose that regime. Later that day a run on PR 60's merge with a synthetic slow first read [started and played cleanly](#unreleased-startup-reservoir-release-at-capacity-and-in-the-late-window-30-october-2026), and its two viewers accepted 1.44% and 5.64% of their media from peers. None of the runs in this row is public-network, NAT, TLS relay route or physical-device evidence. |
| Field status of unreleased loader changes | The [startup reservoir release rules](#unreleased-startup-reservoir-release-at-capacity-and-in-the-late-window-30-october-2026) (PR 60) have the published 30 October reading and are in every unpublished run above. The opt-in [steady peer window](#unreleased-steady-peer-window-31-october-2026) (PRs 62 and 63) has only the unpublished 1 November runs with the option on. Both are unit-tested; neither is field-qualified. |
| Open acceptance gates | Physical-device and public-NAT trials, including independent-client acceptance; an independently operated public TURN-over-TLS route (at the 30 October reading, the deployed public page had no credential issuer or TURN route configured); sustained operation; broad internet scheduling and cost evidence; a full Sybil suite; an accepted NIP. See [Privacy and limits](../README.md#privacy-and-limits) and the [field gates](FIELD-TEST.md). |

## Native Sapflow playback (9 December 2026)

Sapflow is the project's native Rust engine for live ingest and HLS packaging
of already-encoded H.264/AAC. The qualification harness sends an encoded
stream over RTMP with Sapflow's Rust sender, mirrors complete fMP4 segments
and plays them through RelaySwarm in Chrome. Stock FFmpeg packages the same
compressed input in the reference trials. The broadcaster experiment exposes
Sapflow as an [opt-in source](BROADCASTING.md#native-sapflow-source). The default
supervised broadcaster uses FFmpeg for rendition encoding.

### Native broadcaster comparison

On Ubuntu loopback, Sapflow `4518a19` and stock FFmpeg 6.1.1 packaged the same
pinned 720p H.264/AAC input. RelaySwarm's publisher served matching opening
AVC packet sequences, authenticated whole fMP4 segments and returned exact
HTTP 206 ranges in both arms. The native path handed the waiting page over to
the player on the same port. Chrome 159 decoded video and audio on both arms
with zero stalls, dropped frames or fatal errors during the initial two seconds
of playback. The first visible frames appeared in 78 ms for Sapflow and 63 ms
for stock FFmpeg in this single trial.

After the native sender was stopped for 3.98 seconds, RelaySwarm still served
the last signed segment. The publisher kept its identity while advancing from
sequence 11 to 12 with a new discontinuity. Chrome fetched the signed new
segment and continued decoding video and audio. Chrome reported one stall
during recovery and zero dropped frames or fatal errors. The trial covers one
pre-encoded rendition, with native RTMP input on Sapflow and a paced file on
FFmpeg. The receipt records the input and executable SHA-256 values.
[Passing broadcaster receipt](https://github.com/forgesworn/relayswarm/actions/runs/48390067607/artifacts/16329706726)

A repeat with the visible frame probe recorded a 2.50 s frame gap across
the native sender reconnect, with 1.45 s of that gap before restarting
the sender and 1.05 s afterwards. An initial comparison of four- and
seven-second targets on the same runner paused the producer process.
The stock FFmpeg arm recorded one 250 ms frame gap at four seconds and
zero stalls at seven. The native sender hit an interrupted system call
after the pause in one arm, and playback recovery timed out in the other.
The native pair failed the trial.
[Reconnect timing and initial buffer receipts](https://github.com/forgesworn/relayswarm/actions/runs/48391568994/artifacts/16330140078)

The follow-up used the same native RTMP sender for both packagers. A
loopback relay held sender-to-receiver bytes for 3.90 s while preserving the
connection. The signed public playlist stopped advancing for 3.96–4.16 s.
Each target ran once per packager on a fresh 720p stream. All four players
recovered with zero dropped frames or fatal errors.

| Packager | 4 s target, playable media ahead | 4 s target, longest frame gap | 7 s target, playable media ahead | 7 s target, longest frame gap |
|----------|----------------------------------:|------------------------------:|----------------------------------:|------------------------------:|
| Sapflow | 3.97 s | 200 ms | 6.98 s | 67 ms |
| Stock FFmpeg | 3.99 s | 217 ms | 6.98 s | 67 ms |

Each four-second arm recorded one stall. Both seven-second arms recorded
zero stalls and added 2.98–3.00 s of measured live lag. In the separate native
sender-restart test on the same runner, a 2.75 s frame gap remained at the
default live target. The broadcaster experiment keeps its existing defaults.
[Paired RTMP hold and reconnect receipts](https://github.com/forgesworn/relayswarm/actions/runs/48393178084/artifacts/16329583488)

The first hosted trial verified both producers' opening signed objects and
exact byte ranges. The browser check timed out on both arms with the smaller
test viewport, before exercising sender reconnect.
[Initial broadcaster receipt](https://github.com/forgesworn/relayswarm/actions/runs/48389275057/artifacts/16328250697)

At the eight-second live target, a 30-second synthetic 720p Chrome run on
Ubuntu recorded 12,946,652 B of HTTP media response bodies in the HTTP-only
room and 10,915,036 B in the equivalent peer-first room (15.7% less).
Across the sender reconnect, the corresponding totals were 11,513,484 B and
9,939,259 B (13.7% less). The reductions came from the receiver and belonged
entirely to complete segments accepted by both viewers of the corresponding
role. All four viewers decoded video and audio from the new continuity
after the 3.9-second sender outage.

Both cases had zero stalls and fatal errors, with five dropped frames across
the four steady viewers and four across the reconnect viewers. The drops
occurred in both rooms on the initial media object within 0.61 seconds of
startup. The strict playback gate failed. These runs held the live target
constant while comparing delivery modes.
[Hosted Sapflow receipts](https://github.com/forgesworn/relayswarm/actions/runs/48285201671/artifacts/16272949177)

In a separate four-trial test, the 11-second receiver target added 2.87–2.99 s
of observed median lag across the peer-first and HTTP-only rooms. The donors
stayed at the eight-second target. The peer-first rooms fetched 527,911 B and
593,447 B more from origin in the two matched comparisons. The three earlier
segments accounted for 527,911 B in each room. For media accepted at both
targets, the changes were 0 B and 65,536 B more. The two HTTP-only comparisons
had the same extra early segments and no change on matched media. All 16
viewer windows had zero stalls and fatal errors. The only two dropped frames
occurred on the donors in the final eight-second trial, one in each room,
roughly half a second after playback was requested. The strict playback and
origin-saving gates both failed.
[Hosted Sapflow delay receipts](https://github.com/forgesworn/relayswarm/actions/runs/48286642629/artifacts/16275735073)

The inspected init and sequences 16–18 matched the SHA-256 values in all four
hosted receipts. Each segment began with a video IDR, and decode and
presentation timestamps were continuous across the three segments on both
tracks. The two AAC packets added by the fixture filled the original audio
gap in sequence 17. The two donors had over 8.75 s buffered when each dropped
one frame on that sequence. All four 11-second receivers reached the exact
same sequence about 3.37 s after their first playback request and rendered it
with zero drops. The cause of the cold-start drops remains open.

### Concurrent Linux startup

On Ubuntu x64 with Chrome 159.0.8154.58, origin-only Sapflow playback
started one, four, four and one viewers at the eight-second live target.
Both single-viewer trials passed. Five of the eight simultaneous viewers
dropped one frame each, 117–267 ms after first render, with at least 7.77 s
buffered. All ten viewers rendered the same sequence 17 object with zero
stalls, fatal errors or incomplete media fetches. The result reproduces the
startup drop with peer delivery disabled.
[Hosted startup receipts](https://github.com/forgesworn/relayswarm/actions/runs/48290538074/artifacts/16277567696)

### Matched Sapflow and stock FFmpeg startup

On macOS arm64, Chrome 158.0.8127.108 ran four 30-second HTTP-only trials
in Sapflow, stock FFmpeg, stock FFmpeg, Sapflow order. Each started four
viewers at the eight-second live target using the same pinned 720p H.264/AAC
input. Sapflow was built from `4518a19` as in the hosted workflow, and the
stock reference was Homebrew FFmpeg 8.0.1. All 16 viewer windows passed the
strict playback gate with zero dropped frames, stalls or fatal errors.

Every viewer accepted and rendered sequence 17 with the same first H.264
packet, the source keyframe at 10.000 s. The first rendered media positions
were 16.012 s with Sapflow and 16.011166 s with FFmpeg. First frames appeared
in 240–349 ms for Sapflow and 236–347 ms for stock FFmpeg. These are local
loopback results at one rendition. The earlier hosted Linux startup failure
remains open.
[Measured playback source](https://github.com/forgesworn/relayswarm/commit/82b27223444b5de635a09c8d8309440fdc41f8ee)

### Linux stock FFmpeg startup control

The same-runner Sapflow, stock Ubuntu FFmpeg 6.1.1, FFmpeg, Sapflow trials
used four simultaneous origin-only viewers each. Both Sapflow trials passed
with zero drops. Four stock FFmpeg viewers each dropped one frame on
sequence 17, 133–267 ms after first render, with at least 6.91 s buffered.
All 16 viewers stayed visible with zero stalls, fatal errors or failed media
requests. All 16 accepted sequence 17. The first rendered video packet was
attributed in 15 windows, including all four that dropped a frame, and
matched the same source keyframe. One clean FFmpeg viewer lacked an
attributed first rendered fragment, leaving the full comparison incomplete.
The concurrent startup drop can occur on either packager.
[Hosted stock comparison receipts](https://github.com/forgesworn/relayswarm/actions/runs/48293974194/artifacts/16279813315)

A repeat under the same workload attributed the first rendered packet to the
same source keyframe in all 16 windows. Sapflow dropped 6 and 11 frames in its trials.
Stock FFmpeg dropped 10 and 8. Thirty-three of the 35 drops were on sequence
17, 133–483 ms after first render. The other two were on sequences 22 and 45.
The browser had at least 6.87 s buffered at every drop bracket and reported
zero stalls, fatal errors or failed media requests. Both packagers failed the
strict playback gate with peer delivery disabled.
Chrome's Long Tasks observer recorded zero entries in all 32 viewer windows
across the two comparisons, including at every bracketed drop.
[Matched hosted receipts](https://github.com/forgesworn/relayswarm/actions/runs/48295712468/artifacts/16279829515)

On 10 December at `721359e`, Ubuntu x64 Chrome 159 repeated the matched
720p loopback comparison in separate four-viewer and one-viewer blocks,
in that order.
Both packagers started on the same source video packet at each viewer count.
First rendered media positions matched within 0.811 ms. The four single-viewer
windows passed with zero drops and first frames in 84–93 ms. In the 16
four-viewer windows, Sapflow dropped 15 frames and stock FFmpeg dropped 17.
All 20 windows had zero stalls or fatal errors. The workflow failed strict
playback in the four-viewer block. The fixed block order leaves a possible
runner effect in the comparison across viewer counts.
[Hosted one- and four-viewer startup receipts](https://github.com/forgesworn/relayswarm/actions/runs/48472124051/artifacts/16367320212)

### Chrome transmux worker comparison

Each packager ran two four-viewer origin-only starts with the hls.js worker
enabled and two with it disabled. Chrome created the worker in all 16 enabled
windows and none of the 16 disabled windows. Sapflow dropped zero frames with
the worker and one with it disabled. Stock FFmpeg dropped five and three
respectively. All nine drops occurred in the opening segment, 331–449 ms
after Start with more than 7.7 s buffered. Across all windows the first
rendered positions were within 0.811 ms of each other, and all viewers had
zero stalls or fatal errors. Stock FFmpeg reproduced the drop in both
settings. The small Sapflow sample leaves the effect of the worker uncertain.
[Hosted worker comparison receipts](https://github.com/forgesworn/relayswarm/actions/runs/48297584959/artifacts/16282685453)

### Browser process comparison

A macOS arm64 smoke test used stock FFmpeg 8.0.1 and Chrome 158.0.8127.108.
The four viewers shared one Chrome browser process in the first trial and
used four distinct processes in the second. All eight viewers started the
same media object at the same position with the worker enabled. There were
zero stalls and fatal errors. The shared trial had zero drops. One viewer in
the separate-process trial dropped one frame 850 ms after first render on
the opening segment with 9.20 s buffered. This was one trial per setting on
macOS.

The matched Ubuntu x64 comparison at `187b7be` ran two four-viewer trials
per packager and process setting in Chrome 159.0.8154.58. All 32 viewers
created the hls.js transmux worker and rendered the same opening keyed video
packet. One shared-process Sapflow viewer dropped one frame, 183 ms after
first render with 7.85 s buffered. The other Sapflow viewers and all stock
FFmpeg 6.1.1 viewers had zero drops. All 32 viewers had zero stalls and fatal
errors. The 42.969 ms first-render position spread in the FFmpeg trials
exceeded the 41.667 ms comparability limit. The comparison failed both the
strict playback and comparability gates and leaves the effect of browser
process separation unresolved.
[Hosted browser process receipts](https://github.com/forgesworn/relayswarm/actions/runs/48300407870/artifacts/16284921126)

### Five-minute Sapflow and stock FFmpeg delivery

On Ubuntu x64, Chrome 159.0.8154.58 played four 300-second trials in Sapflow,
stock FFmpeg 6.1.1, stock FFmpeg, Sapflow order. In each trial the two rooms
accepted the same 308 media objects per viewer role at the eight-second live
target. Peer-first fetched 19,061,019 B and 19,131,084 B less from origin in
the Sapflow trials (18.13% and 18.20%). The FFmpeg trials saved 18,989,562 B
and 19,174,364 B (18.17% and 18.35%). All savings came from the receivers.
The matched-media and whole-window reductions were equal in each trial.

All 16 viewer windows played at 720p with zero stalls or fatal errors.
They dropped 51 frames across both room modes, 44 on the opening segment.
Every viewer accepted sequence 17. For 14 viewers the first rendered fragment
started with the same source keyframe. One viewer under each packager lacked
that render witness, and the 43 ms start-position spread in the attributed
windows exceeded the one-frame tolerance of 41.7 ms. The origin accounting
was complete. Both packagers failed strict playback.
[Hosted five-minute receipts](https://github.com/forgesworn/relayswarm/actions/runs/48294999476/artifacts/16281512066)

On macOS arm64, stock FFmpeg 8.0.1 and Chrome 158.0.8127.108 passed the
300-second synthetic 720p trial with zero drops, stalls or fatal errors
across all four viewers. Each role accepted the same 308 objects in both
rooms. Peer-first fetched 84,606,613 B from origin for the common media,
down from 104,491,400 B (19.0%). Requests outside that common set totalled
2,638 B in each room. The saving came from the receiver, whose median live
lag was 8.86 s in peer-first and 8.89 s in HTTP-only. All first rendered
fragments were attributed to the same source keyframe. This is a single
local run of the stock reference.
[Measured playback source](https://github.com/forgesworn/relayswarm/commit/e9db3f184fad2eeaaaca4d60418b855f11fcfb1b)

### Measured peer probes with matched UHD input

On Ubuntu x64, four 30-second Chrome 159.0.8154.58 trials at `0400bfe` used
the same 3840×2160 H.264/AAC input with two-second segments. Sapflow
`4518a19` ran with the probe off then on, and stock FFmpeg 6.1.1 ran on then
off. All viewers rendered the same source key packet for their role. Each
pair had 35 common accepted objects across its donor and audience. Both arms
used eight- and eleven-second live targets for those roles, a 1,250,000 B/s
donor upload cap and a 3,700,000 B/s Chrome pacing rule for audience HTTP
media. Chrome measured the pacing rule in every audience window.

The audience buffer left too little peer time at 11 of 12 buffered entries
in each trial. All four trials reached one exclusive-origin transfer start.
The widened probe was never proposed, and no verified peer bytes reached an
accepted object by the observation cutoff. Origin bodies for common accepted
media stayed identical within each pair. With the probe on, the total window
used 288,152 B more under Sapflow and 54,000 B less under FFmpeg, entirely
outside common accepted media.

Each audience stalled once for 732–756 ms. Sapflow recorded 129 dropped
frames with the probe off, including 128 in one donor window, and zero with
it on. FFmpeg recorded seven with it off and three with it on. There were
zero fatal errors. The strict playback and probe benefit gates failed. The
feature remains opt-in.
[Hosted UHD source, playback and trace receipts](https://github.com/forgesworn/relayswarm/actions/runs/48305447959/artifacts/16285647316)

### UHD startup at the playable segment boundary

On Ubuntu x64, four 30-second Chrome 159.0.8154.58 trials at `5dd85b8`
compared the default startup with starting at the first playable frame of the
same two-second segment. Sapflow `4518a19` and stock FFmpeg 6.1.1 packaged the
same 3840×2160 H.264/AAC input. The audience kept its eleven-second live
target and 3,700,000 B/s HTTP pacing rule. The first key packet, first
segment digest and first-origin pacing matched within each pair.

| Packager | Playable buffer at first frame | Time to first frame | Opening stall | Change in median audience lag |
|---|---:|---:|---:|---:|
| Sapflow | 0.99 → 2.01 s | 2.04 → 1.92 s | 725 → 0 ms | +0.19 s |
| Stock FFmpeg | 1.00 → 2.00 s | 2.10 → 1.91 s | 751 → 0 ms | +0.26 s |

Both Sapflow viewers passed the strict playback gate with the boundary
setting on. The stock FFmpeg audience dropped 18 frames with it on, so the
paired strict gate failed even though both opening stalls cleared. All four
trials had zero fatal playback errors. The boundary setting is exercised by
the qualification harness.
[Hosted UHD startup receipts](https://github.com/forgesworn/relayswarm/actions/runs/48308585236/artifacts/16286722849)

At `a13739e`, a second matched Ubuntu run captured native Chrome media
events in each viewer process. Both boundary-on trials passed the strict
playback gate. The default Sapflow and stock FFmpeg audiences stalled for
735 and 739 ms respectively. Starting at the boundary removed both stalls,
brought the first frame forward by 127–142 ms and added 0.16–0.18 s to
median audience lag. Among common accepted media, Sapflow used the same
origin bytes and the stock FFmpeg audience fetched 458,752 B less in this
run.

The earlier 18-frame stock FFmpeg burst did not recur. The native renderer
reported six drops in the Sapflow control donor, with 5.92–9.73 s playable
at the observed drops, and two in the stock FFmpeg control audience at its
opening stall. The Linux trace showed the adjacent frames selected and
submitted, and recorded only 1× playback. Decoder output times for those
frames were unavailable. That run set the option through the harness.
[Hosted UHD native trace receipts](https://github.com/forgesworn/relayswarm/actions/runs/48311414896/artifacts/16290566449)

At `d520622`, all eight starts used a trusted click and synchronous
`video.play()`. The stock FFmpeg audience gained 1.00 s of playable buffer,
rendered its first frame 251 ms sooner and cleared a 743 ms opening stall.
Its median lag increased by 0.26 s. The candidate donor dropped one frame
and the candidate audience dropped 101, so strict playback failed.

The first player implementation required a declared resolution. Sapflow
`4518a19` advertises its video codec in the master playlist and omits the
resolution, so the option left the Sapflow audience at its default start
position. Both Sapflow arms stalled at the opening segment boundary. The
player now accepts either a video codec or a declared height as evidence of
the single video rendition.
[Hosted normal Start receipts](https://github.com/forgesworn/relayswarm/actions/runs/48316186263/artifacts/16291977654)

At `102ab98`, the corrected player passed the paired gate with Sapflow
`4518a19` and stock Ubuntu FFmpeg 6.1.1. Both audiences used trusted Start,
activated the opt-in on the exact first accepted segment and retired it
when that segment became playable. The two packagers used the same
compressed UHD source and the same fixed-rendition geometry as above.
Within each pair, the paced GET for the exact first segment was identified
and its duration matched within 27 ms.

| Packager | Buffer at first frame | First frame after Start | Opening stall | Change in median audience lag |
|---|---:|---:|---:|---:|
| Sapflow | 0.99 → 2.01 s | 2.10 → 1.86 s | 750 → 0 ms | +0.06 s |
| Stock FFmpeg | 1.00 → 2.00 s | 2.05 → 1.90 s | 726 → 0 ms | +0.19 s |

All four opt-in viewer windows had zero dropped frames, stalls or fatal
errors in Chrome 159.0.8154.58 on Ubuntu x64. The 101-frame stock FFmpeg
burst from the previous run did not recur, leaving its cause unresolved.
Origin bytes for the 16 audience media objects accepted in both arms were
identical within each packager. The option remains experimental and off by
default. Adaptive, physical-device and public-network playback were outside
this comparison.
[Hosted corrected Start and frame trace receipts](https://github.com/forgesworn/relayswarm/actions/runs/48317632851/artifacts/16292109309)

At `54573bb`, the same fixed-rendition test reproduced the Sapflow gain.
Starting at the segment boundary moved its audience first frame from
2.24 s to 2.01 s, gave it 2.01 s of forward buffer at the first frame and
removed a 736 ms opening stall. Both Sapflow viewers had zero drops, stalls
and fatal errors with the option on. Stock FFmpeg also removed its 713 ms
opening stall and moved the audience first frame from 2.29 s to 2.03 s.
Its donor failed the strict gate with 136 dropped frames between 2.55 s
and 16.25 s after Start. The first bracket had 7.89 s of playable media
ahead and the donor recorded no stalls. In each two-second interval from
four to 16 seconds, both viewers had 60 compositor updates and 60 renderer
returns. The donor's renderer selected 40 unique frame timestamps per
interval and its compositor received 40 new frames. The audience selected
and received 60. The trace has no software-decoder output events for that
window, leaving frame readiness at each selection deadline unresolved.
[Hosted UHD replay and native traces](https://github.com/forgesworn/relayswarm/actions/runs/48321287862/artifacts/16295160050)

### UHD Chrome process comparison

At `6a6b0ed`, Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1 each
packaged the same compressed 3840×2160 source for two shared-process and
two separate-process Chrome trials in reversed order. Every 30-second
trial used one donor and one paced audience viewer. The audience used
segment-boundary startup throughout. All four pairs matched the opening
source packet, media bytes within each packager, first-frame position and
HTTP pacing. All 16 windows stayed visible and supplied complete native
traces, with zero stalls and fatal errors.

| Packager | Shared Chrome drops, first / second | Separate Chrome drops, first / second |
|---|---:|---:|
| Sapflow | 12 / 0 | 0 / 5 |
| Stock FFmpeg | 44 / 1 | 27 / 18 |

Counts are total dropped frames across both viewers in each trial. Every
Sapflow audience window had zero drops. In the five trials with donor
drops, the first native drop came 0.58–1.30 s after the donor's Start.
The donor had 3.91–9.53 s of playable media at its first drop bracket.
Each first drop fell during the audience's first paced HTTP media GET,
before the audience accepted its first fragment or started playback.
Chrome reported drops in both process configurations, so separation
alone did not clear the gate. The native traces did not include decoder
output events. This remains a hosted Chrome loopback comparison.
[Hosted UHD process comparison](https://github.com/forgesworn/relayswarm/actions/runs/48326783681/artifacts/16297811832)

### Frozen UHD playback in Chrome

At `1bc4b19`, Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1
packaged the same encoded UHD input. The frozen clip opened on the same
source key packet as the earlier live donor. Chrome 159.0.8154.58 on
Ubuntu x64 appended and primed the exact packaged fragments directly in
Media Source Extensions before the timer started. Each packager ran
two one-player and two two-player trials for 20 seconds in reversed order.
Chrome selected its software FFmpeg decoder in every active player. Media
HTTP traffic was zero during all eight playback windows.

Sapflow had zero drops, waits and media errors across its six active
viewer windows. Stock FFmpeg had five clean viewer windows and one
two-player viewer with 174 drops. The first stock drop was 0.64 s after
Start with 23.42 s still buffered. Chrome's native trace counted all
174 drops inside the window while its compositor continued ticking about
every 33 ms. The other stock two-player trial played cleanly. Native
decoder-output events remain unavailable, leaving the cause of the render
misses open.

The hosted report originally rejected the affected viewer's exposure
because it presented fewer than 450 frames. Replaying the full receipts
with that threshold in the playback-quality gate verified exposure in
all eight trials and still failed strict playback. This control demonstrates
that Chrome can exhibit the drop pattern with prebuffered media and zero
concurrent media requests. The cause of the earlier live donor drops and
physical-device playback remain open.
[Hosted frozen UHD receipts](https://github.com/forgesworn/relayswarm/actions/runs/48331038578/artifacts/16300426256)

At `d1e72b9`, the same packager and Chrome builds ran the frozen test with a
fresh encoded input shared by both packagers. All eight captures retained
complete traces with zero media requests during playback. The trace added
video decoder reads, demuxer reads, decoder input timestamps and compositor
submission spans. The software decoder path still lacked timestamps for
individual frames entering the renderer queue, so the capture cannot time
the arrival of a skipped frame against its selection deadline.

All six Sapflow viewers met the strict playback gate. One stock FFmpeg
audience recorded one browser and native drop at startup, with 23.91 s
buffered. The trace skipped the 8.087955 s frame timestamp as the
compositor's selection windows changed from about 16.7 ms to 33.2 ms.
The concurrent donor selected and submitted that timestamp. The audience's
604 render calls selected 598 distinct timestamps, 597 of which had
matching compositor frames and submission attempts. A separate stock
FFmpeg viewer sampled 0.1 ms before the required cutoff and failed the
exposure gate despite zero drops. Both gates stayed red for the full run.
At `ce2271a`, the harness began waiting for the cutoff on the page clock
used by the playback witness.
[Hosted decoder and frame-selection traces](https://github.com/forgesworn/relayswarm/actions/runs/48455539179/artifacts/16358684807)

The `ce2271a` repeat used another shared encoded source with identical
packager and Chrome binaries. All 12 active viewers sampled 0.30–1.00 ms
after their cutoff. All eight trials passed strict playback, with zero
drops, stalls, media errors, playback media requests or reported trace loss.
This was prebuffered playback for 20 seconds per trial. The
five-minute advancing adaptive playback gate remained red.
[Passing browser-clock repeat](https://github.com/forgesworn/relayswarm/actions/runs/48456663999/artifacts/16359267019)

At `3d19a6f`, Chrome 159.0.8154.58 ran eight 20-second frozen UHD rooms
with two active players each. The same Sapflow and stock FFmpeg binaries
packaged one fresh encoded input. Each packager ran two reversed-order
pairs with the same media and start positions. Chrome's command-line
readback verified the single treatment change, disabling
`OnBeginFrameThrottleVideo`. All 16 traces were complete and recorded zero
media bytes fetched during playback.

Disabling the feature changed the steady compositor selection window
from about 33.3 ms to 16.7 ms for every player. Each player still selected
570–571 distinct frame timestamps over the 19 steady seconds. Both
settings recorded zero browser and native drops, stalls or media errors.
The intervention verified the cadence change. The clean controls leave
its effect on the earlier drop bursts open.
[Paired Chrome cadence traces](https://github.com/forgesworn/relayswarm/actions/runs/48458539228/artifacts/16360574419)

### Live UHD with the audience player idle

At `eeecb5b`, Linux Chrome ran eight 30-second windows with one live donor
and a second ready tab in the same browser process. The second tab started
no player. It either issued no media request or downloaded the original
opening sequence 9 object using the same 10 ms and 3.7 MB/s pacing. This
control used the full segment alone. Each packager ran both orders and the
donor opened on sequence 11 with the same source key packet and packaged
object bytes as in the two-viewer process comparison.

| Packager | Idle tab drops, first / second | Fetch-only tab drops, first / second |
|---|---:|---:|
| Sapflow `4518a19` | 1 / 0 | 0 / 0 |
| Stock Ubuntu FFmpeg 6.1.1 | 0 / 0 | 3 / 81 |

All four pairs matched exposure. Both stock fetch trials first dropped a
frame while the second tab was still receiving the body, 0.41 and 0.78 s
after donor Start. Another 82 stock drops occurred after the request had
finished. In the 81-drop trial, 76 occurred from seconds 22 through 29.
Sapflow's idle-control drop occurred at 14.48 s. Native counts matched
the donor's playback counter in all eight windows. All had zero stalls
and fatal errors, and first frames appeared in 229–280 ms.

Linux CI failed the strict zero-drop gate. The matched stock results
reproduce a live drop with one decoder and the extra request. The late
burst and the earlier frozen-playback failure leave the render-cadence
cause open. The control covers one added request in hosted loopback.
[Hosted standby-tab receipts](https://github.com/forgesworn/relayswarm/actions/runs/48334386273/artifacts/16300233206)

### Three extra seconds on advancing adaptive playback

On Ubuntu x64 with Chrome 159.0.8154.58, Sapflow `4518a19` and stock
Ubuntu FFmpeg 6.1.1 packaged the same encoded 720p and 2160p inputs into
independently verified fMP4 fixtures. The browser replayed each fixture as
advancing HLS over loopback. For each packager, the 8- and 11-second audience
targets ran twice in reversed order, with a fixed six-second audience
forward buffer, an eight-second donor and a 1,250,000 B/s donor upload cap.

The 11-second setting added 2.98–3.07 s of median audience lag. All 16
30-second viewer windows passed the strict playback gate, with zero drops,
stalls or media errors and 92.39–96.00% of the window at UHD. Every viewer
started at 720p and moved to 2160p on Auto.

| Packager | Whole-room origin change per pair | Origin change for the same accepted objects per pair |
|----------|-----------------------------------|-----------------------------------------------------|
| Sapflow | 6,437,843 B more | 229,376 B less (0.110%) |
| Stock FFmpeg | 6,550,019 B more | 114,688 B less (0.055%) |

The donor's origin bytes and request count stayed the same within each pair.
The delayed audience started at sequence 9 instead of 11, accepted one
additional UHD segment and made 21 origin media requests instead of 20. That
shift added about 6.67 MB of origin traffic per pair outside the common
accepted objects. The delayed audiences received 193,142–246,210 fewer
verified peer bytes in the two Sapflow pairs. With stock FFmpeg, the audience
received 1,785,474 fewer in one repeat and 1,231,243 more in the other.
The whole-room savings gate failed in every pair. The archive records the
tool identities, segment hashes and browser receipts.
[Hosted adaptive delay receipts](https://github.com/forgesworn/relayswarm/actions/runs/48338591400/artifacts/16303096748)

### Capped peer delivery at the eight-second live target

At `bc54cfe`, Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1 packaged the
same encoded 720p and 2160p inputs for advancing HLS playback. Both viewers
used an eight-second live target with Auto quality selection. Each packager
ran two 30-second pairs of plain HLS and RelaySwarm in reversed order on
Ubuntu x64 with Chrome 159.0.8154.58. The audience forward buffer was six
seconds. A calibrated 10 Mbit/s egress limit applied to the donor's peer link.

| Packager | Plain HLS room origin | RelaySwarm room origin | Saved per pair |
|----------|----------------------:|-----------------------:|---------------:|
| Sapflow | 216,186,944 B | 214,696,000 B | 1,490,944 B (0.69%) |
| Stock FFmpeg | 216,097,232 B | 214,606,288 B | 1,490,944 B (0.69%) |

Both repeats produced the same counts for each packager. Each viewer role
accepted 18 common media objects per pair. The saving came entirely from
the audience, which verified 1,490,944 peer bytes across UHD sequences
15–28 in every pair. Savings on those common objects matched the whole-room
savings. The audience used 1.38% less origin traffic on either packager.

All 56 steady UHD loads found a holder at entry with a 1,500 ms initial
peer budget. Each received one signed 96 or 112 KiB piece in 78–151 ms.
Ten larger follow-up requests were cancelled 55–87 ms after they started,
with more than 1.5 s left at dispatch. Those follow-ups supplied zero
verified pieces. Each affected segment completed with its original
HTTP complement.

All 16 viewer windows passed the strict playback gate, with zero dropped
frames, stalls or media errors and 92.27–92.55% of the window at UHD. The
8-second profile therefore passed the two-viewer loopback playback and
origin-savings gates on both packagers. The archive includes the calibration,
Chrome executable hashes, packager identities and raw browser receipts.
[Hosted capped adaptive delivery receipts](https://github.com/forgesworn/relayswarm/actions/runs/48342686516/artifacts/16305675919)

### Wider first peer range at the eight-second live target

At `18d57ad`, the qualification build let the audience request two to four
signed pieces in its first peer request after recent verified transfers
from the same holder. The complementary origin range started immediately.
Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1 packaged the same encoded
inputs as in the capped comparison. Each packager ran two 30-second repeats
with the wider range enabled and two with it disabled, each with its own
plain HLS reference. The live target, forward buffer and calibrated donor
cap stayed at eight seconds, six seconds and 10 Mbit/s respectively.

All 16 rooms completed. Across 32 viewer windows there were zero stalls or
fatal media errors. One Sapflow donor dropped two frames with the option
disabled. With the option enabled, one Sapflow audience spent 86.61% of the
window at 2160p, below the 90% gate and down from 92.33% in the corresponding
disabled run. The audience also accepted fewer common media objects in
both Sapflow repeats (15 and 14 versus 18) and the first FFmpeg repeat
(17 versus 18). Those three comparisons failed the common-media check.

The trace recorded one completed four-piece first request in the first
Sapflow repeat and in each FFmpeg repeat. The second Sapflow repeat never
issued an experimental first request. Its ordinary scheduler learned a
rate and widened subsequent ranges on its own. In all four enabled
repeats, the ordinary scheduler subsequently delivered 1.38–1.97 MB from
peers per affected segment, with combined peer and origin transfers taking
1.66–1.80 s for two-second media objects. Both enabled Sapflow audiences
switched back to 720p for late segment requests.

In the comparable second FFmpeg repeat, the audience accepted the same 18
common objects across all four rooms and verified 6,701,056 B from its peer
with the option enabled, up from 1,490,944 B. The room saved an additional
5,210,112 B of origin traffic, all on those same objects, and all four
viewers passed the strict playback gate. The paired qualification failed
overall. The wider request remains an experiment restricted to the
qualification build.
[Hosted wider-range receipts](https://github.com/forgesworn/relayswarm/actions/runs/48347028105/artifacts/16305654341)

### Shorter peer completion window at the eight-second live target

At `b0a25d8`, the qualification build set the peer cutoff at half the
segment duration less the measured p90 HTTP reserve, with a 100 ms minimum
reserve. It kept the original hard recovery deadline. The paired run used
Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1, the same adaptive source,
eight-second live target, six-second audience buffer and calibrated
10 Mbit/s donor cap. All 16 rooms completed. The 56 bounded starts gave
the peer 862–899 ms from loader entry.

| Packager and repeat | Bounded audience origin saved against its own plain HLS room | Whole-room origin change against the unbounded peer-first room |
|--------------------|-------------------------------------------------------------:|-------------------------------------------------------------:|
| Sapflow 1 | 1,310,720 B (1.21%) | 180,224 B more |
| Sapflow 2 | 8,552,448 B (7.91%) | 5,898,240 B less |
| Stock FFmpeg 1 | 8,552,448 B (7.91%) | Different accepted media |
| Stock FFmpeg 2 | 9,289,728 B (8.60%) | 7,798,784 B less |

All four bounded audiences held 2160p after the initial Auto upshift,
with 91.77–92.44% of the observation window rendered at UHD. In the three
bounded rooms with larger savings, the 95th-percentile time from load
trace to verified peer-assisted UHD delivery was 893–902 ms. Across all
32 viewer windows there were zero stalls or fatal media errors. Three
Sapflow audiences dropped one frame each, two with the option disabled
and one with it enabled. Stock FFmpeg's first unbounded audience requested
720p again at sequence 27. Its bandwidth estimate had fallen to 31.465
Mbit/s against the nominal 31.479 Mbit/s UHD hold threshold, with no
emergency abort recorded. That pair accepted different media.

In the low-saving Sapflow repeat, a peer request for one piece was
abandoned after receiving a partial payload. The following transfers used
its roughly 161 kB/s rate estimate and continued assigning one piece even
after subsequent short requests verified. The wider first request still
requires an unknown-rate holder. The paired run failed the strict playback,
same-media and repeatable origin-savings gates. The bounded window remains
restricted to the qualification build.
[Hosted completion-window receipts](https://github.com/forgesworn/relayswarm/actions/runs/48353184467/artifacts/16310388668)

### Rechecking a low peer rate against verified transfers

The qualification build at `4ab2f3c` can widen the first request when
the shorter window fits fewer than two pieces at the stored peer rate.
The existing estimator requires at least three different accepted
segments and 300 ms of combined short flow. For this case the samples
must be newer than the last sustained flow measurement and belong to
the same live rendition, continuity and admitted connection. The loader
supplies the probe size to Core for that load and keeps the stored rate
available for subsequent loads.

Replaying the low-saving Sapflow receipt gave a one-piece capacity at
the recorded rate for sequences 17–28. Four short transfers accepted
on sequences 17–20 supplied 392.9 ms of verified flow. The estimator
would then have offered three pieces at sequence 21 using its recorded
deadline. The loader regression reproduced the one-piece limit on
`a3736a1` and verified two recoveries on `4ab2f3c`. Its controlled
clock measured HTTP starting within 25 ms and before the peer request.
The HTTP responses covered the complementary ranges and each load
delivered the exact signed object once.

The hosted repeat used the same Sapflow and stock Ubuntu FFmpeg binary
digests as the earlier comparison, with Chrome 159.0.8154.58 and the
calibrated 10 Mbit/s donor cap. All four bounded audiences held UHD
after the initial upshift. Their 56 bounded starts contained 12 wider
probes for previously unmeasured rates and zero slow-rate recoveries.
Every known rate projected at least seven pieces within the time
remaining at Core start. The table measures the bounded profile in this
run. The recovery branch was exercised in the controlled regression.

| Packager and repeat | Audience origin saved against its own plain HLS room | Matched and whole-room origin change against unbounded peer-first |
|--------------------|-----------------------------------------------------------------:|---------------------------------------------------------------:|
| Sapflow 1 | 7,520,256 B (6.96%) | 6,029,312 B less |
| Sapflow 2 | 7,094,272 B (6.56%) | 4,259,840 B less |
| Stock FFmpeg 1 | 4,734,976 B (4.38%) | Different accepted media |
| Stock FFmpeg 2 | 5,832,704 B (5.40%) | 4,227,072 B less |

Stock FFmpeg's first unbounded audience requested HD again at sequence 27
with 5.98 s buffered and an estimated 30.925 Mbit/s against the nominal
31.479 Mbit/s UHD hold threshold. It recorded no emergency abort. All 32
viewer windows had zero stalls and fatal errors. Fifteen windows reported
212 in-window dropped frames in total, including 126 in an unbounded
Sapflow donor and 24 in a plain HLS Sapflow audience. The strict playback
and same-media gates failed. The frame counter receipts identify the
affected viewers and window, with per-drop timing unmeasured.
[Hosted playback and calibration receipts](https://github.com/forgesworn/relayswarm/actions/runs/48358856304/artifacts/16314636244)

### Timing frame drops during adaptive playback

The hosted diagnostic on `e96df5f` repeated the four packager and delivery
arms on Chrome 159.0.8154.58 with a calibrated 10 Mbit/s donor cap and
eight-second live targets. It used the same Sapflow source `4518a19`
and binary digests as the previous comparison, with stock Ubuntu FFmpeg
6.1.1 as the reference. All 32 viewer windows completed with zero stalls
or fatal errors. Twelve windows registered 160 in-window drops, nine on
Sapflow and 151 on stock FFmpeg. The strict playback gate failed.

The receipts preserve 39 drop-counter increases between adjacent
presented frames. Both frames were UHD in every bracket, with 5.33–7.95 s
buffered at the later sample. Thirty increases followed the two-second
sustained UHD marker. Chrome reported frame submission 0.1–50.3 ms
later than the callback timestamp for 42 of the 78 endpoints.
The offline replay requires the matching video append before both times
and checks for competing fragment identities through submission. Both
frames in each of the 39 brackets resolved to the same buffered fragment.
The brackets identify adjacent presented frames and leave the dropped
frames' timestamps and cause unresolved.

One stock FFmpeg unbounded RelaySwarm audience accounted for 137 drops
while its segment requests stayed at UHD after the first upshift. Its
16 retained brackets ended 15.08 s after the first UHD frame. The other
121 drops followed that sample before the cutoff, within the last
12.48 s of the room. The per-viewer cap left those increases without
individual timing. Late segment requests began with about 5.94 s
already buffered and there were zero emergency ABR aborts. No viewer
had additional drops in the uncertain interval after its final in-window
sample.

The bounded Sapflow audience fetched 7.64% and 6.85% fewer bytes from
origin for matched media than its respective plain HLS audiences. The
bounded rooms fetched 6,766,592 B and 5,177,344 B fewer than their
unbounded RelaySwarm rooms for both matched and whole-room bytes.
Stock FFmpeg saw one comparable whole-room reduction of 7,061,504 B.
Its other pair accepted different audience media and the bounded room
fetched 835,584 B more from origin. The full comparison failed the
playback, same-media and origin-improvement gates.
[Hosted frame diagnostics and playback receipts](https://github.com/forgesworn/relayswarm/actions/runs/48364789243/artifacts/16316610730)

### Full-window drop timing and Chrome decoder readback

On `ace8a66`, the paired repeat used the same binary digests, Chrome
159.0.8154.58, eight-second targets and calibrated 10 Mbit/s donor
cap. The one-second buckets accounted for all 106 in-window drops
across eight of 32 viewer windows. Eight drops had counter reads on
opposite sides of a bucket boundary. The detailed brackets captured
29 drops. No viewer added drops between its last in-window sample and
terminal capture. All 32 windows had zero stalls and fatal errors.
Every viewer reported Chrome's `FFmpegVideoDecoder` with the platform
flag false, `RendererImpl`, and 3840×2160 at capture. CDP reported zero
pipeline errors or error-level media logs.

The largest burst shifted to the plain HLS Sapflow audience in repeat 2.
It recorded 94 drops, with ten drops counted in each of the final eight
one-second buckets. Between the last detailed bracket and the final
increase, Chrome submitted 154 frames and dropped 77 over 7.700 s of
media time, yielding 20 submitted frames per second on the 30 fps input.
The same-room donor recorded zero drops. Both viewers fetched
108,087,375 B from origin, with zero failed requests. The audience
requested the final UHD segment with 5.90 s buffered. Linux supplied
30 host CPU pressure readings per room. The affected room's pressure
averaged 10.45% from seconds 22 to 29. Five clean rooms reported a
higher average over the same span. The final drop bucket extends past
the last pressure reading. The previous stock FFmpeg outlier submitted
about 20.24 frames per second over its final 12.45 s. These measurements
locate the reduced cadence, with the responsible browser stage still
unresolved.

All four pairs matched accepted media. Bounded delivery reduced matched
and whole-room origin bytes against unbounded delivery in every pair.
Both Sapflow audiences in the bounded RelaySwarm rooms had zero drops.
The overall zero-drop gate still failed across the matched rooms.

| Packager | Bounded audience origin saving against its plain HLS audience | Whole-room origin bytes saved against unbounded, by repeat |
|----------|--------------------------------------------------------------:|----------------------------------------------------------:|
| Sapflow | 7.49% and 8.58% | 6,602,752 B and 7,782,400 B |
| Stock FFmpeg | 7.22% and 8.16% | 6,307,840 B and 7,323,648 B |

[Hosted full-window diagnostics and playback receipts](https://github.com/forgesworn/relayswarm/actions/runs/48370321987/artifacts/16320066455)

### Five-minute bounded adaptive delivery

At `e5a1f22`, Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1-3ubuntu5 packaged the
same pre-encoded 720p and UHD ladder. The capture verified 159 two-second
segments per rendition from a 320-second source. One Ubuntu x64 runner
played 16 serial five-minute rooms in Chrome 159.0.8154.58. Each of the two
repeats per packager used a fresh plain HLS room and a fresh RelaySwarm room
for each delivery setting. Both roles used an eight-second live target.
The audience used a six-second forward-buffer setting, and the donor
peer link was capped at 10 Mbit/s. The archive holds the exact input,
packager and browser SHA-256 values and all four browser receipts.

Each bounded RelaySwarm room fetched 122.26–122.29 MB less from origin
than its matched plain HLS room. The audience verified about 122 MB from
peers per room. It completed 148 of 149 initial bounded peer ranges in
each Sapflow repeat and 149 of 149 in each stock FFmpeg repeat.

| Packager | Whole-room origin change from the ordinary RelaySwarm setting, repeat 1 | Repeat 2 |
|-----------|------------------------------------------------------------------------|----------|
| Sapflow | 106,496,000 B less | 106,397,696 B less |
| Stock FFmpeg | 86,093,287 B more, different rendition choices | 106,430,464 B less |

In the first stock FFmpeg repeat, the ordinary RelaySwarm audience chose
720p in place of UHD for 30 sequences, 57–69 and 76–92. It rendered UHD for
79.22% of the measured window. The bounded audience rendered UHD for
99.26% and used 53,264,384 fewer origin bytes for their 123 common accepted
objects. The differing rendition choices failed the full-cohort
comparison. The other three repeats matched 153 accepted objects for
each role and passed the origin savings comparison.

All 32 viewer windows had zero stalls and fatal errors. Fifteen windows
recorded a total of 952 dropped frames, including 486 in plain HLS rooms.
Six viewers accounted for 920 drops in repeated bursts. The bounded
Sapflow RelaySwarm rooms recorded three single drops. The four viewers
in the bounded stock FFmpeg RelaySwarm rooms had zero drops. The full
campaign failed strict playback and cross-setting origin qualification.
[Hosted five-minute adaptive receipts](https://github.com/forgesworn/relayswarm/actions/runs/48421888321/artifacts/16351200088)

Across both five-minute campaigns, the fixture ledgers matched all 159
opening video key packets per rendition against the shared inputs. Including
one initialisation object and the 159 segments, Sapflow produced 398,606 B
more per rendition than stock FFmpeg, or 0.32% at 720p and 0.040% at UHD.
The per-segment size differences were identical at both resolutions in
both campaigns. This measures packaged object size. The fixture capture
verified video packet payloads and used shared input AAC. The ledgers do
not attribute the size difference to individual tracks or container fields.
[First fixture ledger](https://github.com/forgesworn/relayswarm/actions/runs/48421888321/artifacts/16351200088) ·
[Second fixture ledger](https://github.com/forgesworn/relayswarm/actions/runs/48440438625/artifacts/16357822268)

#### Native trace of a sustained UHD drop burst

At `a16b148`, four five-minute Ubuntu x64 loopback rooms replayed the two
packaged versions of the same encoded ladder at an eight-second target. Each
room used two visible headless Chrome viewers with peer delivery disabled and
traced one renderer. All eight windows had zero stalls or fatal errors.
One stock FFmpeg viewer met the trace trigger with eight UHD drops in 700 ms.
The other three traced viewers recorded 0, 0 and 17 drops over their full
windows without reaching the trigger. The room with the captured burst
recorded 189 and 32 drops over five minutes.

The ten-second native trace retained all projected events with two same-process
clock marks. It recorded 300 decode completions, 300 compositor pulls
and 212 distinct frames selected by the renderer and passed to the compositor.
Every selected frame reached a compositor submission attempt. The renderer
logged 87 drops inside the trace window. In the 700 ms bracket its pulls
stayed near 30 Hz. Every third pull reselected the previous timestamp, and
the following pull skipped a timestamp. For seven skipped timestamps, the
decode request completed 119–124 ms before the corresponding repeated pull.
The trace shows where selection diverged and leaves the skipped frames'
queue admission times and the inputs to the renderer's selection unknown.
[Hosted native burst trace and fixture ledgers](https://github.com/forgesworn/relayswarm/actions/runs/48469197509/artifacts/16367445432)

#### Chrome frame cadence during five-minute adaptive playback

At `1536f3e`, Chrome 159.0.8154.58 played eight five-minute Ubuntu x64
loopback rooms with peer delivery disabled, the same eight-second live
target and the same 720p/UHD encode. Sapflow and stock FFmpeg each ran two
pairs. The browser settings ran in reversed order across the two pairs per
packager. The treatment disabled only Chromium's `OnBeginFrameThrottleVideo`
feature. Both viewers in every pair accepted the same media and used the
same decoder. Room origin response bytes were identical within all four
pairs. The rescore at `3e672d4` checked measured live lag as well. The largest
absolute p50 or p95 lag difference across the viewer pairs was 74.3 ms.

| Packager | Stock Chrome drops, repeats 1 and 2 | Unthrottled Chrome drops, repeats 1 and 2 |
|----------|-----------------------------------:|-----------------------------------------:|
| Sapflow | 0, 107 | 0, 0 |
| Stock FFmpeg | 0, 110 | 0, 0 |

In the last 15 seconds of each window, native compositor pulls ran at
30.0–30.1 Hz for stock Chrome and 60.0 Hz with the feature disabled. All 16
viewer windows had zero stalls or fatal errors and 99.22–99.25% UHD exposure.
The eight unthrottled windows passed strict playback. Native timing covers
the last 15 seconds and the page counters cover all five minutes. This
experiment measures the headless Chrome launch setting on one hosted runner.
[Hosted cadence receipts](https://github.com/forgesworn/relayswarm/actions/runs/48467264174/artifacts/16368110174)

#### Playlist refresh and bandwidth sampling

At `9b08304`, RelaySwarm began tracking peer delivery on the exact load
stats used by hls.js. The regression reproduced a bandwidth sample after
hls.js replaced the fragment object and carried the same stats into
`FRAG_BUFFERED`. The guard keeps that peer sample out of the estimate and
accepts fresh origin retry stats.

At `53d0fd5`, the 16-room five-minute campaign used the same Sapflow, stock
FFmpeg and Chrome binaries. It regenerated the input and fixtures on a
different hosted runner. Each packager used one fixture across all its arms.
In one Sapflow audience window, the recorded estimate held steady from
`FRAG_LOADED` to `FRAG_BUFFERED` for all 100 trace-matched mixed deliveries
where hls.js replaced the fragment and retained its stats.
All 153 buffered fragments per plain HLS viewer updated the estimate.

All 32 windows rendered UHD for 99.21–99.25% of the measured time and had
zero stalls or media errors. Sixteen windows recorded 1,318 in-window
dropped frames, including 523 in plain HLS. Across 95 one-second intervals
with at least eight drops, the decoded-frame counter advanced at 30.0 fps
while submissions averaged 20.3 fps. Retained drop brackets had at least
5.01 seconds of playable media ahead. The strict playback gate failed.

Of those 95 intervals, 25 matched a zero-drop interval in the other repeat
for the same packager, fixture, delivery setting, viewer role and exact
media timestamps. Each pair matched the appended UHD segment and
discontinuity at both endpoints. The dense and clean intervals
had median decoded rates of 30.01 and 29.99 fps. Their median submitted
rates were 20.09 and 30.00 fps. This comparison resolves the difference at
roughly one-second intervals. Individual decoder output and compositor
selection deadlines remain unobserved in these receipts.

Bounded delivery saved 120.21–122.01 MB of whole-room origin bodies against
matched plain HLS controls. Against ordinary RelaySwarm, it saved
105,562,112 B in Sapflow repeat two and 103,153,664 B and 102,989,824 B in
the two stock FFmpeg repeats. In Sapflow repeat one, the ordinary audience
verified 184,205,312 peer bytes and missed sequence 163 at the cutoff.
The bounded audience verified 122,142,720 peer bytes and accepted that
sequence, so the pair failed the full-cohort match. Bounded delivery used
62,701,568 more origin bytes for the common objects. Median mixed delivery
took 1.68 s under the ordinary setting and 0.83 s under the bounded setting.

The two arms each started 149 peer transfers against one admitted holder.
Successful range payloads flowed at a median 1.204 MB/s in both.
The median time available from Core start fell from 1,703 ms to 839 ms.
At UHD sequence 80 the ordinary setting accepted four verified 458,752-byte
ranges and the bounded setting accepted two. Both audiences finished with
zero stalls. The shorter window completed mixed objects sooner, with fewer
verified peer bytes available to displace origin traffic in this pair.
The overall cross-setting origin gate remained red.
[Hosted playlist-refresh receipts](https://github.com/forgesworn/relayswarm/actions/runs/48440438625/artifacts/16357822268)

### Longer peer windows after verified delivery

At `baa2a9a`, Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1-3ubuntu5
packaged the same encoded 720p and UHD input. Chrome 159.0.8154.58 ran 24
30-second rooms with two viewers each. Both viewers used an eight-second
live target, and the donor's peer link was capped at 10 Mbit/s. The
candidate used the bounded window for training. It could use the existing
peer deadline after an earlier load accepted verified payload on the
same admitted link and media scope, with HTTP fetching its share first.

All four measured-versus-bounded pairs matched the accepted media and
live lag. Thirteen accepted UHD objects used an extended window. Across
those objects, 33 verified ranges arrived beyond the shorter deadline.
The matched and whole-room origin body savings were equal in each pair.

| Packager | Origin bytes saved, repeat 1 | Origin bytes saved, repeat 2 |
|----------|-----------------------------:|-----------------------------:|
| Sapflow | 2,523,136 B (1.20%) | 4,718,592 B (2.26%) |
| Stock FFmpeg | 2,359,296 B (1.12%) | 6,995,968 B (3.32%) |

All 48 viewer windows completed with zero stalls or fatal errors. The
measured RelaySwarm rooms recorded nine drops across Sapflow viewers and
zero across stock FFmpeg viewers. The bounded Sapflow audience recorded
168 drops in one repeat. Plain HLS also recorded drops on both packagers.
The strict playback gate failed. The policy remains qualification-only.
[Paired peer-window receipts](https://github.com/forgesworn/relayswarm/actions/runs/48461286289/artifacts/16363930238)

### Repair of one refused UHD peer piece in Chrome

At `33eacda`, the pinned Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1
packaged the same encoded input. Chrome 159.0.8154.58 ran one control
room and one refusal room per packager. The 30-second advancing 720p/UHD
profile kept both live targets at eight seconds and capped the donor link
at 10 Mbit/s. The qualification hook refused only the preselected first
98,304-byte piece of UHD sequence 15. Each donor was ready to serve that
exact range, and each audience received a real Core link refusal carrying
zero media bytes.

Both control audiences accepted the verified peer piece and fetched the
remaining bytes in one HTTP 206 response. In each refusal room, the same
HTTP complement started before the donor's decision. Chrome started one
extra 206 request for `[0, 98304)` after the refusal and accepted the
complete signed object once. The two HTTP bodies covered it without
overlap or a whole-object retry. The receipts retain the response status,
parsed byte range and counted body bytes, with exclusive upper bounds below.

| Packager | Object size | Control HTTP range | Refusal to repair request |
|----------|------------:|-------------------|--------------------------:|
| Sapflow | 6,065,678 B | `[98304, 6065678)` | 8 ms |
| Stock FFmpeg | 6,063,165 B | `[98304, 6063165)` | 7 ms |

All four audiences passed the strict playback check. The Sapflow control
donor dropped eight frames and the FFmpeg refusal donor dropped one.
All eight viewers recorded zero stalls and fatal errors. The targeted
range proof passed in all four rooms. The full playback gate failed.
[Hosted Chrome repair receipts](https://github.com/forgesworn/relayswarm/actions/runs/48408700089/artifacts/16335334947)

### Chrome software-decoder thread comparison

At `493636c`, two reversed 30-second plain-HLS pairs per packager
compared Chrome's automatic threading with `--video-threads=1` in both
viewers. The pinned Sapflow `4518a19` and stock Ubuntu FFmpeg 6.1.1
packaged the same compressed 720p and UHD input. Headless Chrome
159.0.8154.58 on Linux x64 reported its software `FFmpegVideoDecoder`
in every viewer. Both isolated browser processes confirmed their launch
setting. Within each pair, each role accepted and appended the same
objects, including 17 UHD segments, and whole-room HTTP body bytes were
identical.

| Packager | Automatic threads, drops by repeat | One configured thread, drops by repeat |
|----------|-----------------------------------:|---------------------------------------:|
| Sapflow | 2, 0 | 0, 1 |
| Stock FFmpeg | 2, 0 | 0, 1 |

All 16 viewer windows had zero stalls and fatal errors and showed UHD
for 92.0–92.4% of the fixed window. The six drops were bracketed within
about 100 ms of the first UHD frame. One was on the final 720p segment and
five were on the first UHD segment, with 5.90–8.02 s of forward media
buffer at the brackets. Both settings averaged about 30 compositor
submissions per second over the final sampled intervals. The zero-drop gate
failed under each thread setting. The earlier sustained 20 fps interval
remains unexplained.
[Hosted decoder-thread comparison and receipts](https://github.com/forgesworn/relayswarm/actions/runs/48379813211/artifacts/16323603286)

### Bandwidth-tested adaptive startup

At `aa46180`, the same Sapflow and stock Ubuntu FFmpeg builds packaged
the same 720p/UHD input for four counterbalanced pairs. Two isolated Chrome
159.0.8154.58 processes played each origin-only room for a common 30-second
window with both live targets at eight seconds. The qualification option set
hls.js 1.7.3's `startLevel` to `-1` before loading the manifest. Its
bandwidth test fetched the first 720p segment once without appending it.

Every measured viewer first appended and displayed UHD at source sequence
11, with the same opening presentation time as the corresponding 720p
start. All eight viewer pairs appended the same 17 UHD segments after
that opening. The first UHD frame arrived 1.77–1.83 s earlier, raising
visible UHD share from 92.2–92.6% to 97.6–98.6%. The first picture took
200–266 ms longer and median live lag rose by 258–444 ms.

| Packager | Extra origin body bytes per two-viewer room | Default drops by repeat | Bandwidth-tested drops by repeat |
|-----------|---------------------------------------------:|------------------------:|---------------------------------:|
| Sapflow `4518a19` | 12,676,954 | 1, 0 | 1, 0 |
| Stock FFmpeg 6.1.1 | 12,671,596 | 0, 0 | 0, 19 |

All windows had zero stalls and fatal media errors. The Sapflow audience
dropped one frame near its first UHD frame under each setting, on sequence
12 with the default and sequence 11 with the bandwidth test. The stock
FFmpeg default passed every window. One bandwidth-tested stock FFmpeg
donor recorded 19 drops while playing UHD from the start, from 0.60 to
29.20 s after its first frame. The 16 retained detailed brackets had
6.56–8.51 s of forward buffer. Both startup settings failed the paired
zero-drop gate. The bandwidth test remains a qualification option.
[Hosted startup comparison and receipts](https://github.com/forgesworn/relayswarm/actions/runs/48384222789/artifacts/16326777387)

### Adaptive startup and quality selection

The same source was tested in Ubuntu x64 Chrome 159.0.8154.58 with frozen
360p and 720p live fMP4 playlists. Sapflow `4518a19` and stock Ubuntu FFmpeg
6.1.1 packaged the same encoded inputs. The fixture contains eight verified
source GOPs per rendition and a shared master. Auto startup without a manual
switch passed for both packagers.
The boundary option armed on the first real media request and retired when
that segment became playable. When the first real response was held and a
higher rendition was selected, it retired while the buffer was still empty.
Chrome decoded audio and rendered the chosen 720p rendition in both switch
cases for both packagers. All four switch cases failed the zero-drop gate
with 60 dropped frames each. None stalled or reported a fatal playback error.
The fixture covers startup and the first manual switch over loopback.
[Hosted adaptive switch receipts](https://github.com/forgesworn/relayswarm/actions/runs/48321287862/artifacts/16295160050)

The replay at `389bc72` added corresponding option-off trials on each
packager and matched the first media request within each pair. Uninterrupted
Auto starts were clean on both packagers with the option on and off. Every
manual switch after the first frame still dropped 60 frames. Early choices
also dropped 60 when Chrome first displayed 360p and then switched to 720p.
In the stock FFmpeg option-off early choice, Chrome instead started directly
at 720p and dropped zero. All switch cases remained free of stalls and fatal
errors. That replay failed the zero-drop adaptive gate.
[Hosted paired switch controls](https://github.com/forgesworn/relayswarm/actions/runs/48323133093/artifacts/16295170891)

A matched macOS control with stock FFmpeg 8.0.1 and Chrome 158.0.8127.108
isolated the viewport. At 1280×720, clicking Start scrolled the picture fully
out of view. The same four switch cases counted 59 or 60 dropped frames.
At 1280×1440 the entire video element was in view and all six otherwise
identical cases had zero drops, stalls and fatal errors. The fixture now
keeps Start and the picture in view and requires a positive video viewport
intersection on the initial frame and the first frame at the chosen quality.

The corrected run at `e819cbe` passed all six cases for Sapflow and all six
for stock FFmpeg on Ubuntu x64 Chrome 159.0.8154.58. Both packagers passed
Auto startup, a switch after the first frame and a quality choice before any
playable buffer, each with the option on and off. All 12 cases returned zero
frame drops, stalls and fatal errors. The held-response cases verified that
an early quality choice retired the option before any media was buffered.
Receipt verification tied the browser results to the exact source revision,
master and rendition playlists, and verified the first demand within each
pair. These short origin-only tests exercise 360p and 720p startup and manual
switching. Sustained playback, peer delivery, adaptive 4K and physical devices
require separate qualification.
[Hosted visible-playback comparison](https://github.com/forgesworn/relayswarm/actions/runs/48324342964/artifacts/16295891672)

The workflow at `1bc4b19` also reran all twelve adaptive cases after
adding the frozen UHD fixture. Both packagers again passed every case.
[Adaptive regression receipts](https://github.com/forgesworn/relayswarm/actions/runs/48331038578/artifacts/16300426256)

## Capped UHD delivery (9 December 2026)

The integrated source `e478451` completed two matched 300-second pairs per
encoder with the 10 Mbit/s donor cap. Stock Ubuntu FFmpeg 6.1.1 reduced
origin response bodies by 17,252,352 B and 17,563,648 B. The team build from
signed FFmpeg 9.1 release source reduced them by 16,629,760 B and 19,087,360 B.
These were 0.85–0.97% reductions in whole-room origin bodies. Each reduction
equalled the verified peer bytes accepted by the audience and applied to
media accepted by both rooms.

All 16 viewer windows rendered UHD for at least 99.14% of sampled playback
with zero stalls or fatal errors. Six donor windows dropped seven frames
between them, four in HTTP-only rooms and three in RelaySwarm rooms. The
first team-build pair also exceeded the publication-alignment tolerance.
Both encoders failed strict qualification. This measured the integrated
delivery path with the size-scoped projection candidate present.
[Hosted UHD receipts and build identities](https://github.com/forgesworn/relayswarm/actions/runs/48288487243/artifacts/16280503188)

The policy-only comparison at `8a14cea` held the client and 10 Mbit/s donor
cap fixed. It ran two reversed-order, five-minute legacy and size-scoped
pairs on each FFmpeg build. All four pairs matched publication and live lag.
The audience got the same verified peer bytes within every pair, and the
origin body delta for common accepted media was 0 B in every pair. Whole-room
origin bodies were unchanged in three pairs and increased by 5,948,508 B in
the second team-build pair. Both policies recorded zero projected-late
decisions. The candidate consequently recorded zero decisions relaxed by
size-specific freshness. Two audience windows under the stock build each
dropped one frame with the candidate. All windows had zero stalls and fatal
errors. The four pairs failed the policy benefit gate.
[Policy-only comparison and build identities](https://github.com/forgesworn/relayswarm/actions/runs/48290801209/artifacts/16283011210)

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
