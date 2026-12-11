// Package identity keeps the agent's ed25519 key pair; the panel only stores the public key.
package identity

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// LoadOrCreate reads the private key at path, or creates one (mode 0600) when missing.
func LoadOrCreate(path string) (ed25519.PrivateKey, error) {
	if raw, err := os.ReadFile(path); err == nil {
		block, _ := pem.Decode(raw)
		if block == nil || block.Type != "PANEL AGENT ED25519 SEED" || len(block.Bytes) != ed25519.SeedSize {
			return nil, fmt.Errorf("%s is not an agent key", path)
		}
		return ed25519.NewKeyFromSeed(block.Bytes), nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	data := pem.EncodeToMemory(&pem.Block{Type: "PANEL AGENT ED25519 SEED", Bytes: priv.Seed()})
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return nil, err
	}
	return priv, nil
}

// PublicKeyBase64 is the raw 32-byte public key, base64 (what /agent/enroll expects).
func PublicKeyBase64(k ed25519.PrivateKey) string {
	return base64.StdEncoding.EncodeToString(k.Public().(ed25519.PublicKey))
}

// SignNonce signs a base64 challenge nonce; returns the base64 signature.
func SignNonce(k ed25519.PrivateKey, nonceB64 string) (string, error) {
	nonce, err := base64.StdEncoding.DecodeString(nonceB64)
	if err != nil || len(nonce) < 16 {
		return "", errors.New("bad challenge nonce")
	}
	return base64.StdEncoding.EncodeToString(ed25519.Sign(k, nonce)), nil
}
