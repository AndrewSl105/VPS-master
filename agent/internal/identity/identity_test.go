package identity

import (
	"crypto/ed25519"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
)

func TestKeyRoundTripAndSignature(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sub", "agent.key")
	k1, err := LoadOrCreate(path)
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(path); st.Mode().Perm() != 0o600 {
		t.Fatalf("key mode %v", st.Mode().Perm())
	}
	k2, err := LoadOrCreate(path)
	if err != nil || !k1.Equal(k2) {
		t.Fatal("key not reloaded identically")
	}
	nonce := base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef"))
	sig, err := SignNonce(k1, nonce)
	if err != nil {
		t.Fatal(err)
	}
	pub, _ := base64.StdEncoding.DecodeString(PublicKeyBase64(k1))
	raw, _ := base64.StdEncoding.DecodeString(sig)
	if !ed25519.Verify(pub, []byte("0123456789abcdef0123456789abcdef"), raw) {
		t.Fatal("signature does not verify")
	}
	if _, err := SignNonce(k1, "short"); err == nil {
		t.Fatal("expected bad nonce error")
	}
}
