package transport

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tailscale/tailcat"
)

const (
	overviewPath     = "/v1/overview"
	uiPath           = "/v1/ui"
	confirmPath      = "/v1/pairing/confirm"
	registrationPath = "/v1/live-activity"
	resetCreditPath  = "/v1/reset-credit"
	tunnelPort       = 8787
	RequestTimeout   = 15 * time.Second
	maxSnapshotBytes = 32 << 20
)

type HostConfig struct {
	Target   string              `json:"target"`
	Identity *tailcat.PrivateKey `json:"identity,omitempty"`
}

type Host struct {
	Address  string              `json:"address"`
	Identity *tailcat.PrivateKey `json:"identity"`
	server   *http.Server
	tunnel   *tailcat.Server
}

func StartHost(ctx context.Context, config HostConfig) (*Host, error) {
	target, err := url.Parse(config.Target)
	if err != nil || target.Scheme != "http" || target.Hostname() != "127.0.0.1" || target.Port() == "" ||
		target.User != nil || target.Path != "" || target.RawQuery != "" || target.Fragment != "" {
		return nil, errors.New("invalid loopback target")
	}
	identity := config.Identity
	if identity == nil {
		identity = tailcat.NewPrivateKey()
	}
	if identity.Private.IsZero() || identity.Public.PresharedKey.IsZero() {
		return nil, errors.New("invalid Tailcat identity")
	}
	tunnel := &tailcat.Server{
		Key: identity.Private, PresharedKey: identity.Public.PresharedKey,
		RegionID: identity.Public.RegionID, Logf: discardLog,
	}
	if len(identity.Public.Region) > 0 {
		tunnel.Region = identity.Public.Region[0]
	}
	listener, err := tunnel.Listen(ctx, "tcp", ":"+strconv.Itoa(tunnelPort))
	if err != nil {
		tunnel.Close()
		return nil, err
	}
	address := tunnel.TailcatAddr()
	identity.Public, err = tailcat.ParseAddr(address)
	if err != nil {
		tunnel.Close()
		return nil, err
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.Transport = &http.Transport{ResponseHeaderTimeout: RequestTimeout}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		read := r.Method == http.MethodGet && (r.URL.Path == overviewPath || r.URL.Path == uiPath)
		path := r.URL.RequestURI()
		write := r.Method == http.MethodPost && (path == confirmPath || path == registrationPath || path == resetCreditPath)
		if !read && !write {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})
	server := &http.Server{Handler: handler, ReadHeaderTimeout: RequestTimeout, WriteTimeout: RequestTimeout, MaxHeaderBytes: 8 << 10}
	go server.Serve(listener)
	return &Host{Address: string(address), Identity: identity, server: server, tunnel: tunnel}, nil
}

func (h *Host) Close() {
	h.server.Close()
	h.tunnel.Close()
}

func discardLog(string, ...any) {}

// reusedDialTimeout bounds a dial over a kept tunnel. A live tunnel dials in milliseconds, or one
// relay round trip after a WireGuard rekey; one whose host restarted never answers. It leaves
// RequestTimeout room for a fresh tunnel.
const reusedDialTimeout = 3 * time.Second

// Tunnels keeps one Tailcat client per desktop address, so only the first request pays relay setup
// and handshakes. Each request opens its own TCP connection over the kept tunnel.
type Tunnels struct {
	mu      sync.Mutex
	tunnels map[string]*tunnel
}

type tunnel struct {
	client *tailcat.Client
	// proven is set after the first successful dial; only proven tunnels get reusedDialTimeout.
	proven atomic.Bool
}

func (t *Tunnels) get(address string) *tunnel {
	t.mu.Lock()
	defer t.mu.Unlock()
	if kept, ok := t.tunnels[address]; ok {
		return kept
	}
	client := tailcat.NewClient(tailcat.Addr(address))
	client.Logf = discardLog
	kept := &tunnel{client: client}
	if t.tunnels == nil {
		t.tunnels = make(map[string]*tunnel)
	}
	t.tunnels[address] = kept
	return kept
}

// drop closes kept unless a concurrent caller already replaced it.
func (t *Tunnels) drop(address string, kept *tunnel) {
	t.mu.Lock()
	current := t.tunnels[address] == kept
	if current {
		delete(t.tunnels, address)
	}
	t.mu.Unlock()
	if current {
		kept.client.Close()
	}
}

