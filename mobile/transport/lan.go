package transport

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"sync"
	"time"
)

const (
	// lanDialTimeout bounds connect plus TLS handshake. A LAN peer answers in milliseconds; a stale address
	// costs at most this before the phone falls back.
	lanDialTimeout = 1500 * time.Millisecond
	serialBits     = 128
	// LanIDLength is how many pin characters name the desktop on mDNS (64 bits; the full pin is checked on connect).
	LanIDLength = 16
	// Pick up joined or renumbered networks while the desktop runs.
	interfaceRescan = 30 * time.Second
)

// noExpiry is RFC 5280 §4.1.2.5's "no well-defined expiration"; phones pin the certificate instead of trusting a CA.
var noExpiry = time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)

var pinPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// ErrLanUnsent means the LAN request failed before any byte reached the desktop, so another route may retry it.
var ErrLanUnsent = errors.New("LAN request not sent")

// LanIdentity is the desktop's self-signed LAN certificate (DER) and its PKCS #8 key, kept across restarts.
type LanIdentity struct {
	Certificate []byte `json:"certificate"`
	Key         []byte `json:"key"`
}

type LanConfig struct {
	Target   string       `json:"target"`
	Port     int          `json:"port"`
	Identity *LanIdentity `json:"identity,omitempty"`
}

type LanHost struct {
	Port         int             `json:"port"`
	Pin          string          `json:"pin"`
	Identity     *LanIdentity    `json:"identity"`
	Discoverable bool            `json:"discoverable"`
	Hosts        []string        `json:"hosts"`
	Updates      <-chan []string `json:"-"`
	server       *http.Server
	advertiser   *advertiser
	cancel       context.CancelFunc
	wait         sync.WaitGroup
}

// LanPin is the SHA-256 of the certificate DER, which pairing codes carry and phones check on connect.
func LanPin(certificate []byte) string {
	sum := sha256.Sum256(certificate)
	return hex.EncodeToString(sum[:])
}

// LanName is the mDNS instance and host label for a pin.
func LanName(pin string) string { return "spillway-" + pin[:LanIDLength] }

// NewLanIdentity makes a certificate for a listener here or in the parent process (the web server's).
func NewLanIdentity() (*LanIdentity, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), serialBits))
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		SerialNumber: serial, Subject: pkix.Name{CommonName: "Spillway desktop"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: noExpiry,
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	certificate, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	return &LanIdentity{Certificate: certificate, Key: der}, nil
}

func (identity *LanIdentity) tlsCertificate() (tls.Certificate, error) {
	if identity == nil {
		return tls.Certificate{}, errors.New("no LAN identity")
	}
	key, err := x509.ParsePKCS8PrivateKey(identity.Key)
	if err != nil {
		return tls.Certificate{}, err
	}
	certificate, err := x509.ParseCertificate(identity.Certificate)
	if err != nil {
		return tls.Certificate{}, err
	}
	signer, ok := key.(*ecdsa.PrivateKey)
	if !ok || !signer.PublicKey.Equal(certificate.PublicKey) {
		return tls.Certificate{}, errors.New("LAN key does not match its certificate")
	}
	return tls.Certificate{Certificate: [][]byte{identity.Certificate}, PrivateKey: signer, Leaf: certificate}, nil
}

// StartLanHost serves the companion API over TLS on every interface and advertises it on mDNS.
// A saved identity that no longer loads is replaced, which changes the pin.
func StartLanHost(config LanConfig) (*LanHost, error) { return startLanHost(config, true) }

func startLanHost(config LanConfig, discover bool) (*LanHost, error) {
	target, err := loopbackTarget(config.Target)
	if err != nil {
		return nil, err
	}
	if config.Port < 0 || config.Port > 65535 {
		return nil, errors.New("invalid LAN port")
	}
	identity := config.Identity
	certificate, err := identity.tlsCertificate()
	if err != nil {
		if identity, err = NewLanIdentity(); err != nil {
			return nil, err
		}
		if certificate, err = identity.tlsCertificate(); err != nil {
			return nil, err
		}
	}
	listener, err := net.Listen("tcp", ":"+strconv.Itoa(config.Port))
	if err != nil {
		return nil, err
	}
	port := listener.Addr().(*net.TCPAddr).Port
	server := companionServer(target)
	go server.Serve(tls.NewListener(listener, &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS13}))
	pin := LanPin(identity.Certificate)
	interfaces := lanInterfaces()
	updates := make(chan []string)
	ctx, cancel := context.WithCancel(context.Background())
	host := &LanHost{
		Port: port, Pin: pin, Identity: identity, server: server,
		Hosts: lanHosts(interfaces), Updates: updates, cancel: cancel,
	}
	// Discovery is optional: phones still reach the stored addresses when mDNS can't bind.
	if discover {
		host.advertiser, _ = advertise(newMDNSService(ServiceType, LanName(pin), port))
		host.Discoverable = host.advertiser != nil
	}
	host.wait.Go(func() { host.maintain(ctx, interfaces, updates) })
	return host, nil
}

func (h *LanHost) maintain(ctx context.Context, interfaces []net.Interface, updates chan<- []string) {
	hosts := h.Hosts
	var networks string
	ticker := time.NewTicker(interfaceRescan)
	defer ticker.Stop()
	for {
		if a := h.advertiser; a != nil {
			if current := a.join(interfaces); current != networks {
				networks = current
				a.announce(interfaces, ctx.Done())
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			interfaces = lanInterfaces()
			if current := lanHosts(interfaces); !slices.Equal(current, hosts) {
				hosts = current
				select {
				case updates <- hosts:
				case <-ctx.Done():
					return
				}
			}
		}
	}
}

func (h *LanHost) Close() {
	h.cancel()
	h.wait.Wait()
	if h.advertiser != nil {
		h.advertiser.close()
	}
	h.server.Close()
}

// LanRequest sends one operation to a desktop's LAN listener at endpoint (host:port), accepting only the pinned certificate.
// Errors wrapping ErrLanUnsent left the desktop untouched.
func LanRequest(ctx context.Context, endpoint, pin, token string, operation Operation) (Reply, error) {
	if err := ctx.Err(); err != nil {
		return Reply{}, err
	}
	if !pinPattern.MatchString(pin) {
		return Reply{}, errors.New("invalid LAN pin")
	}
	if _, _, err := net.SplitHostPort(endpoint); err != nil {
		return Reply{}, errors.New("invalid LAN endpoint")
	}
	config := &tls.Config{
		MinVersion: tls.VersionTLS13,
		// The pin replaces CA validation: the desktop's certificate is self-signed.
		InsecureSkipVerify: true,
		VerifyConnection: func(state tls.ConnectionState) error {
			if len(state.PeerCertificates) == 0 || LanPin(state.PeerCertificates[0].Raw) != pin {
				return errors.New("LAN certificate does not match the pairing")
			}
			return nil
		},
	}
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(ctx, lanDialTimeout)
		defer cancel()
		// IPv4 only, as advertised: an AAAA lookup for the mDNS name would wait out the system resolver's timeout.
		raw, err := new(net.Dialer).DialContext(ctx, "tcp4", endpoint)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrLanUnsent, err)
		}
		conn := tls.Client(raw, config)
		if err := conn.HandshakeContext(ctx); err != nil {
			raw.Close()
			return nil, fmt.Errorf("%w: %w", ErrLanUnsent, err)
		}
		return conn, nil
	}
	transport := &http.Transport{DisableKeepAlives: true, DialTLSContext: dial}
	return send(ctx, transport, "https://spillway.lan", token, operation)
}
