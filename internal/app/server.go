// Package app is the easy-ente server: login, sync, similar images, faces and people, and the API for the web UI.
package app

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// webFS holds the built web UI (web/dist).
var webFS fs.FS

func base64URL(b []byte) string { return base64.URLEncoding.EncodeToString(b) }

type server struct {
	api         *apiClient
	session     *session
	lib         *library
	thumbs      thumbCache
	originals   originalCache
	thumbSem    chan struct{}
	faceCrops   thumbCache
	people      *peopleStore
	faces       *faceEngine
	facesStatus facesStatus
	token       string
	host        string

	demo    bool
	syncMu  sync.Mutex
	syncing bool
}

// Run parses the command line and serves the app until it is stopped; web contains web/dist.
func Run(web fs.FS) {
	webFS = web
	port := flag.Int("port", 8765, "port to listen on (127.0.0.1 only)")
	noOpen := flag.Bool("no-open", false, "don't open the browser")
	endpoint := flag.String("endpoint", "", "Ente API base URL (museum), e.g. ente.example.com/api (default: the one entered on the login page, else "+defaultEndpoint+")")
	demo := flag.Bool("demo", false, "use a synthetic library instead of logging in (nothing is sent to Ente)")
	dev := flag.Bool("dev", false, `accept the fixed API token "dev" (for the Vite dev server, pnpm -C web dev)`)
	flag.Parse()

	tok := make([]byte, 16)
	if _, err := rand.Read(tok); err != nil {
		log.Fatal(err)
	}
	if *endpoint == "" {
		*endpoint = rememberedEndpoint()
	}
	api := newAPIClient(*endpoint)
	s := &server{
		api:      api,
		session:  &session{api: api},
		lib:      &library{api: api, progress: progress{Phase: "idle"}},
		token:    hex.EncodeToString(tok),
		host:     fmt.Sprintf("127.0.0.1:%d", *port),
		thumbSem: make(chan struct{}, 8),
	}
	if *dev {
		s.token = "dev"
		log.Printf("dev mode: UI with hot reload at http://localhost:5173/ (pnpm -C web dev)")
	}
	s.people = &peopleStore{api: api}
	s.faces = &faceEngine{lib: s.lib, people: s.people}

	if *demo {
		s.demo = true
		s.loadDemo()
	} else if acc, token, ok := loadAccount(api.endpoint); ok {
		log.Printf("restored login for %s from the system keyring", acc.Email)
		s.session.restore(acc, token)
		s.openAccount(acc)
		s.kickSync()
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", s.index)
	mux.HandleFunc("GET /assets/{file}", s.static)
	mux.HandleFunc("GET /api/status", s.guard(s.status))
	mux.HandleFunc("POST /api/server", s.guard(s.setServer))
	mux.HandleFunc("POST /api/login", s.guard(s.login))
	mux.HandleFunc("POST /api/login/totp", s.guard(s.loginTOTP))
	mux.HandleFunc("POST /api/login/email-otp", s.guard(s.loginEmailOTP))
	mux.HandleFunc("POST /api/login/passkey", s.guard(s.loginPasskey))
	mux.HandleFunc("POST /api/sync", s.guard(s.startSync))
	mux.HandleFunc("POST /api/logout", s.guard(s.logout))
	mux.HandleFunc("POST /api/similar", s.guard(s.similar))
	mux.HandleFunc("GET /api/thumb/{id}", s.guard(s.thumb))
	mux.HandleFunc("GET /api/original/{id}", s.guard(s.original))
	mux.HandleFunc("POST /api/trash", s.guard(s.trash))
	mux.HandleFunc("GET /api/faces/state", s.guard(s.facesState))
	mux.HandleFunc("POST /api/faces/recluster", s.guard(s.facesRecluster))
	mux.HandleFunc("GET /api/faces/rows", s.guard(s.facesRows))
	mux.HandleFunc("GET /api/faces/row", s.guard(s.facesRow))
	mux.HandleFunc("POST /api/faces/undo", s.guard(s.facesUndo))
	for _, kind := range []string{"assign", "new-person", "ignore", "reject", "ignore-rows"} {
		mux.HandleFunc("POST /api/faces/"+kind, s.guard(s.faceAction(kind)))
	}
	for _, kind := range []string{"remove-faces", "exclude-faces", "merge", "rename", "avatar", "unhide"} {
		mux.HandleFunc("POST /api/people/"+kind, s.guard(s.faceAction(kind)))
	}
	mux.HandleFunc("GET /api/people/graph", s.guard(s.peopleGraph))
	mux.HandleFunc("GET /api/people/together", s.guard(s.peopleTogether))
	mux.HandleFunc("GET /api/people/{id}/faces", s.guard(s.personFaces))
	mux.HandleFunc("GET /api/face/{id}", s.guard(s.faceImage))
	mux.HandleFunc("GET /api/face-context/{id}", s.guard(s.faceContext))

	ln, err := net.Listen("tcp", s.host)
	if err != nil {
		log.Fatal(err)
	}
	u := "http://" + s.host + "/"
	log.Printf("easy-ente running at %s  (Ctrl+C to stop), Ente server: %s", u, api.endpoint)
	if !*noOpen {
		go openBrowser(u)
	}
	log.Fatal(http.Serve(ln, mux))
}

func openBrowser(u string) {
	time.Sleep(300 * time.Millisecond)
	switch runtime.GOOS {
	case "darwin":
		_ = exec.Command("open", u).Start()
	case "linux":
		_ = exec.Command("xdg-open", u).Start()
	case "windows":
		_ = exec.Command("rundll32", "url.dll,FileProtocolHandler", u).Start()
	}
}

func (s *server) hostOK(r *http.Request) bool {
	h := r.Host
	return h == s.host || h == strings.Replace(s.host, "127.0.0.1", "localhost", 1)
}

func (s *server) index(w http.ResponseWriter, r *http.Request) {
	if !s.hostOK(r) {
		http.Error(w, "bad host", http.StatusForbidden)
		return
	}
	page, _ := fs.ReadFile(webFS, "web/dist/index.html")
	html := strings.Replace(string(page), "__API_TOKEN__", s.token, 1)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(html))
}

