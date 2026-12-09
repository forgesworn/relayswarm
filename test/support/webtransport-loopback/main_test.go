package main

import (
	"crypto/x509"
	"net"
	"strings"
	"testing"
)

func TestPeerSeatIsolation(t *testing.T) {
	donor := &net.UDPAddr{IP: donorSeatIP, Port: 12345}
	audience := &net.UDPAddr{IP: audienceSeatIP, Port: 23456}
	loopback := &net.UDPAddr{IP: loopbackIP, Port: 23456}
	if !matchesUDPPath(donor, audience, donorSeatIP, audienceSeatIP) ||
		!matchesUDPPath(loopback, loopback, loopbackIP, loopbackIP) {
		t.Fatal("exact peer and loopback endpoints must be accepted in their respective modes")
	}
	for _, pair := range [][2]net.Addr{
		{donor, loopback}, {donor, donor}, {audience, donor},
		{loopback, audience}, {donor, &net.TCPAddr{IP: audience.IP, Port: audience.Port}},
	} {
		if matchesUDPPath(pair[0], pair[1], donorSeatIP, audienceSeatIP) {
			t.Fatalf("accepted an out-of-scope peer route %v", pair)
		}
	}
	err := run("http://127.0.0.1:12345", true, true)
	if err == nil || !strings.Contains(err.Error(), "mutually exclusive") {
		t.Fatalf("peer seat and HTTP/2 comparison must be incompatible, got %v", err)
	}
}

func TestCertificateMatchesOnlyItsBindAddress(t *testing.T) {
	for _, ip := range []net.IP{loopbackIP, donorSeatIP} {
		cert, err := makeCertificate(ip)
		if err != nil {
			t.Fatal(err)
		}
		leaf, err := x509.ParseCertificate(cert.Certificate[0])
		if err != nil {
			t.Fatal(err)
		}
		if len(leaf.IPAddresses) != 1 || !leaf.IPAddresses[0].Equal(ip) ||
			len(leaf.DNSNames) != 0 || leaf.VerifyHostname(ip.String()) != nil {
			t.Fatalf("certificate must match only %s", ip)
		}
	}
}
