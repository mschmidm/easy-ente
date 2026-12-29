package app

import (
	"context"
	"fmt"
	"testing"
)

// Faces recognised as a named person are in no group. They must stay out of the way when something
// else changes, and come back only when they no longer belong to that person.
func TestRecognisedFacesDontComeBackAsGroups(t *testing.T) {
	ctx := context.Background()
	lib := &library{photos: map[int64]*photo{}}
	addFace := func(fileID int64, axis int, wobble float64) string {
		v := make([]float64, 8)
		v[axis], v[axis+1] = 1, wobble
		id := fmt.Sprintf("%d_1_1_2_2", fileID)
		lib.photos[fileID] = &photo{ID: fileID, CreationTime: fileID, Faces: []face{{ID: id, Score: 0.9, Blur: 100, Embedding: normalize(v)}}}
		return id
	}
	named, recognised := addFace(1, 0, 0), addFace(2, 0, 0.1)
	other, stranger := addFace(3, 2, 0), addFace(4, 4, 0)

	ps := &peopleStore{groups: map[string]*cgroup{}}
	anna := &cgroup{}
	anna.normalizeFields()
	anna.set("name", "Anna")
	anna.set("assigned", []faceCluster{{ID: "cluster_a", Faces: []string{named}}})
	_ = ps.write(ctx, anna)
	e := &faceEngine{lib: lib, people: ps}
	e.mu.Lock()
	e.build()
	e.mu.Unlock()

	check := func(step string, wantRows int, wantBack bool) {
		t.Helper()
		if back := e.faceRow[recognised] != ""; len(e.rows) != wantRows || back != wantBack {
			t.Errorf("%s: %d groups, recognised face in a group: %v; want %d, %v", step, len(e.rows), back, wantRows, wantBack)
		}
	}
	must := func(_ any, err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	undo := func() {
		t.Helper()
		_, _, err := e.undoLast(ctx, nil, 0)
		must(nil, err)
	}
	check("at the start", 2, false)

	_, ben, err := e.newPerson(ctx, nil, []string{other}, "Ben")
	must(nil, err)
	check("someone else named", 1, false)
	must(e.merge(ctx, nil, anna.ID, ben))
	check("Anna merged into Ben", 1, false)
	undo()
	check("merge undone", 1, false)

	var annaNow string // undoing a merge creates the person anew
	for id, p := range e.persons {
		if p.name == "Anna" {
			annaNow = id
		}
	}
	must(e.removeFaces(ctx, nil, annaNow, []string{named}))
	check("Anna's only photo removed", 2, true)
	undo()
	check("removal undone", 1, false)
	must(e.reject(ctx, nil, []string{recognised}, annaNow))
	check("not Anna after all", 2, true)
	undo()
	must(e.ignore(ctx, nil, []string{stranger}))
	check("stranger ignored", 0, false)
}
