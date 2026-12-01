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
	"strconv"
	"time"

	"github.com/tailscale/tailcat"
)

const (
	overviewPath     = "/v1/overview"
	uiPath           = "/v1/ui"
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
		if r.Method != http.MethodGet || (r.URL.Path != overviewPath && r.URL.Path != uiPath) {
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

type Reply struct {
	Status int    `json:"status"`
	Body   string `json:"body"`
}

func Snapshot(ctx context.Context, address, token, rangeID string) (Reply, error) {
	switch rangeID {
	case "24h", "7d", "30d", "90d":
	default:
		return Reply{}, errors.New("invalid time range")
	}
	return request(ctx, address, token, overviewPath+"?range="+rangeID)
}

func UI(ctx context.Context, address, token string) (Reply, error) {
	return request(ctx, address, token, uiPath)
}

func request(ctx context.Context, address, token, suffix string) (Reply, error) {
	info, err := tailcat.ParseAddr(tailcat.Addr(address))
	if err != nil || info.PresharedKey.IsZero() {
		return Reply{}, errors.New("invalid Tailcat address")
	}
	tunnel := tailcat.NewClient(tailcat.Addr(address))
	tunnel.Logf = discardLog
	defer tunnel.Close()
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return tunnel.DialTCPPort(ctx, tunnelPort)
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport, Timeout: RequestTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://spillway.tailcat"+suffix, nil)
	if err != nil {
		return Reply{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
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
