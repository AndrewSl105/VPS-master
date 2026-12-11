// Package rpc executes the panel's requests on the node. Every method is bounded by the exec
// allowlist and the file-system roots, whatever the panel asks.
package rpc

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"runtime"
	"syscall"
	"time"

	"panel/agent/internal/config"
	"panel/agent/internal/dockerev"
	"panel/agent/internal/execx"
	"panel/agent/internal/fsx"
	"panel/agent/internal/mux"
	"panel/agent/internal/proto"
	"panel/agent/internal/ptyx"
	"panel/agent/internal/sockproxy"
	"panel/agent/internal/stats"
	"panel/agent/internal/update"
	"panel/agent/internal/version"
)

// Server handles requests of one connection.
type Server struct {
	Mux      *mux.Mux
	FS       fsx.FS
	Policy   execx.Policy
	Paths    config.Paths
	Docker   *dockerev.Client
	Log      *slog.Logger
	Started  time.Time
	Exe      string // path of the running binary (self-update)
	OnUpdate func() // called after a successful update (the process then exits; systemd restarts it)
}

// Error codes in RpcError.code.
const (
	CodeNotAllowed   = "not_allowed"
	CodeOutsideRoots = "outside_roots"
	CodeNotFound     = "not_found"
	CodeBadRequest   = "bad_request"
	CodeFailed       = "failed"
)

func rpcErr(err error) *proto.RpcError {
	code := CodeFailed
	switch {
	case errors.Is(err, execx.ErrNotAllowed), errors.Is(err, fsx.ErrHostFileNotAllowed):
		code = CodeNotAllowed
	case errors.Is(err, fsx.ErrOutsideRoots):
		code = CodeOutsideRoots
	case errors.Is(err, os.ErrNotExist):
		code = CodeNotFound
	}
	return &proto.RpcError{Code: code, Message: err.Error()}
}

func bad(msg string) *proto.RpcError { return &proto.RpcError{Code: CodeBadRequest, Message: msg} }

type empty struct{}

// Handle runs one request and returns its result or error.
func (s *Server) Handle(ctx context.Context, method string, params json.RawMessage) (any, *proto.RpcError) {
	decode := func(v any) *proto.RpcError {
		if len(params) == 0 {
			params = []byte("{}")
		}
		if err := json.Unmarshal(params, v); err != nil {
			return bad("invalid params: " + err.Error())
		}
		return nil
	}
	switch method {
	case "exec.start":
		var p proto.ExecStartParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		return s.execStart(p)
	case "fs.read":
		var p proto.PathParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		b, err := s.FS.ReadFile(p.Path)
		if err != nil {
			return nil, rpcErr(err)
		}
		return proto.FsReadResult{Data: base64.StdEncoding.EncodeToString(b)}, nil
	case "fs.write":
		var p proto.FsWriteParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		data, err := base64.StdEncoding.DecodeString(p.Data)
		if err != nil {
			return nil, bad("data is not base64")
		}
		if err := s.FS.WriteFile(p.Path, data, os.FileMode(p.Mode)&0o777); err != nil {
			return nil, rpcErr(err)
		}
		return empty{}, nil
	case "fs.exists":
		var p proto.PathParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		ok, err := s.FS.Exists(p.Path)
		if err != nil {
			return nil, rpcErr(err)
		}
		return proto.FsExistsResult{Exists: ok}, nil
	case "fs.mkdirp":
		var p proto.FsMkdirParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		if err := s.FS.Mkdirp(p.Path, os.FileMode(p.Mode)&0o777); err != nil {
			return nil, rpcErr(err)
		}
		return empty{}, nil
	case "fs.rm":
		var p proto.FsRmParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		if err := s.FS.Rm(p.Path, p.Recursive); err != nil {
			return nil, rpcErr(err)
		}
		return empty{}, nil
	case "fs.removeFiles":
		var p proto.FsRemoveFilesParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		n, skipped, err := s.FS.RemoveFiles(p.Dir, p.Files)
		if err != nil {
			return nil, rpcErr(err)
		}
		if skipped == nil {
			skipped = []string{}
		}
		return proto.FsRemoveFilesResult{Removed: int64(n), Skipped: skipped}, nil
	case "fs.extractTar":
		var p proto.FsExtractTarParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		ch, err := s.Mux.Open(uint32(p.Channel))
		if err != nil {
			return nil, rpcErr(err)
		}
		defer ch.Close()
		if err := s.FS.ExtractTar(p.Dir, ch); err != nil {
			return nil, rpcErr(err)
		}
		_, _ = io.Copy(io.Discard, ch) // tar padding after the end-of-archive marker
		return empty{}, nil
	case "host.readFile":
		var p proto.PathParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		text, ok, err := fsx.ReadHostFile(p.Path)
		if err != nil {
			return nil, rpcErr(err)
		}
		if !ok {
			return proto.HostReadFileResult{}, nil
		}
		return proto.HostReadFileResult{Text: &text}, nil
	case "host.stats":
		var p proto.HostStatsParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		st, err := stats.Read(p.DockerRoot)
		if err != nil {
			return nil, rpcErr(err)
		}
		return st, nil
	case "socket.open":
		var p proto.SocketOpenParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		path := s.Paths.DockerSocket
		if p.Target == "caddy-admin" {
			path = s.Paths.CaddySocket
		} else if p.Target != "docker" {
			return nil, bad("unknown socket target")
		}
		conn, err := sockproxy.Dial(path)
		if err != nil {
			return nil, rpcErr(err)
		}
		ch, err := s.Mux.Open(uint32(p.Channel))
		if err != nil {
			_ = conn.Close()
			return nil, rpcErr(err)
		}
		go sockproxy.Pipe(conn, ch)
		return empty{}, nil
	case "pty.open":
		var p proto.PtyOpenParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		return s.ptyOpen(p)
	case "agent.info":
		return proto.AgentInfo{
			Version: version.Version, Protocol: proto.ProtocolVersion, Os: runtime.GOOS, Arch: runtime.GOARCH,
			UptimeSec: int64(time.Since(s.Started).Seconds()), RssBytes: stats.RSS(), Docker: ptr(s.Docker.Status(ctx)),
		}, nil
	case "agent.update":
		var p proto.AgentUpdateParams
		if e := decode(&p); e != nil {
			return nil, e
		}
		if err := update.Install(ctx, s.Exe, p.BinaryURL, p.SumsURL); err != nil {
			return nil, rpcErr(err)
		}
		s.Log.Info("agent updated, restarting", "version", p.Version)
		if s.OnUpdate != nil {
			go func() {
				time.Sleep(500 * time.Millisecond) // let the response go out
				s.OnUpdate()
			}()
		}
		return empty{}, nil
	case "docker.restart":
		code, err := execx.Run(ctx, execx.Spec{Cmd: "systemctl", Args: []string{"restart", "docker"}, Timeout: 2 * time.Minute})
		if err != nil {
			return nil, rpcErr(err)
		}
		if code != 0 {
			return nil, &proto.RpcError{Code: CodeFailed, Message: "systemctl restart docker failed"}
		}
		return s.Docker.Status(ctx), nil
	}
	return nil, bad("unknown method " + method)
}

