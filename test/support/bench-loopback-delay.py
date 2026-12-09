#!/usr/bin/env python3
"""Compare the existing Chrome object arms inside one disposable Linux netns.

Install the locked Node dependencies and Google Chrome before entering the
namespace. To compare WebTransport, also build the project's pinned
test/support/webtransport-loopback Go helper. Run on an isolated Linux runner:

  sudo -n python3 -B test/support/bench-loopback-delay.py \
    --node "$(command -v node)" --chrome /opt/google/chrome/chrome \
    --webtransport-binary /absolute/path/to/webtransport-loopback > receipt.json

For the Chrome-only 32/96 KiB refill comparison use --compare-chrome-drain
in place of --webtransport-binary and run --trace-chrome-drain separately.
Use --compare-chrome-raw-datachannel to compare the two 32 KiB implementations.

The baseline also uses netem, with zero delay. The other profile adds 12 ms
at each loopback egress. Exit 1 means invalid evidence or incomplete cleanup.
An honestly measured 3 s object deadline miss remains a sample.
"""

import argparse
from hashlib import file_digest
import json
import os
from pathlib import Path
import platform
import re
import secrets
import select
import signal
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[2]
SIZES = (200_000, 670_000, 6 * 1024 * 1024)
ARMS = ("chromeWebRtc", "chromeWebTransport")
REFILL_THRESHOLDS = {"chromeWebRtc": 32 * 1024, "chromeEarlierRefill": 96 * 1024}
RAW_THRESHOLDS = {"chromeWebRtc": 32 * 1024, "chromeRawDataChannel": 32 * 1024}
PROFILE = (0, 12, 12, 0)
PRIVATE_ADDRESS = "192.0.2.1"
ISOLATED_PATH = "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Both sockets remain in this namespace. Echo through the shaped interface in
# each direction before the browser reads any counters or starts a sample.
UDP_PROBE = """
import json, socket, time
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as echo:
    sender.settimeout(1)
    echo.settimeout(1)
    echo.bind(("127.0.0.1", 0))
    times = []
    for value in (b"a", b"b", b"c"):
        start = time.monotonic()
        sender.sendto(value, echo.getsockname())
        request, address = echo.recvfrom(2)
        echo.sendto(request, address)
        response, address = sender.recvfrom(2)
        if response != value or address != echo.getsockname():
            raise RuntimeError("Invalid loopback echo")
        times.append((time.monotonic() - start) * 1000)
    print(json.dumps(times))
"""


def checked(*args, timeout=5):
    result = subprocess.run(args, cwd=ROOT, text=True, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"{' '.join(args[:5])}: {result.stderr.strip()[:500]}")
    return result.stdout.strip()


def configure_qdisc(prefix, delay):
    checked(*prefix, "tc", "qdisc", "replace", "dev", "lo", "root", "handle", "1:",
            "netem", "limit", "16384", "delay", f"{delay}ms")
    readback = checked(*prefix, "tc", "qdisc", "show", "dev", "lo")
    if not re.search(r"^qdisc netem 1: root\b.*\blimit 16384\b", readback):
        raise RuntimeError("Missing expected netem root on lo")
    value = re.search(r"\bdelay\s+(\S+)", readback)
    actual = value[1] if value else "0us"
    parsed = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)(ns|us|ms|s)", actual)
    milliseconds_per_unit = {"ns": 0.000001, "us": 0.001, "ms": 1, "s": 1000}
    if not parsed or float(parsed[1]) * milliseconds_per_unit[parsed[2]] != delay:
        raise RuntimeError(f"Wrong delay read back from netem: {actual}")
    return readback


