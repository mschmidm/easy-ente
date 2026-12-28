package main

import (
	"errors"
	"net/http"
	"sort"
)

// People map: who appears together with whom on photos.

type graphNode struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Avatar string `json:"avatarFaceID"`
	Photos int    `json:"photos"`
}

type graphEdge struct {
	A        string `json:"a"`
	B        string `json:"b"`
	Together int    `json:"together"` // photos showing both
}

// personFiles returns, for every visible (not ignored) person, the photos they are on:
// files of their assigned faces plus files assigned to them by hand. Caller holds e.mu.
func (e *faceEngine) personFiles() map[string]map[int64]bool {
	out := map[string]map[int64]bool{}
	e.people.mu.Lock()
	defer e.people.mu.Unlock()
	for id, pm := range e.persons {
		if pm.hidden {
			continue
		}
		files := map[int64]bool{}
		for _, f := range pm.faces {
			if ref := e.all[f]; ref != nil {
				files[ref.photo.ID] = true
			}
		}
		if g := e.people.get(id); g != nil {
			for _, fid := range manualFiles(g) {
				if e.lib.get(fid) != nil {
					files[fid] = true
				}
			}
		}
		if len(files) > 0 {
			out[id] = files
		}
	}
	return out
}

// peopleGraph computes nodes and co-occurrence edges; caller holds e.mu.
func (e *faceEngine) peopleGraph() ([]graphNode, []graphEdge) {
	files := e.personFiles()
	onFile := map[int64][]string{}
	for id, fs := range files {
		for f := range fs {
			onFile[f] = append(onFile[f], id)
		}
	}
	type pair struct{ a, b string }
	counts := map[pair]int{}
	for _, ids := range onFile {
		if len(ids) < 2 {
			continue
		}
		sort.Strings(ids)
		for i := range ids {
			for j := i + 1; j < len(ids); j++ {
				counts[pair{ids[i], ids[j]}]++
			}
		}
	}
	nodes := make([]graphNode, 0, len(files))
	for id, fs := range files {
		pm := e.persons[id]
		nodes = append(nodes, graphNode{ID: id, Name: pm.name, Avatar: e.avatarOf(id), Photos: len(fs)})
	}
	sort.Slice(nodes, func(i, j int) bool { return nodes[i].Photos > nodes[j].Photos })
	edges := make([]graphEdge, 0, len(counts))
	for p, n := range counts {
		edges = append(edges, graphEdge{A: p.a, B: p.b, Together: n})
	}
	sort.Slice(edges, func(i, j int) bool { return edges[i].Together > edges[j].Together })
	return nodes, edges
}

// avatarOf returns the person's profile face, or their best-quality face when none is set
// or its photo is not in the local library (trashed, hidden album, …); caller holds e.mu.
// The fallback is only shown, never written to Ente.
func (e *faceEngine) avatarOf(id string) string {
	e.people.mu.Lock()
	g := e.people.get(id)
	e.people.mu.Unlock()
	if g != nil && g.AvatarFaceID() != "" && e.all[g.AvatarFaceID()] != nil {
		return g.AvatarFaceID()
	}
	pm := e.persons[id]
	if pm == nil {
		return ""
	}
	best := ""
	for _, f := range pm.faces {
		if ref := e.all[f]; ref != nil && (best == "" || ref.quality() > e.all[best].quality()) {
			best = f
		}
	}
	return best
}

// facesReady locks e.mu if the faces are built; otherwise it answers 409 and returns false.
func (s *server) facesReady(w http.ResponseWriter) bool {
	s.ensureFaces(false)
	building, _ := s.facesStatus.get()
	if s.lib.getProgress().Phase != "ready" || building || !s.faces.mu.TryLock() {
		writeErr(w, http.StatusConflict, errors.New("faces are not ready yet"))
		return false
	}
	if !s.faces.built {
		s.faces.mu.Unlock()
		writeErr(w, http.StatusConflict, errors.New("faces are not ready yet"))
		return false
	}
	return true
}

func (s *server) peopleGraph(w http.ResponseWriter, r *http.Request) {
	if !s.facesReady(w) {
		return
	}
	defer s.faces.mu.Unlock()
	nodes, edges := s.faces.peopleGraph()
	writeJSON(w, map[string]any{"nodes": nodes, "edges": edges})
}

// peopleTogether lists the photos showing both ?a= and ?b=, newest first.
func (s *server) peopleTogether(w http.ResponseWriter, r *http.Request) {
	if !s.facesReady(w) {
		return
	}
	defer s.faces.mu.Unlock()
	a, b := r.URL.Query().Get("a"), r.URL.Query().Get("b")
	files := s.faces.personFiles()
	if files[a] == nil || files[b] == nil {
		writeErr(w, 404, errUnknownPerson)
		return
	}
	type fileView struct {
		ID           int64  `json:"id"`
		Title        string `json:"title"`
		CreationTime int64  `json:"creationTime"`
	}
	out := []fileView{}
	for f := range files[a] {
		if !files[b][f] {
			continue
		}
		if p := s.lib.get(f); p != nil {
			out = append(out, fileView{ID: p.ID, Title: p.Title, CreationTime: p.CreationTime})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreationTime > out[j].CreationTime })
	writeJSON(w, map[string]any{"files": out})
}
