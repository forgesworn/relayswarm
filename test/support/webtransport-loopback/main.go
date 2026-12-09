// Serves deterministic fixture objects over loopback or an isolated WebTransport peer path.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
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
	"strings"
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
	peerReuseStreams    = 6
	comparisonTimeout   = 90 * time.Second
	comparisonStreams   = 32
	shutdownTimeout     = 3 * time.Second
)

var (
	loopbackIP     = net.IPv4(127, 0, 0, 1)
	donorSeatIP    = net.IPv4(192, 0, 2, 1)
	audienceSeatIP = net.IPv4(192, 0, 2, 2)
)

type connectionKey struct{}
type httpsConnectionKey struct{}

type connection struct {
	quic *quic.Conn
	used atomic.Bool
}

func run(origin string, originComparison, peerSeat, reuse bool) (runErr error) {
	if originComparison && peerSeat {
		return errors.New("peer seat and HTTP/2 origin comparison are mutually exclusive")
	}
	if reuse && !peerSeat {
		return errors.New("reusable sessions require the donor peer seat")
	}
	if err := checkOrigin(origin); err != nil {
		return err
	}
	if err := checkVersions(); err != nil {
		return err
	}
	localIP, remoteIP := loopbackIP, loopbackIP
	if peerSeat {
		localIP, remoteIP = donorSeatIP, audienceSeatIP
	}
	cert, err := makeCertificate(localIP)
	if err != nil {
		return fmt.Errorf("create ephemeral fixture certificate: %w", err)
	}
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: localIP})
	if err != nil {
		return fmt.Errorf("bind WebTransport fixture socket: %w", err)
	}
	defer socket.Close()
	timeout, maxStreams := sessionTimeout, 1
	incomingStreams := int64(2) // Extended CONNECT and one object stream.
	if originComparison {
		timeout, maxStreams = comparisonTimeout, comparisonStreams
	} else if reuse {
		maxStreams = peerReuseStreams
		// Allow the bounded sequence without depending on credit updates for
		// earlier FINs or resets. serve still processes one request at a time.
		incomingStreams = 1 + peerReuseStreams
	}
	settings := &quic.Config{
		Versions:              []quic.Version{quic.Version1},
		HandshakeIdleTimeout:  setupTimeout,
		MaxIdleTimeout:        timeout,
		MaxIncomingStreams:    incomingStreams,
		MaxIncomingUniStreams: 8, // HTTP/3 and QPACK control streams.
		Allow0RTT:             false,
	}
	tlsConfig := &tls.Config{
		Certificates:           []tls.Certificate{cert},
		MinVersion:             tls.VersionTLS13,
		SessionTicketsDisabled: true,
	}
	h3TLS := tlsConfig.Clone()
	h3TLS.NextProtos = []string{http3.NextProtoH3}
	server := &webtransport.Server{
		H3: &http3.Server{
			TLSConfig:  h3TLS,
			QUICConfig: settings,
			ConnContext: func(ctx context.Context, conn *quic.Conn) context.Context {
				return context.WithValue(ctx, connectionKey{}, &connection{quic: conn})
			},
		},
		ReorderingTimeout: setupTimeout,
		CheckOrigin: func(r *http.Request) bool {
			return hasOrigin(r, origin)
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
		if !ok || !conn.isFreshPath(localIP, remoteIP) || !server.CheckOrigin(r) {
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
		serve(session, objects, timeout, maxStreams)
	})
	fingerprint := sha256.Sum256(cert.Certificate[0])
	startup := map[string]any{
		"url":                 "https://" + authority + "/object",
		"certSha256":          hex.EncodeToString(fingerprint[:]),
		"goVersion":           runtime.Version(),
		"webTransportVersion": webTransportVersion,
		"quicGoVersion":       quicGoVersion,
	}
	if reuse {
		startup["maxReusedRequests"] = maxStreams
	}
	var httpsDone chan error
	if originComparison {
		leaf, err := x509.ParseCertificate(cert.Certificate[0])
		if err != nil {
			return err
		}
		spki := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
		listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: loopbackIP})
		if err != nil {
			return fmt.Errorf("bind HTTPS loopback socket: %w", err)
		}
		defer listener.Close()
		address := listener.Addr().String()
		https := newHTTPSOrigin(tlsConfig, address, origin, objects)
		defer func() { runErr = errors.Join(runErr, https.Close()) }()
		startup["httpsUrl"] = "https://" + address + "/object"
		startup["certSpkiSha256"] = base64.StdEncoding.EncodeToString(spki[:])
		httpsDone = make(chan error, 1)
		go func() { httpsDone <- https.ServeTLS(listener, "", "") }()
	}
	serveDone := make(chan error, 1)
	go func() { serveDone <- server.Serve(socket) }()
	defer func() {
		closed := make(chan error, 1)
		go func() { closed <- server.Close() }()
		select {
		case err := <-closed:
			if originComparison {
				runErr = errors.Join(runErr, err)
			}
		case <-time.After(shutdownTimeout):
			if originComparison {
				runErr = errors.Join(runErr, errors.New("WebTransport shutdown timed out"))
			}
		}
	}()
	if err := json.NewEncoder(os.Stdout).Encode(startup); err != nil {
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
	case err := <-httpsDone:
		return fmt.Errorf("HTTPS listener stopped: %w", err)
	}
}

func hasOrigin(r *http.Request, origin string) bool {
	values := r.Header.Values("Origin")
	return len(values) == 1 && values[0] == origin
}

