package transport

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestFailureKind(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(50 * time.Millisecond)
	}))
	defer server.Close()
	_, clientTimeout := (&http.Client{Timeout: time.Millisecond}).Get(server.URL)

	cases := []struct {
		name string
		err  error
		want string
	}{
		{"deadline", fmt.Errorf("dial: %w", context.DeadlineExceeded), FailureTimeout},
		{"client timeout", clientTimeout, FailureTimeout},
		{"invalid reply", errInvalidReply, FailureInvalid},
		{"no connection", errors.New("connection refused"), FailureUnreachable},
	}
	for _, c := range cases {
		if got := FailureKind(c.err); got != c.want {
			t.Errorf("%s: FailureKind(%v) = %q, want %q", c.name, c.err, got, c.want)
		}
	}
}
