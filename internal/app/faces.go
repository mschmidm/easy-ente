package app

// Face clustering and person suggestions for the "Faces" view.
//
// Clustering ports web/packages/new/photos/services/ml/cluster.ts: faces with
// score > 0.8 and blur > 10, newest first, greedy nearest neighbour in
// overlapping batches (10000 / step 7500), cosine ≥ 0.76 (0.84 if the earlier
// face is a bad face). Existing people seed the clusters, so faces similar to
// assigned or ignored faces join those people and never become rows.
// Suggestions follow mobile's cluster → person ranking (max dot product of the
// row centroid with the person's cluster centroids).

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
)

const (
	clusterMinScore   = 0.8
	clusterMinBlur    = 10
	clusterThreshold  = 0.76
	clusterBadThresh  = 0.84
	clusterBatch      = 10000
	clusterBatchStep  = 7500
	maxSuggestions    = 5
	suggestionCenter  = 0.55 // mobile suggests clusters with centroid distance < 0.45
	suggestionSpread  = 0.04
	maxCandidatesFace = 8
	// Below this similarity (≈ 7 %) a person is not offered, so a stray key press can't assign strangers.
	minSuggestionSim = 0.45
)

// faceRef is a face together with the photo it belongs to.
type faceRef struct {
	f     *face
	photo *photo
}

func (r *faceRef) quality() float64 {
	return float64(r.f.Score) * math.Log1p(float64(r.f.Blur))
}

type faceRow struct {
	key   string
	faces []string
}

// personModel is what suggestions need from a person.
type personModel struct {
	id        string
	name      string
	hidden    bool
	faces     []string    // assigned, not rejected, present locally
	centroids [][]float32 // one per assigned cluster
	clusters  []*faceRow  // assigned clusters (key "h:<person>:<cluster>"), for reviewing ignored ones
	rejected  map[string]bool
	sig       string // changes whenever the faces change
}

type faceEngine struct {
	lib    *library
	people *peopleStore

	mu       sync.Mutex
	building bool
	built    bool
	stale    bool
	message  string
	all      map[string]*faceRef // every face (any quality), for crops and people views
	rows     map[string]*faceRow
	faceRow  map[string]string // unassigned face → row key
	lastRow  map[string]string // where a face was before it left its row (for undo)
	matched  map[string]string // unassigned face recognised as a person → that person's cluster ID; in no row
	nextRow  int
	persons  map[string]*personModel
	excluded map[string]bool               // faces kept with a person but not used for matching
	scores   map[string]map[string]float32 // row → person → similarity
	ignored  *ignoredCache                 // scored ignored clusters for the last filter
	ignFlt   rowFilter                     // filter of the last ignored-rows request (for single-row refreshes)
	undo     []*undoAction
	nextUndo int
}

type undoAction struct {
	id      int
	message string
	before  map[string]*cgroup // person id → previous version (nil = did not exist)
}

func dotf(a, b []float32) float32 {
	if len(a) != len(b) {
		return 0
	}
	return dot(a, b)
}

func centroidOf(embs [][]float32) []float32 {
	if len(embs) == 0 {
		return nil
	}
	c := make([]float64, len(embs[0]))
	for _, e := range embs {
		for i, v := range e {
			if i < len(c) {
				c[i] += float64(v)
			}
		}
	}
	return normalize(c)
}

func probability(sim float32) float64 {
	return 1 / (1 + math.Exp(-(float64(sim)-suggestionCenter)/suggestionSpread))
}

// --- Building ---

// collect gathers all faces of the library; caller holds e.mu.
func (e *faceEngine) collect() {
	e.lib.mu.RLock()
	defer e.lib.mu.RUnlock()
	e.all = map[string]*faceRef{}
	for _, p := range e.lib.photos {
		for i := range p.Faces {
			f := &p.Faces[i]
			if len(f.Embedding) == 0 || f.Score <= 0 {
				continue
			}
			e.all[f.ID] = &faceRef{f: f, photo: p}
		}
	}
}

func clusterable(r *faceRef) bool {
	return r.f.Score > clusterMinScore && r.f.Blur > clusterMinBlur
}

