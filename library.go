package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/gob"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync"
	"time"
)

const (
	fileTypeImage = 0
	fileTypeVideo = 1
	fileTypeLive  = 2

	visibilityHidden = 2

	cacheVersion = 1
)

// photo fields tagged json:"-" are only kept locally (cache) and never sent to the page.
type photo struct {
	ID           int64    `json:"id"`
	CollectionID int64    `json:"collectionID"` // an owned collection containing the file, for trashing
	Albums       []string `json:"albums"`
	Title        string   `json:"title"`
	CreationTime int64    `json:"creationTime"` // microseconds
	FileType     int      `json:"fileType"`
	Size         int64    `json:"size"`
	Width        int      `json:"width,omitempty"`
	Height       int      `json:"height,omitempty"`
	Favorite     bool     `json:"favorite"`

	Collections map[int64]bool `json:"-"`
	Key         []byte         `json:"-"`
	ThumbHeader []byte         `json:"-"`
	FileHeader  []byte         `json:"-"`
	Embedding   []float32      `json:"-"`
	// NoMLData marks files the server had no CLIP data for at the last check.
	NoMLData bool `json:"-"`
	// MLParsed is the mlParseVersion the ML data was last read with.
	MLParsed int    `json:"-"`
	Faces    []face `json:"-"`
}

// Bump when more of the ML data is read, so cached photos are fetched again once.
const mlParseVersion = 3

// face is one detected face from Ente's face index (box relative to the image, 0..1).
type face struct {
	ID        string
	X, Y      float32
	W, H      float32
	Score     float32
	Blur      float32
	Bad       bool // web's isBadFace: blurry, low score or sideways (stricter clustering threshold)
	Embedding []float32
}

type point struct{ X, Y float64 }

// sidewaysFace ports web/packages/new/photos/services/ml/face.ts faceDirection.
func sidewaysFace(l []point) bool {
	if len(l) < 5 {
		return false
	}
	le, re, nose, lm, rm := l[0], l[1], l[2], l[3], l[4]
	eyeDX := math.Abs(re.X - le.X)
	eyeDY := math.Abs(re.Y - le.Y)
	mouthDY := math.Abs(rm.Y - lm.Y)
	upright := math.Max(le.Y, re.Y)+0.5*eyeDY < nose.Y && nose.Y+0.5*mouthDY < math.Min(lm.Y, rm.Y)
	outLeft := nose.X < math.Min(le.X, re.X) && nose.X < math.Min(lm.X, rm.X)
	outRight := nose.X > math.Max(le.X, re.X) && nose.X > math.Max(lm.X, rm.X)
	closeLeft := math.Abs(nose.X-le.X) < 0.2*eyeDX
	closeRight := math.Abs(nose.X-re.X) < 0.2*eyeDX
	return outLeft || outRight || (upright && (closeLeft || closeRight))
}

type cachedCollection struct {
	ID        int64
	Name      string
	Type      string
	Key       []byte
	SinceTime int64 // file diff position
	Updated   int64 // collection updationTime at last sync
}

type libraryCache struct {
	Version     int
	Endpoint    string
	UserID      int64
	Collections map[int64]*cachedCollection
	Photos      map[int64]*photo
}

type progress struct {
	Phase   string `json:"phase"` // idle, collections, files, embeddings, ready, error
	Done    int    `json:"done"`
	Total   int    `json:"total"`
	Message string `json:"message"`
}

type library struct {
	api    *apiClient
	dir    string // cache dir for the current account, "" = no persistence
	userID int64

	mu          sync.RWMutex
	photos      map[int64]*photo
	collections map[int64]*cachedCollection
	progress    progress
	saveMu      sync.Mutex
}

func (l *library) setProgress(p progress) {
	l.mu.Lock()
	l.progress = p
	l.mu.Unlock()
}

func (l *library) getProgress() progress {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.progress
}

func (l *library) get(id int64) *photo {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.photos[id]
}