def confirm_links(name):
    links = json.loads(checked("ip", "-n", name, "-j", "link", "show"))
    if {link["ifname"] for link in links} != {"lo", "rtc0", "rtc-sink0"}:
        raise RuntimeError("Unexpected interface in isolated namespace")
    if any(not {"UP", "LOWER_UP"}.issubset(link["flags"]) for link in links):
        raise RuntimeError("A fixture link is not operational")
    interface, = json.loads(checked("ip", "-n", name, "-j", "address", "show", "dev", "rtc0"))
    if not any(address.get("local") == PRIVATE_ADDRESS and address.get("prefixlen") == 32
               and address.get("scope") == "global" for address in interface["addr_info"]):
        raise RuntimeError("Missing the owned IPv4 candidate on rtc0")
    for family in ("-4", "-6"):
        if json.loads(checked("ip", "-n", name, family, "-j", "route", "show", "default")):
            raise RuntimeError("The owned namespace must have no default route")
    for address in ("127.0.0.1", PRIVATE_ADDRESS):
        routes = json.loads(checked("ip", "-n", name, "-j", "route", "get", address, "from", address))
        if len(routes) != 1 or routes[0].get("dev") != "lo" or routes[0].get("type") != "local":
            raise RuntimeError(f"No local dev lo route for {address}")


def arm_order(samples, arms):
    return [(size, trial, arm)
            for size in SIZES
            for trial in range(1, samples + 1)
            for arm in (arms if trial % 2 else arms[::-1])]


def check_datachannel_samples(report, thresholds, trace):
    if report.get("chromeDrainTrace") is not trace or any(
            arm in report for arm in ("chromeWebTransport", "hyperDht", "nativeQuic")):
        raise RuntimeError("Invalid Chrome DataChannel comparison or trace mode")
    if "chromeRawDataChannel" in thresholds:
        profile = report["chromeRawDataChannel"]
        expected = {"chunkBytes": 16 * 1024, "highWaterBytes": 128 * 1024,
                    "lowThresholdBytes": 32 * 1024, "order": "alternating", "ordered": True, "reliable": True}
        if any(profile.get(key) != value for key, value in expected.items()):
            raise RuntimeError("Invalid raw DataChannel control profile")
    for row in report["loopbackSamples"]:
        arm, sample = row["arm"], row["sample"]
        threshold = thresholds[arm]
        if sample["senderLowThresholdBytes"] != threshold or ("drainTrace" in sample) != bool(trace):
            raise RuntimeError(f"Invalid threshold or trace presence in {arm} sample")
        if trace:
            drain = sample["drainTrace"]
            sender, receiver = drain["sender"], drain["receiver"]
            if (sender["lowThresholdBytes"] != threshold
                    or not 0 <= sender["lowEventsWithRefill"] <= sender["lowEvents"]
                    or not 0 <= sample["verifiedBytes"] <= receiver["deliveredBinaryBytes"] <= sender["queuedBinaryBytes"] <= row["size"]
                    or not 0 <= drain["resultMs"] <= sample["requestMs"]):
                raise RuntimeError(f"Inconsistent drain and transfer observations in {arm} sample")


def compare(runs, samples, thresholds=None, trace=None):
    if tuple(run["delayMs"] for run in runs) != PROFILE:
        raise RuntimeError("Incomplete or misordered delay profiles")
    expected_order = arm_order(samples, ARMS if thresholds is None else tuple(thresholds))
    first = None
    for index, run in enumerate(runs):
        report = run["report"]
        if (report["deadlineMs"] != 3000 or report["syntheticMicrophoneGranted"] is not True
                or [(row["size"], row["trial"], row["arm"]) for row in report["loopbackSamples"]] != expected_order):
            raise RuntimeError(f"Invalid time budget, synthetic browser setup or arm order in run {index + 1}")
        if thresholds is not None:
            check_datachannel_samples(report, thresholds, trace)
        helper = report["chromeWebTransport"] if thresholds is None else None
        identity = [report["chrome"], report["node"], helper, report.get("chromeRawDataChannel"),
                    [(row["size"], row["sha256"]) for row in report["measurements"]]]
        if first is not None and identity != first:
            raise RuntimeError("Browser, helper or object identity changed between profiles")
        first = identity
    baseline = max(min(run["udpRoundTripsMs"]) for run in runs if not run["delayMs"])
    shaped = min(min(run["udpRoundTripsMs"]) for run in runs if run["delayMs"])
    if shaped - baseline < 18:
        raise RuntimeError("UDP calibration did not demonstrate the expected added loopback RTT")
    return {"baselineRttUpperMs": baseline, "delayedRttLowerMs": shaped, "minimumAddedRttMs": shaped - baseline}


