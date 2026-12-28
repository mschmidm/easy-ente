package main

import "testing"

func TestCacheRoundTrip(t *testing.T) {
	api := newAPIClient("ente.example.com/api/")
	if api.endpoint != "https://ente.example.com/api" {
		t.Fatalf("endpoint %q", api.endpoint)
	}
	l := &library{api: api, dir: t.TempDir(), userID: 7}
	l.photos = map[int64]*photo{1: {ID: 1, Title: "a.jpg", Key: []byte{1, 2}, Embedding: []float32{0.5, 0.5}, Collections: map[int64]bool{3: true}}}
	l.collections = map[int64]*cachedCollection{3: {ID: 3, Name: "Album", SinceTime: 99}}
	l.save()
	l2 := &library{api: api, dir: l.dir}
	l2.load(&account{UserID: 7})
	p := l2.photos[1]
	if p == nil || p.Title != "a.jpg" || len(p.Embedding) != 2 || !p.Collections[3] || l2.collections[3].SinceTime != 99 {
		t.Fatalf("bad round trip: %+v %+v", p, l2.collections[3])
	}
	if l2.getProgress().Phase != "ready" {
		t.Fatalf("phase %q", l2.getProgress().Phase)
	}
	l3 := &library{api: api, dir: l.dir}
	l3.load(&account{UserID: 8}) // other account must not see the cache
	if len(l3.photos) != 0 {
		t.Fatal("cache leaked across accounts")
	}
}
