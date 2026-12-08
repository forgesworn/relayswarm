#!/usr/bin/env python3
"""Calibrate an isolated Linux peer link with iproute2, util-linux and iperf3.

Run from trusted source on a Linux VM with iperf3 3.16 or later:
  sudo -n python3 test/support/calibrate-peer-egress.py > peer-egress-calibration.json
Save stdout as a receipt. Exit 1 means the calibration or cleanup failed.
"""

import argparse
import json
import math
import os
import platform
import secrets
import shutil
import signal
import statistics
import subprocess
import time


RATE_BITS = 10_000_000
BURST_BYTES = 16_384
QUEUE_BYTES = 65_536
DONOR_IP = "192.0.2.1"
AUDIENCE_IP = "192.0.2.2"
DEVICE = "peer0"
SECONDS = 6
UDP_PAYLOAD_BYTES = 1200
# Each probe has its own one-off iperf3 listener. Reverse means reversing the
# client and server namespaces, preserving unambiguous receiver-side JSON.
PROBES = {
    "cappedUdp": ("donor", "audience", 46001, "UDP", "16M"),
    "reverseUdp": ("audience", "donor", 46002, "UDP", "16M"),
    "bypassTcp": ("donor", "audience", 46003, "TCP", "32M"),
}


def command(*args, timeout=4):
    result = subprocess.run(args, text=True, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"{' '.join(args)} failed: {result.stderr.strip()}")
    return result.stdout


