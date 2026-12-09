#!/usr/bin/env python3
"""Build the pinned Sapflow RTMP qualification input from public Git blobs."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile


SOURCE_COMMIT = "6335ec480ada5cf0e9716654dd53112fa41d5f3c"
CAPTURE_COMMIT = "b2668893d48e1e21e9c52c64f951f896d3856ef8"
SOURCE_PATH = "site/media/demo"
SOURCE_DIGESTS = {
    "manifest.json": "60598b87fbc5772e8b8882084108b433c02e73200b6d8ca05ed17d404e6b9dc9",
    "rtmp/init.mp4": "10c640a1cfbabe6551d6fc88ecb9369d4b65d9debb14d9dc70d447f355025612",
    "rtmp/segments.json": "6db1849788f23da001303d31e4eccfa2ea9a06dfc9dcdb10988e0ac8167b53cb",
    "rtmp/stream.m3u8": "48dea7cd51f9a817fd0f286de7b6e587ffd60efd810236399cb7c753f5ed912a",
}
CLIP_SECONDS = 17
FLV_HEADER = bytes.fromhex("464c5601050000000900000000")
AAC_CONFIG = bytes.fromhex("1190")
# One AAC-LC stereo access unit originally produced by Apple's afconvert.
# The source check decoded 16 copies at 48 kHz to 16,384 all-zero sample frames.
AAC_SILENCE = bytes.fromhex("21000340681c")
AAC_SILENCE_SHA256 = "f2aea2282532501bfae0dcf2d57fdb43182bc98062380606917feb7856aec23a"
FIXTURES = {
    4: (27, 11565393, "dacd861fab92ac81540eb200ee7b4c1093dd20567fa515477428eb4efb355f13",
        "016bc4e0e819cdb94a032f12c45485f56524189ffdd5855280fc4e5f34549a6b"),
    20: (139, 57826673, "c65a11c86ba485bfadb7f847ff4af73fa631fdc0ec1f8b8d5ff7e2ed8475acc6",
         "fb1a427a95400ddb0ec0efa0d68de0325c4cec253fdcc368c72388da2f650842"),
}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def git_blob(checkout, path, expected_sha256):
    ref = f"{SOURCE_COMMIT}:{SOURCE_PATH}/{path}"
    result = subprocess.run(
        ["git", "-C", checkout, "--no-replace-objects", "-c", "protocol.allow=never", "cat-file", "blob", ref],
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1"}, capture_output=True, timeout=10, check=False,
    )
    require(result.returncode == 0, f"Missing pinned Git blob {ref} in the supplied local checkout")
    require(sha256(result.stdout) == expected_sha256, f"SHA-256 mismatch for {ref}")
    return result.stdout


def boxes(data, start=0):
    while start < len(data):
        size, name = struct.unpack_from(">I4s", data, start)
        require(8 <= size <= len(data) - start, f"Invalid MP4 box {name!r}")
        yield name, start, data[start + 8:start + size]
        start += size


def child(data, name, start=0):
    only, = (body for kind, _, body in boxes(data, start) if kind == name)
    return only


def avc_config(init):
    # The pinned init fixes the other track to AAC-LC stereo at 48 kHz, ASC 1190.
    tracks = [track for name, _, track in boxes(child(init, b"moov")) if name == b"trak"]
    require(len(tracks) == 2, "Expected the pinned AVC and AAC tracks")
    video = child(tracks[0], b"mdia")
    require(child(video, b"hdlr")[8:12] == b"vide", "Unexpected video track")
    samples = child(child(child(video, b"minf"), b"stbl"), b"stsd")
    return child(child(samples, b"avc1", 8), b"avcC", 78)


def ms(ticks, clock):
    return (ticks * 1000 + clock // 2) // clock


def flv_tag(kind, at_ms, payload):
    return (bytes([kind]) + len(payload).to_bytes(3, "big")
            + (at_ms & 0xffffff).to_bytes(3, "big") + bytes([at_ms >> 24, 0, 0, 0])
            + payload + struct.pack(">I", len(payload) + 11))


def samples(segment):
    # This only handles the paired moof/mdat and explicit trun fields of the
    # pinned capture. The final SHA also covers each payload, DTS, PTS and flag.
    atoms = list(boxes(segment))
    require(len(atoms) % 2 == 0, "Incomplete fragment")
    for (moof, start, body), (mdat, media_start, media) in zip(atoms[::2], atoms[1::2]):
        require(moof == b"moof" and mdat == b"mdat", "Unexpected fragment structure")
        for name, _, track in boxes(body):
            if name == b"mfhd":
                continue
            require(name == b"traf", "Unexpected fragment track")
            tfhd, tfdt, trun = (child(track, kind) for kind in (b"tfhd", b"tfdt", b"trun"))
            require((tfhd[:4], tfdt[:4], trun[:4]) == (b"\x00\x02\x00\x00", b"\x01\x00\x00\x00", b"\x01\x00\x0f\x01"),
                    "Unexpected fragment fields")
            track_id = struct.unpack_from(">I", tfhd, 4)[0]
            dts = struct.unpack_from(">Q", tfdt, 4)[0]
            count, offset = struct.unpack_from(">Ii", trun, 4)
            require(track_id in (1, 2) and len(trun) == 12 + 16 * count, "Invalid sample table")
            offset += start
            clock = 90000 if track_id == 1 else 48000
            for duration, size, flags, cts in struct.iter_unpack(">IIIi", trun[12:]):
                require(duration > 0 and size > 0 and media_start + 8 <= offset
                        and offset + size <= media_start + 8 + len(media), "Invalid sample extent")
                payload = segment[offset:offset + size]
                at_ms = ms(dts, clock)
                if track_id == 1:
                    frame = b"\x27\x01" if flags & 0x10000 else b"\x17\x01"
                    payload = frame + (ms(dts + cts, clock) - at_ms).to_bytes(3, "big", signed=True) + payload
                else:
                    require(cts == 0, "Unexpected AAC composition offset")
                    payload = b"\xaf\x01" + payload
                yield at_ms, track_id, payload
                dts += duration
                offset += size


def add_silence(timestamps):
    additions = []
    for before, after in zip(timestamps, timestamps[1:]):
        # Leave one ms for rounding and fit whole AAC frames of 1024 samples.
        count = (after - before - 1) * 48 // 1024 - 1
        for index in range(1, count + 1):
            at_ms = before + (index * 1024 + 24) // 48
            additions.append((at_ms, flv_tag(8, at_ms, b"\xaf\x01" + AAC_SILENCE)))
    return additions


def prepare(checkout, repeats):
    insertions, output_bytes, original_sha, output_sha = FIXTURES[repeats]
    blobs = {path: git_blob(checkout, path, digest) for path, digest in SOURCE_DIGESTS.items()}
    manifest = json.loads(blobs["manifest.json"])
    catalogue = json.loads(blobs["rtmp/segments.json"])["segments"]
    require(manifest["generated"] is True and manifest["sapflow"]["revision"] == CAPTURE_COMMIT
            and len(catalogue) == manifest["clips"]["rtmp"]["completeSegments"] == CLIP_SECONDS + 1,
            "Unexpected source capture provenance")
    playlist = blobs["rtmp/stream.m3u8"].decode().splitlines()
    require([line for line in playlist if line and not line.startswith("#")]
            == [entry["path"] for entry in catalogue], "Playlist and catalogue disagree")

    rows = []
    for sequence, entry in enumerate(catalogue):
        name = f"segment-{sequence:03}.mp4"
        require((entry["path"], entry["sn"], entry["cc"]) == (name, sequence, 0), "Unexpected segment identity")
        media = git_blob(checkout, f"rtmp/{name}", entry["sha256"])
        require(len(media) == entry["size"], f"Unexpected length for {name}")
        # Skip the partial second at the end of the capture for uniform repeats.
        if sequence < CLIP_SECONDS:
            rows.extend(samples(media))

    rows.sort(key=lambda row: (row[0], row[1]))
    setup = (flv_tag(9, 0, b"\x17\x00\x00\x00\x00" + avc_config(blobs["rtmp/init.mp4"]))
             + flv_tag(8, 0, b"\xaf\x00" + AAC_CONFIG))
    records, audio = [], []
    for repeat in range(repeats):
        for at_ms, track_id, payload in rows:
            at_ms += repeat * CLIP_SECONDS * 1000
            records.append((at_ms, flv_tag(9 if track_id == 1 else 8, at_ms, payload)))
            if track_id == 2:
                audio.append(at_ms)
    original = FLV_HEADER + setup + b"".join(record for _, record in records)
    require(sha256(original) == original_sha, "Codec-copy FLV differs from the pinned reconstruction")
    require(sha256(AAC_SILENCE) == AAC_SILENCE_SHA256, "AAC silence payload differs from its native source")
    additions = add_silence(audio)
    require(len(additions) == insertions, "Unexpected AAC gap inventory")
    # Stable sort keeps the original records first at matching timestamps.
    records.extend(additions)
    records.sort(key=lambda record: record[0])
    output = FLV_HEADER + setup + b"".join(record for _, record in records)
    require(len(output) == output_bytes and sha256(output) == output_sha, "Final FLV SHA-256 or length differs")
    return output, len(additions), records[-1][0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-checkout", type=Path, required=True, help="local forgesworn.dev checkout with the pinned Git blobs")
    parser.add_argument("--output", type=Path, required=True, help="new FLV file in an existing directory")
    parser.add_argument("--sustained", action="store_true", help="replay enough input for the five-minute playback test")
    args = parser.parse_args()
    repeats = 20 if args.sustained else 4
    _, _, original_sha, output_sha = FIXTURES[repeats]
    try:
        require(not os.path.lexists(args.output), "Output already exists")
        require(args.output.parent.is_dir(), "Output requires an existing directory")
        output, insertions, last_ms = prepare(args.source_checkout, repeats)
        with tempfile.NamedTemporaryFile(dir=args.output.parent, prefix=".sapflow-input-") as tmp:
            tmp.write(output)
            tmp.flush()
            os.link(tmp.name, args.output)
    except (OSError, ValueError, struct.error, subprocess.SubprocessError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")
    print(json.dumps({
        "ok": True, "sha256": output_sha, "bytes": len(output), "lastTagDtsMs": last_ms,
        "addedAacPackets": insertions, "originalSha256": original_sha, "aacSilenceSha256": AAC_SILENCE_SHA256,
        "source": {"commit": SOURCE_COMMIT, "path": f"{SOURCE_PATH}/rtmp", "sapflowCaptureCommit": CAPTURE_COMMIT,
                   "completeSegmentsReplayed": CLIP_SECONDS, "repeats": repeats, "sha256": SOURCE_DIGESTS},
    }))


if __name__ == "__main__":
    main()