func ptr[T any](v T) *T { return &v }

func (s *Server) execStart(p proto.ExecStartParams) (any, *proto.RpcError) {
	if err := s.Policy.Check(p.Cmd, p.Args); err != nil {
		return nil, rpcErr(err)
	}
	if p.Cwd != "" {
		if _, err := s.FS.Check(p.Cwd); err != nil {
			return nil, rpcErr(err)
		}
	}
	ch, err := s.Mux.Open(uint32(p.Channel))
	if err != nil {
		return nil, rpcErr(err)
	}
	spec := execx.Spec{Cmd: p.Cmd, Args: p.Args, Dir: p.Cwd, Env: p.Env, Stdout: ch, Stderr: ch.Stderr(), Timeout: time.Duration(p.TimeoutMs) * time.Millisecond}
	if p.Stdin {
		spec.Stdin = ch
	}
	proc, err := execx.Start(spec)
	if err != nil {
		ch.Close()
		return nil, rpcErr(err)
	}
	ch.OnSignal = func(sig string) {
		if sig == "KILL" {
			proc.Signal(syscall.SIGKILL)
		} else {
			proc.Kill()
		}
	}
	go func() {
		code, sig, werr := proc.Wait()
		e := proto.ExecExit{Code: int64(code), Signal: sig}
		if werr != nil {
			e.Error = werr.Error()
		}
		_ = ch.SendExit(e)
		ch.Close()
	}()
	return map[string]int{"pid": 0}, nil
}

func (s *Server) ptyOpen(p proto.PtyOpenParams) (any, *proto.RpcError) {
	sess, err := ptyx.Open(uint16(p.Cols), uint16(p.Rows))
	if err != nil {
		return nil, rpcErr(err)
	}
	ch, err := s.Mux.Open(uint32(p.Channel))
	if err != nil {
		sess.Close()
		return nil, rpcErr(err)
	}
	ch.OnResize = func(size proto.PtySize) { sess.Resize(uint16(size.Cols), uint16(size.Rows)) }
	go func() {
		_, _ = io.Copy(ch, sess.IO()) // shell → panel; ends when the shell exits
		_ = ch.CloseWrite()
		sess.Close()
		ch.Close()
	}()
	go func() {
		_, _ = io.Copy(sess.IO(), ch) // panel → shell; EOF = the panel closed the terminal
		sess.Close()
	}()
	return empty{}, nil
}
