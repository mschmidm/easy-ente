package app

import (
	"bytes"
	"context"
	"encoding/gob"
	"errors"
	"image"
	"image/jpeg"
	_ "image/png"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

// facesStatus is readable while a (long) clustering run holds faceEngine.mu.
type facesStatus struct {
	mu       sync.Mutex
	building bool
	message  string
}

func (st *facesStatus) set(building bool, msg string) {
	st.mu.Lock()
	st.building, st.message = building, msg
	st.mu.Unlock()
}

func (st *facesStatus) get() (bool, string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.building, st.message
}

func (s *server) peoplePath() string {
	if s.lib.dir == "" {
		return ""
	}
	return filepath.Join(s.lib.dir, "people.gob")
}

func (s *server) loadPeople() {
	p := s.peoplePath()
	if p == "" {
		return
	}
	f, err := os.Open(p)
	if err != nil {
		return
	}
	defer f.Close()
	var c peopleCache
	if err := gob.NewDecoder(f).Decode(&c); err != nil {
		log.Printf("ignoring unreadable people cache: %v", err)
		return
	}
	s.people.restore(&c)
}

func (s *server) savePeople() {
	p := s.peoplePath()
	if p == "" || s.demo {
		return
	}
	c := s.people.cacheData()
	tmp := p + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		log.Printf("saving people: %v", err)
		return
	}
	if err := gob.NewEncoder(f).Encode(&c); err != nil {
		f.Close()
		log.Printf("saving people: %v", err)
		return
	}
	f.Close()
	_ = os.Rename(tmp, p)
}

// ensureFaces starts clustering when the library is ready and rows are missing or stale.
func (s *server) ensureFaces(force bool) {
	acc := s.session.loggedIn()
	if acc == nil || s.lib.getProgress().Phase != "ready" {
		return
	}
	building, _ := s.facesStatus.get()
	if building {
		return
	}
	s.faces.mu.Lock()
	need := force || !s.faces.built || s.faces.stale
	s.faces.mu.Unlock()
	if !need {
		return
	}
	s.facesStatus.set(true, "Loading people …")
	go func() {
		ctx := context.Background()
		if s.people.api != nil {
			s.people.mu.Lock()
			err := s.people.pull(ctx, acc.MasterKey)
			s.people.mu.Unlock()
			if err != nil {
				log.Printf("people pull: %v", err)
				s.facesStatus.set(false, "Could not load people: "+err.Error())
				return
			}
			s.savePeople()
		}
		s.facesStatus.set(true, "Grouping faces …")
		s.faces.mu.Lock()
		s.faces.build()
		st := s.faces.stats()
		s.faces.mu.Unlock()
		log.Printf("faces: %d clusterable, %d rows", st.Faces, st.Rows)
		s.facesStatus.set(false, "")
	}()
}

func (s *server) facesState(w http.ResponseWriter, r *http.Request) {
	s.ensureFaces(false)
	building, msg := s.facesStatus.get()
	res := map[string]any{"ready": false, "message": msg, "people": []*personView{}, "undo": []any{}}
	if s.lib.getProgress().Phase != "ready" {
		res["message"] = "Loading library …"
		writeJSON(w, res)
		return
	}
	if building || !s.faces.mu.TryLock() {
		if msg == "" {
			res["message"] = "Grouping faces …"
		}
		writeJSON(w, res)
		return
	}
	defer s.faces.mu.Unlock()
	if !s.faces.built {
		writeJSON(w, res)
		return
	}
	people, _, _ := s.people.snapshot()
	for _, p := range people {
		if pm := s.faces.persons[p.ID]; pm != nil {
			p.FaceCount = len(pm.faces)
			p.Avatar = s.faces.avatarOf(p.ID)
		}
	}
	undo := []map[string]any{}
	for i := len(s.faces.undo) - 1; i >= 0 && len(undo) < 20; i-- {
		u := s.faces.undo[i]
		undo = append(undo, map[string]any{"id": u.id, "message": u.message})
	}
	res["ready"] = true
	res["people"] = people
	res["stats"] = s.faces.stats()
	res["undo"] = undo
	if res["message"] == "" {
		st := s.faces.stats()
		res["message"] = strconv.Itoa(st.Rows) + " unassigned groups · " + strconv.Itoa(st.Unassigned) + " faces"
	}
	writeJSON(w, res)
}

