package mux

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"sync"

	"panel/agent/internal/proto"
)

// ErrClosed is returned by channel operations after the channel or the mux closed.
var ErrClosed = errors.New("channel closed")

// SendFunc writes one binary message to the WebSocket. It must be safe for concurrent use.
type SendFunc func(ctx context.Context, msg []byte) error

// Mux routes incoming frames to channels and sends outgoing ones.
type Mux struct {
	send   SendFunc
	mu     sync.Mutex
	chans  map[uint32]*Channel
	closed bool
}

// New creates a mux that sends through send.
func New(send SendFunc) *Mux {
	return &Mux{send: send, chans: map[uint32]*Channel{}}
}

// Open registers a channel id chosen by the panel. Frames that arrived before are not kept: the panel
// only sends data after the RPC that opened the channel returned.
func (m *Mux) Open(id uint32) (*Channel, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, ErrClosed
	}
	if _, ok := m.chans[id]; ok {
		return nil, errors.New("channel id in use")
	}
	c := newChannel(id, m)
	m.chans[id] = c
	return c, nil
}

func (m *Mux) get(id uint32) *Channel {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.chans[id]
}

func (m *Mux) remove(id uint32) {
	m.mu.Lock()
	delete(m.chans, id)
	m.mu.Unlock()
}

// Dispatch handles one incoming binary message. Frames for unknown channels are dropped.
func (m *Mux) Dispatch(msg []byte) error {
	f, err := Decode(msg)
	if err != nil {
		return err
	}
	c := m.get(f.Channel)
	if c == nil {
		return nil
	}
	c.handle(f)
	return nil
}

// Close ends every channel (connection lost). Readers get io.EOF, writers ErrClosed.
func (m *Mux) Close() {
	m.mu.Lock()
	m.closed = true
	chans := make([]*Channel, 0, len(m.chans))
	for _, c := range m.chans {
		chans = append(chans, c)
	}
	m.chans = map[uint32]*Channel{}
	m.mu.Unlock()
	for _, c := range chans {
		c.abort()
	}
}

// Channel is one multiplexed byte stream. Read returns data the panel sent; Write sends data to it.
type Channel struct {
	ID uint32
	m  *Mux

	mu       sync.Mutex
	cond     *sync.Cond
	queue    [][]byte
	eof      bool
	aborted  bool
	window   int64 // bytes we may still send
	consumed int64 // bytes read but not yet credited back

	// Set before data flows; called from the mux read loop.
	OnResize func(size proto.PtySize)
	OnSignal func(sig string)
}

func newChannel(id uint32, m *Mux) *Channel {
	c := &Channel{ID: id, m: m, window: proto.ChannelWindowBytes}
	c.cond = sync.NewCond(&c.mu)
	return c
}

func (c *Channel) handle(f Frame) {
	switch f.Type {
	case proto.FrameTypeData:
		buf := make([]byte, len(f.Payload))
		copy(buf, f.Payload)
		c.mu.Lock()
		c.queue = append(c.queue, buf)
		c.cond.Broadcast()
		c.mu.Unlock()
	case proto.FrameTypeEnd:
		c.mu.Lock()
		c.eof = true
		c.cond.Broadcast()
		c.mu.Unlock()
	case proto.FrameTypeError:
		c.abort()
	case proto.FrameTypeCredit:
		if len(f.Payload) == 4 {
			c.mu.Lock()
			c.window += int64(binary.BigEndian.Uint32(f.Payload))
			c.cond.Broadcast()
			c.mu.Unlock()
		}
	case proto.FrameTypeResize:
		var s proto.PtySize
		if c.OnResize != nil && json.Unmarshal(f.Payload, &s) == nil {
			c.OnResize(s)
		}
	case proto.FrameTypeSignal:
		if c.OnSignal != nil {
			c.OnSignal(string(f.Payload))
		}
	}
}

func (c *Channel) abort() {
	c.mu.Lock()
	c.aborted = true
	c.eof = true
	c.cond.Broadcast()
	c.mu.Unlock()
}

// Read reads data sent by the panel; io.EOF after End (or when the connection is gone).
func (c *Channel) Read(p []byte) (int, error) {
	c.mu.Lock()
	for len(c.queue) == 0 && !c.eof {
		c.cond.Wait()
	}
	if len(c.queue) == 0 {
		c.mu.Unlock()
		return 0, io.EOF
	}
	n := copy(p, c.queue[0])
	if n == len(c.queue[0]) {
		c.queue = c.queue[1:]
	} else {
		c.queue[0] = c.queue[0][n:]
	}
	c.consumed += int64(n)
	grant := int64(0)
	// Give credit back in batches (a quarter window) or when the queue ran dry.
	if c.consumed >= proto.ChannelWindowBytes/4 || len(c.queue) == 0 {
		grant, c.consumed = c.consumed, 0
	}
	aborted := c.aborted
	c.mu.Unlock()
	if grant > 0 && !aborted {
		_ = c.sendFrame(proto.FrameTypeCredit, CreditPayload(uint32(grant)))
	}
	return n, nil
}

func (c *Channel) sendFrame(t proto.FrameType, payload []byte) error {
	msg, err := Encode(c.ID, t, payload)
	if err != nil {
		return err
	}
	return c.m.send(context.Background(), msg)
}

// write sends p as frames of type t, waiting for credit.
func (c *Channel) write(t proto.FrameType, p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		c.mu.Lock()
		for c.window <= 0 && !c.aborted {
			c.cond.Wait()
		}
		if c.aborted {
			c.mu.Unlock()
			return written, ErrClosed
		}
		n := len(p)
		if int64(n) > c.window {
			n = int(c.window)
		}
		if n > proto.MaxFramePayloadBytes {
			n = proto.MaxFramePayloadBytes
		}
		c.window -= int64(n)
		c.mu.Unlock()
		if err := c.sendFrame(t, p[:n]); err != nil {
			return written, err
		}
		written += n
		p = p[n:]
	}
	return written, nil
}

// Write sends data (stdout, socket bytes, terminal output).
func (c *Channel) Write(p []byte) (int, error) { return c.write(proto.FrameTypeData, p) }

// Stderr returns a writer sending Stderr frames.
func (c *Channel) Stderr() io.Writer { return stderrWriter{c} }

type stderrWriter struct{ c *Channel }

func (w stderrWriter) Write(p []byte) (int, error) { return w.c.write(proto.FrameTypeStderr, p) }

// CloseWrite tells the panel no more data follows.
func (c *Channel) CloseWrite() error { return c.sendFrame(proto.FrameTypeEnd, nil) }

// SendExit reports a finished process.
func (c *Channel) SendExit(e proto.ExecExit) error {
	b, _ := json.Marshal(e)
	return c.sendFrame(proto.FrameTypeExit, b)
}

// Fail reports an error and closes the channel.
func (c *Channel) Fail(msg string) {
	_ = c.sendFrame(proto.FrameTypeError, []byte(msg))
	c.Close()
}

// Close forgets the channel locally (it doesn't notify the panel; use CloseWrite / SendExit / Fail).
func (c *Channel) Close() {
	c.m.remove(c.ID)
	c.abort()
}
