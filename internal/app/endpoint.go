package app

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// The Ente server can be chosen on the login page; the last one used is remembered for the next start.

// serverFile is where the address is kept.
func serverFile() string {
	cfg, err := os.UserConfigDir()
	if err != nil {
		return ""
	}
	return filepath.Join(cfg, "easy-ente", "server.txt")
}

func rememberEndpoint(endpoint string) {
	f := serverFile()
	if f == "" || rememberedEndpoint() == endpoint {
		return
	}
	err := os.MkdirAll(filepath.Dir(f), 0o700)
	if err == nil {
		err = os.WriteFile(f, []byte(endpoint+"\n"), 0o600)
	}
	if err != nil {
		log.Printf("could not remember the server address: %v", err)
	}
}

// rememberedEndpoint returns the last server used, or the default.
func rememberedEndpoint() string {
	if f := serverFile(); f != "" {
		if b, err := os.ReadFile(f); err == nil && strings.TrimSpace(string(b)) != "" {
			return normalizeEndpoint(string(b))
		}
	}
	return defaultEndpoint
}

// findEndpoint turns what someone typed ("ente.example.com") into the address of the Ente API,
// trying it as it is and with /api, where a server shares its domain with the web app.
func findEndpoint(ctx context.Context, input string) (string, error) {
	input = strings.TrimSpace(input)
	if input == "" {
		return defaultEndpoint, nil
	}
	base := normalizeEndpoint(input)
	if base == "https://ente.com" || base == "https://www.ente.com" {
		return defaultEndpoint, nil
	}
	reached := false
	for _, u := range []string{base, base + "/api"} {
		ok, err := isEnte(ctx, u)
		if ok {
			return u, nil
		}
		reached = reached || err == nil
	}
	if reached {
		return "", errors.New("There is a website at " + serverName(base) + ", but no Ente server. Check the address.")
	}
	msg := "Couldn't reach " + serverName(base) + ". Check the address and your internet connection."
	if !strings.Contains(input, "://") {
		msg += " If your server has no https, type http:// in front."
	}
	return "", errors.New(msg)
}

// isEnte asks for /ping, which every Ente server answers with "pong".
func isEnte(ctx context.Context, endpoint string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"/ping", nil)
	if err != nil {
		return false, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	var pong struct{ Message string }
	return res.StatusCode == 200 && json.NewDecoder(res.Body).Decode(&pong) == nil && pong.Message == "pong", nil
}

// setServer switches to another Ente server; only possible while nobody is logged in.
func (s *server) setServer(w http.ResponseWriter, r *http.Request) {
	var req struct{ Server string }
	if err := readJSON(r, &req); err != nil {
		writeErr(w, 400, err)
		return
	}
	endpoint, err := findEndpoint(r.Context(), req.Server)
	if err != nil {
		writeErr(w, 400, err)
		return
	}
	s.syncMu.Lock()
	defer s.syncMu.Unlock()
	if s.demo || s.syncing || !s.session.setEndpoint(endpoint) {
		writeErr(w, 409, errors.New("Log out first to use another server."))
		return
	}
	rememberEndpoint(endpoint)
	writeJSON(w, map[string]string{"server": serverName(endpoint)})
}

func (s *session) endpoint() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.api.endpoint
}

// setEndpoint drops a half-finished login, which belongs to the old server.
func (s *session) setEndpoint(endpoint string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.acc != nil {
		return false
	}
	s.auth, s.password, s.kek = nil, "", nil
	s.api.token, s.api.endpoint = "", endpoint
	return true
}
