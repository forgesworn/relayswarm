// Serves one deterministic fixture object per fresh loopback WebTransport session.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"runtime"
	"runtime/debug"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	webtransport "github.com/quic-go/webtransport-go"
)

const (
	webTransportVersion = "v0.13.0"
	quicGoVersion       = "v0.66.0"
	setupTimeout        = 10 * time.Second
	sessionTimeout      = 35 * time.Second
	shutdownTimeout     = 3 * time.Second
)

var loopbackIP = net.IPv4(127, 0, 0, 1)

type connectionKey struct{}

type connection struct {
	quic *quic.Conn
	used atomic.Bool
}

func run(origin string) error {
	if err := checkOrigin(origin); err != nil {
		return err
	}
	if err := checkVersions(); err != nil {
		return err
	}
	cert, err := makeCertificate()
	if err != nil {
		return fmt.Errorf("create ephemeral loopback certificate: %w", err)
	}
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: loopbackIP})
	if err != nil {
		return fmt.Errorf("bind WebTransport loopback socket: %w", err)
	}
	defer socket.Close()
	settings := &quic.Config{
		Versions:              []quic.Version{quic.Version1},
		HandshakeIdleTimeout:  setupTimeout,
		MaxIdleTimeout:        sessionTimeout,
		MaxIncomingStreams:    2, // Extended CONNECT and its one object stream.
		MaxIncomingUniStreams: 8, // HTTP/3 and QPACK control streams.
		Allow0RTT:             false,
	}
	server := &webtransport.Server{
		H3: &http3.Server{
			TLSConfig: &tls.Config{
				Certificates:           []tls.Certificate{cert},
				MinVersion:             tls.VersionTLS13,
				NextProtos:             []string{http3.NextProtoH3},
				SessionTicketsDisabled: true,
			},
			QUICConfig: settings,
			ConnContext: func(ctx context.Context, conn *quic.Conn) context.Context {
				return context.WithValue(ctx, connectionKey{}, &connection{quic: conn})
			},
		},
		ReorderingTimeout: setupTimeout,
		CheckOrigin: func(r *http.Request) bool {
			values := r.Header.Values("Origin")
			return len(values) == 1 && values[0] == origin
		},
	}
	objects := make(map[uint32][]byte, 3)
	for _, size := range []uint32{200_000, 670_000, 6_291_456} {
		body := make([]byte, size)
		for index := range body {
			body[index] = byte((index*31 + 7) & 255)
		}
		objects[size] = body
	}
	authority := socket.LocalAddr().String()
	server.H3.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RequestURI() != "/object" || r.Host != authority || r.Method != http.MethodConnect {
			http.NotFound(w, r)
			return
		}
		conn, ok := r.Context().Value(connectionKey{}).(*connection)
		if !ok || !conn.isFreshLoopback() || !server.CheckOrigin(r) {
			http.Error(w, "fixture connection or origin rejected", http.StatusForbidden)
			return
		}
		if !conn.used.CompareAndSwap(false, true) {
			http.Error(w, "one session per fixture connection", http.StatusConflict)
			return
		}
		session, err := server.Upgrade(w, r)
		if err != nil {
			http.Error(w, "WebTransport upgrade refused", http.StatusBadRequest)
			return
		}
		defer conn.quic.CloseWithError(0, "")
		serve(session, objects)
	})
	serveDone := make(chan error, 1)
	go func() { serveDone <- server.Serve(socket) }()
	defer func() {
		closed := make(chan struct{})
		go func() {
			defer close(closed)
			_ = server.Close()
		}()
		select {
		case <-closed:
		case <-time.After(shutdownTimeout):
		}
	}()
	fingerprint := sha256.Sum256(cert.Certificate[0])
	if err := json.NewEncoder(os.Stdout).Encode(map[string]string{
		"url":                 "https://" + authority + "/object",
		"certSha256":          hex.EncodeToString(fingerprint[:]),
		"goVersion":           runtime.Version(),
		"webTransportVersion": webTransportVersion,
		"quicGoVersion":       quicGoVersion,
	}); err != nil {
		return err
	}
	stdinDone := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, os.Stdin)
		stdinDone <- err
	}()
	select {
	case err := <-stdinDone:
		return err
	case err := <-serveDone:
		return fmt.Errorf("WebTransport listener stopped: %w", err)
	}
}

