// Package conn keeps the agent's single outgoing WebSocket to the panel: challenge-response auth,
// ping/pong, RPC, channel frames and pushed events, with backoff reconnects.
package conn

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"runtime"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"panel/agent/internal/config"
	"panel/agent/internal/dockerev"
	"panel/agent/internal/execx"
	"panel/agent/internal/fsx"
	"panel/agent/internal/identity"
	"panel/agent/internal/mux"
	"panel/agent/internal/proto"
	"panel/agent/internal/rpc"
	"panel/agent/internal/stats"
	"panel/agent/internal/version"
)

// Backoff between reconnect attempts (with ±20% jitter); index resets after a healthy session.
var Backoff = []time.Duration{1 * time.Second, 2 * time.Second, 5 * time.Second, 10 * time.Second, 30 * time.Second, 60 * time.Second}

// Jittered returns d ±20%.
func Jittered(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (0.8 + 0.4*rand.Float64())) //nolint:gosec // reconnect jitter, not a secret
}

// Agent is everything a connection needs.
type Agent struct {
	Config   config.Config
	Paths    config.Paths
	Key      ed25519.PrivateKey
	Log      *slog.Logger
	OnUpdate func()
	// SampleEvery is the host.sample push interval (default 5 s).
	SampleEvery time.Duration
}

// Run connects and reconnects until ctx ends.
func (a *Agent) Run(ctx context.Context) {
	attempt := 0
	for ctx.Err() == nil {
		start := time.Now()
		err := a.session(ctx)
		if ctx.Err() != nil {
			return
		}
		if time.Since(start) > time.Minute {
			attempt = 0
		}
		wait := Jittered(Backoff[min(attempt, len(Backoff)-1)])
		attempt++
		a.Log.Warn("disconnected from the panel", "err", err, "retry_in", wait.Round(time.Second))
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
	}
}

type envelope struct {
	Type   string          `json:"type"`
	ID     int64           `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	T      int64           `json:"t"`
	Nonce  string          `json:"nonce"`
}

func (a *Agent) session(parent context.Context) error {
	dialCtx, cancelDial := context.WithTimeout(parent, 20*time.Second)
	c, _, err := websocket.Dial(dialCtx, a.Config.ConnectURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"User-Agent": {"panel-agent/" + version.Version}},
	})
	cancelDial()
	if err != nil {
		return err
	}
	defer func() { _ = c.CloseNow() }()
	c.SetReadLimit(64 << 20)

	// Challenge → signed answer → welcome, within the auth timeout.
	authCtx, cancelAuth := context.WithTimeout(parent, proto.AuthTimeoutMs*time.Millisecond)
	defer cancelAuth()
	var ch envelope
	if err := readJSON(authCtx, c, &ch); err != nil || ch.Type != "challenge" {
		return fmt.Errorf("no challenge from the panel: %w", err)
	}
	sig, err := identity.SignNonce(a.Key, ch.Nonce)
	if err != nil {
		return err
	}
	host, _ := os.Hostname()
	if err := writeJSON(authCtx, c, proto.Auth{
		Type: "auth", ServerID: a.Config.ServerID, Signature: sig, Protocol: proto.ProtocolVersion,
		AgentVersion: version.Version, Hostname: host, Os: runtime.GOOS, Arch: runtime.GOARCH,
	}); err != nil {
		return err
	}
	var welcome envelope
	if err := readJSON(authCtx, c, &welcome); err != nil || welcome.Type != "welcome" {
		return fmt.Errorf("panel refused the agent: %w", err)
	}
	cancelAuth()
	a.Log.Info("connected to the panel", "server", a.Config.ServerID)

	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	m := mux.New(func(wctx context.Context, msg []byte) error {
		wctx, wc := context.WithTimeout(wctx, 60*time.Second)
		defer wc()
		return c.Write(wctx, websocket.MessageBinary, msg)
	})
	defer m.Close()
	docker := dockerev.New(a.Paths.DockerSocket)
	srv := &rpc.Server{
		Mux: m, FS: fsx.FS{Roots: []string{a.Paths.DataDir, a.Paths.ConfigDir}},
		Policy: execx.Policy{StackDir: a.Paths.DataDir + "/stack", Roots: []string{a.Paths.DataDir, a.Paths.ConfigDir}}, Paths: a.Paths, Docker: docker,
		Log: a.Log, Started: time.Now(), OnUpdate: a.OnUpdate,
	}
	if exe, err := os.Executable(); err == nil {
		srv.Exe = exe
	}
	send := func(v any) error {
		wctx, wc := context.WithTimeout(ctx, 30*time.Second)
		defer wc()
		return writeJSON(wctx, c, v)
	}
	go a.push(ctx, docker, send)

	// The panel pings every PING_INTERVAL; three missed = the connection is dead.
	var lastSeen atomic.Int64
	lastSeen.Store(time.Now().UnixMilli())
	go func() {
		t := time.NewTicker(proto.PingIntervalMs * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if time.Since(time.UnixMilli(lastSeen.Load())) > proto.MissedPingsOffline*proto.PingIntervalMs*time.Millisecond {
					a.Log.Warn("no ping from the panel, reconnecting")
					cancel()
					return
				}
			}
		}
	}()

	for {
		typ, data, err := c.Read(ctx)
		if err != nil {
			return err
		}
		lastSeen.Store(time.Now().UnixMilli())
		if typ == websocket.MessageBinary {
			if err := m.Dispatch(data); err != nil {
				a.Log.Warn("bad frame", "err", err)
			}
			continue
		}
		var e envelope
		if json.Unmarshal(data, &e) != nil {
			continue
		}
		switch e.Type {
		case "ping":
			_ = send(proto.Pong{Type: "pong", T: e.T})
		case "rpc.req":
			go func(e envelope) {
				res := proto.RpcResponse{Type: "rpc.res", ID: e.ID}
				out, rerr := srv.Handle(ctx, e.Method, e.Params)
				if rerr != nil {
					res.Error = rerr
				} else {
					b, _ := json.Marshal(out)
					res.Result = b
				}
				if err := send(res); err != nil {
					a.Log.Warn("rpc response not sent", "method", e.Method, "err", err)
				}
			}(e)
		}
	}
}

// push sends host samples, Docker health and Docker events while the session lives.
func (a *Agent) push(ctx context.Context, docker *dockerev.Client, send func(any) error) {
	every := a.SampleEvery
	if every == 0 {
		every = 5 * time.Second
	}
	event := func(name string, data any) {
		b, _ := json.Marshal(data)
		_ = send(proto.Event{Type: "event", Name: name, Data: b})
	}
	go func() {
		for ctx.Err() == nil {
			_ = docker.Stream(ctx, func(e proto.DockerEvent) { event("docker.event", e) })
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
			}
		}
	}()
	sample := time.NewTicker(every)
	health := time.NewTicker(15 * time.Second)
	defer sample.Stop()
	defer health.Stop()
	event("docker.status", docker.Status(ctx))
	for {
		select {
		case <-ctx.Done():
			return
		case <-sample.C:
			if s, err := stats.Read(""); err == nil {
				event("host.sample", s)
			}
		case <-health.C:
			event("docker.status", docker.Status(ctx))
		}
	}
}

func readJSON(ctx context.Context, c *websocket.Conn, v any) error {
	typ, data, err := c.Read(ctx)
	if err != nil {
		return err
	}
	if typ != websocket.MessageText {
		return errors.New("expected a text message")
	}
	return json.Unmarshal(data, v)
}

func writeJSON(ctx context.Context, c *websocket.Conn, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.Write(ctx, websocket.MessageText, b)
}