// modelPeople derives person models and the seed assignment from the cgroups; caller holds e.mu.
// Returns face → seed cluster id and face → rejected seed cluster ids.
func (e *faceEngine) modelPeople() (map[string]string, map[string]map[string]bool) {
	e.people.mu.Lock()
	groups := make([]*cgroup, 0)
	for _, g := range e.people.all() {
		groups = append(groups, g)
	}
	e.people.mu.Unlock()
	// Most recently updated wins, as on web.
	sort.Slice(groups, func(i, j int) bool { return groups[i].UpdatedAt > groups[j].UpdatedAt })

	seed := map[string]string{}
	rejectedSeeds := map[string]map[string]bool{}
	e.persons = map[string]*personModel{}
	e.excluded = map[string]bool{}
	for _, g := range groups {
		pm := &personModel{id: g.ID, name: g.Name(), hidden: g.Hidden(), rejected: map[string]bool{}}
		for _, f := range g.Rejected() {
			pm.rejected[f] = true
		}
		manual := map[int64]bool{}
		for _, fid := range manualFiles(g) {
			manual[fid] = true
		}
		var sig strings.Builder
		var clusterIDs []string
		for _, c := range g.Assigned() {
			seedID := "p:" + g.ID + ":" + c.ID
			clusterIDs = append(clusterIDs, seedID)
			var embs [][]float32
			cl := &faceRow{key: "h:" + g.ID + ":" + c.ID}
			for _, f := range c.Faces {
				if pm.rejected[f] {
					continue
				}
				if _, taken := seed[f]; taken {
					continue
				}
				seed[f] = seedID
				if r := e.all[f]; r != nil {
					pm.faces = append(pm.faces, f)
					cl.faces = append(cl.faces, f)
					embs = append(embs, r.f.Embedding)
				}
			}
			if len(cl.faces) > 0 {
				pm.clusters = append(pm.clusters, cl)
			}
			if cen := centroidOf(embs); cen != nil {
				pm.centroids = append(pm.centroids, cen)
				fmt.Fprintf(&sig, "%s:%d;", c.ID, len(embs))
			}
		}
		for f := range pm.rejected {
			// Rejected faces never return to this person's clusters.
			if rejectedSeeds[f] == nil {
				rejectedSeeds[f] = map[string]bool{}
			}
			for _, id := range clusterIDs {
				rejectedSeeds[f][id] = true
			}
			if manual[fileIDOfFace(f)] {
				e.excluded[f] = true
			}
		}
		pm.sig = sig.String()
		e.persons[g.ID] = pm
	}
	return seed, rejectedSeeds
}

// clusterOfSeed returns the cluster ID of a "p:<person>:<cluster>" seed.
func clusterOfSeed(seed string) string { return seed[strings.LastIndex(seed, ":")+1:] }

func manualFiles(g *cgroup) []int64 {
	var raw []any
	_ = json.Unmarshal(g.Raw["manuallyAssigned"], &raw)
	var out []int64
	for _, v := range raw {
		switch x := v.(type) {
		case float64:
			out = append(out, int64(x))
		case string:
			if n, err := strconv.ParseInt(x, 10, 64); err == nil {
				out = append(out, n)
			}
		}
	}
	return out
}

// build clusters all unassigned faces from scratch; caller holds e.mu.
func (e *faceEngine) build() {
	e.collect()
	seed, rejectedSeeds := e.modelPeople()

	var faces []*faceRef
	for _, r := range e.all {
		if clusterable(r) && !e.excluded[r.f.ID] {
			faces = append(faces, r)
		}
	}
	sort.Slice(faces, func(i, j int) bool {
		if faces[i].photo.CreationTime != faces[j].photo.CreationTime {
			return faces[i].photo.CreationTime > faces[j].photo.CreationTime
		}
		return faces[i].f.ID < faces[j].f.ID
	})

	cluster := make(map[string]string, len(faces))
	for id, c := range seed {
		cluster[id] = c
	}
	rowSeq := 0
	for off := 0; off < len(faces); off += clusterBatchStep {
		end := min(off+clusterBatch, len(faces))
		e.clusterBatch(faces[off:end], cluster, rejectedSeeds, &rowSeq)
		if end == len(faces) {
			break
		}
	}

	e.rows = map[string]*faceRow{}
	e.faceRow = map[string]string{}
	e.lastRow = map[string]string{}
	e.matched = map[string]string{}
	for _, r := range faces {
		c := cluster[r.f.ID]
		if !strings.HasPrefix(c, "r_") {
			if seed[r.f.ID] == "" {
				e.matched[r.f.ID] = clusterOfSeed(c)
			}
			continue
		}
		row := e.rows[c]
		if row == nil {
			row = &faceRow{key: c}
			e.rows[c] = row
		}
		row.faces = append(row.faces, r.f.ID)
		e.faceRow[r.f.ID] = c
	}
	e.nextRow = rowSeq
	for _, row := range e.rows {
		e.sortRow(row)
	}
	e.scores = map[string]map[string]float32{}
	e.scoreRows(nil, nil)
	e.ignored = nil
	e.built, e.stale = true, false
}

