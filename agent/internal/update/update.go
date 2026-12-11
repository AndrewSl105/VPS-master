// Package update replaces the agent binary: download, verify against SHA256SUMS, atomic swap.
// The previous binary is kept as <exe>.prev; systemd's OnFailure unit restores it if the new one
// keeps failing (see node/install.sh).
package update

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

const maxBinary = 100 << 20

func get(ctx context.Context, url string, limit int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: %s", url, res.Status)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err == nil && int64(len(b)) > limit {
		return nil, fmt.Errorf("%s is too large", url)
	}
	return b, err
}

// ExpectedSum finds the hex sha256 of file in a SHA256SUMS text ("<hex>  <name>" lines).
func ExpectedSum(sums, file string) (string, error) {
	sc := bufio.NewScanner(strings.NewReader(sums))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) == 2 && strings.TrimPrefix(f[1], "*") == file && len(f[0]) == 64 {
			return strings.ToLower(f[0]), nil
		}
	}
	return "", fmt.Errorf("no checksum for %s in SHA256SUMS", file)
}

// Install downloads binaryURL, checks it against sumsURL and swaps it in for exe.
func Install(ctx context.Context, exe, binaryURL, sumsURL string) error {
	sums, err := get(ctx, sumsURL, 1<<20)
	if err != nil {
		return err
	}
	want, err := ExpectedSum(string(sums), path.Base(binaryURL))
	if err != nil {
		return err
	}
	bin, err := get(ctx, binaryURL, maxBinary)
	if err != nil {
		return err
	}
	got := sha256.Sum256(bin)
	if hex.EncodeToString(got[:]) != want {
		return fmt.Errorf("checksum mismatch for %s", binaryURL)
	}
	return Swap(exe, bin)
}

// Swap writes bin next to exe and renames it over exe, keeping the old binary as exe.prev.
func Swap(exe string, bin []byte) error {
	dir := filepath.Dir(exe)
	tmp, err := os.CreateTemp(dir, ".panel-agent-new-*")
	if err != nil {
		return err
	}
	discard := func() {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
	}
	if _, err := tmp.Write(bin); err != nil {
		discard()
		return err
	}
	if err := tmp.Chmod(0o755); err != nil {
		discard()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	prev := exe + ".prev"
	_ = os.Remove(prev)
	if err := os.Link(exe, prev); err != nil {
		// Different filesystem or no hard links: copy instead.
		if old, rerr := os.ReadFile(exe); rerr == nil {
			_ = os.WriteFile(prev, old, 0o755) //nolint:gosec // an executable
		}
	}
	if err := os.Rename(tmp.Name(), exe); err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	return nil
}
