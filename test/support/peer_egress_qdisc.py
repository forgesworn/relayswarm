#!/usr/bin/env python3
"""Apply or independently read the fixed peer-egress profile inside an owned Linux fixture namespace."""

import argparse
import json
import os
import platform
import re
import subprocess
import time


RATE_BITS = 10_000_000
BURST_BYTES = 16_384
QUEUE_BYTES = 65_536
DONOR_IP = "192.0.2.1"
AUDIENCE_IP = "192.0.2.2"
DEVICE = "peer0"
PREFIX_LENGTH = 30
SHAPED_HANDLE = "10:"
PROFILE = {
    "version": 1,
    "id": "fixture-donor-peer-link-10mbit",
    "capBitsPerSecond": RATE_BITS,
    "burstBytes": BURST_BYTES,
    "queueBytes": QUEUE_BYTES,
    "device": DEVICE,
    "selector": {"direction": "egress", "traffic": "all"},
}


def command(*args, timeout=4):
    result = subprocess.run(args, text=True, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"{' '.join(args)} failed: {result.stderr.strip()}")
    return result.stdout


def verify_fixture(donor, expected_inode):
    if platform.system() != "Linux" or os.geteuid() != 0:
        raise RuntimeError("Run inside an owned Linux fixture namespace as root")
    if not re.fullmatch(r"rs-(cap-[0-9a-f]{12}|browser-[0-9a-f]{10})-d", donor):
        raise RuntimeError("Expected a disposable donor namespace name")
    current_inode = os.stat("/proc/self/ns/net").st_ino
    audience = donor[:-1] + "a"
    if (expected_inode <= 0 or current_inode != expected_inode
            or current_inode != os.stat(f"/run/netns/{donor}").st_ino
            or current_inode in (os.stat("/proc/1/ns/net").st_ino, os.stat(f"/run/netns/{audience}").st_ino)):
        raise RuntimeError("Current network namespace is not the expected donor fixture")
    links = {link["ifname"]: link for link in json.loads(command("ip", "-j", "-d", "link", "show"))}
    [interface] = json.loads(command("ip", "-j", "-4", "addr", "show", "dev", DEVICE))
    addresses = [(address.get("local"), address.get("prefixlen")) for address in interface["addr_info"]]
    if (set(links) != {"lo", DEVICE} or links[DEVICE].get("linkinfo", {}).get("info_kind") != "veth"
            or addresses != [(DONOR_IP, PREFIX_LENGTH)]
            or any(command("ip", family, "route", "show", "default").strip() for family in ("-4", "-6"))):
        raise RuntimeError("Expected the isolated donor veth, fixed IPv4 address and no default route")
    return sorted(links)


def apply_qdisc():
    command("tc", "qdisc", "add", "dev", DEVICE, "root", "handle", SHAPED_HANDLE, "tbf",
            "rate", f"{RATE_BITS}bit", "burst", str(BURST_BYTES), "limit", str(QUEUE_BYTES))


def verify_readback(qdiscs):
    if len(qdiscs) != 1:
        raise RuntimeError("Expected one root qdisc on the donor peer link")
    [row] = qdiscs
    fields = {"root": True, "kind": "tbf", "handle": SHAPED_HANDLE}
    options = {"rate": RATE_BITS // 8, "burst": BURST_BYTES, "limit": QUEUE_BYTES}
    if (any(row.get(key) != value for key, value in fields.items())
            or any(row["options"].get(key) != value for key, value in options.items())):
        raise RuntimeError("Unexpected donor root TBF readback")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("apply", "readback"))
    parser.add_argument("--donor", required=True)
    parser.add_argument("--namespace-inode", required=True, type=int)
    args = parser.parse_args()
    receipt = {"version": 1, "operation": args.operation, "profile": PROFILE, "ok": False,
               "namespaceInode": None}
    try:
        receipt["interfaces"] = verify_fixture(args.donor, args.namespace_inode)
        receipt["namespaceInode"] = str(args.namespace_inode)
        if args.operation == "apply":
            apply_qdisc()
        # Raw TBF output includes the kernel's byte limit alongside rate and burst.
        receipt["qdiscReadStartedEpochMs"] = time.time_ns() / 1_000_000
        try:
            dump = command("tc", "-r", "-s", "-j", "qdisc", "show", "dev", DEVICE)
        finally:
            receipt["qdiscReadFinishedEpochMs"] = time.time_ns() / 1_000_000
        receipt["qdiscs"] = json.loads(dump)
        verify_readback(receipt["qdiscs"])
        receipt["ok"] = True
    except (OSError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError, ValueError) as error:
        receipt["failure"] = f"{type(error).__name__}: {error}"
    print(json.dumps(receipt, allow_nan=False))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