func (l *library) remove(ids []int64) {
	l.mu.Lock()
	for _, id := range ids {
		delete(l.photos, id)
	}
	l.mu.Unlock()
	l.save()
}

// --- Persistence ---

func (l *library) cachePath() string { return filepath.Join(l.dir, "library.gob") }

// load reads the cache for this account; a missing or incompatible cache just means a full sync.
func (l *library) load(acc *account) {
	l.userID = acc.UserID
	l.photos, l.collections = map[int64]*photo{}, map[int64]*cachedCollection{}
	if l.dir == "" {
		return
	}
	f, err := os.Open(l.cachePath())
	if err != nil {
		return
	}
	defer f.Close()
	var c libraryCache
	if err := gob.NewDecoder(f).Decode(&c); err != nil {
		log.Printf("ignoring unreadable cache: %v", err)
		return
	}
	if c.Version != cacheVersion || c.UserID != acc.UserID || c.Endpoint != l.api.endpoint {
		return
	}
	l.mu.Lock()
	l.photos, l.collections = c.Photos, c.Collections
	withEmb := 0
	for _, p := range l.photos {
		if p.Embedding != nil {
			withEmb++
		}
	}
	l.progress = progress{Phase: "ready", Done: withEmb, Total: len(l.photos),
		Message: fmt.Sprintf("%d photos from cache, %d with CLIP embedding", len(l.photos), withEmb)}
	l.mu.Unlock()
	log.Printf("loaded cache: %d photos, %d with embeddings", len(c.Photos), withEmb)
}

