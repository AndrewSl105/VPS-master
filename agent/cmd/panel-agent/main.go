// panel-agent: runs on a node and connects out to the panel (no listening ports).
//
//	panel-agent run        connect and serve (systemd)
//	panel-agent enroll     register with a one-time join token
//	panel-agent version
//	panel-agent uninstall  stop and remove the service, binary and credentials (projects keep running)
package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	"syscall"

	"panel/agent/internal/config"
	"panel/agent/internal/conn"
	"panel/agent/internal/identity"
	"panel/agent/internal/version"
)

func pathsFlags(fs *flag.FlagSet) *config.Paths {
	p := &config.Paths{}
	fs.StringVar(&p.ConfigDir, "config-dir", config.DefaultConfigDir, "agent credentials and config")
	fs.StringVar(&p.DataDir, "data-dir", config.DefaultDataDir, "node data root (projects, stack)")
	fs.StringVar(&p.DockerSocket, "docker-socket", config.DefaultDockerSocket, "Docker daemon socket")
	fs.StringVar(&p.CaddySocket, "caddy-socket", config.DefaultCaddySocket, "Caddy admin socket of the node stack")
	return p
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: panel-agent run | enroll --panel URL --token TOKEN | version | uninstall")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	switch os.Args[1] {
	case "version":
		fmt.Println(version.Version)
	case "enroll":
		fs := flag.NewFlagSet("enroll", flag.ExitOnError)
		panelURL := fs.String("panel", "", "panel URL, e.g. https://panel.example.com")
		token := fs.String("token", "", "one-time join token")
		paths := pathsFlags(fs)
		_ = fs.Parse(os.Args[2:])
		if *panelURL == "" || *token == "" {
			fmt.Fprintln(os.Stderr, "enroll needs --panel and --token")
			os.Exit(2)
		}
		key, err := identity.LoadOrCreate(paths.KeyFile())
		if err != nil {
			fail(log, "key", err)
		}
		cfg, err := conn.Enroll(ctx, *panelURL, *token, *paths, key)
		if err != nil {
			fail(log, "enroll", err)
		}
		fmt.Printf("enrolled as server %s\n", cfg.ServerID)
	case "run":
		fs := flag.NewFlagSet("run", flag.ExitOnError)
		paths := pathsFlags(fs)
		_ = fs.Parse(os.Args[2:])
		cfg, err := config.Load(*paths)
		if err != nil {
			fail(log, "config (run `panel-agent enroll` first)", err)
		}
		key, err := identity.LoadOrCreate(paths.KeyFile())
		if err != nil {
			fail(log, "key", err)
		}
		a := &conn.Agent{Config: cfg, Paths: *paths, Key: key, Log: log, OnUpdate: func() { os.Exit(0) }}
		log.Info("panel-agent starting", "version", version.Version, "panel", cfg.PanelURL)
		a.Run(ctx)
	case "uninstall":
		for _, args := range [][]string{{"disable", "--now", "panel-agent"}, {"daemon-reload"}} {
			_ = exec.Command("systemctl", args...).Run()
		}
		for _, p := range []string{
			"/etc/systemd/system/panel-agent.service", "/etc/systemd/system/panel-agent-rollback.service",
			"/usr/local/bin/panel-agent.prev", config.DefaultConfigDir,
		} {
			_ = os.RemoveAll(p)
		}
		_ = exec.Command("systemctl", "daemon-reload").Run()
		if exe, err := os.Executable(); err == nil {
			_ = os.Remove(exe)
		}
		fmt.Println("panel-agent removed. Projects and the node stack in /var/lib/panel-node keep running.")
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n", os.Args[1])
		os.Exit(2)
	}
}

func fail(log *slog.Logger, what string, err error) {
	log.Error(what+" failed", "err", err)
	os.Exit(1)
}
