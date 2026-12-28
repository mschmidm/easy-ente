package main

// People ("cgroup" user entities), compatible with the official web and mobile apps.
// Spec: web/packages/new/photos/services/user-entity and
// mobile/apps/photos/lib/services/machine_learning/face_ml/person.

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"sync"
	"time"

	"golang.org/x/crypto/nacl/secretbox"
)

const nanoAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

// newClusterID matches web/mobile: "cluster_" + nanoid(22).
func newClusterID() string {
	b := make([]byte, 22)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	for i := range b {
		b[i] = nanoAlphabet[int(b[i])%len(nanoAlphabet)]
	}
	return "cluster_" + string(b)
}

// fileIDOfFace parses "<fileID>_<x1>_<y1>_<x2>_<y2>".
func fileIDOfFace(faceID string) int64 {
	for i := 0; i < len(faceID); i++ {
		if faceID[i] == '_' {
			id, _ := strconv.ParseInt(faceID[:i], 10, 64)
			return id
		}
	}
	return 0
}

type faceCluster struct {
	ID    string   `json:"id"`
	Faces []string `json:"faces"`
}

// cgroup keeps the decrypted JSON verbatim so unknown fields survive rewrites.
type cgroup struct {
	ID        string
	UpdatedAt int64
	Raw       map[string]json.RawMessage
}

func (g *cgroup) str(key string) string {
	var s string
	_ = json.Unmarshal(g.Raw[key], &s)
	return s
}

func (g *cgroup) boolean(key string) bool {
	var b bool
	_ = json.Unmarshal(g.Raw[key], &b)
	return b
}

func (g *cgroup) Name() string         { return g.str("name") }
func (g *cgroup) AvatarFaceID() string { return g.str("avatarFaceID") }

// Hidden follows mobile's isIgnored: hidden flag, or no/placeholder name.
func (g *cgroup) Hidden() bool {
	n := g.Name()
	return g.boolean("isHidden") || n == "" || n == "(hidden)" || n == "(ignored)"
}

func (g *cgroup) Assigned() []faceCluster {
	var a []*faceCluster
	_ = json.Unmarshal(g.Raw["assigned"], &a)
	out := make([]faceCluster, 0, len(a))
	for _, c := range a {
		if c != nil {
			out = append(out, *c)
		}
	}
	return out
}

func (g *cgroup) Rejected() []string {
	var r []string
	_ = json.Unmarshal(g.Raw["rejectedFaceIDs"], &r)
	return r
}

func (g *cgroup) set(key string, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	g.Raw[key] = b
}

func (g *cgroup) clone() *cgroup {
	c := &cgroup{ID: g.ID, UpdatedAt: g.UpdatedAt, Raw: make(map[string]json.RawMessage, len(g.Raw))}
	for k, v := range g.Raw {
		c.Raw[k] = append(json.RawMessage(nil), v...)
	}
	return c
}

// normalizeFields writes every field both apps expect, with explicit types.
func (g *cgroup) normalizeFields() {
	if g.Raw == nil {
		g.Raw = map[string]json.RawMessage{}
	}
	g.set("name", g.Name())
	g.set("assigned", g.Assigned())
	rej := g.Rejected()
	if rej == nil {
		rej = []string{}
	}
	g.set("rejectedFaceIDs", rej)
	for _, k := range []string{"isHidden", "isPinned", "hideFromMemories"} {
		g.set(k, g.boolean(k))
	}
	if _, ok := g.Raw["manuallyAssigned"]; !ok {
		g.set("manuallyAssigned", []int64{})
	}
	if _, ok := g.Raw["avatarFaceID"]; !ok {
		g.Raw["avatarFaceID"] = json.RawMessage("null")
	}
}

type peopleCache struct {
	Version   int
	SinceTime int64
	EncKey    string // entity key, still encrypted with the master key
	EncHeader string
	Groups    map[string]*cgroup
}

// peopleStore syncs cgroups and writes changes. Without an API (demo mode) changes stay local.
type peopleStore struct {
	api *apiClient

	mu        sync.Mutex
	key       []byte
	encKey    string
	encHeader string
	sinceTime int64
	groups    map[string]*cgroup
	localSeq  int
}

// get returns a cgroup; caller holds s.mu.
func (s *peopleStore) get(id string) *cgroup { return s.groups[id] }

// all returns all cgroups; caller holds s.mu.
func (s *peopleStore) all() map[string]*cgroup { return s.groups }

// --- API helpers ---

func (c *apiClient) put(ctx context.Context, path string, body, out any) error {
	return c.do(ctx, http.MethodPut, c.endpoint+path, body, out)
}