func (e *faceEngine) clusterBatch(batch []*faceRef, cluster map[string]string, rejected map[string]map[string]bool, rowSeq *int) {
	var clustered, unclustered []*faceRef
	for _, r := range batch {
		if cluster[r.f.ID] != "" {
			clustered = append(clustered, r)
		} else {
			unclustered = append(unclustered, r)
		}
	}
	if len(unclustered) == 0 {
		return
	}
	order := append(clustered, unclustered...)
	base := len(clustered)

	// Candidate search is independent per face, so it runs in parallel; the
	// greedy assignment below stays sequential like the original.
	type cand struct {
		j   int
		sim float32
	}
	cands := make([][]cand, len(unclustered))
	var wg sync.WaitGroup
	next := make(chan int, 256)
	for w := 0; w < runtime.NumCPU(); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for u := range next {
				i := base + u
				ei := order[i].f.Embedding
				var cs []cand
				for j := 0; j < i; j++ {
					fj := order[j].f
					sim := dotf(ei, fj.Embedding)
					thr := float32(clusterThreshold)
					if fj.Bad {
						thr = clusterBadThresh
					}
					if sim >= thr {
						cs = append(cs, cand{j, sim})
					}
				}
				sort.Slice(cs, func(a, b int) bool { return cs[a].sim > cs[b].sim })
				if len(cs) > maxCandidatesFace {
					cs = cs[:maxCandidatesFace]
				}
				cands[u] = cs
			}
		}()
	}
	for u := range unclustered {
		next <- u
	}
	close(next)
	wg.Wait()

	for u, r := range unclustered {
		id := r.f.ID
		if cluster[id] != "" {
			continue
		}
		rej := rejected[id]
		for _, c := range cands[u] {
			cj := cluster[order[c.j].f.ID]
			if cj == "" || rej[cj] {
				continue
			}
			cluster[id] = cj
			break
		}
		if cluster[id] == "" {
			*rowSeq++
			cluster[id] = "r_" + strconv.Itoa(*rowSeq)
		}
	}
}

func (e *faceEngine) sortRow(row *faceRow) {
	sort.Slice(row.faces, func(i, j int) bool {
		a, b := e.all[row.faces[i]], e.all[row.faces[j]]
		return a.quality() > b.quality()
	})
}

func (e *faceEngine) rowCentroid(row *faceRow) []float32 {
	embs := make([][]float32, 0, len(row.faces))
	for _, f := range row.faces {
		if r := e.all[f]; r != nil {
			embs = append(embs, r.f.Embedding)
		}
	}
	return centroidOf(embs)
}

// scoreRows recomputes similarities for the given rows (nil = all) and persons (nil = all); caller holds e.mu.
func (e *faceEngine) scoreRows(rowKeys []string, personIDs []string) {
	if rowKeys == nil {
		for k := range e.rows {
			rowKeys = append(rowKeys, k)
		}
	}
	var persons []*personModel
	if personIDs == nil {
		for _, p := range e.persons {
			persons = append(persons, p)
		}
	} else {
		for _, id := range personIDs {
			if p := e.persons[id]; p != nil {
				persons = append(persons, p)
			}
		}
	}
	type result struct {
		key string
		m   map[string]float32
	}
	out := make([]result, len(rowKeys))
	var wg sync.WaitGroup
	next := make(chan int, 256)
	for w := 0; w < runtime.NumCPU(); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range next {
				m := map[string]float32{}
				if row := e.rows[rowKeys[i]]; row != nil {
					m = e.scoreRow(row, persons)
				}
				out[i] = result{rowKeys[i], m}
			}
		}()
	}
	for i := range rowKeys {
		next <- i
	}
	close(next)
	wg.Wait()
	for _, r := range out {
		if personIDs == nil || e.scores[r.key] == nil {
			e.scores[r.key] = r.m
			continue
		}
		for _, id := range personIDs {
			if v, ok := r.m[id]; ok {
				e.scores[r.key][id] = v
			} else {
				delete(e.scores[r.key], id)
			}
		}
	}
}

