package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

// peopleServer is an Ente server that stores people, or refuses the methods in refuse.
func peopleServer(t *testing.T, refuse map[string]bool) *apiClient {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet:
			_, _ = w.Write([]byte(`{"diff":[]}`))
		case refuse[r.Method]:
			w.WriteHeader(http.StatusBadRequest)
		default:
			var body struct{ ID string }
			_ = readJSON(r, &body)
			writeJSON(w, entityResponse{ID: body.ID, UpdatedAt: 1})
		}
	}))
	t.Cleanup(srv.Close)
	return newAPIClient(srv.URL)
}

func undoEngine(t *testing.T, refuse map[string]bool) *faceEngine {
	ps := &peopleStore{api: peopleServer(t, refuse), key: make([]byte, 32), groups: map[string]*cgroup{}}
	add := func(id, name string, g *cgroup) {
		g.ID = id
		g.normalizeFields()
		g.set("name", name)
		ps.groups[id] = g
	}
	add("anna", "Anna", &cgroup{})
	add("ben", "Ben", &cgroup{})
	add("ignored", "", hiddenGroup([][]string{{"3_1_1_2_2"}}))
	e := &faceEngine{lib: &library{photos: map[int64]*photo{}}, people: ps}
	e.mu.Lock()
	e.build()
	e.mu.Unlock()
	return e
}

func facesOf(e *faceEngine, id string) []string {
	var faces []string
	for _, c := range e.people.groups[id].Assigned() {
		faces = append(faces, c.Faces...)
	}
	return faces
}

// Undo after a change that could not be saved must take back the one before it.
func TestFailedChangeLeavesNothingToUndo(t *testing.T) {
	ctx, refuse := context.Background(), map[string]bool{}
	e := undoEngine(t, refuse)
	first, err := e.assign(ctx, nil, []string{"1_1_1_2_2"}, "anna")
	if err != nil {
		t.Fatal(err)
	}
	refuse[http.MethodPut] = true
	if u, err := e.assign(ctx, nil, []string{"2_1_1_2_2"}, "ben"); err == nil || u != nil {
		t.Fatalf("refused change: undo entry %+v, error %v", u, err)
	}
	refuse[http.MethodPut] = false
	if _, _, err := e.undoLast(ctx, nil, first.id); err != nil {
		t.Fatal(err)
	}
	if got := facesOf(e, "anna"); len(got) != 0 {
		t.Errorf("anna still has %v", got)
	}
}

// Assigning an ignored face saves the person, then deletes the ignored entry. If only the first
// step works, the change must still be undoable.
func TestPartlySavedChangeCanBeUndone(t *testing.T) {
	ctx, refuse := context.Background(), map[string]bool{http.MethodDelete: true}
	e := undoEngine(t, refuse)
	u, err := e.assign(ctx, nil, []string{"3_1_1_2_2"}, "anna")
	if err == nil || u == nil {
		t.Fatalf("undo entry %+v, error %v; want both", u, err)
	}
	if got := facesOf(e, "anna"); !reflect.DeepEqual(got, []string{"3_1_1_2_2"}) {
		t.Fatalf("anna has %v", got)
	}
	if _, _, err := e.undoLast(ctx, nil, u.id); err != nil {
		t.Fatal(err)
	}
	if got := facesOf(e, "anna"); len(got) != 0 {
		t.Errorf("anna still has %v", got)
	}
}

// Two undos are sent, the first one fails: the second must not take back a different change.
func TestUndoOnlyTouchesTheChangeItNames(t *testing.T) {
	ctx, refuse := context.Background(), map[string]bool{}
	e := undoEngine(t, refuse)
	older, _ := e.assign(ctx, nil, []string{"1_1_1_2_2"}, "anna")
	newer, _ := e.assign(ctx, nil, []string{"2_1_1_2_2"}, "ben")
	refuse[http.MethodPut] = true
	if _, _, err := e.undoLast(ctx, nil, newer.id); err == nil {
		t.Fatal("refused undo reported success")
	}
	refuse[http.MethodPut] = false
	if _, _, err := e.undoLast(ctx, nil, older.id); err == nil {
		t.Error("undid the newer change although the older one was meant")
	}
	if got := facesOf(e, "ben"); len(got) != 1 {
		t.Errorf("ben has %v, want his face untouched", got)
	}
	for _, id := range []int{newer.id, older.id} {
		if _, _, err := e.undoLast(ctx, nil, id); err != nil {
			t.Errorf("retry: %v", err)
		}
	}
}