func (c *apiClient) del(ctx context.Context, path string, q url.Values) error {
	return c.do(ctx, http.MethodDelete, c.endpoint+path+"?"+q.Encode(), nil, nil)
}

func secretBoxSeal(msg, key []byte) (ct, nonce []byte) {
	var n [24]byte
	var k [32]byte
	if _, err := rand.Read(n[:]); err != nil {
		panic(err)
	}
	copy(k[:], key)
	return secretbox.Seal(nil, msg, &n, &k), n[:]
}

func encryptBlob(data, key []byte) (ct, header []byte, err error) {
	enc, header, err := NewEncryptor(key)
	if err != nil {
		return nil, nil, err
	}
	ct, err = enc.Push(data, TagFinal)
	return ct, header, err
}

// ensureKey loads (or on first use creates) the cgroup entity key.
func (s *peopleStore) ensureKey(ctx context.Context, masterKey []byte) error {
	if s.key != nil {
		return nil
	}
	if s.encKey != "" {
		if k, err := secretBoxOpen(b64(s.encKey), b64(s.encHeader), masterKey); err == nil {
			s.key = k
			return nil
		}
	}
	var res struct {
		EncryptedKey string `json:"encryptedKey"`
		Header       string `json:"header"`
	}
	err := s.api.get(ctx, "/user-entity/key", url.Values{"type": {"cgroup"}}, &res)
	var ae *apiError
	if errors.As(err, &ae) && ae.Status == http.StatusNotFound {
		// No people yet: create the key like the apps do.
		k := make([]byte, 32)
		if _, err := rand.Read(k); err != nil {
			return err
		}
		ct, nonce := secretBoxSeal(k, masterKey)
		body := map[string]string{"type": "cgroup", "encryptedKey": b64enc(ct), "header": b64enc(nonce)}
		err := s.api.post(ctx, "/user-entity/key/ensure", body, &res)
		if errors.As(err, &ae) && ae.Status == http.StatusNotFound {
			// Older museums: create, then read back whatever key is stored.
			if err = s.api.post(ctx, "/user-entity/key", body, nil); err == nil {
				err = s.api.get(ctx, "/user-entity/key", url.Values{"type": {"cgroup"}}, &res)
			}
		}
		if err != nil {
			return fmt.Errorf("creating people key: %w", err)
		}
	} else if err != nil {
		return fmt.Errorf("fetching people key: %w", err)
	}
	k, err := secretBoxOpen(b64(res.EncryptedKey), b64(res.Header), masterKey)
	if err != nil {
		return fmt.Errorf("decrypting people key: %w", err)
	}
	s.key, s.encKey, s.encHeader = k, res.EncryptedKey, res.Header
	return nil
}

func gunzipBytes(b []byte) ([]byte, error) {
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	return io.ReadAll(zr)
}

func gzipBytes(b []byte) []byte {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	_, _ = zw.Write(b)
	_ = zw.Close()
	return buf.Bytes()
}

// pull fetches changed cgroups since the last pull; caller holds s.mu.
func (s *peopleStore) pull(ctx context.Context, masterKey []byte) error {
	if err := s.ensureKey(ctx, masterKey); err != nil {
		return err
	}
	if s.groups == nil {
		s.groups = map[string]*cgroup{}
	}
	for {
		var res struct {
			Diff []struct {
				ID            string  `json:"id"`
				EncryptedData *string `json:"encryptedData"`
				Header        *string `json:"header"`
				IsDeleted     bool    `json:"isDeleted"`
				UpdatedAt     int64   `json:"updatedAt"`
			} `json:"diff"`
		}
		q := url.Values{"type": {"cgroup"}, "sinceTime": {strconv.FormatInt(s.sinceTime, 10)}, "limit": {"500"}}
		if err := s.api.get(ctx, "/user-entity/entity/diff", q, &res); err != nil {
			return fmt.Errorf("fetching people: %w", err)
		}
		if len(res.Diff) == 0 {
			return nil
		}
		for _, e := range res.Diff {
			s.sinceTime = max(s.sinceTime, e.UpdatedAt)
			if e.IsDeleted || e.EncryptedData == nil || e.Header == nil {
				delete(s.groups, e.ID)
				continue
			}
			g, err := s.decode(e.ID, e.UpdatedAt, *e.EncryptedData, *e.Header)
			if err != nil {
				return fmt.Errorf("decrypting person %s: %w", e.ID, err)
			}
			s.groups[e.ID] = g
		}
	}
}