class Network:
    def __init__(self):
        token = secrets.token_hex(6)
        self.names = {"donor": f"rs-cap-{token}-d", "audience": f"rs-cap-{token}-a"}
        self.ips = {"donor": DONOR_IP, "audience": AUDIENCE_IP}
        self.owned = []
        self.jobs = {}

    def prefix(self, seat):
        return ("ip", "netns", "exec", self.names[seat])

    def create(self):
        # Defer Ctrl-C/termination until each new resource has an owner entry.
        for name in self.names.values():
            previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, (signal.SIGINT, signal.SIGTERM))
            try:
                command("ip", "netns", "add", name)
                self.owned.append(name)
            finally:
                signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
        donor, audience = self.names.values()
        command("ip", "-n", donor, "link", "add", DEVICE, "type", "veth", "peer", "name", "peer1", "netns", audience)
        command("ip", "-n", audience, "link", "set", "peer1", "name", DEVICE)
        for seat, name in self.names.items():
            command("ip", "-n", name, "addr", "add", f"{self.ips[seat]}/30", "dev", DEVICE)
            command("ip", "-n", name, "link", "set", "dev", DEVICE, "up")
            command("ip", "-n", name, "link", "set", "dev", "lo", "up")
        # All traffic takes band 2 unless the explicit UDP tuple selects 1:1.
        # No qdisc or route is changed in the initial namespace.
        tc = (*self.prefix("donor"), "tc")
        command(*tc, "qdisc", "add", "dev", DEVICE, "root", "handle", "1:", "prio", "bands", "2", "priomap", *(["1"] * 16))
        command(*tc, "qdisc", "add", "dev", DEVICE, "parent", "1:1", "handle", "10:", "tbf",
                "rate", f"{RATE_BITS // 1_000_000}mbit", "burst", str(BURST_BYTES), "limit", str(QUEUE_BYTES))
        command(*tc, "qdisc", "add", "dev", DEVICE, "parent", "1:2", "handle", "20:", "pfifo", "limit", "1000")
        command(*tc, "filter", "add", "dev", DEVICE, "parent", "1:", "protocol", "ip", "prio", "10", "flower",
                "skip_hw", "src_ip", DONOR_IP, "dst_ip", AUDIENCE_IP, "ip_proto", "udp", "classid", "1:1")

    def counters(self):
        return {
            "qdiscs": json.loads(command(*self.prefix("donor"), "tc", "-s", "-j", "qdisc", "show", "dev", DEVICE)),
            "filters": json.loads(command(*self.prefix("donor"), "tc", "-s", "-j", "filter", "show", "dev", DEVICE)),
        }

    def start(self, label, seat, *args):
        previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, (signal.SIGINT, signal.SIGTERM))
        try:
            self.jobs[label] = subprocess.Popen(
                (*self.prefix(seat), "setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", "--no-new-privs",
                 "iperf3", "--json", "--bind", self.ips[seat], *args),
                cwd="/", text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)

    def probe(self, receipt):
        for name, (_, server, port, _, _) in PROBES.items():
            self.start(f"{name}:receiver", server, "--server", "--one-off", "--port", str(port))
        ready_by = time.monotonic() + 4
        pending = set(PROBES)
        while pending:
            for name in tuple(pending):
                _, server, port, _, _ = PROBES[name]
                if self.jobs[f"{name}:receiver"].poll() is not None:
                    raise RuntimeError(f"{name} receiver failed to start")
                if command(*self.prefix(server), "ss", "-H", "-ltn", f"sport = :{port}", timeout=1).strip():
                    pending.remove(name)
            if pending and time.monotonic() >= ready_by:
                raise RuntimeError(f"iperf3 listeners did not become ready: {sorted(pending)}")
            if pending:
                time.sleep(0.02)
        starts = []
        for name, (client, server, port, protocol, offered_rate) in PROBES.items():
            starts.append(time.monotonic())
            udp = ("--udp", "--length", str(UDP_PAYLOAD_BYTES)) if protocol == "UDP" else ()
            self.start(f"{name}:sender", client, "--client", self.ips[server], "--port", str(port), *udp,
                       "--bitrate", offered_rate, "--omit", "1", "--interval", "1", "--time", str(SECONDS))
        receipt["clientLaunchSpreadMs"] = (max(starts) - min(starts)) * 1000
        deadline = time.monotonic() + SECONDS + 8
        for label, process in self.jobs.items():
            out, err = process.communicate(timeout=max(0.05, deadline - time.monotonic()))
            try:
                result = json.loads(out)
            except json.JSONDecodeError:
                result = {"unparsedStdout": out}
            receipt["probes"][label] = {"exit": process.returncode, "stderr": err, "result": result}

    def close(self, receipt):
        stopped = 0
        removed = []
        for label, process in self.jobs.items():
            try:
                if process.poll() is None:
                    # The worker inherits the acquisition signal mask.
                    process.kill()
                    stopped += 1
                out, err = process.communicate(timeout=2)
                if label not in receipt["probes"]:
                    receipt["probes"][label] = {"exit": process.returncode, "stdout": out, "stderr": err}
            except (OSError, subprocess.SubprocessError) as error:
                receipt["failures"].append(f"teardown {label}: {error}")
        for name in reversed(self.owned):
            try:
                command("ip", "netns", "delete", name)
                removed.append(name)
            except (RuntimeError, subprocess.SubprocessError) as error:
                receipt["failures"].append(f"teardown: {error}")
        receipt["cleanup"] = {"namespacesCreated": self.owned, "namespacesRemoved": removed,
                              "processesStarted": len(self.jobs), "processesStoppedInCleanup": stopped}


def settled_rates(probe, expected_protocol, sender):
    result = probe["result"]
    if probe["exit"] or "error" in result or "start" not in result:
        raise ValueError(f"Invalid iperf3 result for {expected_protocol} {'sender' if sender else 'receiver'}")
    test = result["start"]["test_start"]
    if (test["protocol"], test["num_streams"], test["omit"], test["duration"], test["reverse"]) != (expected_protocol, 1, 1, SECONDS, 0):
        raise ValueError("Unexpected iperf3 test settings")
    intervals = [interval["sum"] for interval in result["intervals"]]
    settled = [row for row in intervals if row["omitted"] is False and 0.9 <= row["seconds"] <= 1.1]
    if len(settled) < SECONDS - 1:
        raise ValueError("Missing settled one-second iperf3 intervals")
    rates = []
    for row in settled:
        if row["sender"] is not sender or not isinstance(row["bytes"], int) or row["bytes"] <= 0:
            raise ValueError("Missing explicitly attributed positive iperf3 interval bytes")
        rates.append(8 * row["bytes"] / row["seconds"])
    return rates