def namespace_pids(name):
    return [int(pid) for pid in checked("ip", "netns", "pids", name).splitlines()]


def retire_namespace(name, inode, cleanup):
    remaining = namespace_pids(name)
    cleanup["forcedProcesses"] = len(remaining)
    with select.epoll() as waiter:
        handles = []
        pending = set()
        try:
            for pid in remaining:
                try:
                    handle = os.pidfd_open(pid)
                except ProcessLookupError:
                    continue
                handles.append(handle)
                try:
                    if os.stat(f"/proc/{pid}/ns/net").st_ino != inode:
                        raise RuntimeError("Refusing to stop a process outside the owned namespace")
                    signal.pidfd_send_signal(handle, signal.SIGKILL)
                    waiter.register(handle, select.EPOLLIN)
                    pending.add(handle)
                except (FileNotFoundError, ProcessLookupError):
                    continue
            deadline = time.monotonic() + 2
            while pending and time.monotonic() < deadline:
                for handle, _ in waiter.poll(max(0, deadline - time.monotonic()), len(pending)):
                    pending.remove(handle)
                    waiter.unregister(handle)
        finally:
            for handle in handles:
                os.close(handle)
    cleanup["remainingProcesses"] = len(namespace_pids(name))
    if cleanup["remainingProcesses"]:
        raise RuntimeError("Processes remain in the owned namespace")
    checked("ip", "netns", "delete", name)
    cleanup["namespaceRemoved"] = not Path("/run/netns", name).exists()
    if not cleanup["namespaceRemoved"]:
        raise RuntimeError("Owned namespace remained after deletion")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--node", required=True)
    parser.add_argument("--chrome", required=True)
    comparison = parser.add_mutually_exclusive_group(required=True)
    comparison.add_argument("--webtransport-binary")
    comparison.add_argument("--compare-chrome-drain", action="store_true")
    comparison.add_argument("--compare-chrome-raw-datachannel", action="store_true")
    parser.add_argument("--trace-chrome-drain", action="store_true")
    parser.add_argument("--samples", type=int, choices=(2, 4, 6), default=2)
    args = parser.parse_args()
    if args.trace_chrome_drain and not args.compare_chrome_drain:
        parser.error("--trace-chrome-drain requires --compare-chrome-drain")
    if platform.system() != "Linux":
        parser.error("This fixture needs Linux iproute2 and a disposable network namespace")
    uid, gid = int(os.environ.get("SUDO_UID", "0")), int(os.environ.get("SUDO_GID", "0"))
    if os.geteuid() != 0 or uid == 0 or gid == 0:
        parser.error("Use sudo from the non-root runner account")
    names = [args.node, args.chrome]
    if args.webtransport_binary is not None:
        names.append(args.webtransport_binary)
    executables = [Path(name).resolve(strict=True) for name in names]
    if not all(path.is_file() and os.access(path, os.X_OK) for path in executables):
        parser.error("Node, Chrome and any supplied Go helper must be executable files")
    node, chrome, *helpers = executables

    name = f"rs-object-{secrets.token_hex(6)}"
    receipt = {"v": 1, "scope": "Comparison of local Chrome implementations with synthetic verified objects",
               "profileDelayPerPacketMs": PROFILE, "runs": [], "failures": [], "cleanup": {"namespaceRemoved": False}}
    thresholds, trace = None, None
    if args.compare_chrome_drain:
        thresholds, trace = REFILL_THRESHOLDS, args.trace_chrome_drain
        mode_args = ["--compare-chrome-drain"]
        if trace:
            mode_args.append("--trace-chrome-drain")
        receipt["chromeDrainTrace"] = trace
    elif args.compare_chrome_raw_datachannel:
        thresholds = RAW_THRESHOLDS
        mode_args = ["--compare-chrome-raw-datachannel"]
        receipt["chromeRawDataChannel"] = True
    else:
        helper, = helpers
        with helper.open("rb") as binary:
            receipt["webTransportBinarySha256"] = file_digest(binary, "sha256").hexdigest()
        mode_args = ["--webtransport-binary", str(helper)]
    created = False
    inode = None

    def stop(signum, _frame):
        raise InterruptedError(f"Interrupted by signal {signum}")

    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, stop)
    try:
        # Repository ownership stays with the runner account, including Git's
        # exact-source read. Only disposable namespace configuration uses root.
        as_runner = ("setpriv", "--reuid", str(uid), "--regid", str(gid), "--clear-groups", "--no-new-privs")
        checked(*as_runner, "git", "diff", "--exit-code", "HEAD")
        receipt["sourceCommit"] = checked(*as_runner, "git", "rev-parse", "HEAD")
        receipt["kernel"] = platform.release()
        receipt["iproute2"] = checked("tc", "-V")
        prior_mask = signal.pthread_sigmask(signal.SIG_BLOCK, (signal.SIGINT, signal.SIGTERM))
        try:
            checked("ip", "netns", "add", name)
            created = True
            inode = Path("/run/netns", name).stat().st_ino
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, prior_mask)
        prefix = ("ip", "netns", "exec", name)
        checked("ip", "-n", name, "link", "set", "dev", "lo", "up")
        # Both veth ends stay in the same owned namespace. This advertises one
        # IPv4 host candidate even if Chrome omits lo from gathered candidates.
        # Linux routes packets to the assigned local address over dev lo.
        checked("ip", "-n", name, "link", "add", "rtc0", "type", "veth", "peer", "name", "rtc-sink0")
        for device in ("rtc0", "rtc-sink0"):
            checked("ip", "-n", name, "link", "set", "dev", device, "addrgenmode", "none")
            checked("ip", "-n", name, "link", "set", "dev", device, "up")
        checked("ip", "-n", name, "address", "add", PRIVATE_ADDRESS + "/32", "dev", "rtc0")
        confirm_links(name)
        with tempfile.TemporaryDirectory(prefix="relayswarm-object-netem-") as scratch:
            os.chown(scratch, uid, gid)
            env = ("env", "-i", "PATH=" + ISOLATED_PATH, f"HOME={scratch}", f"TMPDIR={scratch}", f"XDG_RUNTIME_DIR={scratch}")
            for profile in PROFILE:
                if namespace_pids(name):
                    raise RuntimeError("Previous profile left processes in the namespace")
                run = {"delayMs": profile}
                receipt["runs"].append(run)
                run["qdisc"] = configure_qdisc(prefix, profile)
                run["udpRoundTripsMs"] = json.loads(checked(*prefix, *as_runner, sys.executable, "-B", "-c", UDP_PROBE))
                result = subprocess.run((*prefix, *as_runner, *env, str(node), "scripts/bench-loopback-object.mjs",
                    "--chrome", str(chrome), *mode_args, "--samples", str(args.samples),
                    "--deadline-ms", "3000", "--linux-loopback-witness"),
                    cwd=ROOT, text=True, capture_output=True, timeout=180)
                run["exitCode"] = result.returncode
                run["report"] = json.loads(result.stdout) if result.stdout else None
                if result.returncode or not run["report"]:
                    raise RuntimeError("Browser comparison failed: " + result.stderr.strip()[-2000:])
            if namespace_pids(name):
                raise RuntimeError("Final profile left processes in the namespace")
        receipt["comparison"] = compare(receipt["runs"], args.samples, thresholds, trace)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        receipt["failures"].append(str(error))
    finally:
        for signum in (signal.SIGINT, signal.SIGTERM):
            signal.signal(signum, signal.SIG_IGN)
        if created:
            try:
                retire_namespace(name, inode, receipt["cleanup"])
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                receipt["failures"].append("Cleanup: " + str(error))
    receipt["ok"] = not receipt["failures"] and receipt["cleanup"]["namespaceRemoved"]
    print(json.dumps(receipt, indent=2, allow_nan=False))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