func (s *peopleStore) decode(id string, updatedAt int64, data, header string) (*cgroup, error) {
	raw, err := decryptBlob(b64(data), b64(header), s.key)
	if err != nil {
		return nil, err
	}
	js, err := gunzipBytes(raw)
	if err != nil {
		return nil, err
	}
	g := &cgroup{ID: id, UpdatedAt: updatedAt, Raw: map[string]json.RawMessage{}}
	if err := json.Unmarshal(js, &g.Raw); err != nil {
		return nil, err
	}
	return g, nil
}

type entityResponse struct {
	ID        string `json:"id"`
	UpdatedAt int64  `json:"updatedAt"`
}

// write creates (ID == "") or updates a cgroup; caller holds s.mu.
func (s *peopleStore) write(ctx context.Context, g *cgroup) error {
	g.normalizeFields()
	if s.api == nil {
		// Demo mode: keep the change locally.
		if g.ID == "" {
			s.localSeq++
			g.ID = fmt.Sprintf("local_%d", s.localSeq)
		}
		g.UpdatedAt = time.Now().UnixMicro()
		s.groups[g.ID] = g
		return nil
	}
	return s.writeRemote(ctx, g)
}

// writeRemote sends a cgroup to the server; caller holds s.mu.
func (s *peopleStore) writeRemote(ctx context.Context, g *cgroup) error {
	g.normalizeFields()
	js, err := json.Marshal(g.Raw)
	if err != nil {
		return err
	}
	ct, header, err := encryptBlob(gzipBytes(js), s.key)
	if err != nil {
		return err
	}
	body := map[string]any{"type": "cgroup", "encryptedData": b64enc(ct), "header": b64enc(header)}
	var res entityResponse
	if g.ID == "" {
		err = s.api.post(ctx, "/user-entity/entity", body, &res)
	} else {
		body["id"] = g.ID
		err = s.api.put(ctx, "/user-entity/entity", body, &res)
	}
	if err != nil {
		return fmt.Errorf("saving person: %w", err)
	}
	g.ID = res.ID
	g.UpdatedAt = res.UpdatedAt
	s.groups[g.ID] = g
	return nil
}

// remove deletes a cgroup; caller holds s.mu.
func (s *peopleStore) remove(ctx context.Context, id string) error {
	if s.api == nil {
		delete(s.groups, id)
		return nil
	}
	if err := s.api.del(ctx, "/user-entity/entity", url.Values{"id": {id}}); err != nil {
		return fmt.Errorf("deleting person: %w", err)
	}
	delete(s.groups, id)
	return nil
}

// --- Views derived from the cgroups ---

type personView struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Hidden    bool     `json:"hidden"`
	FaceCount int      `json:"faceCount"`
	Avatar    string   `json:"avatarFaceID"`
	faces     []string // assigned, not rejected
}

// snapshot returns people plus face→person and person→rejected maps.
// A face in several cgroups goes to the most recently updated one, as on web.
func (s *peopleStore) snapshot() ([]*personView, map[string]string, map[string]map[string]bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	merged := s.all()
	groups := make([]*cgroup, 0, len(merged))
	for _, g := range merged {
		groups = append(groups, g)
	}
	sort.Slice(groups, func(i, j int) bool { return groups[i].UpdatedAt > groups[j].UpdatedAt })
	faceToPerson := map[string]string{}
	rejected := map[string]map[string]bool{}
	var people []*personView
	for _, g := range groups {
		rej := map[string]bool{}
		for _, f := range g.Rejected() {
			rej[f] = true
		}
		rejected[g.ID] = rej
		pv := &personView{ID: g.ID, Name: g.Name(), Hidden: g.Hidden(), Avatar: g.AvatarFaceID()}
		for _, c := range g.Assigned() {
			for _, f := range c.Faces {
				if rej[f] {
					continue
				}
				if _, taken := faceToPerson[f]; taken {
					continue
				}
				faceToPerson[f] = g.ID
				pv.faces = append(pv.faces, f)
			}
		}
		pv.FaceCount = len(pv.faces)
		people = append(people, pv)
	}
	return people, faceToPerson, rejected
}

// --- Persistence ---

func (s *peopleStore) cacheData() peopleCache {
	s.mu.Lock()
	defer s.mu.Unlock()
	return peopleCache{Version: 1, SinceTime: s.sinceTime, EncKey: s.encKey, EncHeader: s.encHeader, Groups: s.groups}
}

func (s *peopleStore) restore(c *peopleCache) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c == nil || c.Version != 1 {
		return
	}
	s.sinceTime, s.encKey, s.encHeader, s.groups = c.SinceTime, c.EncKey, c.EncHeader, c.Groups
}
