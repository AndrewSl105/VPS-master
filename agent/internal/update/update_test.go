package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestInstallVerifiesAndKeepsPrevious(t *testing.T) {
	newBin := []byte("#!/bin/sh\necho new\n")
	sum := sha256.Sum256(newBin)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v2/linux-amd64":
			_, _ = w.Write(newBin)
		case "/v2/SHA256SUMS":
			fmt.Fprintf(w, "%s  linux-amd64\n%s  linux-arm64\n", hex.EncodeToString(sum[:]), hex.EncodeToString(make([]byte, 32)))
		case "/bad/linux-amd64":
			_, _ = w.Write([]byte("tampered"))
		case "/bad/SHA256SUMS":
			fmt.Fprintf(w, "%s  linux-amd64\n", hex.EncodeToString(sum[:]))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	exe := filepath.Join(t.TempDir(), "panel-agent")
	_ = os.WriteFile(exe, []byte("old"), 0o755)

	if err := Install(context.Background(), exe, srv.URL+"/bad/linux-amd64", srv.URL+"/bad/SHA256SUMS"); err == nil {
		t.Fatal("accepted a binary with the wrong checksum")
	}
	if b, _ := os.ReadFile(exe); string(b) != "old" {
		t.Fatal("binary replaced despite a bad checksum")
	}
	if err := Install(context.Background(), exe, srv.URL+"/v2/linux-amd64", srv.URL+"/v2/SHA256SUMS"); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(exe); string(b) != string(newBin) {
		t.Fatal("binary not replaced")
	}
	if b, _ := os.ReadFile(exe + ".prev"); string(b) != "old" {
		t.Fatal("previous binary not kept")
	}
	if st, _ := os.Stat(exe); st.Mode().Perm() != 0o755 {
		t.Fatalf("mode %v", st.Mode().Perm())
	}
}
