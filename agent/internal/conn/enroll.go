package conn

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"

	"panel/agent/internal/config"
	"panel/agent/internal/identity"
	"panel/agent/internal/proto"
	"panel/agent/internal/version"
)

// Enroll registers this agent with a one-time join token and saves the config.
func Enroll(ctx context.Context, panelURL, token string, paths config.Paths, key ed25519.PrivateKey) (config.Config, error) {
	host, _ := os.Hostname()
	body, _ := json.Marshal(proto.EnrollRequest{
		JoinToken: token, PublicKey: identity.PublicKeyBase64(key), Hostname: host,
		Os: runtime.GOOS, Arch: runtime.GOARCH, AgentVersion: version.Version,
	})
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	url := strings.TrimSuffix(panelURL, "/") + "/agent/enroll"
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	req.Header.Set("content-type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return config.Config{}, err
	}
	defer func() { _ = res.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != http.StatusOK {
		// The panel answers {"error":{"message"}}; plain Fastify errors carry a top-level "message".
		var e struct {
			Error struct {
				Message string `json:"message"`
			} `json:"error"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(raw, &e)
		msg := e.Error.Message
		if msg == "" {
			msg = e.Message
		}
		if msg == "" {
			msg = res.Status
		}
		return config.Config{}, fmt.Errorf("enroll refused: %s", msg)
	}
	var out proto.EnrollResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return config.Config{}, err
	}
	cfg := config.Config{PanelURL: strings.TrimSuffix(panelURL, "/"), ServerID: out.ServerID, ConnectURL: out.ConnectURL}
	return cfg, config.Save(paths, cfg)
}
