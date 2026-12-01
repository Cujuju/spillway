//go:build ios && cgo

package main

// #include <stdint.h>
// #include <stdlib.h>
import "C"

import (
	"encoding/json"
	"unsafe"

	"spillway/mobile/transport"
)

var calls transport.CancelRegistry

//export SpillwayTailcatBegin
func SpillwayTailcatBegin() C.uint64_t {
	return C.uint64_t(calls.Begin())
}

//export SpillwayTailcatCancel
func SpillwayTailcatCancel(handle C.uint64_t) {
	calls.Cancel(uint64(handle))
}

//export SpillwayTailcatRelease
func SpillwayTailcatRelease(handle C.uint64_t) {
	calls.Release(uint64(handle))
}

//export SpillwayTailcatSnapshot
func SpillwayTailcatSnapshot(handle C.uint64_t, address, token, rangeID *C.char) *C.char {
	return encode(transport.Snapshot(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(rangeID)))
}

//export SpillwayTailcatActivity
func SpillwayTailcatActivity(handle C.uint64_t, address, token, payload *C.char) *C.char {
	return encode(transport.RegisterActivity(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(payload)))
}

//export SpillwayTailcatUI
func SpillwayTailcatUI(handle C.uint64_t, address, token *C.char) *C.char {
	return encode(transport.UI(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token)))
}

//export SpillwayTailcatConfirm
func SpillwayTailcatConfirm(handle C.uint64_t, address, token, invitation *C.char) *C.char {
	return encode(transport.Confirm(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(invitation)))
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