// scoreRow: similarity of the row's centroid to each visible person that did not reject its faces.
func (e *faceEngine) scoreRow(row *faceRow, persons []*personModel) map[string]float32 {
	m := map[string]float32{}
	cen := e.rowCentroid(row)
	for _, p := range persons {
		if p.hidden || len(p.centroids) == 0 || rejectsAny(p, row) {
			continue
		}
		best := float32(-1)
		for _, c := range p.centroids {
			best = max(best, dotf(cen, c))
		}
		m[p.id] = best
	}
	return m
}

// rejectsAny: a person that rejected faces of this row is not suggested for it.
func rejectsAny(p *personModel, row *faceRow) bool {
	if len(p.rejected) == 0 {
		return false
	}
	for _, f := range row.faces {
		if p.rejected[f] {
			return true
		}
	}
	return false
}

// reconcile brings rows and scores in line with changed people; caller holds e.mu.
func (e *faceEngine) reconcile() []string {
	oldSigs := map[string]string{}
	for id, p := range e.persons {
		oldSigs[id] = p.sig + fmt.Sprint(len(p.rejected), p.hidden)
	}
	seed, rejectedSeeds := e.modelPeople()
	e.ignored = nil

	// Recognised faces stay out of the rows as long as someone has the cluster they belong to and
	// doesn't reject them. The cluster ID survives merging people and undoing that, the person's doesn't.
	liveSeeds := map[string]string{}
	for _, s := range seed {
		liveSeeds[clusterOfSeed(s)] = s
	}
	hasPerson := func(f string) bool {
		if seed[f] != "" || e.excluded[f] {
			return true
		}
		c := e.matched[f]
		return c != "" && liveSeeds[c] != "" && !rejectedSeeds[f][liveSeeds[c]]
	}

	// Faces that now belong to someone leave their rows.
	changedRows := map[string]bool{}
	for f, key := range e.faceRow {
		if !hasPerson(f) {
			continue
		}
		row := e.rows[key]
		if row != nil {
			row.faces = removeString(row.faces, f)
			if len(row.faces) == 0 {
				delete(e.rows, key)
				delete(e.scores, key)
			} else {
				changedRows[key] = true
			}
		}
		delete(e.faceRow, f)
		e.lastRow[f] = key
	}
	// Faces that are unassigned again (undo, removed from a person) return.
	for id, r := range e.all {
		if !clusterable(r) || hasPerson(id) || e.faceRow[id] != "" {
			continue
		}
		key := e.lastRow[id]
		if key == "" {
			key = e.nearestRow(r)
		}
		if key == "" {
			e.nextRow++
			key = "r_" + strconv.Itoa(e.nextRow)
		}
		row := e.rows[key]
		if row == nil {
			row = &faceRow{key: key}
			e.rows[key] = row
		}
		row.faces = append(row.faces, id)
		e.faceRow[id] = key
		changedRows[key] = true
	}

	var rowKeys []string
	for k := range changedRows {
		if row := e.rows[k]; row != nil {
			e.sortRow(row)
			rowKeys = append(rowKeys, k)
		}
	}
	var changedPersons []string
	for id, p := range e.persons {
		if oldSigs[id] != p.sig+fmt.Sprint(len(p.rejected), p.hidden) {
			changedPersons = append(changedPersons, id)
		}
	}
	for id := range oldSigs {
		if e.persons[id] == nil {
			changedPersons = append(changedPersons, id)
		}
	}
	if len(rowKeys) > 0 {
		e.scoreRows(rowKeys, nil)
	}
	if len(changedPersons) > 0 {
		e.scoreRows(nil, changedPersons)
	}
	return rowKeys
}

// nearestRow finds the row of the most similar unassigned face above the clustering threshold.
func (e *faceEngine) nearestRow(r *faceRef) string {
	best, key := float32(clusterThreshold), ""
	for f, k := range e.faceRow {
		o := e.all[f]
		if o == nil {
			continue
		}
		if s := dotf(r.f.Embedding, o.f.Embedding); s >= best {
			best, key = s, k
		}
	}
	return key
}

func removeString(list []string, s string) []string {
	out := list[:0]
	for _, x := range list {
		if x != s {
			out = append(out, x)
		}
	}
	return out
}

// --- Views ---

type suggestionView struct {
	PersonID    string  `json:"personID"`
	Name        string  `json:"name"`
	Similarity  float32 `json:"similarity"`
	Probability float64 `json:"probability"`
	BestFaceID  string  `json:"bestFaceID"`
	FaceCount   int     `json:"faceCount"`
}

