package transport

import (
	"net"
	"slices"
	"testing"
)

func TestSelectLanInterfaces(t *testing.T) {
	const up = net.FlagUp | net.FlagMulticast
	for _, test := range []struct {
		name          string
		flags         net.Flags
		address       string
		gateway, want bool
	}{
		{"Ethernet", up, "192.168.1.20", true, true},
		{"ProtonVPN", up, "10.2.0.2", false, false},
		{"VirtualBox Host-Only", up, "192.168.56.1", false, false},
		{"vEthernet (WSL)", up, "172.25.16.1", false, false},
		{"tunnel", up | net.FlagPointToPoint, "10.0.0.2", true, false},
		{"down", net.FlagMulticast, "192.168.1.20", true, false},
		{"no multicast", net.FlagUp, "192.168.1.20", true, false},
		{"loopback", up | net.FlagLoopback, "192.168.1.20", true, false},
		{"link-local", up, "169.254.3.4", true, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			iface := net.Interface{Index: 7, Name: test.name, Flags: test.flags}
			addresses := func(net.Interface) []net.IP { return []net.IP{net.ParseIP(test.address)} }
			got := selectLanInterfaces([]net.Interface{iface}, addresses, map[int]bool{iface.Index: test.gateway})
			if (len(got) == 1) != test.want {
				t.Fatalf("selected %v, want inclusion %t", got, test.want)
			}
		})
	}
}

func TestParseProcNetRoute(t *testing.T) {
	const routes = `Iface Destination Gateway  Flags RefCnt Use Metric Mask     MTU Window IRTT
eth0  00000000    0101A8C0 0003  0      0   100    00000000 0   0      0
wg0   00000000    00000000 0001  0      0   0      00000000 0   0      0
eth0  0001A8C0    00000000 0001  0      0   100    00FFFFFF 0   0      0
tun0  00000000    0100000A 0003  0      0   0      00000080 0   0      0
tun0  00000080    0100000A 0003  0      0   0      00000080 0   0      0
`
	if names := parseProcNetRoute(routes); !slices.Equal(names, []string{"eth0"}) {
		t.Fatalf("default gateways on %v, want [eth0]", names)
	}
}

func TestLanHosts(t *testing.T) {
	if hosts := lanHosts(nil); hosts == nil || len(hosts) != 0 {
		t.Fatalf("empty hosts = %#v, want []", hosts)
	}
	first, second := net.ParseIP("192.168.1.20"), net.ParseIP("10.0.0.2")
	addresses := func(iface net.Interface) []net.IP {
		if iface.Index == 1 {
			return []net.IP{first}
		}
		return []net.IP{second, first}
	}
	hosts := collectLanHosts([]net.Interface{{Index: 1}, {Index: 2}}, addresses)
	if !slices.Equal(hosts, []string{first.String(), second.String()}) {
		t.Fatalf("hosts = %v, want unique addresses in interface order", hosts)
	}
}
