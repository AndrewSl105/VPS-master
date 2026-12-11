package fsx

import (
	"archive/tar"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func newFS(t *testing.T) (FS, string) {
	t.Helper()
	root, _ := filepath.EvalSymlinks(t.TempDir())
	return FS{Roots: []string{root}}, root
}

func TestRootsAndSymlinks(t *testing.T) {
	f, root := newFS(t)
	outside, _ := filepath.EvalSymlinks(t.TempDir())
	_ = os.WriteFile(filepath.Join(outside, "secret"), []byte("s"), 0o600)
	_ = os.Symlink(outside, filepath.Join(root, "link"))
	for _, p := range []string{"/etc/passwd", "relative", root + "/../x", root + "-evil/x", root + "/link/secret", root + "/link/new"} {
		if _, err := f.Check(p); !errors.Is(err, ErrOutsideRoots) {
			t.Errorf("%s: expected ErrOutsideRoots, got %v", p, err)
		}
	}
	if err := f.WriteFile(root+"/link/new", []byte("x"), 0o600); err == nil {
		t.Fatal("wrote through a symlink out of the root")
	}
	if err := f.Rm(root, true); err == nil {
		t.Fatal("removed a root")
	}
	p := filepath.Join(root, "a/b/.env")
	if err := f.Mkdirp(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := f.WriteFile(p, []byte("A=1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(p); st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", st.Mode().Perm())
	}
	if b, err := f.ReadFile(p); err != nil || string(b) != "A=1" {
		t.Fatalf("read %q %v", b, err)
	}
	entries, _ := os.ReadDir(filepath.Dir(p))
	if len(entries) != 1 {
		t.Fatalf("temp files left: %v", entries)
	}
}

func tarOf(t *testing.T, entries ...*tar.Header) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, h := range entries {
		body := []byte(h.Linkname)
		if h.Typeflag == tar.TypeReg {
			body = []byte("content of " + h.Name)
			h.Size = int64(len(body))
			h.Linkname = ""
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if h.Typeflag == tar.TypeReg {
			_, _ = tw.Write(body)
		}
	}
	_ = tw.Close()
	return &buf
}

func TestExtractTar(t *testing.T) {
	f, root := newFS(t)
	dir := filepath.Join(root, "repo")
	good := tarOf(t,
		&tar.Header{Name: "src/", Typeflag: tar.TypeDir, Mode: 0o755},
		&tar.Header{Name: "src/app.js", Typeflag: tar.TypeReg, Mode: 0o644},
		&tar.Header{Name: "link", Typeflag: tar.TypeSymlink, Linkname: "src/app.js"},
	)
	if err := f.ExtractTar(dir, good); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "link")); string(b) != "content of src/app.js" {
		t.Fatalf("got %q", b)
	}
	for name, h := range map[string]*tar.Header{
		"dotdot":   {Name: "../evil", Typeflag: tar.TypeReg, Mode: 0o644},
		"absolute": {Name: "/etc/evil", Typeflag: tar.TypeReg, Mode: 0o644},
		"hardlink": {Name: "h", Typeflag: tar.TypeLink, Linkname: "/etc/passwd"},
		"device":   {Name: "d", Typeflag: tar.TypeChar},
	} {
		if err := f.ExtractTar(dir, tarOf(t, h)); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
	// A symlink to outside planted where the archive has a directory is replaced, not followed.
	outside, _ := filepath.EvalSymlinks(t.TempDir())
	_ = os.RemoveAll(filepath.Join(dir, "src"))
	_ = os.Symlink(outside, filepath.Join(dir, "src"))
	if err := f.ExtractTar(dir, tarOf(t, &tar.Header{Name: "src/app.js", Typeflag: tar.TypeReg, Mode: 0o644})); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(outside, "app.js")); err == nil {
		t.Fatal("extraction wrote through a symlink to outside")
	}
}

func TestRemoveFiles(t *testing.T) {
	f, root := newFS(t)
	dir := filepath.Join(root, "repo")
	_ = os.MkdirAll(filepath.Join(dir, "a"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "a/x"), nil, 0o644)
	_ = os.WriteFile(filepath.Join(dir, "keep"), nil, 0o644)
	outside, _ := filepath.EvalSymlinks(t.TempDir())
	_ = os.WriteFile(filepath.Join(outside, "y"), []byte("survive"), 0o644)
	_ = os.Symlink(outside, filepath.Join(dir, "b"))
	removed, skipped, err := f.RemoveFiles(dir, []string{"a/x", "b/y", "../keep", "missing/z"})
	if err != nil || removed != 1 {
		t.Fatalf("removed %d err %v", removed, err)
	}
	if len(skipped) != 2 {
		t.Fatalf("skipped %v", skipped)
	}
	if _, err := os.Stat(filepath.Join(outside, "y")); err != nil {
		t.Fatal("deleted through a symlink")
	}
	if _, err := os.Stat(filepath.Join(dir, "keep")); err != nil {
		t.Fatal("deleted a file not listed")
	}
}

func TestHostFileAllowlist(t *testing.T) {
	for _, p := range []string{"/etc/shadow", "/etc/../etc/shadow", "/root/.ssh/id_rsa"} {
		if _, _, err := ReadHostFile(p); !errors.Is(err, ErrHostFileNotAllowed) {
			t.Errorf("%s: %v", p, err)
		}
	}
	if _, _, err := ReadHostFile("/etc/hostname"); err != nil {
		t.Fatal(err)
	}
}