func (s *server) facesRecluster(w http.ResponseWriter, r *http.Request) {
	s.ensureFaces(true)
	writeJSON(w, map[string]bool{"ok": true})
}

func queryFloat(r *http.Request, key string, def float64) float64 {
	if v, err := strconv.ParseFloat(r.URL.Query().Get(key), 64); err == nil {
		return v
	}
	return def
}

func (s *server) facesRows(w http.ResponseWriter, r *http.Request) {
	flt := rowFilter{
		minFaces: int(queryFloat(r, "minFaces", 1)),
		maxFaces: int(queryFloat(r, "maxFaces", 0)),
		minBlur:  float32(queryFloat(r, "minBlur", clusterMinBlur)),
		minScore: float32(queryFloat(r, "minScore", clusterMinScore)),
	}
	offset := int(queryFloat(r, "offset", 0))
	limit := int(queryFloat(r, "limit", 30))
	limit = max(1, min(limit, 500))
	if !s.faces.mu.TryLock() {
		writeErr(w, 409, errors.New("faces are currently being grouped"))
		return
	}
	defer s.faces.mu.Unlock()
	if !s.faces.built {
		writeErr(w, 409, errors.New("faces are not grouped yet"))
		return
	}
	var total int
	var rows []rowView
	if r.URL.Query().Get("source") == "ignored" {
		total, rows = s.faces.ignoredRowsPage(flt, r.URL.Query().Get("sort"), max(0, offset), limit)
	} else {
		total, rows = s.faces.rowsPage(flt, r.URL.Query().Get("sort"), max(0, offset), limit)
	}
	writeJSON(w, map[string]any{"total": total, "rows": rows})
}

func (s *server) facesRow(w http.ResponseWriter, r *http.Request) {
	s.faces.mu.Lock()
	defer s.faces.mu.Unlock()
	writeJSON(w, map[string]any{"row": s.faces.rowByKey(r.URL.Query().Get("key"))})
}

// actionResult answers every face action in the same shape.
func (s *server) actionResult(w http.ResponseWriter, u *undoAction, err error, rowKey string, extra map[string]any) {
	if u != nil {
		s.savePeople()
	}
	if err != nil {
		res := map[string]any{"error": err.Error()}
		if u != nil {
			res["undoID"] = u.id // a part was saved and can be undone
		}
		writeJSONStatus(w, 400, res)
		return
	}
	res := map[string]any{"ok": true}
	if u != nil {
		res["undoID"] = u.id
		res["message"] = u.message
	}
	s.faces.mu.Lock()
	if rowKey != "" {
		res["row"] = s.faces.rowByKey(rowKey)
	} else {
		res["row"] = nil
	}
	s.faces.mu.Unlock()
	for k, v := range extra {
		res[k] = v
	}
	writeJSON(w, res)
}

type faceReq struct {
	FaceIDs  []string `json:"faceIDs"`
	PersonID string   `json:"personID"`
	Name     string   `json:"name"`
	Keys     []string `json:"keys"`
	RowKey   string   `json:"rowKey"`
	FromID   string   `json:"fromID"`
	IntoID   string   `json:"intoID"`
	FaceID   string   `json:"faceID"`
}

// rowOf returns the row the first face is in, so the response can show what remains of it.
func (s *server) rowOf(faceIDs []string) string {
	s.faces.mu.Lock()
	defer s.faces.mu.Unlock()
	for _, f := range faceIDs {
		if k := s.faces.faceRow[f]; k != "" {
			return k
		}
	}
	return ""
}

