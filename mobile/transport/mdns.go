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
	mdnsPort    = 5353
	// mdnsTTL is RFC 6762 §10's TTL for host-name-bound records, in seconds.
	mdnsTTL = 120
	// RFC 6762 §8.3: announce at least twice, one second apart.
	announcements    = 2
	announceInterval = time.Second
	// interfaceRescan picks up joined or renumbered networks (Wi-Fi changes) while the desktop runs.
	interfaceRescan = 30 * time.Second
	// mdnsMaxPacket is RFC 6762 §17's largest mDNS message.
	mdnsMaxPacket = 9000
	// cacheFlush marks unique records (RFC 6762 §10.2); in a question the same bit asks for a unicast reply.
	cacheFlush = 1 << 15
)

var mdnsGroup = &net.UDPAddr{IP: net.IPv4(224, 0, 0, 251), Port: mdnsPort}

type mdnsService struct {
	service, instance, host dnsmessage.Name
	port                    uint16
}

func newMDNSService(name string, port int) mdnsService {
	return mdnsService{
		service:  dnsmessage.MustNewName(ServiceType + ".local."),
		instance: dnsmessage.MustNewName(name + "." + ServiceType + ".local."),
		host:     dnsmessage.MustNewName(name + ".local."),
		port:     uint16(port),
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
	builder := dnsmessage.NewBuilder(make([]byte, 0, 512), dnsmessage.Header{Response: true, Authoritative: true})
	unique := dnsmessage.ClassINET | cacheFlush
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
			if err := builder.TXTResource(header(s.instance, dnsmessage.TypeTXT, unique), dnsmessage.TXTResource{TXT: []string{"v=1"}}); err != nil {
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

// lanAddresses lists an interface's IPv4 addresses a phone on that link can reach.
func lanAddresses(iface net.Interface) []net.IP {
	addrs, err := iface.Addrs()
	if err != nil {
		return nil
	}
	var result []net.IP
	for _, addr := range addrs {
		if network, ok := addr.(*net.IPNet); ok {
			if ip := network.IP.To4(); ip != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
				result = append(result, ip)
			}
		}
	}
	return result
}

// lanInterfaces lists broadcast LANs; point-to-point links (VPNs, Tailscale) carry no mDNS.
func lanInterfaces() []net.Interface {
	all, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var result []net.Interface
	for _, iface := range all {
		flags := iface.Flags
		if flags&net.FlagUp != 0 && flags&net.FlagMulticast != 0 && flags&(net.FlagLoopback|net.FlagPointToPoint) == 0 && len(lanAddresses(iface)) > 0 {
			result = append(result, iface)
		}
	}
	return result
}

// advertiser answers mDNS queries for one service. Names derive from the certificate pin, so no probing for conflicts.
type advertiser struct {
	service mdnsService
	conn    *net.UDPConn
	packets *ipv4.PacketConn
	mu      sync.Mutex
	done    chan struct{}
	wait    sync.WaitGroup
}

func advertise(name string, port int) (*advertiser, error) {
	// ListenMulticastUDP shares port 5353 with the system responder (SO_REUSEADDR/SO_REUSEPORT).
	conn, err := net.ListenMulticastUDP("udp4", nil, mdnsGroup)
	if err != nil {
		return nil, err
	}
	a := &advertiser{service: newMDNSService(name, port), conn: conn, packets: ipv4.NewPacketConn(conn), done: make(chan struct{})}
	a.packets.SetMulticastTTL(255)
	a.packets.SetMulticastLoopback(true)
	a.wait.Add(2)
	go a.serve()
	go a.maintain()
	return a, nil
}

// send multicasts the records on each LAN, carrying only that link's addresses.
func (a *advertiser) send(want asked, ttl uint32) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, iface := range lanInterfaces() {
		message, err := a.service.response(want, lanAddresses(iface), ttl)
		if err != nil || a.packets.SetMulticastInterface(&iface) != nil {
			continue
		}
		a.packets.WriteTo(message, nil, mdnsGroup)
	}
}

func (a *advertiser) join() string {
	var seen strings.Builder
	for _, iface := range lanInterfaces() {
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

func (a *advertiser) announce() {
	for i := range announcements {
		if i > 0 {
			select {
			case <-a.done:
				return
			case <-time.After(announceInterval):
			}
		}
		a.send(everything, mdnsTTL)
	}
}

func (a *advertiser) maintain() {
	defer a.wait.Done()
	networks := a.join()
	a.announce()
	ticker := time.NewTicker(interfaceRescan)
	defer ticker.Stop()
	for {
		select {
		case <-a.done:
			return
		case <-ticker.C:
			if current := a.join(); current != networks {
				networks = current
				a.announce()
			}
		}
	}
}

func (a *advertiser) serve() {
	defer a.wait.Done()
	buffer := make([]byte, mdnsMaxPacket)
	for {
		n, _, _, err := a.packets.ReadFrom(buffer)
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			continue
		}
		if want := a.service.match(buffer[:n]); want.any() {
			a.send(want, mdnsTTL)
		}
	}
}

// close sends goodbye records (TTL 0) so browsing phones drop the desktop at once.
func (a *advertiser) close() {
	close(a.done)
	a.send(everything, 0)
	a.conn.Close()
	a.wait.Wait()
}
