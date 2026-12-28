package main

import (
	"strings"
	"testing"
)

// The server name becomes a directory; Windows rejects colons, and two servers must not share a cache.
func TestHostKeyIsAValidDirectoryName(t *testing.T) {
	seen := map[string]string{}
	for _, e := range []string{"http://localhost:8080", "http://localhost:8081", "http://[::1]:8080", "https://api.ente.com"} {
		k := hostKey(e)
		if k == "" || strings.ContainsAny(k, `<>:"/\\|?*`) {
			t.Errorf("%s: invalid directory name %q", e, k)
		}
		if other, dup := seen[k]; dup {
			t.Errorf("%s and %s share %q", e, other, k)
		}
		seen[k] = e
	}
	// Existing caches must still be found.
	if k := hostKey("https://ente.example.com/api"); k != "ente.example.com" {
		t.Errorf("got %q", k)
	}
}