type rowView struct {
	Key         string           `json:"key"`
	FaceCount   int              `json:"faceCount"`
	CoverFaceID string           `json:"coverFaceID"`
	FaceIDs     []string         `json:"faceIDs"`
	Suggestions []suggestionView `json:"suggestions"`
}

type rowFilter struct {
	minFaces int
	maxFaces int // 0 = no limit; counts all faces of the row, before the quality filter
	minBlur  float32
	minScore float32
}

func (e *faceEngine) filteredFaces(row *faceRow, flt rowFilter) []string {
	out := make([]string, 0, len(row.faces))
	for _, f := range row.faces {
		r := e.all[f]
		if r != nil && r.f.Blur >= flt.minBlur && r.f.Score >= flt.minScore {
			out = append(out, f)
		}
	}
	return out
}

func (e *faceEngine) topScore(key string) float32 {
	best := float32(-1)
	for _, v := range e.scores[key] {
		best = max(best, v)
	}
	return best
}

// view renders a row with suggestions; caller holds e.mu.
func (e *faceEngine) view(row *faceRow, faces []string) rowView {
	return e.viewScored(row, faces, e.scores[row.key])
}

func (e *faceEngine) viewScored(row *faceRow, faces []string, scores map[string]float32) rowView {
	v := rowView{Key: row.key, FaceCount: len(faces), FaceIDs: faces, Suggestions: []suggestionView{}}
	if len(faces) > 0 {
		v.CoverFaceID = faces[0]
	}
	type ps struct {
		id  string
		sim float32
	}
	var list []ps
	for id, sim := range scores {
		if sim >= minSuggestionSim {
			list = append(list, ps{id, sim})
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].sim > list[j].sim })
	if len(list) > maxSuggestions {
		list = list[:maxSuggestions]
	}
	cen := e.rowCentroid(row)
	for _, s := range list {
		p := e.persons[s.id]
		if p == nil {
			continue
		}
		// The person's face most similar to this row, so like is compared with like.
		bestFace, bestSim := "", float32(-2)
		for _, f := range p.faces {
			if r := e.all[f]; r != nil {
				if d := dotf(cen, r.f.Embedding); d > bestSim {
					bestFace, bestSim = f, d
				}
			}
		}
		v.Suggestions = append(v.Suggestions, suggestionView{PersonID: p.id, Name: p.name, Similarity: s.sim,
			Probability: probability(s.sim), BestFaceID: bestFace, FaceCount: len(p.faces)})
	}
	return v
}

// rowsPage returns filtered, sorted rows; caller holds e.mu.
func (e *faceEngine) rowsPage(flt rowFilter, sortBy string, offset, limit int) (int, []rowView) {
	type entry struct {
		row   *faceRow
		faces []string
		score float32
	}
	var list []entry
	for _, row := range e.rows {
		if flt.maxFaces > 0 && len(row.faces) > flt.maxFaces {
			continue
		}
		fs := e.filteredFaces(row, flt)
		if len(fs) == 0 || len(fs) < flt.minFaces {
			continue
		}
		list = append(list, entry{row, fs, e.topScore(row.key)})
	}
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		if sortBy == "confidence" && a.score != b.score {
			return a.score > b.score
		}
		if len(a.faces) != len(b.faces) {
			return len(a.faces) > len(b.faces)
		}
		return a.row.key < b.row.key
	})
	total := len(list)
	if offset > total {
		offset = total
	}
	end := min(total, offset+limit)
	out := make([]rowView, 0, end-offset)
	for _, en := range list[offset:end] {
		out = append(out, e.view(en.row, en.faces))
	}
	return total, out
}

func (e *faceEngine) rowByKey(key string) *rowView {
	if strings.HasPrefix(key, "h:") {
		return e.ignoredRowByKey(key)
	}
	row := e.rows[key]
	if row == nil {
		return nil
	}
	v := e.view(row, row.faces)
	return &v
}

type faceStats struct {
	Faces      int `json:"faces"`
	Assigned   int `json:"assigned"`
	Ignored    int `json:"ignored"`
	Unassigned int `json:"unassigned"`
	Rows       int `json:"rows"`
}

func (e *faceEngine) stats() faceStats {
	st := faceStats{Rows: len(e.rows), Unassigned: len(e.faceRow)}
	for _, r := range e.all {
		if clusterable(r) {
			st.Faces++
		}
	}
	for _, p := range e.persons {
		if p.hidden {
			st.Ignored += len(p.faces)
		} else {
			st.Assigned += len(p.faces)
		}
	}
	return st
}

var errUnknownPerson = errors.New("unknown person")
