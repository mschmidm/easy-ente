package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Runs the real login against a server that refuses it, and checks what the person gets to read.
func TestLoginErrorsAreReadable(t *testing.T) {
	for _, c := range []struct {
		name, step, body string
		status           int
		want             string
	}{
		{"unknown email", "", `{"code":"USER_NOT_REGISTERED","message":"User is not registered"}`, 404, "no account with this email on "},
		{"address without /api", "", "<html>Not found</html>", 404, "doesn't answer like an Ente server"},
		{"address of a website", "", "<html>Ente Photos</html>", 200, "doesn't answer like an Ente server"},
		{"wrong email code", stepEmailOTP, `{"code":"INCORRECT","message":"x"}`, 401, "code isn't right"},
		{"expired email code", stepEmailOTP, `{"message":"expired"}`, 410, "expired"},
		{"passkey not confirmed", stepPasskey, `{"message":"x"}`, 400, "isn't confirmed yet"},
	} {
		t.Run(c.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(c.status)
				_, _ = w.Write([]byte(c.body))
			}))
			defer srv.Close()
			s := &session{api: newAPIClient(srv.URL + "/api"), auth: &authResponse{}}
			var err error
			switch c.step {
			case stepEmailOTP:
				_, err = s.emailOTP(context.Background(), "1")
			case stepPasskey:
				_, err = s.passkeyCheck(context.Background())
			default:
				_, err = s.start(context.Background(), "a@example.com", "pw")
			}
			if err == nil {
				t.Fatal("login succeeded")
			}
			got := loginError(err, c.step, s.api.endpoint).Error()
			if !strings.Contains(got, c.want) || strings.ContainsAny(got, "{<") {
				t.Errorf("got %q, want it to contain %q", got, c.want)
			}
		})
	}
}

func TestServerName(t *testing.T) {
	for in, want := range map[string]string{enteCloudAPI: "ente.com", "ente.example.com/api/": "ente.example.com", "http://localhost:8080": "localhost:8080"} {
		if got := serverName(normalizeEndpoint(in)); got != want {
			t.Errorf("%s: got %q, want %q", in, got, want)
		}
	}
}
