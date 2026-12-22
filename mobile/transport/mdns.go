package transport

import (
	"errors"
	"net"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/net/ipv4"
)

const (
	// ServiceType is the DNS-SD service phones browse for (NSBonjourServices).
	ServiceType = "_spillway._tcp"
	// WebServiceType is what Spillways that others can link to advertise; phones never look for it.
	WebServiceType = "_spillway-web._tcp"
	mdnsPort       = 5353
	// mdnsTTL is RFC 6762 §10's TTL for host-name-bound records, in seconds.
	mdnsTTL = 120
	// legacyTTL is RFC 6762 §6.7's cap for replies to queriers that aren't full mDNS responders.
	legacyTTL = 10
	// RFC 6762 §8.3: announce at least twice, one second apart.
	announcements    = 2
	announceInterval = time.Second
	// mdnsMaxPacket is RFC 6762 §17's largest mDNS message.
	mdnsMaxPacket = 9000
	// cacheFlush marks unique records (RFC 6762 §10.2); in a question the same bit asks for a unicast reply.
	cacheFlush = 1 << 15
)

var mdnsGroup = &net.UDPAddr{IP: net.IPv4(224, 0, 0, 251), Port: mdnsPort}

type mdnsService struct {
	service, instance, host dnsmessage.Name
	port                    uint16
	txt                     []string
}

func newMDNSService(serviceType, name string, port int, txt ...string) mdnsService {
	return mdnsService{
		service:  dnsmessage.MustNewName(serviceType + ".local."),
		instance: dnsmessage.MustNewName(name + "." + serviceType + ".local."),
		host:     dnsmessage.MustNewName(name + ".local."),
		port:     uint16(port),
		txt:      append([]string{"v=1"}, txt...),
	}
}

type asked struct{ ptr, srv, txt, a bool }

func (a asked) any() bool { return a.ptr || a.srv || a.txt || a.a }

func sameName(a, b dnsmessage.Name) bool { return strings.EqualFold(a.String(), b.String()) }

// match reports which of this service's records a query asks for.
func (s mdnsService) match(query []byte) asked {
	var parser dnsmessage.Parser
	header, err := parser.Start(query)
	if err != nil || header.Response {
		return asked{}
	}
	questions, err := parser.AllQuestions()
	if err != nil {
		return asked{}
	}
	var result asked
	for _, question := range questions {
		class := question.Class &^ cacheFlush
		if class != dnsmessage.ClassINET && class != dnsmessage.ClassANY {
			continue
		}
		is := func(kind dnsmessage.Type) bool { return question.Type == kind || question.Type == dnsmessage.TypeALL }
		switch {
		case sameName(question.Name, s.service):
			result.ptr = result.ptr || is(dnsmessage.TypePTR)
		case sameName(question.Name, s.instance):
			result.srv = result.srv || is(dnsmessage.TypeSRV)
			result.txt = result.txt || is(dnsmessage.TypeTXT)
		case sameName(question.Name, s.host):
			result.a = result.a || is(dnsmessage.TypeA)
		}
	}
	return result
}

// response answers what was asked and adds the rest of the service as additional records.
func (s mdnsService) response(want asked, addresses []net.IP, ttl uint32) ([]byte, error) {
	return s.build(dnsmessage.Header{Response: true, Authoritative: true}, nil, want, addresses, ttl, dnsmessage.ClassINET|cacheFlush)
}

// legacyResponse is the unicast reply to a one-shot query (RFC 6762 §6.7): same ID and questions, short TTL, no cache-flush bit.
func (s mdnsService) legacyResponse(query []byte, want asked, addresses []net.IP) ([]byte, error) {
	var parser dnsmessage.Parser
	asking, err := parser.Start(query)
	if err != nil {
		return nil, err
	}
	questions, err := parser.AllQuestions()
	if err != nil {
		return nil, err
	}
	header := dnsmessage.Header{ID: asking.ID, Response: true, Authoritative: true}
	return s.build(header, questions, want, addresses, legacyTTL, dnsmessage.ClassINET)
}