// Forget closes the tunnel to a desktop the phone no longer uses. A request racing it may open a new
// tunnel, which stays idle until the app exits.
func (t *Tunnels) Forget(address string) {
	t.mu.Lock()
	kept := t.tunnels[address]
	t.mu.Unlock()
	if kept != nil {
		t.drop(address, kept)
	}
}

// dial opens a TCP connection to the desktop. A kept tunnel that stops answering is replaced once by
// a fresh one; nothing has been sent at that point, so a POST is never repeated.
func (t *Tunnels) dial(ctx context.Context, address string) (net.Conn, error) {
	kept := t.get(address)
	if kept.proven.Load() {
		reuse, cancel := context.WithTimeout(ctx, reusedDialTimeout)
		conn, err := kept.client.DialTCPPort(reuse, tunnelPort)
		cancel()
		if err == nil {
			return conn, nil
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		t.drop(address, kept)
		kept = t.get(address)
	}
	conn, err := kept.client.DialTCPPort(ctx, tunnelPort)
	if err != nil {
		// A cancelled caller leaves the tunnel to concurrent callers still starting it; a timeout drops it.
		if !errors.Is(ctx.Err(), context.Canceled) {
			t.drop(address, kept)
		}
		return nil, err
	}
	kept.proven.Store(true)
	return conn, nil
}

// Warm brings up the tunnel before the app needs it, overlapping relay setup with page load.
func (t *Tunnels) Warm(ctx context.Context, address string) error {
	if err := validAddress(address); err != nil {
		return err
	}
	conn, err := t.dial(ctx, address)
	if err != nil {
		return err
	}
	return conn.Close()
}

func validAddress(address string) error {
	info, err := tailcat.ParseAddr(tailcat.Addr(address))
	if err != nil || info.PresharedKey.IsZero() {
		return errors.New("invalid Tailcat address")
	}
	return nil
}

type Reply struct {
	Status int    `json:"status"`
	Body   string `json:"body"`
}

func (t *Tunnels) Snapshot(ctx context.Context, address, token, rangeID string) (Reply, error) {
	switch rangeID {
	case "24h", "7d", "30d", "90d":
	default:
		return Reply{}, errors.New("invalid time range")
	}
	return t.request(ctx, address, token, http.MethodGet, overviewPath+"?range="+rangeID, "", nil)
}

var uiVersionPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

func (t *Tunnels) UI(ctx context.Context, address, token, have string) (Reply, error) {
	path := uiPath
	if have != "" {
		if !uiVersionPattern.MatchString(have) {
			return Reply{}, errors.New("invalid UI version")
		}
		path += "?have=" + have
	}
	return t.request(ctx, address, token, http.MethodGet, path, "", nil)
}

func (t *Tunnels) Confirm(ctx context.Context, address, token, invitation string) (Reply, error) {
	return t.request(ctx, address, token, http.MethodPost, confirmPath, invitation, nil)
}

func (t *Tunnels) RegisterActivity(ctx context.Context, address, token, payload string) (Reply, error) {
	return t.request(ctx, address, token, http.MethodPost, registrationPath, "", strings.NewReader(payload))
}

func (t *Tunnels) UseResetCredit(ctx context.Context, address, token, payload string) (Reply, error) {
	return t.request(ctx, address, token, http.MethodPost, resetCreditPath, "", strings.NewReader(payload))
}

func (t *Tunnels) request(ctx context.Context, address, token, method, suffix, invitation string, payload io.Reader) (Reply, error) {
	if err := ctx.Err(); err != nil {
		return Reply{}, err
	}
	if err := validAddress(address); err != nil {
		return Reply{}, err
	}
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return t.dial(ctx, address)
	}}
	client := &http.Client{
		Transport: transport, Timeout: RequestTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://spillway.tailcat"+suffix, payload)
	if err != nil {
		return Reply{}, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if invitation != "" {
		req.Header.Set("X-Spillway-Pairing-Code", invitation)
	}
	res, err := client.Do(req)
	if err != nil {
		return Reply{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return Reply{Status: res.StatusCode}, nil
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxSnapshotBytes+1))
	if err != nil || len(body) > maxSnapshotBytes || !json.Valid(body) {
		return Reply{}, errors.New("invalid snapshot response")
	}
	return Reply{Status: res.StatusCode, Body: string(body)}, nil
}