func (l *library) save() {
	if l.dir == "" {
		return
	}
	l.saveMu.Lock()
	defer l.saveMu.Unlock()
	l.mu.RLock()
	c := libraryCache{Version: cacheVersion, Endpoint: l.api.endpoint, Photos: l.photos, Collections: l.collections}
	if l.photos == nil {
		l.mu.RUnlock()
		return
	}
	err := func() error {
		if err := os.MkdirAll(l.dir, 0o700); err != nil {
			return err
		}
		tmp := l.cachePath() + ".tmp"
		f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		c.UserID = l.userID
		if err := gob.NewEncoder(f).Encode(&c); err != nil {
			f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		return os.Rename(tmp, l.cachePath())
	}()
	l.mu.RUnlock()
	if err != nil {
		log.Printf("saving cache: %v", err)
	}
}

// --- Sync ---

func (l *library) sync(ctx context.Context, acc *account) error {
	err := l.doSync(ctx, acc)
	if err != nil {
		log.Printf("sync failed: %v", err)
		l.mu.Lock()
		if len(l.photos) > 0 {
			// Keep working with the cached library; just report the failed refresh.
			l.progress = progress{Phase: "ready", Done: l.progress.Done, Total: len(l.photos),
				Message: fmt.Sprintf("Aktualisierung fehlgeschlagen (%v) – zeige Cache", err)}
		} else {
			l.progress = progress{Phase: "error", Message: err.Error()}
		}
		l.mu.Unlock()
	}
	return err
}

func (l *library) doSync(ctx context.Context, acc *account) error {
	cached := l.getProgress().Phase == "ready"
	report := func(p progress) {
		// With a cache the UI stays usable; progress is shown as a status line only.
		if cached {
			p.Message = "Aktualisiere im Hintergrund: " + p.Message
			l.mu.Lock()
			l.progress.Message = p.Message
			l.mu.Unlock()
			return
		}
		l.setProgress(p)
	}

	report(progress{Phase: "collections", Message: "Loading albums"})
	var cres struct {
		Collections []collection `json:"collections"`
	}
	if err := l.api.get(ctx, "/collections/v2", url.Values{"sinceTime": {"0"}}, &cres); err != nil {
		return fmt.Errorf("fetching collections: %w", err)
	}

	// Work on copies so the UI keeps a consistent view until the sync is done.
	l.mu.RLock()
	photos := make(map[int64]*photo, len(l.photos))
	for id, p := range l.photos {
		cp := *p
		cp.Collections = make(map[int64]bool, len(p.Collections))
		for k := range p.Collections {
			cp.Collections[k] = true
		}
		photos[id] = &cp
	}
	collections := make(map[int64]*cachedCollection, len(l.collections))
	for id, c := range l.collections {
		cp := *c
		collections[id] = &cp
	}
	l.mu.RUnlock()

	dropCollection := func(id int64) {
		delete(collections, id)
		for pid, p := range photos {
			if p.Collections[id] {
				delete(p.Collections, id)
				if len(p.Collections) == 0 {
					delete(photos, pid)
				}
			}
		}
	}

	var toSync []*cachedCollection
	seen := map[int64]bool{}
	for _, c := range cres.Collections {
		if c.Owner.ID != acc.UserID {
			continue
		}
		seen[c.ID] = true
		if c.IsDeleted {
			dropCollection(c.ID)
			continue
		}
		cc := collections[c.ID]
		if cc != nil && cc.Updated == c.UpdationTime {
			continue // unchanged since the last sync
		}
		key, err := secretBoxOpen(b64(c.EncryptedKey), b64(c.KeyDecryptionNonce), acc.MasterKey)
		if err != nil {
			return fmt.Errorf("decrypting key of collection %d: %w", c.ID, err)
		}
		name := c.Name
		if c.EncryptedName != "" {
			if n, err := secretBoxOpen(b64(c.EncryptedName), b64(c.NameDecryptionNonce), key); err == nil {
				name = string(n)
			}
		}
		if c.Type == "uncategorized" && name == "" {
			name = "Uncategorized"
		}
		hidden := false
		if c.MagicMetadata != nil {
			var mm struct {
				Visibility int `json:"visibility"`
			}
			if raw, err := decryptBlob(b64(c.MagicMetadata.Data), b64(c.MagicMetadata.Header), key); err == nil {
				_ = json.Unmarshal(raw, &mm)
			}
			hidden = mm.Visibility == visibilityHidden
		}
		// Hidden albums are excluded, as on Android.
		if hidden {
			dropCollection(c.ID)
			continue
		}
		if cc == nil {
			cc = &cachedCollection{ID: c.ID}
			collections[c.ID] = cc
		}
		cc.Name, cc.Type, cc.Key = name, c.Type, key
		cc.Updated = c.UpdationTime
		toSync = append(toSync, cc)
	}
	for id := range collections {
		if !seen[id] {
			dropCollection(id)
		}
	}

	for i, c := range toSync {
		report(progress{Phase: "files", Done: i, Total: len(toSync),
			Message: fmt.Sprintf("Reading album \"%s\" (%d photos so far)", c.Name, len(photos))})
		for {
			var fres struct {
				Diff    []remoteFile `json:"diff"`
				HasMore bool         `json:"hasMore"`
			}
			q := url.Values{"collectionID": {strconv.FormatInt(c.ID, 10)}, "sinceTime": {strconv.FormatInt(c.SinceTime, 10)}}
			if err := l.api.get(ctx, "/collections/v2/diff", q, &fres); err != nil {
				return fmt.Errorf("fetching files of collection %d: %w", c.ID, err)
			}
			for _, f := range fres.Diff {
				c.SinceTime = max(c.SinceTime, f.UpdationTime)
				p := photos[f.ID]
				if f.IsDeleted || f.File.EncryptedData == "-" || f.OwnerID != acc.UserID {
					if p != nil {
						delete(p.Collections, c.ID)
						if len(p.Collections) == 0 {
							delete(photos, f.ID)
						}
					}
					continue
				}
				np, err := decodeFile(f, c.Key)
				if err != nil {
					log.Printf("skipping file %d: %v", f.ID, err)
					continue
				}
				if np.FileType == fileTypeVideo {
					continue
				}
				if p != nil {
					// Metadata may have changed; keep collections and ML data.
					np.Collections, np.Embedding, np.NoMLData = p.Collections, p.Embedding, p.NoMLData
					np.MLParsed, np.Faces = p.MLParsed, p.Faces
				} else {
					np.Collections = map[int64]bool{}
				}
				np.Collections[c.ID] = true
				photos[f.ID] = np
			}
			if !fres.HasMore || len(fres.Diff) == 0 {
				break
			}
		}
	}

	// Derive album names, favourites and a trash collection per photo.
	for _, p := range photos {
		p.Albums, p.Favorite, p.CollectionID = nil, false, 0
		ids := make([]int64, 0, len(p.Collections))
		for id := range p.Collections {
			ids = append(ids, id)
		}
		sort.Slice(ids, func(a, b int) bool { return ids[a] < ids[b] })
		for _, id := range ids {
			c := collections[id]
			if c == nil {
				continue
			}
			if p.CollectionID == 0 {
				p.CollectionID = id
			}
			p.Albums = append(p.Albums, c.Name)
			p.Favorite = p.Favorite || c.Type == "favorites"
		}
	}

	var missing []int64
	for id, p := range photos {
		if p.Embedding == nil || p.MLParsed < mlParseVersion {
			missing = append(missing, id)
		}
	}
	if err := l.fetchEmbeddings(ctx, photos, missing, report); err != nil {
		return err
	}

	withEmb := 0
	for _, p := range photos {
		if p.Embedding != nil {
			withEmb++
		}
	}
	l.mu.Lock()
	l.photos, l.collections = photos, collections
	l.progress = progress{Phase: "ready", Done: withEmb, Total: len(photos),
		Message: fmt.Sprintf("%d photos, %d with CLIP embedding · updated %s", len(photos), withEmb, time.Now().Format("15:04"))}
	l.mu.Unlock()
	l.save()
	return nil
}

func decodeFile(f remoteFile, collectionKey []byte) (*photo, error) {
	key, err := secretBoxOpen(b64(f.EncryptedKey), b64(f.KeyDecryptionNonce), collectionKey)
	if err != nil {
		return nil, fmt.Errorf("file key: %w", err)
	}
	p := &photo{ID: f.ID, Key: key, ThumbHeader: b64(f.Thumbnail.DecryptionHeader), FileHeader: b64(f.File.DecryptionHeader)}
	if f.Info != nil {
		p.Size = f.Info.FileSize
	}
	raw, err := decryptBlob(b64(f.Metadata.EncryptedData), b64(f.Metadata.DecryptionHeader), key)
	if err != nil {
		return nil, fmt.Errorf("metadata: %w", err)
	}
	var md struct {
		Title        string `json:"title"`
		CreationTime int64  `json:"creationTime"`
		FileType     int    `json:"fileType"`
	}
	if err := json.Unmarshal(raw, &md); err != nil {
		return nil, fmt.Errorf("metadata json: %w", err)
	}
	p.Title, p.CreationTime, p.FileType = md.Title, md.CreationTime, md.FileType
	if f.PubMagicMetadata != nil {
		if raw, err := decryptBlob(b64(f.PubMagicMetadata.Data), b64(f.PubMagicMetadata.Header), key); err == nil {
			var pm struct {
				W          int    `json:"w"`
				H          int    `json:"h"`
				EditedTime int64  `json:"editedTime"`
				EditedName string `json:"editedName"`
			}
			if json.Unmarshal(raw, &pm) == nil {
				p.Width, p.Height = pm.W, pm.H
				if pm.EditedTime != 0 {
					p.CreationTime = pm.EditedTime
				}
				if pm.EditedName != "" {
					p.Title = pm.EditedName
				}
			}
		}
	}
	return p, nil
}

// fetchEmbeddings downloads the CLIP embeddings that Ente's ML indexing already stored on the server.
func (l *library) fetchEmbeddings(ctx context.Context, photos map[int64]*photo, ids []int64, report func(progress)) error {
	if len(ids) == 0 {
		return nil
	}
	const batch = 200
	var batches [][]int64
	for i := 0; i < len(ids); i += batch {
		batches = append(batches, ids[i:min(i+batch, len(ids))])
	}

	var (
		mu      sync.Mutex
		done    int
		found   int
		firstEr error
		wg      sync.WaitGroup
		work    = make(chan []int64)
	)
	report(progress{Phase: "embeddings", Total: len(ids), Message: fmt.Sprintf("Loading CLIP embeddings for %d photos", len(ids))})
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for b := range work {
				var res struct {
					Data []remoteFileData `json:"data"`
				}
				err := l.api.post(ctx, "/files/data/fetch", map[string]any{"type": "mldata", "fileIDs": b}, &res)
				n := 0
				if err == nil {
					got := map[int64]bool{}
					for _, d := range res.Data {
						p := photos[d.FileID]
						if p == nil {
							continue
						}
						emb, faces, err := decodeML(d, p.Key)
						if err != nil {
							continue
						}
						p.Faces, p.MLParsed = faces, mlParseVersion
						if emb != nil {
							p.Embedding, p.NoMLData = emb, false
							got[d.FileID] = true
							n++
						}
					}
					for _, id := range b {
						if !got[id] {
							photos[id].NoMLData = true
						}
					}
				}
				mu.Lock()
				if err != nil && firstEr == nil {
					firstEr = err
				}
				done += len(b)
				found += n
				report(progress{Phase: "embeddings", Done: done, Total: len(ids),
					Message: fmt.Sprintf("Loading ML data (%d / %d, %d with CLIP)", done, len(ids), found)})
				mu.Unlock()
			}
		}()
	}
	for _, b := range batches {
		work <- b
	}
	close(work)
	wg.Wait()
	if firstEr != nil {
		return fmt.Errorf("fetching ML data: %w", firstEr)
	}
	return nil
}

