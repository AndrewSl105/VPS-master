// Package dockerev talks to the node's Docker daemon over its unix socket: health, version, and the
// container event stream (pushed to the panel).
package dockerev

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"

	"panel/agent/internal/proto"
)

// Client is a minimal Docker API client over a unix socket.
type Client struct {
	http *http.Client
}

// New creates a client for the socket path.
func New(socket string) *Client {
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", socket)
	}}
	return &Client{http: &http.Client{Transport: tr}}
}

// Status pings the daemon (timeout 5 s).
func (c *Client) Status(ctx context.Context) proto.DockerStatus {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/version", nil)
	res, err := c.http.Do(req)
	if err != nil {
		return proto.DockerStatus{Ok: false, Error: "Docker is not running: " + err.Error()}
	}
	defer func() { _ = res.Body.Close() }()
	var v struct{ Version string }
	if res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&v) != nil {
		return proto.DockerStatus{Ok: false, Error: fmt.Sprintf("Docker answered %d", res.StatusCode)}
	}
	return proto.DockerStatus{Ok: true, Version: v.Version}
}

// Stream calls fn for every container event until ctx ends or the stream breaks.
func (c *Client) Stream(ctx context.Context, fn func(proto.DockerEvent)) error {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, `http://docker/events?filters={"type":["container"]}`, nil)
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, res.Body)
		return fmt.Errorf("docker events: %d", res.StatusCode)
	}
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		var e struct {
			Type   string
			Action string
			Actor  struct {
				ID         string
				Attributes map[string]string
			}
		}
		if json.Unmarshal(sc.Bytes(), &e) != nil {
			continue
		}
		fn(proto.DockerEvent{Kind: e.Type, Action: e.Action, ID: e.Actor.ID, Project: e.Actor.Attributes["com.docker.compose.project"]})
	}
	return sc.Err()
}