func (c *connection) isFreshLoopback() bool {
	state := c.quic.ConnectionState()
	if state.Version != quic.Version1 || state.Used0RTT || state.TLS.DidResume ||
		!state.TLS.HandshakeComplete || state.TLS.NegotiatedProtocol != http3.NextProtoH3 {
		return false
	}
	for _, addr := range []net.Addr{c.quic.LocalAddr(), c.quic.RemoteAddr()} {
		endpoint, ok := addr.(*net.UDPAddr)
		if !ok || !endpoint.IP.Equal(loopbackIP) {
			return false
		}
	}
	return true
}

func serve(session *webtransport.Session, objects map[uint32][]byte) {
	ctx, cancel := context.WithTimeout(session.Context(), sessionTimeout)
	defer cancel()
	deadline, _ := ctx.Deadline()
	stream, err := session.AcceptStream(ctx)
	if err == nil {
		err = serveObject(stream, deadline, objects)
		if err != nil {
			stream.CancelRead(1)
			stream.CancelWrite(1)
		}
	}
	if err != nil {
		_ = session.CloseWithError(1, "fixture request incomplete or invalid")
		return
	}
	// Closing the session immediately after queuing FIN could cut off the
	// response. Let the client finish reading and close, with a hard bound.
	<-ctx.Done()
	_ = session.CloseWithError(0, "")
}

func serveObject(stream *webtransport.Stream, deadline time.Time, objects map[uint32][]byte) error {
	if err := stream.SetDeadline(deadline); err != nil {
		return err
	}
	var size [4]byte
	if _, err := io.ReadFull(stream, size[:]); err != nil {
		return err
	}
	body, found := objects[binary.BigEndian.Uint32(size[:])]
	if !found {
		return errors.New("unsupported fixture object length")
	}
	var extra [1]byte
	if _, err := io.ReadFull(stream, extra[:]); err != io.EOF {
		return errors.New("expected FIN immediately after fixture object length")
	}
	if n, err := stream.Write(body); err != nil {
		return err
	} else if n != len(body) {
		return io.ErrShortWrite
	}
	return stream.Close()
}

func checkOrigin(origin string) error {
	const prefix = "http://127.0.0.1:"
	if len(origin) > len(prefix) && origin[:len(prefix)] == prefix {
		portText := origin[len(prefix):]
		if port, err := strconv.Atoi(portText); err == nil && port >= 1 && port <= 65_535 && strconv.Itoa(port) == portText {
			return nil
		}
	}
	return errors.New("expected one fixture origin, http://127.0.0.1:<port>")
}

func checkVersions() error {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return errors.New("Go module build information missing")
	}
	pins := map[string]string{
		"github.com/quic-go/webtransport-go": webTransportVersion,
		"github.com/quic-go/quic-go":         quicGoVersion,
	}
	for _, dep := range info.Deps {
		version, ok := pins[dep.Path]
		if !ok {
			continue
		}
		if dep.Version != version || dep.Replace != nil {
			return fmt.Errorf("unexpected build version for %s", dep.Path)
		}
		delete(pins, dep.Path)
	}
	if len(pins) != 0 {
		return errors.New("fixture dependency build information missing")
	}
	return nil
}

func makeCertificate() (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, err
	}
	// Serial numbers must be positive; reserve zero without a second draw.
	serial.Add(serial, big.NewInt(1))
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: serial,
		NotBefore:    now.Add(-time.Minute),
		NotAfter:     now.Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{loopbackIP},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}

func main() {
	flag.Parse()
	if flag.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "usage: webtransport-loopback http://127.0.0.1:<fixture-port>")
		os.Exit(1)
	}
	if err := run(flag.Arg(0)); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
