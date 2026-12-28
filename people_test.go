package main

import (
	"encoding/json"
	"testing"
)

func TestCgroupRoundTrip(t *testing.T) {
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i)
	}
	src := `{"name":"Anna","assigned":[{"id":"cluster_a","faces":["1_1","2_2"]},null],"isHidden":false,"birthDate":"2001-02-03","userID":7}`
	g := &cgroup{ID: "cgroup_x", Raw: map[string]json.RawMessage{}}
	if err := json.Unmarshal([]byte(src), &g.Raw); err != nil {
		t.Fatal(err)
	}
	removeFromPerson(g, []string{"1_1"}, true)
	g.normalizeFields()
	js, _ := json.Marshal(g.Raw)
	ct, hdr, err := encryptBlob(gzipBytes(js), key)
	if err != nil {
		t.Fatal(err)
	}
	s := &peopleStore{key: key}
	back, err := s.decode("cgroup_x", 1, b64enc(ct), b64enc(hdr))
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	raw, _ := json.Marshal(back.Raw)
	_ = json.Unmarshal(raw, &out)
	for _, k := range []string{"name", "assigned", "rejectedFaceIDs", "isHidden", "isPinned", "hideFromMemories", "manuallyAssigned", "avatarFaceID", "birthDate", "userID"} {
		if _, ok := out[k]; !ok {
			t.Errorf("missing field %s in %s", k, raw)
		}
	}
	if out["birthDate"] != "2001-02-03" {
		t.Errorf("unknown field not preserved: %v", out["birthDate"])
	}
	if a := back.Assigned(); len(a) != 1 || len(a[0].Faces) != 1 || a[0].Faces[0] != "2_2" {
		t.Errorf("assigned wrong: %+v", a)
	}
	if r := back.Rejected(); len(r) != 1 || r[0] != "1_1" {
		t.Errorf("rejected wrong: %v", r)
	}
	if m := manualFiles(back); len(m) != 1 || m[0] != 1 {
		t.Errorf("manuallyAssigned wrong: %v", m)
	}
	if _, isBool := out["isHidden"].(bool); !isBool {
		t.Error("isHidden must be a boolean for the web app")
	}
}

func TestClusterIDFormat(t *testing.T) {
	id := newClusterID()
	if len(id) != len("cluster_")+22 || id[:8] != "cluster_" {
		t.Fatalf("bad cluster id %q", id)
	}
	if fileIDOfFace("12345_01234_23456_45678_67890") != 12345 {
		t.Fatal("fileIDOfFace")
	}
}
