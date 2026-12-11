// Package stats reads raw host metrics (/proc text + disk usage); the panel parses them.
package stats

import (
	"os"
	"strconv"
	"strings"
	"time"

	"panel/agent/internal/proto"
)

func read(p string) (string, error) {
	b, err := os.ReadFile(p)
	return string(b), err
}

// Read returns one raw sample. dockerRoot defaults to /var/lib/docker.
func Read(dockerRoot string) (proto.RawHostStats, error) {
	if dockerRoot == "" {
		dockerRoot = "/var/lib/docker"
	}
	var s proto.RawHostStats
	var err error
	s.T = time.Now().UnixMilli()
	if s.Stat, err = read("/proc/stat"); err != nil {
		return s, err
	}
	if s.Meminfo, err = read("/proc/meminfo"); err != nil {
		return s, err
	}
	if s.Loadavg, err = read("/proc/loadavg"); err != nil {
		return s, err
	}
	if s.NetDev, err = read("/proc/net/dev"); err != nil {
		return s, err
	}
	s.DiskRoot = diskUsage("/")
	s.DiskDocker = diskUsage(dockerRoot)
	return s, nil
}

// RSS of this process in bytes (Linux; 0 elsewhere).
func RSS() int64 {
	txt, err := read("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(txt, "\n") {
		if strings.HasPrefix(line, "VmRSS:") {
			f := strings.Fields(line)
			if len(f) >= 2 {
				kb, _ := strconv.ParseInt(f[1], 10, 64)
				return kb * 1024
			}
		}
	}
	return 0
}
