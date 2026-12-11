//go:build linux || darwin

package stats

import (
	"golang.org/x/sys/unix"

	"panel/agent/internal/proto"
)

// diskUsage like `df`: the percentage base is used + available (reserved blocks excluded).
func diskUsage(path string) proto.DiskUsage {
	var st unix.Statfs_t
	if unix.Statfs(path, &st) != nil {
		return proto.DiskUsage{}
	}
	bsize := int64(st.Bsize) //nolint:unconvert // int64 on Linux, uint32 on macOS
	used := (int64(st.Blocks) - int64(st.Bfree)) * bsize
	avail := int64(st.Bavail) * bsize
	total := used + avail
	if total == 0 {
		total = int64(st.Blocks) * bsize
	}
	return proto.DiskUsage{Used: used, Total: total}
}