func (s *server) faceAction(kind string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		acc := s.session.loggedIn()
		if acc == nil {
			writeErr(w, 401, errors.New("not logged in"))
			return
		}
		var req faceReq
		if err := readJSON(r, &req); err != nil {
			writeErr(w, 400, err)
			return
		}
		ctx, mk := r.Context(), acc.MasterKey
		e := s.faces
		rowKey := s.rowOf(req.FaceIDs)
		if strings.HasPrefix(req.RowKey, "h:") {
			rowKey = req.RowKey // ignored review: answer with what is left of that cluster
		}
		var u *undoAction
		var err error
		extra := map[string]any{}
		switch kind {
		case "assign":
			u, err = e.assign(ctx, mk, req.FaceIDs, req.PersonID)
		case "new-person":
			var id string
			u, id, err = e.newPerson(ctx, mk, req.FaceIDs, strings.TrimSpace(req.Name))
			extra["personID"] = id
		case "ignore":
			u, err = e.ignore(ctx, mk, req.FaceIDs)
		case "reject":
			u, err = e.reject(ctx, mk, req.FaceIDs, req.PersonID)
		case "ignore-rows":
			var n int
			u, n, err = e.ignoreRows(ctx, mk, req.Keys)
			extra["count"] = n
			rowKey = ""
		case "remove-faces":
			u, err = e.removeFaces(ctx, mk, req.PersonID, req.FaceIDs)
			rowKey = ""
		case "exclude-faces":
			u, err = e.excludeFaces(ctx, mk, req.PersonID, req.FaceIDs)
			rowKey = req.RowKey
		case "merge":
			u, err = e.merge(ctx, mk, req.FromID, req.IntoID)
			rowKey = ""
		case "rename":
			u, err = e.rename(ctx, mk, req.PersonID, strings.TrimSpace(req.Name))
			rowKey = ""
		case "avatar":
			u, err = e.setAvatar(ctx, mk, req.PersonID, req.FaceID)
			rowKey = ""
		case "unhide":
			u, err = e.unhide(ctx, mk, req.PersonID)
			rowKey = ""
		}
		s.actionResult(w, u, err, rowKey, extra)
	}
}

func (s *server) facesUndo(w http.ResponseWriter, r *http.Request) {
	acc := s.session.loggedIn()
	if acc == nil {
		writeErr(w, 401, errors.New("not logged in"))
		return
	}
	var req struct{ UndoID int }
	if err := readJSON(r, &req); err != nil {
		writeErr(w, 400, err)
		return
	}
	msg, restored, err := s.faces.undoLast(r.Context(), acc.MasterKey, req.UndoID)
	if err != nil {
		writeErr(w, 400, err)
		return
	}
	s.savePeople()
	if restored == nil {
		restored = []string{}
	}
	writeJSON(w, map[string]any{"ok": true, "message": msg, "restoredKeys": restored})
}

func (s *server) personFaces(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s.faces.mu.Lock()
	defer s.faces.mu.Unlock()
	pm := s.faces.persons[id]
	if pm == nil {
		writeErr(w, 404, errUnknownPerson)
		return
	}
	var embs [][]float32
	for _, f := range pm.faces {
		embs = append(embs, s.faces.all[f].f.Embedding)
	}
	cen := centroidOf(embs)
	type fv struct {
		FaceID   string  `json:"faceID"`
		FileID   int64   `json:"fileID"`
		Distance float32 `json:"distance"`
		time     int64
	}
	faces := make([]fv, 0, len(pm.faces))
	for _, f := range pm.faces {
		ref := s.faces.all[f]
		faces = append(faces, fv{FaceID: f, FileID: ref.photo.ID, Distance: 1 - dotf(cen, ref.f.Embedding), time: ref.photo.CreationTime})
	}
	if r.URL.Query().Get("sort") == "recent" {
		sortSlice(faces, func(a, b fv) bool { return a.time > b.time })
	} else {
		sortSlice(faces, func(a, b fv) bool { return a.Distance > b.Distance })
	}
	var person *personView
	people, _, _ := s.people.snapshot()
	for _, p := range people {
		if p.ID == id {
			person = p
			person.FaceCount = len(pm.faces)
			person.Avatar = s.faces.avatarOf(id)
		}
	}
	writeJSON(w, map[string]any{"person": person, "faces": faces})
}

