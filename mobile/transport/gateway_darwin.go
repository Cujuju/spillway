package transport

import (
	"syscall"

	"golang.org/x/net/route"
)

func defaultGatewayIndexes() (map[int]bool, error) {
	rib, err := route.FetchRIB(syscall.AF_INET, route.RIBTypeRoute, 0)
	if err != nil {
		return nil, err
	}
	messages, err := route.ParseRIB(route.RIBTypeRoute, rib)
	if err != nil {
		return nil, err
	}
	indexes := make(map[int]bool)
	zero := [4]byte{}
	for _, message := range messages {
		m, ok := message.(*route.RouteMessage)
		if !ok || m.Flags&syscall.RTF_GATEWAY == 0 {
			continue
		}
		dst, _ := m.Addrs[syscall.RTAX_DST].(*route.Inet4Addr)
		gateway, _ := m.Addrs[syscall.RTAX_GATEWAY].(*route.Inet4Addr)
		if dst == nil || dst.IP != zero || gateway == nil || gateway.IP == zero {
			continue
		}
		mask := m.Addrs[syscall.RTAX_NETMASK]
		if ip, ok := mask.(*route.Inet4Addr); mask == nil || (ok && ip.IP == zero) {
			indexes[m.Index] = true
		}
	}
	return indexes, nil
}
