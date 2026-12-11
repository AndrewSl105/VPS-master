// Package mux multiplexes byte channels over one WebSocket: binary frames
// `[u32 channelId BE][u8 type][payload]` with credit-based flow control.
package mux

import (
	"encoding/binary"
	"errors"
	"fmt"

	"panel/agent/internal/proto"
)

// Frame is one binary channel frame.
type Frame struct {
	Channel uint32
	Type    proto.FrameType
	Payload []byte
}

var known = map[proto.FrameType]bool{
	proto.FrameTypeData: true, proto.FrameTypeEnd: true, proto.FrameTypeError: true, proto.FrameTypeResize: true,
	proto.FrameTypeSignal: true, proto.FrameTypeCredit: true, proto.FrameTypeExit: true, proto.FrameTypeStderr: true,
}

// Encode returns the wire bytes of a frame.
func Encode(channel uint32, t proto.FrameType, payload []byte) ([]byte, error) {
	if len(payload) > proto.MaxFramePayloadBytes {
		return nil, fmt.Errorf("frame payload too large (%d bytes)", len(payload))
	}
	out := make([]byte, 5+len(payload))
	binary.BigEndian.PutUint32(out[0:4], channel)
	out[4] = byte(t)
	copy(out[5:], payload)
	return out, nil
}

// Decode parses wire bytes. The payload aliases buf.
func Decode(buf []byte) (Frame, error) {
	if len(buf) < 5 {
		return Frame{}, errors.New("frame too short")
	}
	t := proto.FrameType(buf[4])
	if !known[t] {
		return Frame{}, fmt.Errorf("unknown frame type %d", buf[4])
	}
	if len(buf)-5 > proto.MaxFramePayloadBytes {
		return Frame{}, errors.New("frame payload too large")
	}
	return Frame{Channel: binary.BigEndian.Uint32(buf[0:4]), Type: t, Payload: buf[5:]}, nil
}

// CreditPayload encodes a credit grant.
func CreditPayload(n uint32) []byte {
	p := make([]byte, 4)
	binary.BigEndian.PutUint32(p, n)
	return p
}
