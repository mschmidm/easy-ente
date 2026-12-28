package main

import "testing"

func TestAvatarFallsBackWhenPhotoMissing(t *testing.T) {
	g := &cgroup{ID: "cgroup_a"}
	g.normalizeFields()
	g.set("avatarFaceID", "99_1") // photo 99 is not in the library (e.g. trashed)
	e := &faceEngine{
		people: &peopleStore{groups: map[string]*cgroup{g.ID: g}},
		all: map[string]*faceRef{
			"1_1": {f: &face{ID: "1_1", Score: 0.9, Blur: 20}, photo: &photo{ID: 1}},
			"2_1": {f: &face{ID: "2_1", Score: 0.9, Blur: 500}, photo: &photo{ID: 2}},
		},
		persons: map[string]*personModel{g.ID: {id: g.ID, faces: []string{"1_1", "2_1"}}},
	}
	if got := e.avatarOf(g.ID); got != "2_1" {
		t.Errorf("missing avatar photo: got %q, want best face 2_1", got)
	}
	g.set("avatarFaceID", "1_1")
	if got := e.avatarOf(g.ID); got != "1_1" {
		t.Errorf("chosen avatar: got %q, want 1_1", got)
	}
}