func normalize(v []float64) []float32 {
	var norm float64
	for _, x := range v {
		norm += x * x
	}
	norm = math.Sqrt(norm)
	if norm == 0 {
		return nil
	}
	out := make([]float32, len(v))
	for i, x := range v {
		out[i] = float32(x / norm)
	}
	return out
}

// decodeML reads the CLIP embedding and the face index; either may be missing.
func decodeML(d remoteFileData, fileKey []byte) ([]float32, []face, error) {
	raw, err := decryptBlob(b64(d.EncryptedData), b64(d.DecryptionHeader), fileKey)
	if err != nil {
		return nil, nil, err
	}
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, nil, err
	}
	js, err := io.ReadAll(zr)
	if err != nil {
		return nil, nil, err
	}
	var ml struct {
		Clip *struct {
			Embedding []float64 `json:"embedding"`
		} `json:"clip"`
		Face *struct {
			Faces []struct {
				FaceID    string `json:"faceID"`
				Detection struct {
					Box struct {
						X      float32 `json:"x"`
						Y      float32 `json:"y"`
						Width  float32 `json:"width"`
						Height float32 `json:"height"`
					} `json:"box"`
					Landmarks []point `json:"landmarks"`
				} `json:"detection"`
				Score     float32   `json:"score"`
				Blur      float32   `json:"blur"`
				Embedding []float64 `json:"embedding"`
			} `json:"faces"`
		} `json:"face"`
	}
	if err := json.Unmarshal(js, &ml); err != nil {
		return nil, nil, err
	}
	var emb []float32
	if ml.Clip != nil && len(ml.Clip.Embedding) > 0 {
		emb = normalize(ml.Clip.Embedding)
	}
	var faces []face
	if ml.Face != nil {
		for _, f := range ml.Face.Faces {
			b := f.Detection.Box
			bad := f.Blur < 50 || (f.Blur < 200 && f.Score < 0.85) || sidewaysFace(f.Detection.Landmarks)
			faces = append(faces, face{ID: f.FaceID, X: b.X, Y: b.Y, W: b.Width, H: b.Height,
				Score: f.Score, Blur: f.Blur, Bad: bad, Embedding: normalize(f.Embedding)})
		}
	}
	return emb, faces, nil
}

