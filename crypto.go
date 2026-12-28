package main

// Key derivation and box helpers, following ente-io/ente cli/internal/crypto.

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"

	"github.com/minio/blake2b-simd"
	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/nacl/box"
	"golang.org/x/crypto/nacl/secretbox"
)

var errOpenBox = errors.New("failed to open box")

func b64(s string) []byte {
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil
	}
	return b
}

func b64enc(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func deriveArgonKey(password, salt string, memLimit, opsLimit int) ([]byte, error) {
	if memLimit < 1024 || opsLimit < 1 {
		return nil, fmt.Errorf("invalid memory or operation limits")
	}
	saltBytes := b64(salt)
	if saltBytes == nil {
		return nil, fmt.Errorf("invalid kek salt")
	}
	return argon2.IDKey([]byte(password), saltBytes, uint32(opsLimit), uint32(memLimit/1024), 1, 32), nil
}

// deriveLoginKey mirrors libsodium crypto_kdf_derive_from_key(32, 1, "loginctx", kek)[:16].
func deriveLoginKey(kek []byte) []byte {
	person := make([]byte, 16)
	copy(person, "loginctx")
	salt := make([]byte, 16)
	binary.LittleEndian.PutUint64(salt, 1)
	h, err := blake2b.New(&blake2b.Config{Size: 32, Key: kek, Salt: salt, Person: person})
	if err != nil {
		panic(err)
	}
	return h.Sum(nil)[:16]
}

func secretBoxOpen(c, n, k []byte) ([]byte, error) {
	if len(n) != 24 || len(k) != 32 {
		return nil, errOpenBox
	}
	var nonce [24]byte
	var key [32]byte
	copy(nonce[:], n)
	copy(key[:], k)
	out, ok := secretbox.Open(nil, c, &nonce, &key)
	if !ok {
		return nil, errOpenBox
	}
	return out, nil
}

func sealedBoxOpen(c, publicKey, secretKey []byte) ([]byte, error) {
	if len(publicKey) != 32 || len(secretKey) != 32 {
		return nil, errOpenBox
	}
	var pk, sk [32]byte
	copy(pk[:], publicKey)
	copy(sk[:], secretKey)
	out, ok := box.OpenAnonymous(nil, c, &pk, &sk)
	if !ok {
		return nil, errOpenBox
	}
	return out, nil
}

// decryptBlob decrypts a single-chunk secretstream blob (metadata, thumbnails, ML data).
func decryptBlob(data, header, key []byte) ([]byte, error) {
	if len(header) != StreamHeaderBytes || len(key) != StreamKeyBytes {
		return nil, errors.New("invalid secretstream header or key")
	}
	d, err := NewDecryptor(key, header)
	if err != nil {
		return nil, err
	}
	out, tag, err := d.Pull(data)
	if err != nil {
		return nil, err
	}
	if tag != TagFinal && tag != TagMessage {
		return nil, errors.New("unexpected secretstream tag")
	}
	return out, nil
}
