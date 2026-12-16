package transport

import (
	"strconv"
	"strings"
)

func parseProcNetRoute(text string) []string {
	const (
		rtfGateway = 0x2
		zero       = "00000000"
	)
	var names []string
	for line := range strings.Lines(text) {
		// /proc/net/route: Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
		fields := strings.Fields(line)
		if len(fields) < 8 || fields[1] != zero || fields[7] != zero || fields[2] == zero {
			continue
		}
		if flags, err := strconv.ParseUint(fields[3], 16, 32); err == nil && flags&rtfGateway != 0 {
			names = append(names, fields[0])
		}
	}
	return names
}