def delta_counters(before, after, handle):
    first, last = (next((row for row in data["qdiscs"] if row["handle"] == handle), None) for data in (before, after))
    if first is None or last is None:
        raise ValueError(f"Missing qdisc counters at {handle}")
    counters = {key: last[key] - first[key] for key in ("bytes", "packets", "drops", "overlimits")}
    if any(value < 0 for value in counters.values()):
        raise ValueError(f"Non-monotonic qdisc counters at {handle}")
    return counters


def assess(receipt):
    flows = {}
    for name, (_, _, _, protocol, _) in PROBES.items():
        sent = settled_rates(receipt["probes"][f"{name}:sender"], protocol, True)
        received = settled_rates(receipt["probes"][f"{name}:receiver"], protocol, False)
        flows[name] = {"sendMedianBitsPerSecond": statistics.median(sent),
                       "receiveMedianBitsPerSecond": statistics.median(received),
                       "receiveMaxBitsPerSecond": max(received), "receivedIntervals": len(received)}
    shaped = delta_counters(receipt["before"], receipt["after"], "10:")
    bypass = delta_counters(receipt["before"], receipt["after"], "20:")
    checks = {
        "concurrentClients": math.isfinite(receipt["clientLaunchSpreadMs"]) and receipt["clientLaunchSpreadMs"] <= 250,
        "cappedUdpOfferedAboveCap": flows["cappedUdp"]["sendMedianBitsPerSecond"] >= 14_000_000,
        # iperf3 counts UDP payload, while the qdisc charges packet bytes.
        "cappedUdpReceiveRate": 9_000_000 <= flows["cappedUdp"]["receiveMedianBitsPerSecond"] <= RATE_BITS
        and flows["cappedUdp"]["receiveMaxBitsPerSecond"] <= 10_200_000,
        "reverseUdpBypassesCap": flows["reverseUdp"]["receiveMedianBitsPerSecond"] >= 14_000_000,
        "tcpBypassesCap": flows["bypassTcp"]["receiveMedianBitsPerSecond"] >= 24_000_000,
        "qdiscShowsShaping": shaped["overlimits"] > 0 and shaped["bytes"] >= 5_000_000 and shaped["packets"] > 0,
        "qdiscShowsBypass": bypass["bytes"] >= 15_000_000 and bypass["packets"] > 0,
    }
    return {"ok": all(checks.values()), "checks": checks, "flows": flows, "qdiscDelta": {"shaped": shaped, "bypass": bypass}}


def interrupted(signum, _frame):
    raise InterruptedError(f"Interrupted by signal {signum}")


def main():
    argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter).parse_args()
    receipt = {"version": 1, "scope": "synthetic-ipv4-udp-veth-calibration", "ok": False, "probes": {}, "failures": [],
               "profile": {"capBitsPerSecond": RATE_BITS, "burstBytes": BURST_BYTES, "queueBytes": QUEUE_BYTES,
                           "probeSeconds": SECONDS, "udpPayloadBytes": UDP_PAYLOAD_BYTES}}
    network = Network()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupted)
    try:
        if platform.system() != "Linux" or os.geteuid() != 0:
            raise RuntimeError("Run this trusted fixture with sudo on Linux")
        for tool in ("ip", "tc", "ss", "setpriv", "iperf3"):
            if not shutil.which(tool):
                raise RuntimeError(f"Required tool is missing: {tool}")
        receipt["environment"] = {"kernel": platform.release(), "tc": command("tc", "-V").strip(),
                                  "iperf3": command("iperf3", "--version").splitlines()[0]}
        network.create()
        receipt["before"] = network.counters()
        network.probe(receipt)
        receipt["after"] = network.counters()
        receipt["assessment"] = assess(receipt)
        receipt["failures"].extend(name for name, passed in receipt["assessment"]["checks"].items() if not passed)
    except (OSError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError, ValueError) as error:
        receipt["failures"].append(f"{type(error).__name__}: {error}")
    finally:
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, signal.SIG_IGN)
        network.close(receipt)
    receipt["ok"] = not receipt["failures"] and receipt.get("assessment", {}).get("ok", False)
    print(json.dumps(receipt, indent=2, allow_nan=False))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
