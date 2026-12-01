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
	return encode(transport.Snapshot(context.Background(), C.GoString(address), C.GoString(token), C.GoString(rangeID)))
}

//export SpillwayTailcatActivity
func SpillwayTailcatActivity(address, token, payload *C.char) *C.char {
	return encode(transport.RegisterActivity(context.Background(), C.GoString(address), C.GoString(token), C.GoString(payload)))
}

//export SpillwayTailcatUI
func SpillwayTailcatUI(address, token *C.char) *C.char {
	return encode(transport.UI(context.Background(), C.GoString(address), C.GoString(token)))
}

//export SpillwayTailcatConfirm
func SpillwayTailcatConfirm(address, token, invitation *C.char) *C.char {
	return encode(transport.Confirm(context.Background(), C.GoString(address), C.GoString(token), C.GoString(invitation)))
}

func encode(reply transport.Reply, err error) *C.char {
	if err != nil {
		return nil
	}
	output, _ := json.Marshal(reply)
	return C.CString(string(output))
}

//export SpillwayTailcatFree
func SpillwayTailcatFree(value *C.char) { C.free(unsafe.Pointer(value)) }

func main() {}
