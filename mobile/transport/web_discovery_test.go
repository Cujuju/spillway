package transport

import (
	"fmt"
	"net"
	"reflect"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

var webPin = LanPin([]byte("web certificate"))

func webReply(t *testing.T, config WebDiscoveryConfig) []byte {
	t.Helper()
	query, err := browseQuery()
	if err != nil {
		t.Fatal(err)
	}
	service := webService(config)
	reply, err := service.legacyResponse(query, service.match(query), []net.IP{net.IPv4(10, 0, 0, 9)})
	if err != nil {
		t.Fatal(err)
	}
	return reply
}

func TestBrowserReadsWhatTheAdvertiserReplies(t *testing.T) {
	reply := webReply(t, WebDiscoveryConfig{Pin: webPin, Port: 47332, Name: "Büro-PC"})
	found, ok := parseFound(reply, net.IPv4(192, 168, 1, 20))
	// The address is the sender's, not the one its records claim.
	want := FoundWeb{ID: LanName(webPin), Name: "Büro-PC", Port: 47332, Hosts: []string{"192.168.1.20"}}
	if !ok || !reflect.DeepEqual(found, want) {
		t.Fatalf("found = %+v, %v", found, ok)
	}
	if _, ok := parseFound(reply, net.IPv4(127, 0, 0, 1)); ok {
		t.Fatal("accepted a reply from outside the local network")
	}
}

func TestPhoneAndWebServicesDoNotAnswerEachOther(t *testing.T) {
	query, err := browseQuery()
	if err != nil {
		t.Fatal(err)
	}
	if newMDNSService(ServiceType, LanName(webPin), 47330).match(query).any() {
		t.Fatal("the iPhone listener answered a search for Spillways")
	}
}

func TestLegacyRepliesFollowTheOneShotRules(t *testing.T) {
	query := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: 77},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(WebServiceType + ".local."), Type: dnsmessage.TypePTR, Class: dnsmessage.ClassINET}},
	}
	packed, err := query.Pack()
	if err != nil {
		t.Fatal(err)
	}
	service := webService(WebDiscoveryConfig{Pin: webPin, Port: 47332, Name: "PC"})
	reply, err := service.legacyResponse(packed, service.match(packed), []net.IP{net.IPv4(192, 168, 1, 20)})
	if err != nil {
		t.Fatal(err)
	}
	var message dnsmessage.Message
	if err := message.Unpack(reply); err != nil {
		t.Fatal(err)
	}
	if message.ID != 77 || !reflect.DeepEqual(message.Questions, query.Questions) {
		t.Fatalf("reply = %+v", message)
	}
	for _, record := range append(message.Answers, message.Additionals...) {
		if record.Header.Class != dnsmessage.ClassINET || record.Header.TTL > legacyTTL {
			t.Fatalf("record header = %+v", record.Header)
		}
	}
}

func TestBrowserIgnoresMalformedAdvertisements(t *testing.T) {
	lan := net.IPv4(192, 168, 1, 20)
	named := func(name string) []byte {
		service := newMDNSService(WebServiceType, name, 47332)
		reply, err := service.response(everything, []net.IP{lan}, mdnsTTL)
		if err != nil {
			t.Fatal(err)
		}
		return reply
	}
	query, _ := browseQuery()
	for label, packet := range map[string][]byte{"garbage": []byte("x"), "query": query, "other name": named("printer"), "no port": webReply(t, WebDiscoveryConfig{Pin: webPin})} {
		if found, ok := parseFound(packet, lan); ok {
			t.Errorf("%s: accepted %+v", label, found)
		}
	}
}

func TestLongMachineNamesStillAdvertise(t *testing.T) {
	reply := webReply(t, WebDiscoveryConfig{Pin: webPin, Port: 47332, Name: strings.Repeat("é", txtMax)})
	found, ok := parseFound(reply, net.IPv4(192, 168, 1, 20))
	if !ok || !strings.HasPrefix(found.Name, "éé") || strings.ContainsRune(found.Name, '�') {
		t.Fatalf("found = %+v, %v", found, ok)
	}
}

func TestFoundListIsBoundedAndExpires(t *testing.T) {
	start := time.Now()
	list := foundList{}
	for i := range foundMax * 2 {
		list.add(FoundWeb{ID: fmt.Sprintf("spillway-%016x", i), Port: 1, Hosts: []string{"192.168.1.20"}}, start)
	}
	first := fmt.Sprintf("spillway-%016x", 0)
	for i := range foundHostsMax * 2 {
		list.add(FoundWeb{ID: first, Port: 1, Hosts: []string{fmt.Sprintf("192.168.1.%d", 30+i)}}, start.Add(time.Second))
	}
	current := list.current(start.Add(foundLifetime))
	if len(current) != foundMax || current[0].ID != first || len(current[0].Hosts) != foundHostsMax {
		t.Fatalf("current = %d entries, first %+v", len(current), current[0])
	}
	later := list.current(start.Add(foundLifetime + time.Second))
	if len(later) != 1 || later[0].ID != first {
		t.Fatalf("still listed = %+v", later)
	}
	if gone := list.current(start.Add(2*foundLifetime + time.Second)); len(gone) != 0 {
		t.Fatalf("never expired: %+v", gone)
	}
}
