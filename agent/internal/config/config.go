// Package config is the agent's on-disk configuration (written by `panel-agent enroll`).
package config

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// Defaults on a node.
const (
	DefaultConfigDir    = "/etc/panel-node"
	DefaultDataDir      = "/var/lib/panel-node"
	DefaultDockerSocket = "/var/run/docker.sock"
	DefaultCaddySocket  = "/run/panel-node/caddy/admin.sock"
)

// Config is /etc/panel-node/agent.json.
type Config struct {
	PanelURL   string `json:"panelUrl"`
	ServerID   string `json:"serverId"`
	ConnectURL string `json:"connectUrl"`
}

// Paths where the agent works; flags override them (tests, unusual layouts).
type Paths struct {
	ConfigDir    string
	DataDir      string
	DockerSocket string
	CaddySocket  string
}

// KeyFile is the agent's private key.
func (p Paths) KeyFile() string { return filepath.Join(p.ConfigDir, "agent.key") }

// File is the config file.
func (p Paths) File() string { return filepath.Join(p.ConfigDir, "agent.json") }

// Load reads the config file.
func Load(p Paths) (Config, error) {
	var c Config
	raw, err := os.ReadFile(p.File())
	if err != nil {
		return c, err
	}
	return c, json.Unmarshal(raw, &c)
}

// Save writes the config atomically (mode 0600).
func Save(p Paths, c Config) error {
	if err := os.MkdirAll(p.ConfigDir, 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(c, "", "  ")
	tmp := p.File() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, p.File())
}
