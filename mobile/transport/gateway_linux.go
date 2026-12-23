package transport

import (
	"net"
	"os"
)

func defaultGatewayIndexes() (map[int]bool, error) {
	data, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return nil, err
	}
	indexes := make(map[int]bool)
	for _, name := range parseProcNetRoute(string(data)) {
		if iface, err := net.InterfaceByName(name); err == nil {
			indexes[iface.Index] = true
		}
	}
	return indexes, nil
}
