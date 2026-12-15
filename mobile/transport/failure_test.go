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

func TestReplyBodyTimeout(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()
	res, err := (&http.Client{Timeout: time.Second}).Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	_, err = readReply(res)
	if got := FailureKind(err); got != FailureTimeout {
		t.Fatalf("FailureKind(%v) = %q, want %q", err, got, FailureTimeout)
	}
}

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
