package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func enteAt(t *testing.T, path string) string {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == path {
			_, _ = w.Write([]byte(`{"message":"pong","id":"x"}`))
			return
		}
		_, _ = w.Write([]byte("<html>Ente Photos</html>")) // the web app answers every other path
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

func TestFindEndpoint(t *testing.T) {
	sameDomain, direct, website := enteAt(t, "/api/ping"), enteAt(t, "/ping"), enteAt(t, "/nowhere")
	for in, want := range map[string]string{
		"": defaultEndpoint, " ente.com ": defaultEndpoint,
		sameDomain: sameDomain + "/api", sameDomain + "/api/": sameDomain + "/api", direct + "/": direct,
	} {
		if got, err := findEndpoint(context.Background(), in); err != nil || got != want {
			t.Errorf("%q: got %q, %v; want %q", in, got, err, want)
		}
	}
	if _, err := findEndpoint(context.Background(), website); err == nil || !strings.Contains(err.Error(), "no Ente server") {
		t.Errorf("website: %v", err)
	}
	if _, err := findEndpoint(context.Background(), "http://127.0.0.1:1"); err == nil || !strings.Contains(err.Error(), "Couldn't reach") {
		t.Errorf("unreachable: %v", err)
	}
}

func TestServerIsRememberedAndNeverSwitchedWhileLoggedIn(t *testing.T) {
	home := t.TempDir()
	for _, k := range []string{"HOME", "XDG_CONFIG_HOME", "AppData"} {
		t.Setenv(k, home)
	}
	if got := rememberedEndpoint(); got != defaultEndpoint {
		t.Fatalf("first start: %q", got)
	}
	ente := enteAt(t, "/api/ping")
	api := newAPIClient(defaultEndpoint)
	s := &server{api: api, session: &session{api: api}}
	set := func() int {
		w := httptest.NewRecorder()
		s.setServer(w, httptest.NewRequest("POST", "/", strings.NewReader(`{"server":"`+ente+`"}`)))
		return w.Code
	}
	s.session.acc = &account{}
	if code := set(); code != 409 || api.endpoint != defaultEndpoint || rememberedEndpoint() != defaultEndpoint {
		t.Errorf("logged in: status %d, endpoint %q", code, api.endpoint)
	}
	s.session.acc = nil
	if code := set(); code != 200 || api.endpoint != ente+"/api" || rememberedEndpoint() != ente+"/api" {
		t.Errorf("status %d, endpoint %q, remembered %q", code, api.endpoint, rememberedEndpoint())
	}
}