// --- Face images ---

func (s *server) faceRef(faceID string) *faceRef {
	s.faces.mu.Lock()
	defer s.faces.mu.Unlock()
	if s.faces.all == nil {
		s.faces.collect()
	}
	return s.faces.all[faceID]
}

func (s *server) faceContext(w http.ResponseWriter, r *http.Request) {
	ref := s.faceRef(r.PathValue("id"))
	if ref == nil {
		writeErr(w, 404, errors.New("unknown face"))
		return
	}
	p := ref.photo
	writeJSON(w, map[string]any{"fileID": p.ID, "title": p.Title, "creationTime": p.CreationTime, "albums": p.Albums,
		"box": map[string]float32{"x": ref.f.X, "y": ref.f.Y, "w": ref.f.W, "h": ref.f.H}})
}

func (s *server) faceImage(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	data, ok := s.faceCrops.get(faceCacheKey(id))
	if !ok {
		ref := s.faceRef(id)
		if ref == nil {
			http.Error(w, "unknown face", 404)
			return
		}
		thumb, ok := s.thumbs.get(ref.photo.ID)
		if !ok {
			s.thumbSem <- struct{}{}
			var err error
			thumb, err = s.lib.thumbnail(r.Context(), ref.photo)
			<-s.thumbSem
			if err != nil {
				http.Error(w, err.Error(), 502)
				return
			}
			s.thumbs.put(ref.photo.ID, thumb)
		}
		var err error
		if data, err = cropFace(thumb, ref.f); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		s.faceCrops.put(faceCacheKey(id), data)
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, max-age=86400")
	_, _ = w.Write(data)
}

// faceCacheKey maps a face ID to an int64 key for the thumbnail-style cache.
// The version suffix invalidates crops made before EXIF orientation was applied.
func faceCacheKey(id string) int64 {
	id += "|v2"
	var h uint64 = 1469598103934665603
	for i := 0; i < len(id); i++ {
		h ^= uint64(id[i])
		h *= 1099511628211
	}
	return int64(h >> 1)
}

// cropFace cuts the face with 40 % padding per side (like Ente) and scales the short side to 256 px.
func cropFace(thumb []byte, f *face) ([]byte, error) {
	img, _, err := image.Decode(bytes.NewReader(thumb))
	if err != nil {
		return nil, err
	}
	img = orient(img, jpegOrientation(thumb))
	b := img.Bounds()
	W, H := float64(b.Dx()), float64(b.Dy())
	x0 := (float64(f.X) - 0.4*float64(f.W)) * W
	y0 := (float64(f.Y) - 0.4*float64(f.H)) * H
	x1 := (float64(f.X) + 1.4*float64(f.W)) * W
	y1 := (float64(f.Y) + 1.4*float64(f.H)) * H
	rect := image.Rect(int(max(0, x0)), int(max(0, y0)), int(min(W, x1)), int(min(H, y1))).Add(b.Min)
	if rect.Empty() {
		return nil, errors.New("empty face box")
	}
	short := min(rect.Dx(), rect.Dy())
	scale := 256.0 / float64(short)
	dst := image.NewRGBA(image.Rect(0, 0, max(1, int(float64(rect.Dx())*scale)), max(1, int(float64(rect.Dy())*scale))))
	draw.CatmullRom.Scale(dst, dst.Bounds(), img, rect, draw.Src, nil)
	var out bytes.Buffer
	if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: 85}); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func sortSlice[T any](s []T, less func(a, b T) bool) {
	sort.Slice(s, func(i, j int) bool { return less(s[i], s[j]) })
}
