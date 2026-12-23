package transport

import (
	"context"
	"errors"
	"net"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/net/ipv4"
)

const (
	// webNamePrefix starts the TXT string carrying the machine's name.
	webNamePrefix = "name="
	// txtMax is RFC 1035 §3.3's longest character string.
	txtMax = 255
	// Ask three times at first, since multicast on Wi-Fi is often lost, then keep the list current.
	browseBurst         = 3
	browseBurstInterval = time.Second
	browseInterval      = 30 * time.Second
	// foundLifetime survives two lost replies.
	foundLifetime = 100 * time.Second
	// Anyone on the network can advertise, so what is kept is bounded.
	foundMax      = 32
	foundHostsMax = 4
)

var lanNamePattern = regexp.MustCompile(`^spillway-[0-9a-f]{16}$`)

// WebDiscoveryConfig: Pin, Port and Name describe this machine's own listener and are needed only to advertise it.
type WebDiscoveryConfig struct {
	Advertise bool   `json:"advertise"`
	Browse    bool   `json:"browse"`
	Pin       string `json:"pin"`
	Port      int    `json:"port"`
	Name      string `json:"name"`
}

// FoundWeb is an unverified advertisement: only a connection checked against a pin from elsewhere proves who it is.
type FoundWeb struct {
	ID    string   `json:"id"`
	Name  string   `json:"name"`
	Port  int      `json:"port"`
	Hosts []string `json:"hosts"`
}

type WebDiscovery struct {
	Discoverable bool              `json:"discoverable"`
	Updates      <-chan []FoundWeb `json:"-"`
	advertiser   *advertiser
	again        chan struct{}
	cancel       context.CancelFunc
	wait         sync.WaitGroup
}

func webService(config WebDiscoveryConfig) mdnsService {
	name := webNamePrefix + config.Name
	if len(name) > txtMax {
		name = strings.ToValidUTF8(name[:txtMax], "")
	}
	return newMDNSService(WebServiceType, LanName(config.Pin), config.Port, name)
}

// StartWebDiscovery advertises this machine's web listener, looks for others, or both.
func StartWebDiscovery(config WebDiscoveryConfig) (*WebDiscovery, error) {
	ctx, cancel := context.WithCancel(context.Background())
	updates := make(chan []FoundWeb)
	d := &WebDiscovery{Updates: updates, again: make(chan struct{}, 1), cancel: cancel}
	own := ""
	if config.Advertise {
		if !pinPattern.MatchString(config.Pin) || config.Port <= 0 || config.Port > 65535 {
			cancel()
			return nil, errors.New("invalid advertisement")
		}
		own = LanName(config.Pin)
		// Looking for others still works when port 5353 can't be shared.
		d.advertiser, _ = advertise(webService(config))
		d.Discoverable = d.advertiser != nil
	}
	if d.advertiser != nil {
		d.wait.Go(func() { d.keepAnnounced(ctx) })
	}
	if config.Browse {
		d.wait.Go(func() { browse(ctx, own, d.again, updates) })
	}
	return d, nil
}

