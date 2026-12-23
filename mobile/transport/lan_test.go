package transport

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

type lanFixture struct {
	host     *LanHost
	endpoint string
	requests *atomic.Int32
}

func startLanFixture(t *testing.T, identity *LanIdentity) lanFixture {
	t.Helper()
	var requests atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "Bearer token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"path":"`+r.URL.Path+`"}`)
	}))
	t.Cleanup(backend.Close)
	host, err := startLanHost(LanConfig{Target: backend.URL, Identity: identity}, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(host.Close)
	return lanFixture{host: host, endpoint: net.JoinHostPort("127.0.0.1", strconv.Itoa(host.Port)), requests: &requests}
}

func snapshot(t *testing.T) Operation {
	t.Helper()
	operation, err := SnapshotOperation("7d")
	if err != nil {
		t.Fatal(err)
	}
	return operation
}

func TestLanRequestReachesDesktopOnlyWithPinnedCertificate(t *testing.T) {
	lan := startLanFixture(t, nil)
	ctx := context.Background()

	reply, err := LanRequest(ctx, lan.endpoint, lan.host.Pin, "token", snapshot(t))
	if err != nil || reply.Status != http.StatusOK || reply.Body != `{"path":"/v1/overview"}` {
		t.Fatalf("pinned request: %v %+v", err, reply)
	}
	reply, err = LanRequest(ctx, lan.endpoint, lan.host.Pin, "revoked", snapshot(t))
	if err != nil || reply.Status != http.StatusUnauthorized {
		t.Fatalf("desktop authorizes each LAN request: %v %+v", err, reply)
	}
	other := startLanFixture(t, nil)
	_, err = LanRequest(ctx, lan.endpoint, other.host.Pin, "token", post(resetCreditPath, "{}"))
	if !errors.Is(err, ErrLanUnsent) || lan.requests.Load() != 2 {
		t.Fatalf("wrong pin: err = %v, requests = %d", err, lan.requests.Load())
	}
}

func TestLanRequestForwardsLinkRequests(t *testing.T) {
	lan := startLanFixture(t, nil)
	operation, err := OperationFor("link", `{"link":"http://box/#login=code"}`)
	if err != nil {
		t.Fatal(err)
	}
	reply, err := LanRequest(context.Background(), lan.endpoint, lan.host.Pin, "token", operation)
	if err != nil || reply.Status != http.StatusOK || reply.Body != `{"path":"/v1/link"}` {
		t.Fatalf("link request: %v %+v", err, reply)
	}
}

func TestLanListenerRefusesPlainHTTPAndOtherPaths(t *testing.T) {
	lan := startLanFixture(t, nil)
	res, err := http.Get("http://" + lan.endpoint + overviewPath)
	if err == nil {
		res.Body.Close()
	}
	reply, otherErr := LanRequest(context.Background(), lan.endpoint, lan.host.Pin, "token", Operation{Method: http.MethodGet, Path: "/v1/other"})
	if otherErr != nil || reply.Status != http.StatusNotFound || lan.requests.Load() != 0 {
		t.Fatalf("plain HTTP or unknown path reached the desktop: %v %+v, requests = %d", otherErr, reply, lan.requests.Load())
	}
}

func TestLanRequestToClosedListenerIsUnsent(t *testing.T) {
	lan := startLanFixture(t, nil)
	lan.host.Close()
	if _, err := LanRequest(context.Background(), lan.endpoint, lan.host.Pin, "token", snapshot(t)); !errors.Is(err, ErrLanUnsent) {
		t.Fatalf("closed listener: %v", err)
	}
}

func TestLanHostKeepsSavedIdentity(t *testing.T) {
	first := startLanFixture(t, nil)
	again := startLanFixture(t, first.host.Identity)
	if again.host.Pin != first.host.Pin {
		t.Fatalf("saved identity changed the pin: %s != %s", again.host.Pin, first.host.Pin)
	}
	mismatched := &LanIdentity{Certificate: first.host.Identity.Certificate, Key: startLanFixture(t, nil).host.Identity.Key}
	if replaced := startLanFixture(t, mismatched); replaced.host.Pin == first.host.Pin {
		t.Fatal("an identity whose key doesn't match its certificate was kept")
	}
}

func query(t *testing.T, name string, kind dnsmessage.Type) []byte {
	t.Helper()
	message := dnsmessage.Message{Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name), Type: kind, Class: dnsmessage.ClassINET | cacheFlush}}}
	packed, err := message.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return packed
}

func TestMDNSAnswersBrowseWithServiceHostAndAddress(t *testing.T) {
	const port = 47330
	pin := LanPin([]byte("certificate"))
	service := newMDNSService(ServiceType, LanName(pin), port)
	want := service.match(query(t, "_SPILLWAY._tcp.local.", dnsmessage.TypePTR))
	if !want.ptr || want.srv || want.a {
		t.Fatalf("browse query matched %+v", want)
	}
	if service.match(query(t, "_other._tcp.local.", dnsmessage.TypePTR)).any() {
		t.Fatal("answered another service")
	}
	packed, err := service.response(want, []net.IP{net.IPv4(192, 168, 1, 20)}, mdnsTTL)
	if err != nil {
		t.Fatal(err)
	}
	if service.match(packed).any() {
		t.Fatal("answered a response")
	}
	var message dnsmessage.Message
	if err := message.Unpack(packed); err != nil {
		t.Fatal(err)
	}
	instance := LanName(pin) + "._spillway._tcp.local."
	if len(message.Answers) != 1 || message.Answers[0].Body.(*dnsmessage.PTRResource).PTR.String() != instance {
		t.Fatalf("answers = %+v", message.Answers)
	}
	var srv *dnsmessage.SRVResource
	var address *dnsmessage.AResource
	for _, record := range message.Additionals {
		switch body := record.Body.(type) {
		case *dnsmessage.SRVResource:
			srv = body
		case *dnsmessage.AResource:
			address = body
		}
	}
	if srv == nil || srv.Port != port || srv.Target.String() != LanName(pin)+".local." || address == nil || address.A != [4]byte{192, 168, 1, 20} {
		t.Fatalf("additionals = %+v", message.Additionals)
	}
}
