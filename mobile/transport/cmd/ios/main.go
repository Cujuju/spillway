//go:build ios && cgo

package main

// #include <stdlib.h>
import "C"

import (
	"context"
	"encoding/json"
	"unsafe"

	"spillway/mobile/transport"
)

//export SpillwayTailcatSnapshot
func SpillwayTailcatSnapshot(address, token, rangeID *C.char) *C.char {
	reply, err := transport.Snapshot(context.Background(), C.GoString(address), C.GoString(token), C.GoString(rangeID))
	if err != nil {
		return nil
	}
	output, _ := json.Marshal(reply)
	return C.CString(string(output))
}

//export SpillwayTailcatFree
func SpillwayTailcatFree(value *C.char) { C.free(unsafe.Pointer(value)) }

func main() {}
