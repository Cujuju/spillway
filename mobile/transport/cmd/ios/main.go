//go:build ios && cgo

package main

// #include <stdint.h>
// #include <stdlib.h>
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"unsafe"

	"spillway/mobile/transport"
)

var (
	calls   transport.CancelRegistry
	tunnels transport.Tunnels
)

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
	return encode(tunnels.Snapshot(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(rangeID)))
}

//export SpillwayTailcatActivity
func SpillwayTailcatActivity(handle C.uint64_t, address, token, payload *C.char) *C.char {
	return encode(tunnels.RegisterActivity(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(payload)))
}

//export SpillwayTailcatResetCredit
func SpillwayTailcatResetCredit(handle C.uint64_t, address, token, payload *C.char) *C.char {
	return encode(tunnels.UseResetCredit(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(payload)))
}

//export SpillwayTailcatLink
func SpillwayTailcatLink(handle C.uint64_t, address, token, payload *C.char) *C.char {
	return encode(tunnels.Link(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(payload)))
}

//export SpillwayTailcatRequest
func SpillwayTailcatRequest(handle C.uint64_t, address, token, kind, argument *C.char) *C.char {
	operation, err := transport.OperationFor(C.GoString(kind), C.GoString(argument))
	if err != nil {
		return nil
	}
	return encode(tunnels.Do(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), operation))
}

//export SpillwayTailcatUI
func SpillwayTailcatUI(handle C.uint64_t, address, token, have *C.char) *C.char {
	return encode(tunnels.UI(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(have)))
}

//export SpillwayTailcatConfirm
func SpillwayTailcatConfirm(handle C.uint64_t, address, token, invitation *C.char) *C.char {
	return encode(tunnels.Confirm(calls.Context(uint64(handle)), C.GoString(address), C.GoString(token), C.GoString(invitation)))
}

// SpillwayLanRequest returns the desktop's LAN reply, {"status":0,"unsent":true} when nothing
// reached the desktop, or a reply with status 0 and the error kind on later failure.
//
//export SpillwayLanRequest
func SpillwayLanRequest(handle C.uint64_t, endpoint, pin, token, kind, argument *C.char) *C.char {
	operation, err := transport.OperationFor(C.GoString(kind), C.GoString(argument))
	if err != nil {
		return nil
	}
	reply, err := transport.LanRequest(calls.Context(uint64(handle)), C.GoString(endpoint), C.GoString(pin), C.GoString(token), operation)
	if errors.Is(err, transport.ErrLanUnsent) {
		return C.CString(`{"status":0,"unsent":true}`)
	}
	return encode(reply, err)
}

// SpillwayTailcatWarm brings up a desktop's tunnel ahead of its first request; blocks up to RequestTimeout.
//
//export SpillwayTailcatWarm
func SpillwayTailcatWarm(address *C.char) {
	ctx, cancel := context.WithTimeout(context.Background(), transport.RequestTimeout)
	defer cancel()
	_ = tunnels.Warm(ctx, C.GoString(address))
}

//export SpillwayTailcatForget
func SpillwayTailcatForget(address *C.char) { tunnels.Forget(C.GoString(address)) }

func encode(reply transport.Reply, err error) *C.char {
	if err != nil {
		reply = transport.Reply{Error: transport.FailureKind(err)}
	}
	output, _ := json.Marshal(reply)
	return C.CString(string(output))
}

//export SpillwayTailcatFree
func SpillwayTailcatFree(value *C.char) { C.free(unsafe.Pointer(value)) }

func main() {}
