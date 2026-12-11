// Package sockproxy relays a unix socket on the node (Docker, Caddy admin) to a mux channel.
package sockproxy

import (
	"io"
	"net"
	"sync"
	"time"
)

// Stream is the channel side (mux.Channel).
type Stream interface {
	io.ReadWriter
	CloseWrite() error
	Close()
}

// Dial connects to the unix socket at path.
func Dial(path string) (net.Conn, error) {
	return net.DialTimeout("unix", path, 5*time.Second)
}

// Pipe copies both ways until either side ends, then closes both.
func Pipe(conn net.Conn, s Stream) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(s, conn) // node socket → panel
		_ = s.CloseWrite()
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(conn, s) // panel → node socket
		if uc, ok := conn.(*net.UnixConn); ok {
			_ = uc.CloseWrite()
		}
	}()
	wg.Wait()
	_ = conn.Close()
	s.Close()
}
