package transport

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// These tests reach Tailcat's public relays; -short skips them.
func startTestHost(t *testing.T, target string, config HostConfig) *Host {
	t.Helper()
	config.Target = target
	host, err := StartHost(context.Background(), config)
	if err != nil {
		t.Fatal(err)
	}
	return host
}

func TestTunnelsReuseAndRecoverFromHostRestart(t *testing.T) {
	if testing.Short() {
		t.Skip("needs Tailcat relays")
	}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"ok":true}`)
	}))
	defer backend.Close()
	host := startTestHost(t, backend.URL, HostConfig{})
	defer func() { host.Close() }()
	var tunnels Tunnels
	defer tunnels.Forget(host.Address)
	ctx := context.Background()

	if err := tunnels.Warm(ctx, host.Address); err != nil {
		t.Fatalf("warm: %v", err)
	}
	warmed := tunnels.get(host.Address)
	start := time.Now()
	reply, err := tunnels.UI(ctx, host.Address, "token", "")
	if err != nil || reply.Status != http.StatusOK {
		t.Fatalf("request after warm: %v %+v", err, reply)
	}
	if elapsed := time.Since(start); elapsed >= reusedDialTimeout {
		t.Fatalf("warm tunnel request took %v", elapsed)
	}
	if tunnels.get(host.Address) != warmed {
		t.Fatal("request replaced a live tunnel")
	}

	// A restarted host keeps its address but has forgotten this client.
	host.Close()
	host = startTestHost(t, backend.URL, HostConfig{Identity: host.Identity})
	reply, err = tunnels.Snapshot(ctx, host.Address, "token", "7d")
	if err != nil || reply.Status != http.StatusOK {
		t.Fatalf("request after host restart: %v %+v", err, reply)
	}
	if tunnels.get(host.Address) == warmed {
		t.Fatal("stale tunnel was kept")
	}
}

func TestForgetClosesTunnel(t *testing.T) {
	var tunnels Tunnels
	kept := tunnels.get("tcAddress")
	tunnels.Forget("tcAddress")
	if tunnels.get("tcAddress") == kept {
		t.Fatal("forgotten tunnel was reused")
	}
	tunnels.Forget("tcAddress")
}
