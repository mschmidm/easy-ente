package main

// Local persistence: login in the system keyring (macOS Keychain,
// Windows Credential Manager, Secret Service on Linux), library and thumbnails as files.

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/zalando/go-keyring"
)

const keychainService = "easy-ente"

type storedAccount struct {
	UserID    int64  `json:"userID"`
	Email     string `json:"email"`
	Token     string `json:"token"`
	MasterKey []byte `json:"masterKey"`
	SecretKey []byte `json:"secretKey"`
	PublicKey []byte `json:"publicKey"`
}

func saveAccount(endpoint string, acc *account, token string) error {
	b, err := json.Marshal(storedAccount{acc.UserID, acc.Email, token, acc.MasterKey, acc.SecretKey, acc.PublicKey})
	if err != nil {
		return err
	}
	return keyring.Set(keychainService, endpoint, string(b))
}

func loadAccount(endpoint string) (*account, string, bool) {
	s, err := keyring.Get(keychainService, endpoint)
	if err != nil {
		return nil, "", false
	}
	var sa storedAccount
	if json.Unmarshal([]byte(s), &sa) != nil || sa.Token == "" {
		return nil, "", false
	}
	return &account{UserID: sa.UserID, Email: sa.Email, MasterKey: sa.MasterKey, SecretKey: sa.SecretKey, PublicKey: sa.PublicKey}, sa.Token, true
}

func deleteAccount(endpoint string) { _ = keyring.Delete(keychainService, endpoint) }

// hostKey names the server's cache directory; Windows does not allow the colon before a port.
func hostKey(endpoint string) string {
	if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
		return strings.NewReplacer(":", "_", "[", "", "]", "").Replace(u.Host)
	}
	return "default"
}

// accountDirs returns (library dir, thumbnail dir) for an account.
func accountDirs(endpoint string, userID int64) (string, string) {
	sub := filepath.Join("easy-ente", hostKey(endpoint), strconv.FormatInt(userID, 10))
	cfg, err := os.UserConfigDir() // ~/Library/Application Support
	if err != nil {
		return "", ""
	}
	cache, err := os.UserCacheDir() // ~/Library/Caches
	if err != nil {
		cache = cfg
	}
	return filepath.Join(cfg, sub), filepath.Join(cache, sub, "thumbs")
}