// static serves the page's bundled scripts and styles (web/dist/assets, names contain a content hash).
func (s *server) static(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("file")
	ct := map[string]string{".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2"}[path.Ext(name)]
	if !s.hostOK(r) || strings.Contains(name, "/") || ct == "" {
		http.NotFound(w, r)
		return
	}
	data, err := fs.ReadFile(webFS, "web/dist/assets/"+name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	_, _ = w.Write(data)
}

// guard rejects requests from other origins: every API call must carry the
// per-launch token that is only embedded in the page served above.
func (s *server) guard(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		t := r.Header.Get("X-Easy-Ente")
		if t == "" {
			t = r.URL.Query().Get("t")
		}
		if !s.hostOK(r) || t != s.token {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		h(w, r)
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONStatus(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, err error) {
	writeJSONStatus(w, status, map[string]string{"error": err.Error()})
}

func readJSON(r *http.Request, v any) error {
	return json.NewDecoder(r.Body).Decode(v)
}

func (s *server) status(w http.ResponseWriter, r *http.Request) {
	acc := s.session.loggedIn()
	s.syncMu.Lock()
	syncing := s.syncing
	s.syncMu.Unlock()
	res := map[string]any{"loggedIn": acc != nil, "progress": s.lib.getProgress(), "server": serverName(s.session.endpoint()), "syncing": syncing}
	if acc != nil {
		res["email"] = acc.Email
	}
	writeJSON(w, res)
}

func (s *server) login(w http.ResponseWriter, r *http.Request) {
	var req struct{ Email, Password string }
	if err := readJSON(r, &req); err != nil || req.Email == "" || req.Password == "" {
		writeErr(w, 400, errors.New("email and password are required"))
		return
	}
	s.finishLogin(w, "")(s.session.start(r.Context(), strings.TrimSpace(req.Email), req.Password))
}

func (s *server) loginTOTP(w http.ResponseWriter, r *http.Request) {
	var req struct{ Code string }
	_ = readJSON(r, &req)
	s.finishLogin(w, stepTOTP)(s.session.totp(r.Context(), strings.TrimSpace(req.Code)))
}

func (s *server) loginEmailOTP(w http.ResponseWriter, r *http.Request) {
	var req struct{ Code string }
	_ = readJSON(r, &req)
	s.finishLogin(w, stepEmailOTP)(s.session.emailOTP(r.Context(), strings.TrimSpace(req.Code)))
}

func (s *server) loginPasskey(w http.ResponseWriter, r *http.Request) {
	s.finishLogin(w, stepPasskey)(s.session.passkeyCheck(r.Context()))
}

func (s *server) finishLogin(w http.ResponseWriter, step string) func(*loginResult, error) {
	return func(res *loginResult, err error) {
		if err != nil {
			log.Printf("login: %v", err)
			writeErr(w, 400, loginError(err, step, s.session.endpoint()))
			return
		}
		if res.Step == stepDone {
			acc := s.session.loggedIn()
			if err := saveAccount(s.api.endpoint, acc, s.api.token); err != nil {
				log.Printf("could not save login to the system keyring, you will have to log in again next time: %v", err)
			}
			s.openAccount(acc)
			s.kickSync()
		}
		writeJSON(w, res)
	}
}

func (s *server) kickSync() {
	acc := s.session.loggedIn()
	if acc == nil {
		return
	}
	s.syncMu.Lock()
	defer s.syncMu.Unlock()
	if s.syncing {
		return
	}
	s.syncing = true
	go func() {
		err := s.lib.sync(context.Background(), acc)
		if err == nil {
			// New or changed photos: faces are regrouped on the next request.
			s.faces.mu.Lock()
			s.faces.stale = true
			s.faces.mu.Unlock()
		}
		var ae *apiError
		if errors.As(err, &ae) && ae.Status == http.StatusUnauthorized {
			log.Printf("token rejected by server, logging out")
			s.doLogout()
		}
		s.syncMu.Lock()
		s.syncing = false
		s.syncMu.Unlock()
	}()
}

// openAccount points the caches at the account's directories and loads the saved library.
func (s *server) openAccount(acc *account) {
	rememberEndpoint(s.api.endpoint)
	libDir, thumbDir := accountDirs(s.api.endpoint, acc.UserID)
	s.lib.dir = libDir
	s.thumbs.mu.Lock()
	s.thumbs.dir = thumbDir
	s.thumbs.mu.Unlock()
	s.faceCrops.mu.Lock()
	s.faceCrops.dir = filepath.Join(filepath.Dir(thumbDir), "faces")
	s.faceCrops.mu.Unlock()
	s.lib.load(acc)
	s.loadPeople()
}

func (s *server) doLogout() {
	deleteAccount(s.api.endpoint)
	s.session.logout()
	s.lib.mu.Lock()
	s.lib.photos, s.lib.collections = nil, nil
	s.lib.progress = progress{Phase: "idle"}
	s.lib.mu.Unlock()
}

func (s *server) logout(w http.ResponseWriter, r *http.Request) {
	s.doLogout()
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *server) startSync(w http.ResponseWriter, r *http.Request) {
	if s.session.loggedIn() == nil {
		writeErr(w, 401, errors.New("not logged in"))
		return
	}
	if !s.demo {
		s.kickSync()
	}
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *server) similar(w http.ResponseWriter, r *http.Request) {
	var req struct{ Threshold float32 }
	_ = readJSON(r, &req)
	if req.Threshold <= 0 || req.Threshold > 0.2 {
		req.Threshold = 0.04
	}
	if s.lib.getProgress().Phase != "ready" {
		// Before the first sync finishes there is nothing to compare yet.
		writeErr(w, 409, errors.New("library is not synced yet"))
		return
	}
	start := time.Now()
	groups := s.lib.similarGroups(req.Threshold)
	if groups == nil {
		groups = []group{}
	}
	log.Printf("found %d similar groups in %s", len(groups), time.Since(start).Round(time.Millisecond))
	writeJSON(w, map[string]any{"groups": groups})
}

func (s *server) thumb(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		http.Error(w, "bad id", 400)
		return
	}
	data, ok := s.thumbs.get(id)
	if !ok {
		p := s.lib.get(id)
		if p == nil {
			http.Error(w, "unknown file", 404)
			return
		}
		s.thumbSem <- struct{}{}
		data, err = s.lib.thumbnail(r.Context(), p)
		<-s.thumbSem
		if err != nil {
			log.Printf("thumbnail %d: %v", id, err)
			http.Error(w, err.Error(), 502)
			return
		}
		s.thumbs.put(id, data)
	}
	w.Header().Set("Content-Type", http.DetectContentType(data))
	w.Header().Set("Cache-Control", "private, max-age=3600")
	_, _ = w.Write(data)
}

// original serves the full-resolution image for the lightbox (not cached).
func (s *server) original(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		http.Error(w, "bad id", 400)
		return
	}
	p := s.lib.get(id)
	if p == nil {
		http.Error(w, "unknown file", 404)
		return
	}
	v := s.originals.get(id)
	if v == nil && s.demo {
		data, _ := s.thumbs.get(id)
		v = &viewable{data: data, contentType: http.DetectContentType(data)}
	}
	if v == nil {
		data, err := s.lib.original(r.Context(), p)
		if err == nil {
			v, err = makeViewable(r.Context(), data)
		}
		if err != nil {
			log.Printf("original %d: %v", id, err)
			http.Error(w, err.Error(), 502)
			return
		}
		s.originals.put(id, v)
	}
	w.Header().Set("Content-Type", v.contentType)
	w.Header().Set("Cache-Control", "private, max-age=600")
	if v.converted {
		w.Header().Set("X-Converted", "1")
	}
	_, _ = w.Write(v.data)
}

func (s *server) trash(w http.ResponseWriter, r *http.Request) {
	var req struct {
		FileIDs []int64 `json:"fileIDs"`
	}
	if err := readJSON(r, &req); err != nil || len(req.FileIDs) == 0 {
		writeErr(w, 400, errors.New("fileIDs required"))
		return
	}
	if s.demo {
		s.lib.remove(req.FileIDs)
		writeJSON(w, map[string]any{"trashed": req.FileIDs})
		return
	}
	trashed, err := s.lib.trash(r.Context(), req.FileIDs)
	s.thumbs.forget(trashed)
	if trashed == nil {
		trashed = []int64{}
	}
	if err != nil {
		writeJSON(w, map[string]any{"trashed": trashed, "error": err.Error()})
		return
	}
	writeJSON(w, map[string]any{"trashed": trashed})
}
