package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	webtransport "github.com/quic-go/webtransport-go"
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
	err := run("http://127.0.0.1:12345", true, true, true)
	if err == nil || !strings.Contains(err.Error(), "mutually exclusive") {
		t.Fatalf("peer seat and HTTP/2 comparison must be incompatible, got %v", err)
	}
	err = run("http://127.0.0.1:12345", false, false, true)
	if err == nil || !strings.Contains(err.Error(), "require the donor peer seat") {
		t.Fatalf("peer reuse must require the donor mode, got %v", err)
	}
}

func TestReusableSessionContinuesAfterRemoteResetAndCapsRequests(t *testing.T) {
	const (
		size         = 200_000
		wantRequests = 6
	)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	deadline, _ := ctx.Deadline()
	cert, err := makeCertificate(loopbackIP)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: loopbackIP})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { socket.Close() })
	body := bytes.Repeat([]byte{0x31}, size)
	server := &webtransport.Server{H3: &http3.Server{
		TLSConfig:  &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{http3.NextProtoH3}},
		QUICConfig: &quic.Config{Versions: []quic.Version{quic.Version1}, MaxIncomingStreams: 1 + peerReuseStreams},
	}}
	server.H3.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		session, err := server.Upgrade(w, r)
		if err != nil {
			return
		}
		serve(session, map[uint32][]byte{size: body}, sessionTimeout, peerReuseStreams)
	})
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		_ = server.Serve(socket)
	}()
	t.Cleanup(func() {
		if err := server.Close(); err != nil {
			t.Error(err)
		}
		<-stopped
	})
	client := &webtransport.Transport{
		TLSClientConfig: &tls.Config{RootCAs: roots},
		QUICConfig: &quic.Config{
			Versions:                         []quic.Version{quic.Version1},
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			InitialStreamReceiveWindow:       16_384,
			MaxStreamReceiveWindow:           16_384,
		},
	}
	url := "https://" + socket.LocalAddr().String() + "/object"
	_, session, err := client.Dial(ctx, url, http.Header{"Origin": {"https://" + socket.LocalAddr().String()}})
	t.Cleanup(func() { client.Close() })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { session.CloseWithError(0, "") })
	request := func() *webtransport.Stream {
		t.Helper()
		stream, err := session.OpenStreamSync(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if err := stream.SetDeadline(deadline); err != nil {
			t.Fatal(err)
		}
		if _, err := stream.Write(binary.BigEndian.AppendUint32(nil, size)); err != nil {
			t.Fatal(err)
		}
		if err := stream.Close(); err != nil {
			t.Fatal(err)
		}
		return stream
	}
	for slot := range wantRequests {
		stream := request()
		if slot == 1 {
			// Keep the sender back-pressured, then reset during its response.
			// The next request must use the same session and spend a new slot.
			var first [1]byte
			if _, err := io.ReadFull(stream, first[:]); err != nil || first[0] != body[0] {
				t.Fatalf("reset witness did not start receiving: %v", err)
			}
			stream.CancelRead(1)
			continue
		}
		received, err := io.ReadAll(stream)
		if err != nil || !bytes.Equal(received, body) {
			t.Fatalf("slot %d delivered %d bytes: %v", slot+1, len(received), err)
		}
	}
	extra := request()
	if err := extra.SetReadDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	var first [1]byte
	n, err := extra.Read(first[:])
	if timeout, ok := errors.AsType[net.Error](err); n != 0 || !ok || !timeout.Timeout() {
		t.Fatalf("a seventh request must not receive a response, got %d bytes: %v", n, err)
	}
	extra.CancelRead(1)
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
