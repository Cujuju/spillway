package transport

import (
	"net"
	"slices"
)

func isLanAddress(ip net.IP) bool {
	return ip.To4() != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast()
}

// lanAddresses lists an interface's IPv4 addresses a phone on that link can reach.
func lanAddresses(iface net.Interface) []net.IP {
	addrs, err := iface.Addrs()
	if err != nil {
		return nil
	}
	var result []net.IP
	for _, addr := range addrs {
		if network, ok := addr.(*net.IPNet); ok && isLanAddress(network.IP) {
			result = append(result, network.IP.To4())
		}
	}
	return result
}

// onLink reports whether ip is on one of the interface's own IPv4 networks.
func onLink(iface net.Interface, ip net.IP) bool {
	addrs, err := iface.Addrs()
	if err != nil {
		return false
	}
	return slices.ContainsFunc(addrs, func(addr net.Addr) bool {
		network, ok := addr.(*net.IPNet)
		return ok && isLanAddress(network.IP) && network.Contains(ip)
	})
}

func lanInterfaces() []net.Interface {
	all, err := net.Interfaces()
	if err != nil {
		return nil
	}
	gateways, err := defaultGatewayIndexes()
	if err != nil {
		return nil
	}
	return selectLanInterfaces(all, lanAddresses, gateways)
}

// Phones join networks with a router. Host-only networks use the desktop as router and VPN tunnels route on-link, so neither has a gateway here.
func selectLanInterfaces(all []net.Interface, addresses func(net.Interface) []net.IP, gateways map[int]bool) []net.Interface {
	const required = net.FlagUp | net.FlagMulticast
	var result []net.Interface
	for _, iface := range all {
		if iface.Flags&required != required || iface.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 {
			continue
		}
		if gateways[iface.Index] && slices.ContainsFunc(addresses(iface), isLanAddress) {
			result = append(result, iface)
		}
	}
	return result
}

func lanHosts(interfaces []net.Interface) []string {
	return collectLanHosts(interfaces, lanAddresses)
}

func collectLanHosts(interfaces []net.Interface, addresses func(net.Interface) []net.IP) []string {
	hosts := []string{}
	for _, iface := range interfaces {
		for _, ip := range addresses(iface) {
			if host := ip.String(); !slices.Contains(hosts, host) {
				hosts = append(hosts, host)
			}
		}
	}
	return hosts
}