func (s mdnsService) build(
	message dnsmessage.Header, questions []dnsmessage.Question, want asked, addresses []net.IP, ttl uint32, unique dnsmessage.Class,
) ([]byte, error) {
	builder := dnsmessage.NewBuilder(make([]byte, 0, 512), message)
	if len(questions) > 0 {
		if err := builder.StartQuestions(); err != nil {
			return nil, err
		}
		for _, question := range questions {
			if err := builder.Question(question); err != nil {
				return nil, err
			}
		}
	}
	header := func(name dnsmessage.Name, kind dnsmessage.Type, class dnsmessage.Class) dnsmessage.ResourceHeader {
		return dnsmessage.ResourceHeader{Name: name, Type: kind, Class: class, TTL: ttl}
	}
	add := func(srv, txt, a bool) error {
		if srv {
			body := dnsmessage.SRVResource{Target: s.host, Port: s.port}
			if err := builder.SRVResource(header(s.instance, dnsmessage.TypeSRV, unique), body); err != nil {
				return err
			}
		}
		if txt {
			if err := builder.TXTResource(header(s.instance, dnsmessage.TypeTXT, unique), dnsmessage.TXTResource{TXT: s.txt}); err != nil {
				return err
			}
		}
		if a {
			for _, address := range addresses {
				body := dnsmessage.AResource{A: [4]byte(address.To4())}
				if err := builder.AResource(header(s.host, dnsmessage.TypeA, unique), body); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := builder.StartAnswers(); err != nil {
		return nil, err
	}
	if want.ptr {
		if err := builder.PTRResource(header(s.service, dnsmessage.TypePTR, dnsmessage.ClassINET), dnsmessage.PTRResource{PTR: s.instance}); err != nil {
			return nil, err
		}
	}
	if err := add(want.srv, want.txt, want.a); err != nil {
		return nil, err
	}
	if err := builder.StartAdditionals(); err != nil {
		return nil, err
	}
	if want.ptr || want.srv || want.txt {
		if err := add(!want.srv, !want.txt, !want.a); err != nil {
			return nil, err
		}
	}
	return builder.Finish()
}

// advertiser answers mDNS queries for one service. Names derive from the certificate pin, so no probing for conflicts.
type advertiser struct {
	service mdnsService
	conn    *net.UDPConn
	packets *ipv4.PacketConn
	mu      sync.Mutex
	wait    sync.WaitGroup
}

func advertise(service mdnsService) (*advertiser, error) {
	// ListenMulticastUDP shares port 5353 with the system responder (SO_REUSEADDR/SO_REUSEPORT).
	conn, err := net.ListenMulticastUDP("udp4", nil, mdnsGroup)
	if err != nil {
		return nil, err
	}
	a := &advertiser{service: service, conn: conn, packets: ipv4.NewPacketConn(conn)}
	a.packets.SetMulticastTTL(255)
	a.packets.SetMulticastLoopback(true)
	a.wait.Go(a.serve)
	return a, nil
}

// send multicasts the records on each LAN, carrying only that link's addresses.
func (a *advertiser) send(interfaces []net.Interface, want asked, ttl uint32) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, iface := range interfaces {
		message, err := a.service.response(want, lanAddresses(iface), ttl)
		if err != nil || a.packets.SetMulticastInterface(&iface) != nil {
			continue
		}
		a.packets.WriteTo(message, nil, mdnsGroup)
	}
}

func (a *advertiser) join(interfaces []net.Interface) string {
	var seen strings.Builder
	for _, iface := range interfaces {
		// Joining an already joined group fails harmlessly.
		a.packets.JoinGroup(&iface, mdnsGroup)
		seen.WriteString(iface.Name)
		for _, address := range lanAddresses(iface) {
			seen.WriteString(" " + address.String())
		}
		seen.WriteString(";")
	}
	return seen.String()
}

var everything = asked{ptr: true, srv: true, txt: true, a: true}

func (a *advertiser) announce(interfaces []net.Interface, done <-chan struct{}) {
	for i := range announcements {
		if i > 0 {
			select {
			case <-done:
				return
			case <-time.After(announceInterval):
			}
		}
		a.send(interfaces, everything, mdnsTTL)
	}
}

func (a *advertiser) serve() {
	buffer := make([]byte, mdnsMaxPacket)
	for {
		n, _, source, err := a.packets.ReadFrom(buffer)
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			continue
		}
		want := a.service.match(buffer[:n])
		if !want.any() {
			continue
		}
		if asker, ok := source.(*net.UDPAddr); ok && asker.Port != mdnsPort {
			a.reply(asker, buffer[:n], want)
		} else {
			a.send(lanInterfaces(), want, mdnsTTL)
		}
	}
}

// reply answers a one-shot query directly, and only to a device on one of this machine's own networks.
func (a *advertiser) reply(asker *net.UDPAddr, query []byte, want asked) {
	for _, iface := range lanInterfaces() {
		if !onLink(iface, asker.IP) {
			continue
		}
		if message, err := a.service.legacyResponse(query, want, lanAddresses(iface)); err == nil {
			a.mu.Lock()
			a.packets.WriteTo(message, nil, asker)
			a.mu.Unlock()
		}
		return
	}
}

// close sends goodbye records (TTL 0) so browsing phones drop the desktop at once.
func (a *advertiser) close() {
	a.send(lanInterfaces(), everything, 0)
	a.conn.Close()
	a.wait.Wait()
}
