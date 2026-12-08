#!/usr/bin/env python3
"""Apply or independently read the fixed peer-egress profile inside an owned Linux fixture namespace."""

import argparse
import json
import os
import platform
import re
import subprocess


RATE_BITS = 10_000_000
BURST_BYTES = 16_384
QUEUE_BYTES = 65_536
DONOR_IP = "192.0.2.1"
AUDIENCE_IP = "192.0.2.2"
DEVICE = "peer0"
PREFIX_LENGTH = 30
ROOT_HANDLE, SHAPED_HANDLE, BYPASS_HANDLE = "1:", "10:", "20:"
SHAPED_CLASS, BYPASS_CLASS = "1:1", "1:2"
FILTER_PRIORITY = 10
BYPASS_PACKETS = 1000
PRIORITY_MAP = [1] * 16
PROFILE = {
    "version": 1,
    "id": "fixture-donor-ipv4-udp-10mbit",
    "capBitsPerSecond": RATE_BITS,
    "burstBytes": BURST_BYTES,
    "queueBytes": QUEUE_BYTES,
    "device": DEVICE,
    "selector": {"source": DONOR_IP, "destination": AUDIENCE_IP, "family": "ipv4", "protocol": "udp"},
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
    links = json.loads(command("ip", "-j", "-d", "link", "show", "dev", DEVICE))
    [interface] = json.loads(command("ip", "-j", "-4", "addr", "show", "dev", DEVICE))
    addresses = [(address.get("local"), address.get("prefixlen")) for address in interface["addr_info"]]
    if (len(links) != 1 or links[0].get("linkinfo", {}).get("info_kind") != "veth"
            or addresses != [(DONOR_IP, PREFIX_LENGTH)]
            or any(command("ip", family, "route", "show", "default").strip() for family in ("-4", "-6"))):
        raise RuntimeError("Expected the isolated donor veth, fixed IPv4 address and no default route")


def apply_qdisc():
    command("tc", "qdisc", "add", "dev", DEVICE, "root", "handle", ROOT_HANDLE, "prio", "bands", "2",
            "priomap", *map(str, PRIORITY_MAP))
    command("tc", "qdisc", "add", "dev", DEVICE, "parent", SHAPED_CLASS, "handle", SHAPED_HANDLE, "tbf",
            "rate", f"{RATE_BITS}bit", "burst", str(BURST_BYTES), "limit", str(QUEUE_BYTES))
    command("tc", "qdisc", "add", "dev", DEVICE, "parent", BYPASS_CLASS, "handle", BYPASS_HANDLE, "pfifo",
            "limit", str(BYPASS_PACKETS))
    command("tc", "filter", "add", "dev", DEVICE, "parent", ROOT_HANDLE, "protocol", "ip", "prio", str(FILTER_PRIORITY),
            "flower", "skip_hw", "src_ip", DONOR_IP, "dst_ip", AUDIENCE_IP, "ip_proto", "udp", "classid", SHAPED_CLASS)


def verify_readback(qdiscs, filters):
    expected_qdiscs = {
        ROOT_HANDLE: ({"root": True, "kind": "prio"}, {"bands": 2, "priomap": PRIORITY_MAP}),
        SHAPED_HANDLE: ({"parent": SHAPED_CLASS, "kind": "tbf"},
                        {"rate": RATE_BITS // 8, "burst": BURST_BYTES, "limit": QUEUE_BYTES}),
        BYPASS_HANDLE: ({"parent": BYPASS_CLASS, "kind": "pfifo"}, {"limit": BYPASS_PACKETS}),
    }
    if len(qdiscs) != len(expected_qdiscs) or {row["handle"] for row in qdiscs} != set(expected_qdiscs):
        raise RuntimeError("Unexpected qdisc handles")
    for row in qdiscs:
        fields, options = expected_qdiscs[row["handle"]]
        if (any(row.get(key) != value for key, value in fields.items())
                or any(row["options"].get(key) != value for key, value in options.items())):
            raise RuntimeError(f"Unexpected qdisc readback at {row['handle']}")

    header = {"parent": ROOT_HANDLE, "protocol": "ip", "pref": FILTER_PRIORITY, "kind": "flower", "chain": 0}
    expected_keys = {"eth_type": "ipv4", "ip_proto": "udp", "src_ip": DONOR_IP, "dst_ip": AUDIENCE_IP}
    # tc may emit a block header before the single installed flower rule.
    rules = [row["options"] for row in filters if "options" in row]
    if (not 1 <= len(filters) <= 2 or len(rules) != 1
            or any(any(row.get(key) != value for key, value in header.items()) for row in filters)):
        raise RuntimeError("Expected one software IPv4 flower rule")
    [rule] = rules
    if (rule.get("keys") != expected_keys or rule.get("classid") != SHAPED_CLASS
            or rule.get("skip_hw") is not True or "actions" in rule or "indev" in rule):
        raise RuntimeError("Unexpected donor to audience UDP classification")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("apply", "readback"))
    parser.add_argument("--donor", required=True)
    parser.add_argument("--namespace-inode", required=True, type=int)
    args = parser.parse_args()
    receipt = {"version": 1, "operation": args.operation, "profile": PROFILE, "ok": False,
               "namespaceInode": None}
    try:
        verify_fixture(args.donor, args.namespace_inode)
        receipt["namespaceInode"] = str(args.namespace_inode)
        if args.operation == "apply":
            apply_qdisc()
        # Raw TBF output includes the kernel's byte limit alongside rate and burst.
        receipt["qdiscs"] = json.loads(command("tc", "-r", "-s", "-j", "qdisc", "show", "dev", DEVICE))
        receipt["filters"] = json.loads(command("tc", "-s", "-j", "filter", "show", "dev", DEVICE))
        verify_readback(receipt["qdiscs"], receipt["filters"])
        receipt["ok"] = True
    except (OSError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError, ValueError) as error:
        receipt["failure"] = f"{type(error).__name__}: {error}"
    print(json.dumps(receipt, allow_nan=False))
    return 0 if receipt["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
