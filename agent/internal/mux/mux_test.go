package mux

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"sync"
	"testing"
	"time"

	"panel/agent/internal/proto"
)

type fixtures struct {
	Frames []struct {
		Name       string `json:"name"`
		Channel    uint32 `json:"channel"`
		Type       uint8  `json:"type"`
		PayloadHex string `json:"payloadHex"`
		FrameHex   string `json:"frameHex"`
	} `json:"frames"`
	Invalid []struct {
		Name     string `json:"name"`
		FrameHex string `json:"frameHex"`
	} `json:"invalid"`
}

// Same fixtures as packages/shared/src/agent-frames.test.ts: both sides must agree byte for byte.
func TestFixtures(t *testing.T) {
	raw, err := os.ReadFile("../../../proto/fixtures/frames.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx fixtures
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatal(err)
	}
	for _, f := range fx.Frames {
		payload, _ := hex.DecodeString(f.PayloadHex)
		enc, err := Encode(f.Channel, proto.FrameType(f.Type), payload)
		if err != nil {
			t.Fatalf("%s: %v", f.Name, err)
		}
		if got := hex.EncodeToString(enc); got != f.FrameHex {
			t.Errorf("%s: encoded %s, want %s", f.Name, got, f.FrameHex)
		}
		wire, _ := hex.DecodeString(f.FrameHex)
		d, err := Decode(wire)
		if err != nil || d.Channel != f.Channel || uint8(d.Type) != f.Type || !bytes.Equal(d.Payload, payload) {
			t.Errorf("%s: decoded %+v, %v", f.Name, d, err)
		}
	}
	for _, f := range fx.Invalid {
		wire, _ := hex.DecodeString(f.FrameHex)
		if _, err := Decode(wire); err == nil {
			t.Errorf("%s: expected an error", f.Name)
		}
	}
}

// pair connects two muxes in memory (the "wire" is a goroutine per direction).
func pair(t *testing.T) (*Mux, *Mux) {
	t.Helper()
	var a, b *Mux
	a = New(func(_ context.Context, msg []byte) error { go func() { _ = b.Dispatch(msg) }(); return nil })
	b = New(func(_ context.Context, msg []byte) error { go func() { _ = a.Dispatch(msg) }(); return nil })
	return a, b
}

func TestStreamWithBackPressure(t *testing.T) {
	a, b := pair(t)
	ca, _ := a.Open(1)
	cb, _ := b.Open(1)
	payload := bytes.Repeat([]byte("x"), 5*proto.ChannelWindowBytes+123) // more than the window: needs credits
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if _, err := ca.Write(payload); err != nil {
			t.Error(err)
		}
		_ = ca.CloseWrite()
	}()
	got, err := io.ReadAll(cb)
	if err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	if !bytes.Equal(got, payload) {
		t.Fatalf("got %d bytes, want %d", len(got), len(payload))
	}
}

func TestWriterBlocksWithoutCredit(t *testing.T) {
	sent := 0
	var mu sync.Mutex
	m := New(func(_ context.Context, msg []byte) error {
		mu.Lock()
		sent += len(msg) - 5
		mu.Unlock()
		return nil
	})
	c, _ := m.Open(9)
	done := make(chan struct{})
	go func() {
		_, _ = c.Write(make([]byte, 2*proto.ChannelWindowBytes))
		close(done)
	}()
	time.Sleep(100 * time.Millisecond)
	mu.Lock()
	if sent != proto.ChannelWindowBytes {
		t.Fatalf("sent %d bytes before any credit, want exactly one window (%d)", sent, proto.ChannelWindowBytes)
	}
	mu.Unlock()
	credit, _ := Encode(9, proto.FrameTypeCredit, CreditPayload(proto.ChannelWindowBytes))
	_ = m.Dispatch(credit)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("writer did not resume after credit")
	}
}

func TestCloseUnblocksEveryone(t *testing.T) {
	m := New(func(context.Context, []byte) error { return nil })
	c, _ := m.Open(3)
	errs := make(chan error, 2)
	go func() { _, err := c.Read(make([]byte, 1)); errs <- err }()
	go func() { _, err := c.Write(make([]byte, 3*proto.ChannelWindowBytes)); errs <- err }()
	time.Sleep(50 * time.Millisecond)
	m.Close()
	for i := 0; i < 2; i++ {
		select {
		case err := <-errs:
			if err == nil {
				t.Fatal("expected an error after close")
			}
		case <-time.After(time.Second):
			t.Fatal("blocked after close")
		}
	}
}
