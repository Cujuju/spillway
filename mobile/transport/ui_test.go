package transport

import (
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestUI(t *testing.T) {
	if testing.Short() {
		t.Skip("needs Tailcat relays")
	}
	have := strings.Repeat("a", 64)
	oversizeHave := strings.Repeat("b", 64)
	body := `{"version":"` + have + `"}`
	var requests atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if encoding := r.Header.Get("Accept-Encoding"); !strings.Contains(encoding, "gzip") {
			t.Errorf("Accept-Encoding = %q, want gzip", encoding)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "gzip")
		compressed := gzip.NewWriter(w)
		switch query := r.URL.Query().Get("have"); query {
		case oversizeHave:
			io.WriteString(compressed, strings.Repeat(" ", maxSnapshotBytes+1-len(body)))
		case have:
		default:
			t.Errorf("have = %q, want %q", query, have)
		}
		io.WriteString(compressed, body)
		compressed.Close()
	}))
	defer backend.Close()
	host := startTestHost(t, backend.URL, HostConfig{})
	defer host.Close()
	var tunnels Tunnels
	defer tunnels.Forget(host.Address)
	ctx := context.Background()

	if _, err := tunnels.UI(ctx, host.Address, "token", have+"\n"); err == nil || requests.Load() != 0 {
		t.Fatalf("invalid have: err = %v, requests = %d", err, requests.Load())
	}
	reply, err := tunnels.UI(ctx, host.Address, "token", have)
	if err != nil || reply.Status != http.StatusOK || reply.Body != body {
		t.Fatalf("gzip UI reply: %v %+v", err, reply)
	}
	if _, err := tunnels.UI(ctx, host.Address, "token", oversizeHave); err == nil || requests.Load() != 2 {
		t.Fatalf("oversized UI reply: err = %v, requests = %d", err, requests.Load())
	}
}