// --- Thumbnails ---

// thumbCache keeps decrypted thumbnails in memory and, if dir is set, on disk.
type thumbCache struct {
	mu    sync.Mutex
	dir   string
	items map[int64][]byte
	order []int64
}

func (c *thumbCache) path(id int64) string { return filepath.Join(c.dir, strconv.FormatInt(id, 10)) }

func (c *thumbCache) get(id int64) ([]byte, bool) {
	c.mu.Lock()
	b, ok := c.items[id]
	dir := c.dir
	c.mu.Unlock()
	if ok || dir == "" {
		return b, ok
	}
	b, err := os.ReadFile(c.path(id))
	if err != nil {
		return nil, false
	}
	c.putMem(id, b)
	return b, true
}

func (c *thumbCache) put(id int64, b []byte) {
	c.putMem(id, b)
	c.mu.Lock()
	dir := c.dir
	c.mu.Unlock()
	if dir != "" {
		if err := os.MkdirAll(dir, 0o700); err == nil {
			_ = os.WriteFile(c.path(id), b, 0o600)
		}
	}
}

func (c *thumbCache) putMem(id int64, b []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		c.items = map[int64][]byte{}
	}
	if _, ok := c.items[id]; !ok {
		c.order = append(c.order, id)
	}
	c.items[id] = b
	for len(c.order) > 3000 {
		delete(c.items, c.order[0])
		c.order = c.order[1:]
	}
}

