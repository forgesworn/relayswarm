// Benchmarks one verified fixture object over a fresh native QUIC connection.
package main

import (
	"bufio"
	"bytes"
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
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"runtime"
	"runtime/debug"
	"time"

	"github.com/quic-go/quic-go"
)

const (
	protocol      = "relayswarm-loopback-object/1"
	quicGoVersion = "v0.66.0"
	readyTimeout  = 10 * time.Second
	maxRequestMs  = 30_000
	streamAborted = quic.StreamErrorCode(1)
)

var loopbackIP = net.IPv4(127, 0, 0, 1)

type request struct {
	BytesLength int    `json:"bytesLength"`
	SHA256      string `json:"sha256"`
	DeadlineMs  int    `json:"deadlineMs"`
}

type sample struct {
	ReadyMs       float64 `json:"readyMs"`
	RequestMs     float64 `json:"requestMs"`
	VerifiedBytes int     `json:"verifiedBytes"`
	DeadlineMet   bool    `json:"deadlineMet"`
}

type object struct {
	body   []byte
	digest [sha256.Size]byte
}

func run() error {
	version, err := transportVersion()
	if err != nil {
		return err
	}
	clientTLS, serverTLS, err := newTLSConfigs()
	if err != nil {
		return err
	}
	listener, err := quic.ListenAddr("127.0.0.1:0", serverTLS, newQUICConfig())
	if err != nil {
		return err
	}
	defer listener.Close()
	objects := make(map[int]object, 3)
	for _, size := range []int{200_000, 670_000, 6_291_456} {
		body := make([]byte, size)
		for index := range body {
			body[index] = byte((index*31 + 7) & 255)
		}
		objects[size] = object{body: body, digest: sha256.Sum256(body)}
	}
	output := json.NewEncoder(os.Stdout)
	if err := output.Encode(map[string]string{"version": version, "goVersion": runtime.Version()}); err != nil {
		return err
	}
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 256), 4096)
	for input.Scan() {
		var req request
		decoder := json.NewDecoder(bytes.NewReader(input.Bytes()))
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&req); err != nil {
			return fmt.Errorf("decode sample request: %w", err)
		}
		if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
			return errors.New("expected one JSON request per line")
		}
		source, found := objects[req.BytesLength]
		if !found || req.SHA256 != hex.EncodeToString(source.digest[:]) || req.DeadlineMs < 1 || req.DeadlineMs > maxRequestMs {
			return errors.New("invalid fixture object length, SHA-256 or request deadline")
		}
		result, err := measure(listener, clientTLS, source, time.Duration(req.DeadlineMs)*time.Millisecond)
		if err != nil {
			return err
		}
		if err := output.Encode(result); err != nil {
			return err
		}
	}
	return input.Err()
}

func measure(listener *quic.Listener, clientTLS *tls.Config, source object, budget time.Duration) (sample, error) {
	var result sample
	ready, cancelReady := context.WithTimeout(context.Background(), readyTimeout)
	defer cancelReady()
	started := time.Now()
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: loopbackIP})
	if err != nil {
		return result, fmt.Errorf("bind QUIC loopback socket: %w", err)
	}
	defer socket.Close()
	transport := &quic.Transport{Conn: socket}
	defer transport.Close()
	client, err := transport.Dial(ready, listener.Addr(), clientTLS, newQUICConfig())
	if err != nil {
		return result, fmt.Errorf("dial QUIC: %w", err)
	}
	defer client.CloseWithError(0, "")
	server, err := listener.Accept(ready)
	if err != nil {
		return result, fmt.Errorf("accept QUIC: %w", err)
	}
	defer server.CloseWithError(0, "")
	result.ReadyMs = milliseconds(time.Since(started))

	if err := checkConnection(client, server); err != nil {
		return result, err
	}

	requestAt := time.Now()
	deadline := requestAt.Add(budget)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	served := make(chan error, 1)
	go func() {
		served <- serveObject(ctx, deadline, server, source.body)
	}()
	receiveErr := receiveObject(ctx, deadline, client, source)
	result.RequestMs = milliseconds(time.Since(requestAt))
	serverErr := <-served
	if serverErr != nil && !deadlineError(serverErr) {
		return result, fmt.Errorf("serve object: %w", serverErr)
	}
	if receiveErr != nil && !deadlineError(receiveErr) {
		var reset *quic.StreamError
		if !(deadlineError(serverErr) && errors.As(receiveErr, &reset) && reset.Remote && reset.ErrorCode == streamAborted) {
			return result, fmt.Errorf("receive object: %w", receiveErr)
		}
	}
	result.DeadlineMet = receiveErr == nil && serverErr == nil && result.RequestMs <= milliseconds(budget)
	if result.DeadlineMet {
		result.VerifiedBytes = len(source.body)
	}
	return result, nil
}

