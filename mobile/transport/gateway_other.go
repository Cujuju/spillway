//go:build !windows && !linux && !darwin

package transport

import "errors"

func defaultGatewayIndexes() (map[int]bool, error) {
	return nil, errors.New("default gateway lookup unsupported")
}
