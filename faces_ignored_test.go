package main

import (
	"context"
	"fmt"
	"testing"
)

// An ignored cluster that looks like a known person ranks first, and assigning it un-ignores it.
func TestIgnoredReview(t *testing.T) {
	const dim = 8
	emb := func(axis int, wobble float32) []float32 {
		v := make([]float32, dim)
		v[axis] = 1
		v[(axis+1)%dim] = wobble
		c := make([]float64, dim)
		for i, x := range v {
			c[i] = float64(x)
		}
		return normalize(c)
	}
	lib := &library{photos: map[int64]*photo{}}
	addFace := func(fileID int64, axis int, wobble, blur float32) string {
		id := fmt.Sprintf("%d_1_1_2_2", fileID)
		lib.photos[fileID] = &photo{ID: fileID, CreationTime: fileID, Faces: []face{{ID: id, Score: 0.9, Blur: blur, Embedding: emb(axis, wobble)}}}
		return id
	}
	anna := addFace(1, 0, 0, 100)
	annaIgnored := addFace(2, 0, 0.1, 100)
	annaBlurry := addFace(3, 0, 0.1, 20)
	stranger := addFace(4, 4, 0, 100)

	ps := &peopleStore{groups: map[string]*cgroup{}}
	ctx := context.Background()
	p := &cgroup{}
	p.normalizeFields()
	p.set("name", "Anna")
	p.set("assigned", []faceCluster{{ID: "cluster_a", Faces: []string{anna}}})
	_ = ps.write(ctx, p)
	_ = ps.write(ctx, hiddenGroup([][]string{{stranger}, {annaIgnored, annaBlurry}}))

	e := &faceEngine{lib: lib, people: ps}
	e.mu.Lock()
	e.build()
	flt := rowFilter{minFaces: 1, minBlur: 10, minScore: 0.8}
	total, rows := e.ignoredRowsPage(flt, "confidence", 0, 10)
	if total != 2 || len(rows[0].Suggestions) == 0 || rows[0].Suggestions[0].PersonID != p.ID || rows[0].FaceCount != 2 {
		t.Fatalf("anna's ignored cluster should rank first with a suggestion: %+v", rows)
	}
	sharp := flt
	sharp.minBlur = 50
	if _, rows := e.ignoredRowsPage(sharp, "confidence", 0, 10); rows[0].FaceCount != 1 {
		t.Fatalf("sharpness filter not applied: %+v", rows[0])
	}
	key := rows[0].Key
	e.mu.Unlock()

	if _, err := e.assign(ctx, nil, []string{annaIgnored, annaBlurry}, p.ID); err != nil {
		t.Fatal(err)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if v := e.rowByKey(key); v != nil {
		t.Fatalf("assigned cluster still listed as ignored: %+v", v)
	}
	if total, _ := e.ignoredRowsPage(flt, "confidence", 0, 10); total != 1 {
		t.Fatalf("only the stranger should stay ignored, got %d", total)
	}
	if n := len(e.persons[p.ID].faces); n != 3 {
		t.Fatalf("anna should have 3 faces, has %d", n)
	}
}
