package transport

import (
	"context"
	"errors"
	"testing"
)

func TestCancelRegistryCancelsInFlightAndPreCanceledHandles(t *testing.T) {
	var reg CancelRegistry

	// Cancel before Context lookup is observed immediately.
	early := reg.Begin()
	reg.Cancel(early)
	if err := reg.Context(early).Err(); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected early-canceled context, got %v", err)
	}
	reg.Release(early)

	// Cancel during an active call closes ctx.Done().
	active := reg.Begin()
	ctx := reg.Context(active)
	if ctx.Err() != nil {
		t.Fatalf("expected active context, got %v", ctx.Err())
	}
	reg.Cancel(active)
	select {
	case <-ctx.Done():
	default:
		t.Fatal("expected context to cancel immediately")
	}
	reg.Release(active)

	// Released or unknown handle returns an already-canceled context and Cancel is a safe no-op.
	reg.Cancel(active)
	reg.Release(active)
	if err := reg.Context(active).Err(); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected released handle to return canceled context, got %v", err)
	}
}

func TestRequestHonorsPreCanceledContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := new(Tunnels).Do(ctx, "tcInvalid", "token", Operation{Method: "GET", Path: overviewPath})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled before address/network work, got %v", err)
	}
}
