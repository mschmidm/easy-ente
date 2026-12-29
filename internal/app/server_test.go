package app

import (
	"net/http/httptest"
	"testing"
	"testing/fstest"
)

// Every kind of file the web build puts into dist/assets must be served, or the UI silently loses it.
func TestStaticServesBuiltAssets(t *testing.T) {
	old := webFS
	defer func() { webFS = old }()
	webFS = fstest.MapFS{
		"web/dist/assets/a.js":     {Data: []byte("x")},
		"web/dist/assets/a.css":    {Data: []byte("x")},
		"web/dist/assets/a.woff2":  {Data: []byte("x")},
		"web/dist/assets/a.js.map": {Data: []byte("x")},
	}
	s := &server{host: "127.0.0.1:8765"}
	for file, want := range map[string]string{
		"a.js": "text/javascript; charset=utf-8", "a.css": "text/css; charset=utf-8", "a.woff2": "font/woff2", "a.js.map": "", "missing.js": "",
	} {
		r := httptest.NewRequest("GET", "http://127.0.0.1:8765/assets/"+file, nil)
		r.SetPathValue("file", file)
		w := httptest.NewRecorder()
		s.static(w, r)
		if want == "" {
			if w.Code != 404 {
				t.Errorf("%s: status %d, want 404", file, w.Code)
			}
		} else if got := w.Header().Get("Content-Type"); w.Code != 200 || got != want {
			t.Errorf("%s: %d %q, want 200 %q", file, w.Code, got, want)
		}
	}
}
