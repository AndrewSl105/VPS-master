// Package fsx is the agent's file access: only inside allowed roots, never through symlinks that
// lead out of them, and tar extraction that can't escape its directory.
package fsx

import (
	"archive/tar"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// ErrOutsideRoots is returned for any path outside the allowed roots.
var ErrOutsideRoots = errors.New("path outside the node's allowed roots")

// MaxReadBytes caps fs.read (env files, deploy manifests…); base64 of it must fit the panel's
// WebSocket message limit (8 MB).
const MaxReadBytes = 4 << 20

// FS checks every path against Roots (absolute, cleaned).
type FS struct {
	Roots []string
}

func within(p, root string) bool {
	return p == root || strings.HasPrefix(p, root+string(filepath.Separator))
}

// resolveExisting resolves symlinks in the longest existing prefix of p and re-appends the rest.
func resolveExisting(p string) (string, error) {
	cur := p
	var rest []string
	for {
		real, err := filepath.EvalSymlinks(cur)
		if err == nil {
			return filepath.Join(append([]string{real}, rest...)...), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return p, nil
		}
		rest = append([]string{filepath.Base(cur)}, rest...)
		cur = parent
	}
}

// Check returns the cleaned path if it is inside a root, both as written and after resolving symlinks.
func (f FS) Check(p string) (string, error) {
	if !filepath.IsAbs(p) {
		return "", fmt.Errorf("%w: %s (must be absolute)", ErrOutsideRoots, p)
	}
	clean := filepath.Clean(p)
	for _, root := range f.Roots {
		if !within(clean, root) {
			continue
		}
		realRoot, err := resolveExisting(root)
		if err != nil {
			return "", err
		}
		real, err := resolveExisting(clean)
		if err != nil {
			return "", err
		}
		if within(real, realRoot) {
			return clean, nil
		}
		return "", fmt.Errorf("%w: %s resolves to %s", ErrOutsideRoots, p, real)
	}
	return "", fmt.Errorf("%w: %s", ErrOutsideRoots, p)
}

func (f FS) isRoot(p string) bool {
	for _, r := range f.Roots {
		if p == r {
			return true
		}
	}
	return false
}

// ReadFile reads a file (≤ MaxReadBytes).
func (f FS) ReadFile(p string) ([]byte, error) {
	clean, err := f.Check(p)
	if err != nil {
		return nil, err
	}
	fh, err := os.Open(clean)
	if err != nil {
		return nil, err
	}
	defer func() { _ = fh.Close() }()
	b, err := io.ReadAll(io.LimitReader(fh, MaxReadBytes+1))
	if err == nil && len(b) > MaxReadBytes {
		return nil, fmt.Errorf("%s is larger than %d bytes", p, MaxReadBytes)
	}
	return b, err
}

// WriteFile writes atomically: a temp file in the same directory, chmod, rename.
func (f FS) WriteFile(p string, data []byte, mode os.FileMode) error {
	clean, err := f.Check(p)
	if err != nil {
		return err
	}
	suffix := make([]byte, 4)
	_, _ = rand.Read(suffix)
	tmp := clean + ".tmp-" + hex.EncodeToString(suffix)
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, clean); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// Exists reports whether p exists (without following a final symlink).
func (f FS) Exists(p string) (bool, error) {
	clean, err := f.Check(p)
	if err != nil {
		return false, err
	}
	_, err = os.Lstat(clean)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// Mkdirp creates p and its parents.
func (f FS) Mkdirp(p string, mode os.FileMode) error {
	clean, err := f.Check(p)
	if err != nil {
		return err
	}
	return os.MkdirAll(clean, mode)
}

// Rm removes p (recursively if asked); roots themselves can't be removed.
func (f FS) Rm(p string, recursive bool) error {
	clean, err := f.Check(p)
	if err != nil {
		return err
	}
	if f.isRoot(clean) {
		return errors.New("refusing to remove a node root")
	}
	if recursive {
		return os.RemoveAll(clean)
	}
	err = os.Remove(clean)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// SafeRel accepts plain relative repo paths: no "..", no "." segments, no empty segments, no NUL/newline.
func SafeRel(rel string) bool {
	if rel == "" || strings.HasPrefix(rel, "/") || strings.ContainsAny(rel, "\x00\n\r") {
		return false
	}
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// RemoveFiles deletes repo-relative files under dir. A file is skipped when its parent directory
// resolves anywhere other than where it should (a symlink must never redirect a delete).
func (f FS) RemoveFiles(dir string, files []string) (removed int, skipped []string, err error) {
	clean, err := f.Check(dir)
	if err != nil {
		return 0, nil, err
	}
	realDir, err := filepath.EvalSymlinks(clean)
	if err != nil {
		return 0, nil, err
	}
	for _, rel := range files {
		if !SafeRel(rel) {
			skipped = append(skipped, rel)
			continue
		}
		parentRel := filepath.Dir(rel)
		realParent, err := filepath.EvalSymlinks(filepath.Join(realDir, parentRel))
		if err != nil {
			continue // parent gone: nothing to delete
		}
		if realParent != filepath.Join(realDir, parentRel) {
			skipped = append(skipped, rel)
			continue
		}
		target := filepath.Join(realParent, filepath.Base(rel))
		st, err := os.Lstat(target)
		if err != nil || st.IsDir() {
			continue
		}
		if os.Remove(target) == nil {
			removed++
		}
	}
	return removed, skipped, nil
}

// ensureDir makes rel (relative to realDir) a real directory, replacing symlinks on the way (like GNU
// tar does by default) so nothing is ever written through them.
func ensureDir(realDir, rel string, mode os.FileMode) error {
	cur := realDir
	if rel == "." || rel == "" {
		return nil
	}
	for _, seg := range strings.Split(rel, "/") {
		cur = filepath.Join(cur, seg)
		st, err := os.Lstat(cur)
		switch {
		case errors.Is(err, os.ErrNotExist):
			if err := os.Mkdir(cur, mode); err != nil {
				return err
			}
		case err != nil:
			return err
		case st.Mode()&os.ModeSymlink != 0 || !st.IsDir():
			if err := os.Remove(cur); err != nil {
				return err
			}
			if err := os.Mkdir(cur, mode); err != nil {
				return err
			}
		}
	}
	return nil
}

// ExtractTar unpacks r into dir. Only directories, regular files and symlinks; absolute paths, "..",
// hard links and devices are refused; existing symlinks in the way are replaced, never followed.
func (f FS) ExtractTar(dir string, r io.Reader) error {
	clean, err := f.Check(dir)
	if err != nil {
		return err
	}
	// Repo directories must stay readable by containers (bind mounts, build contexts).
	if err := os.MkdirAll(clean, 0o755); err != nil { //nolint:gosec // see above
		return err
	}
	realDir, err := filepath.EvalSymlinks(clean)
	if err != nil {
		return err
	}
	tr := tar.NewReader(r)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		name := strings.TrimSuffix(strings.TrimPrefix(h.Name, "./"), "/")
		if name == "" || h.Typeflag == tar.TypeXGlobalHeader {
			continue
		}
		if !SafeRel(name) {
			return fmt.Errorf("unsafe path in archive: %q", h.Name)
		}
		mode := os.FileMode(h.Mode) & 0o777
		switch h.Typeflag {
		case tar.TypeDir:
			if err := ensureDir(realDir, name, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := ensureDir(realDir, filepath.Dir(name), 0o755); err != nil {
				return err
			}
			target := filepath.Join(realDir, name)
			if st, err := os.Lstat(target); err == nil && (st.Mode()&os.ModeSymlink != 0 || st.IsDir()) {
				if err := os.RemoveAll(target); err != nil {
					return err
				}
			}
			out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			// Uncompressed tar: tr yields at most h.Size bytes per entry.
			_, cerr := io.Copy(out, tr) //nolint:gosec // not a decompressor
			_ = out.Close()
			if cerr != nil {
				return cerr
			}
			_ = os.Chmod(target, mode)
		case tar.TypeSymlink:
			if err := ensureDir(realDir, filepath.Dir(name), 0o755); err != nil {
				return err
			}
			target := filepath.Join(realDir, name)
			_ = os.RemoveAll(target)
			if err := os.Symlink(h.Linkname, target); err != nil {
				return err
			}
		default:
			return fmt.Errorf("unsupported entry %q (type %c) in archive", h.Name, h.Typeflag)
		}
	}
}

// Host files the panel may read (os-release, hostname, ufw, network tables).
var hostAllow = regexp.MustCompile(`^/(etc/(os-release|hostname|ufw/(ufw\.conf|user\.rules|user6\.rules))|proc/(1/)?net/(fib_trie|if_inet6|dev))$`)

// ErrHostFileNotAllowed is returned by ReadHostFile outside the allowlist.
var ErrHostFileNotAllowed = errors.New("host file not allowed")

// ReadHostFile reads one allowlisted host file; ("", false, nil) when missing.
func ReadHostFile(p string) (string, bool, error) {
	if !hostAllow.MatchString(p) {
		return "", false, fmt.Errorf("%w: %s", ErrHostFileNotAllowed, p)
	}
	b, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return string(b), true, nil
}