func (c *thumbCache) forget(ids []int64) {
	c.mu.Lock()
	dir := c.dir
	for _, id := range ids {
		delete(c.items, id)
	}
	c.mu.Unlock()
	if dir != "" {
		for _, id := range ids {
			_ = os.Remove(c.path(id))
		}
	}
}

func (l *library) thumbnail(ctx context.Context, p *photo) ([]byte, error) {
	enc, err := l.api.fetchObject(ctx, p.ID, "thumbnail")
	if err != nil {
		return nil, err
	}
	return decryptBlob(enc, p.ThumbHeader, p.Key)
}

// original downloads and decrypts the full file (secretstream in 4 MiB chunks).
func (l *library) original(ctx context.Context, p *photo) ([]byte, error) {
	enc, err := l.api.fetchObject(ctx, p.ID, "file")
	if err != nil {
		return nil, err
	}
	if len(p.FileHeader) != StreamHeaderBytes {
		return nil, errors.New("invalid file header")
	}
	d, err := NewDecryptor(p.Key, p.FileHeader)
	if err != nil {
		return nil, err
	}
	const chunk = 4*1024*1024 + XChaCha20Poly1305IetfABYTES
	out := make([]byte, 0, len(enc))
	for off := 0; off < len(enc); off += chunk {
		m, tag, err := d.Pull(enc[off:min(off+chunk, len(enc))])
		if err != nil {
			return nil, fmt.Errorf("decrypting file: %w", err)
		}
		out = append(out, m...)
		if tag == TagFinal {
			break
		}
	}
	return out, nil
}

// trash moves files to Ente's trash (recoverable for 30 days).
func (l *library) trash(ctx context.Context, ids []int64) ([]int64, error) {
	type item struct {
		FileID       int64 `json:"fileID"`
		CollectionID int64 `json:"collectionID"`
	}
	var items []item
	for _, id := range ids {
		if p := l.get(id); p != nil && p.CollectionID != 0 {
			items = append(items, item{p.ID, p.CollectionID})
		}
	}
	var trashed []int64
	for i := 0; i < len(items); i += 100 {
		chunk := items[i:min(i+100, len(items))]
		if err := l.api.post(ctx, "/files/trash", map[string]any{"items": chunk}, nil); err != nil {
			l.remove(trashed)
			return trashed, err
		}
		for _, it := range chunk {
			trashed = append(trashed, it.FileID)
		}
		time.Sleep(200 * time.Millisecond)
	}
	l.remove(trashed)
	return trashed, nil
}

func sortedByTime(photos []*photo) {
	sort.Slice(photos, func(i, j int) bool {
		if photos[i].CreationTime != photos[j].CreationTime {
			return photos[i].CreationTime < photos[j].CreationTime
		}
		return photos[i].ID < photos[j].ID
	})
}