func (d *WebDiscovery) keepAnnounced(ctx context.Context) {
	var networks string
	ticker := time.NewTicker(interfaceRescan)
	defer ticker.Stop()
	for {
		interfaces := lanInterfaces()
		if current := d.advertiser.join(interfaces); current != networks {
			networks = current
			d.advertiser.announce(interfaces, ctx.Done())
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// SearchAgain asks right away instead of at the next interval. It does nothing without Browse.
func (d *WebDiscovery) SearchAgain() {
	select {
	case d.again <- struct{}{}:
	default:
	}
}

func (d *WebDiscovery) Close() {
	d.cancel()
	d.wait.Wait()
	if d.advertiser != nil {
		d.advertiser.close()
	}
}

func browseQuery() ([]byte, error) {
	message := dnsmessage.Message{Questions: []dnsmessage.Question{{
		Name: dnsmessage.MustNewName(WebServiceType + ".local."), Type: dnsmessage.TypePTR, Class: dnsmessage.ClassINET,
	}}}
	return message.Pack()
}

// parseFound reads a reply to browseQuery. The address is the packet's source, so a reply can't name some third machine.
func parseFound(reply []byte, source net.IP) (FoundWeb, bool) {
	var message dnsmessage.Message
	if message.Unpack(reply) != nil || !message.Response || !isLanAddress(source) {
		return FoundWeb{}, false
	}
	suffix := "." + WebServiceType + ".local."
	found := FoundWeb{Hosts: []string{source.String()}}
	for _, record := range slices.Concat(message.Answers, message.Additionals) {
		id, ok := strings.CutSuffix(strings.ToLower(record.Header.Name.String()), suffix)
		if !ok || !lanNamePattern.MatchString(id) || (found.ID != "" && found.ID != id) {
			continue
		}
		switch body := record.Body.(type) {
		case *dnsmessage.SRVResource:
			found.ID, found.Port = id, int(body.Port)
		case *dnsmessage.TXTResource:
			for _, text := range body.TXT {
				if name, ok := strings.CutPrefix(text, webNamePrefix); ok {
					found.Name = strings.ToValidUTF8(name, "")
				}
			}
		}
	}
	return found, found.ID != "" && found.Port > 0
}

type sighting struct {
	web  FoundWeb
	seen map[string]time.Time
}

// foundList is what answered lately, by ID.
type foundList map[string]*sighting

func (l foundList) add(found FoundWeb, now time.Time) {
	known := l[found.ID]
	if known == nil {
		if len(l) >= foundMax {
			return
		}
		known = &sighting{seen: map[string]time.Time{}}
		l[found.ID] = known
	}
	for _, host := range found.Hosts {
		if _, ok := known.seen[host]; !ok && len(known.seen) >= foundHostsMax {
			continue
		}
		known.seen[host] = now
		known.web = found
	}
}

// current drops what stopped answering and lists the rest in a stable order.
func (l foundList) current(now time.Time) []FoundWeb {
	result := []FoundWeb{}
	for id, known := range l {
		web := known.web
		web.Hosts = []string{}
		for host, seen := range known.seen {
			if now.Sub(seen) > foundLifetime {
				delete(known.seen, host)
				continue
			}
			web.Hosts = append(web.Hosts, host)
		}
		if len(web.Hosts) == 0 {
			delete(l, id)
			continue
		}
		slices.Sort(web.Hosts)
		result = append(result, web)
	}
	slices.SortFunc(result, func(a, b FoundWeb) int { return strings.Compare(a.ID, b.ID) })
	return result
}

// ask sends the query from its own port on one network and passes on each reply until the deadline.
// Replies come back to that port, which firewalls allow without a rule, unlike multicast to 5353.
func ask(ctx context.Context, iface net.Interface, query []byte, wait time.Duration, replies chan<- FoundWeb) {
	addresses := lanAddresses(iface)
	if len(addresses) == 0 {
		return
	}
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: addresses[0]})
	if err != nil {
		return
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer func() {
		stop()
		conn.Close()
	}()
	packets := ipv4.NewPacketConn(conn)
	packets.SetMulticastTTL(255)
	packets.SetMulticastLoopback(true)
	if packets.SetMulticastInterface(&iface) != nil {
		return
	}
	if _, err := conn.WriteToUDP(query, mdnsGroup); err != nil {
		return
	}
	conn.SetReadDeadline(time.Now().Add(wait))
	buffer := make([]byte, mdnsMaxPacket)
	for {
		n, source, err := conn.ReadFromUDP(buffer)
		if err != nil {
			var network net.Error
			// Windows reports an earlier ICMP error here; only the deadline or a close ends the wait.
			if errors.Is(err, net.ErrClosed) || (errors.As(err, &network) && network.Timeout()) {
				return
			}
			continue
		}
		if !onLink(iface, source.IP) {
			continue
		}
		if found, ok := parseFound(buffer[:n], source.IP); ok {
			select {
			case replies <- found:
			case <-ctx.Done():
				return
			}
		}
	}
}

// browse reports the machines that answer, whenever that list changes. own is this machine's ID, which it skips.
// again starts the first questions over.
func browse(ctx context.Context, own string, again <-chan struct{}, updates chan<- []FoundWeb) {
	query, err := browseQuery()
	if err != nil {
		return
	}
	list := foundList{}
	reported := []FoundWeb{}
	for round := 0; ; round++ {
		replies := make(chan FoundWeb)
		var asking sync.WaitGroup
		for _, iface := range lanInterfaces() {
			asking.Go(func() { ask(ctx, iface, query, browseBurstInterval, replies) })
		}
		go func() {
			asking.Wait()
			close(replies)
		}()
		for found := range replies {
			if found.ID != own {
				list.add(found, time.Now())
			}
		}
		if current := list.current(time.Now()); !reflect.DeepEqual(current, reported) {
			reported = current
			select {
			case updates <- current:
			case <-ctx.Done():
				return
			}
		}
		pause := browseInterval
		if round < browseBurst-1 {
			pause = browseBurstInterval
		}
		select {
		case <-ctx.Done():
			return
		case <-again:
			round = -1
		case <-time.After(pause):
		}
	}
}
