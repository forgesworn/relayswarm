#!/usr/bin/env python3
"""Fixed netem and UDP witnesses for the owned two-seat Chrome fixture."""

import json
import os
import re
import socket
import sys
import time

from peer_egress_qdisc import AUDIENCE_IP, DEVICE, DONOR_IP, PREFIX_LENGTH, command


HANDLE = "11:"
QUEUE_PACKETS = 16_384
DELAYS = (0, 12)
UNITS = {"ns": 0.000001, "us": 0.001, "ms": 1, "s": 1000}
COUNTERS = ("bytes", "packets", "drops", "overlimits")


def verify_link(name, expected_inode):
    match = re.fullmatch(r"rs-browser-[0-9a-f]{10}-([da])", name)
    if not match or sys.platform != "linux" or os.geteuid() != 0:
        raise RuntimeError("Run the delay control inside an owned Chrome fixture namespace")
    role = match[1]
    own, peer = (DONOR_IP, AUDIENCE_IP) if role == "d" else (AUDIENCE_IP, DONOR_IP)
    other = name[:-1] + ("a" if role == "d" else "d")
    inode = os.stat("/proc/self/ns/net").st_ino
    if (inode != expected_inode or inode != os.stat(f"/run/netns/{name}").st_ino
            or inode in (os.stat("/proc/1/ns/net").st_ino, os.stat(f"/run/netns/{other}").st_ino)):
        raise RuntimeError("Unexpected Chrome fixture namespace")
    links = {link["ifname"]: link for link in json.loads(command("ip", "-j", "-d", "link", "show"))}
    [interface] = json.loads(command("ip", "-j", "-4", "addr", "show", "dev", DEVICE))
    addresses = [(address.get("local"), address.get("prefixlen")) for address in interface["addr_info"]]
    [route] = json.loads(command("ip", "-4", "-j", "route", "get", peer, "from", own))
    if (set(links) != {"lo", DEVICE} or links[DEVICE].get("linkinfo", {}).get("info_kind") != "veth"
            or not {"UP", "LOWER_UP"}.issubset(links[DEVICE].get("flags", []))
            or addresses != [(own, PREFIX_LENGTH)] or route.get("dst") != peer or route.get("dev") != DEVICE
            or route.get("type", "unicast") != "unicast" or "gateway" in route
            or any(command("ip", family, "route", "show", "default").strip() for family in ("-4", "-6"))):
        raise RuntimeError("Expected the isolated veth, fixed IPv4 address and direct peer route")


def readback():
    [row] = json.loads(command("tc", "-s", "-j", "qdisc", "show", "dev", DEVICE))
    # Text exposes the delay unit consistently, including the omitted zero.
    text = command("tc", "qdisc", "show", "dev", DEVICE).strip()
    match = re.fullmatch(rf"qdisc netem {HANDLE} root (?:refcnt \d+ )?limit {QUEUE_PACKETS}"
                         r"(?: delay (\d+(?:\.\d+)?)(ns|us|ms|s))?(?: seed \d+)?", text)
    if not match or row.get("root") is not True or row.get("kind") != "netem" or row.get("handle") != HANDLE:
        raise RuntimeError("Unexpected root netem on the fixture link")
    delay_ms = float(match[1]) * UNITS[match[2]] if match[1] else 0
    if delay_ms not in DELAYS or any(type(row.get(field)) is not int or row[field] < 0 for field in COUNTERS):
        raise RuntimeError("Unexpected netem delay or missing qdisc counters")
    return {"delayMs": delay_ms, **{field: row[field] for field in COUNTERS}}


def shape(operation, name, expected_inode, delay_ms=None):
    verify_link(name, expected_inode)
    if operation != "readback":
        if delay_ms not in DELAYS:
            raise ValueError("Only 0 and 12 ms fixture delays are supported")
        if operation == "change":
            readback()
        action = "add" if operation == "apply" else "change"
        command("tc", "qdisc", action, "dev", DEVICE, "root", "handle", HANDLE, "netem",
                "limit", str(QUEUE_PACKETS), "delay", f"{delay_ms}ms")
    profile = readback()
    if delay_ms is not None and profile["delayMs"] != delay_ms:
        raise RuntimeError("Kernel netem delay differed from the requested setting")
    return profile


def echo():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as link:
        link.settimeout(1.5)
        link.bind((AUDIENCE_IP, 0))
        print(link.getsockname()[1], flush=True)
        for _ in range(4):
            payload, sender = link.recvfrom(64)
            if sender[0] != DONOR_IP or len(payload) != 16:
                raise RuntimeError("Unexpected peer UDP echo packet")
            link.sendto(payload, sender)


def probe(port):
    if not 1023 < port <= 65535:
        raise ValueError("Invalid fixture UDP echo port")
    timings = []
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as link:
        link.settimeout(1.25)
        link.bind((DONOR_IP, 0))
        link.connect((AUDIENCE_IP, port))
        # The first exchange resolves the veth neighbours and is untimed.
        for _ in range(4):
            token = os.urandom(16)
            started = time.monotonic_ns()
            link.send(token)
            if link.recv(64) != token:
                raise RuntimeError("Unexpected peer UDP reply")
            timings.append((time.monotonic_ns() - started) / 1_000_000)
    print(json.dumps(timings[1:]))


if __name__ == "__main__":
    operation = sys.argv[1]
    if operation == "udp-echo" and len(sys.argv) == 2:
        echo()
    elif operation == "udp-probe" and len(sys.argv) == 3:
        probe(int(sys.argv[2]))
    elif operation == "readback" and len(sys.argv) == 4:
        print(json.dumps(shape(operation, sys.argv[2], int(sys.argv[3]))))
    elif operation in ("apply", "change") and len(sys.argv) == 5:
        print(json.dumps(shape(operation, sys.argv[2], int(sys.argv[3]), int(sys.argv[4]))))
    else:
        raise SystemExit("Invalid Chrome fixture delay operation")
