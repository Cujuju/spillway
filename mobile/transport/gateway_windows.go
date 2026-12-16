package transport

import (
	"net"
	"unsafe"

	"golang.org/x/sys/windows"
)

func defaultGatewayIndexes() (map[int]bool, error) {
	const flags = windows.GAA_FLAG_INCLUDE_GATEWAYS | windows.GAA_FLAG_SKIP_ANYCAST |
		windows.GAA_FLAG_SKIP_MULTICAST | windows.GAA_FLAG_SKIP_DNS_SERVER
	// GetAdaptersAddresses recommends a 15 KB initial buffer.
	size := uint32(15000)
	for {
		buffer := make([]byte, size)
		first := (*windows.IpAdapterAddresses)(unsafe.Pointer(&buffer[0]))
		err := windows.GetAdaptersAddresses(windows.AF_INET, flags, 0, first, &size)
		if err == windows.ERROR_BUFFER_OVERFLOW {
			continue
		}
		if err != nil {
			return nil, err
		}
		indexes := make(map[int]bool)
		for aa := first; aa != nil; aa = aa.Next {
			for gateway := aa.FirstGatewayAddress; gateway != nil; gateway = gateway.Next {
				if ip := gateway.Address.IP().To4(); ip != nil && !ip.Equal(net.IPv4zero) {
					indexes[int(aa.IfIndex)] = true
					break
				}
			}
		}
		return indexes, nil
	}
}