func serveObject(ctx context.Context, deadline time.Time, conn *quic.Conn, body []byte) (err error) {
	stream, err := conn.AcceptStream(ctx)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			stream.CancelRead(streamAborted)
			stream.CancelWrite(streamAborted)
		}
	}()
	if err := stream.SetDeadline(deadline); err != nil {
		return err
	}
	var size [4]byte
	if _, err := io.ReadFull(stream, size[:]); err != nil {
		return err
	}
	if binary.BigEndian.Uint32(size[:]) != uint32(len(body)) {
		return errors.New("request length does not match the fixture object")
	}
	if err := expectEOF(stream); err != nil {
		return err
	}
	if count, err := stream.Write(body); err != nil {
		return err
	} else if count != len(body) {
		return io.ErrShortWrite
	}
	return stream.Close()
}

func receiveObject(ctx context.Context, deadline time.Time, conn *quic.Conn, expected object) error {
	stream, err := conn.OpenStreamSync(ctx)
	if err != nil {
		return err
	}
	if err := stream.SetDeadline(deadline); err != nil {
		return err
	}
	var size [4]byte
	binary.BigEndian.PutUint32(size[:], uint32(len(expected.body)))
	if count, err := stream.Write(size[:]); err != nil {
		return err
	} else if count != len(size) {
		return io.ErrShortWrite
	}
	if err := stream.Close(); err != nil {
		return err
	}
	hash := sha256.New()
	if _, err := io.CopyN(hash, stream, int64(len(expected.body))); err != nil {
		return err
	}
	if err := expectEOF(stream); err != nil {
		return err
	}
	if !bytes.Equal(hash.Sum(nil), expected.digest[:]) {
		return errors.New("received object does not match the independent SHA-256")
	}
	return nil
}

func expectEOF(reader io.Reader) error {
	var extra [1]byte
	if n, err := io.ReadFull(reader, extra[:]); n != 0 {
		return errors.New("unexpected bytes before stream FIN")
	} else if err == io.EOF {
		return nil
	} else {
		return err
	}
}

func deadlineError(err error) bool {
	return errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, context.DeadlineExceeded)
}

func milliseconds(value time.Duration) float64 {
	return float64(value) / float64(time.Millisecond)
}

func newQUICConfig() *quic.Config {
	return &quic.Config{Versions: []quic.Version{quic.Version1}, MaxIncomingStreams: 1, MaxIncomingUniStreams: -1}
}

func checkConnection(client, server *quic.Conn) error {
	for _, conn := range []*quic.Conn{client, server} {
		state := conn.ConnectionState()
		if state.Version != quic.Version1 || state.Used0RTT || state.TLS.DidResume || state.TLS.NegotiatedProtocol != protocol {
			return errors.New("connection did not use a fresh authenticated QUIC v1 handshake")
		}
		for _, addr := range []net.Addr{conn.LocalAddr(), conn.RemoteAddr()} {
			endpoint, ok := addr.(*net.UDPAddr)
			if !ok || !endpoint.IP.Equal(loopbackIP) {
				return errors.New("QUIC path left the IPv4 loopback fixture")
			}
		}
	}
	if client.LocalAddr().String() != server.RemoteAddr().String() || client.RemoteAddr().String() != server.LocalAddr().String() {
		return errors.New("listener accepted a different connection")
	}
	return nil
}

func newTLSConfigs() (client, server *tls.Config, err error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Minute), NotAfter: now.Add(time.Hour),
		IPAddresses: []net.IP{loopbackIP}, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, nil, err
	}
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, nil, err
	}
	roots := x509.NewCertPool()
	roots.AddCert(certificate)
	return &tls.Config{RootCAs: roots, ServerName: loopbackIP.String(), NextProtos: []string{protocol}, MinVersion: tls.VersionTLS13},
		&tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, NextProtos: []string{protocol},
			MinVersion: tls.VersionTLS13, SessionTicketsDisabled: true}, nil
}

func transportVersion() (string, error) {
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, dependency := range info.Deps {
			if dependency.Path == "github.com/quic-go/quic-go" && dependency.Version == quicGoVersion && dependency.Replace == nil {
				return dependency.Version, nil
			}
		}
	}
	return "", fmt.Errorf("expected quic-go %s in the helper's build information", quicGoVersion)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "QUIC fixture:", err)
		os.Exit(1)
	}
}