func newHTTPSOrigin(config *tls.Config, authority, origin string, objects map[uint32][]byte) *http.Server {
	var nextConnectionID atomic.Uint64
	protocols := new(http.Protocols)
	protocols.SetHTTP2(true)
	return &http.Server{
		Protocols:         protocols,
		TLSConfig:         config.Clone(),
		ReadHeaderTimeout: setupTimeout,
		WriteTimeout:      comparisonTimeout,
		IdleTimeout:       comparisonTimeout,
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			for _, addr := range []net.Addr{conn.LocalAddr(), conn.RemoteAddr()} {
				endpoint, ok := addr.(*net.TCPAddr)
				if !ok || !endpoint.IP.Equal(loopbackIP) {
					return ctx
				}
			}
			return context.WithValue(ctx, httpsConnectionKey{}, nextConnectionID.Add(1))
		},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.EscapedPath() != "/object" || r.Host != authority || r.Method != http.MethodGet {
				http.NotFound(w, r)
				return
			}
			id, ok := r.Context().Value(httpsConnectionKey{}).(uint64)
			if !ok || r.ProtoMajor != 2 || r.TLS == nil || r.TLS.NegotiatedProtocol != "h2" ||
				r.TLS.DidResume || !hasOrigin(r, origin) {
				http.Error(w, "fixture connection or origin rejected", http.StatusForbidden)
				return
			}
			text, hasSize := strings.CutPrefix(r.URL.RawQuery, "size=")
			size, err := strconv.ParseUint(text, 10, 32)
			body, found := objects[uint32(size)]
			if !hasSize || err != nil || strconv.FormatUint(size, 10) != text || (size != 0 && !found) {
				http.Error(w, "unsupported fixture object length", http.StatusBadRequest)
				return
			}
			headers := w.Header()
			headers.Set("Access-Control-Allow-Origin", origin)
			headers.Set("Access-Control-Expose-Headers", "X-Fixture-Connection")
			headers.Set("Timing-Allow-Origin", origin)
			headers.Set("Vary", "Origin")
			headers.Set("Cache-Control", "no-store")
			headers.Set("Content-Type", "application/octet-stream")
			headers.Set("Content-Length", strconv.Itoa(len(body)))
			headers.Set("X-Fixture-Connection", strconv.FormatUint(id, 10))
			_, _ = w.Write(body)
		}),
	}
}

func (c *connection) isFreshPath(localIP, remoteIP net.IP) bool {
	state := c.quic.ConnectionState()
	if state.Version != quic.Version1 || state.Used0RTT || state.TLS.DidResume ||
		!state.TLS.HandshakeComplete || state.TLS.NegotiatedProtocol != http3.NextProtoH3 {
		return false
	}
	return matchesUDPPath(c.quic.LocalAddr(), c.quic.RemoteAddr(), localIP, remoteIP)
}

func matchesUDPPath(local, remote net.Addr, localIP, remoteIP net.IP) bool {
	from, remoteUDP := remote.(*net.UDPAddr)
	to, localUDP := local.(*net.UDPAddr)
	return localUDP && remoteUDP && to.IP.Equal(localIP) && from.IP.Equal(remoteIP)
}

func serve(session *webtransport.Session, objects map[uint32][]byte, timeout time.Duration, maxStreams int) {
	ctx, cancel := context.WithTimeout(session.Context(), timeout)
	defer cancel()
	deadline, _ := ctx.Deadline()
	for range maxStreams {
		stream, err := session.AcceptStream(ctx)
		if err != nil {
			if session.Context().Err() == nil {
				_ = session.CloseWithError(1, "fixture request incomplete or invalid")
			}
			return
		}
		if err := serveObject(stream, deadline, objects); err != nil {
			stream.CancelRead(1)
			stream.CancelWrite(1)
			// A remote reset spends this slot without ending a reusable session.
			if maxStreams > 1 && remoteStreamReset(err) {
				continue
			}
			_ = session.CloseWithError(1, "fixture request incomplete or invalid")
			return
		}
	}
	// Closing the session immediately after queuing FIN could cut off the
	// response. Let the client finish reading and close, with a hard bound.
	<-ctx.Done()
	_ = session.CloseWithError(0, "")
}

func remoteStreamReset(err error) bool {
	if reset, ok := errors.AsType[*webtransport.StreamError](err); ok {
		return reset.Remote
	}
	reset, ok := errors.AsType[*quic.StreamError](err)
	return ok && reset.Remote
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
	switch _, err := io.ReadFull(stream, extra[:]); err {
	case nil:
		return errors.New("unexpected bytes before fixture request FIN")
	case io.EOF:
	default:
		return fmt.Errorf("read fixture request FIN: %w", err)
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

func makeCertificate(ip net.IP) (tls.Certificate, error) {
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
		IPAddresses:  []net.IP{ip},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}

func main() {
	originComparison := flag.Bool("origin-comparison", false, "enable the HTTP/2 origin and bounded WebTransport reuse")
	peerSeat := flag.Bool("peer-seat", false, "serve the isolated donor seat (192.0.2.1) for the audience seat (192.0.2.2)")
	reuse := flag.Bool("reuse", false, "allow six sequential object requests in one donor peer-seat session")
	flag.Parse()
	if flag.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "usage: webtransport-loopback [--origin-comparison | --peer-seat [--reuse]] http://127.0.0.1:<fixture-port>")
		os.Exit(1)
	}
	if err := run(flag.Arg(0), *originComparison, *peerSeat, *reuse); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
