package main

// Review of ignored faces: every cluster of an ignored person becomes a row
// ("h:<person>:<cluster>") scored against the visible people like an open row,
// so ignored strangers who turned out to be known people can be found again.

import (
	"runtime"
	"sort"
	"strings"
	"sync"
)

type ignoredEntry struct {
	row    *faceRow // faces passing the quality filter
	scores map[string]float32
}

type ignoredCache struct {
	minBlur, minScore float32
	entries           []ignoredEntry
}

func (e *faceEngine) visiblePersons() []*personModel {
	var out []*personModel
	for _, p := range e.persons {
		if !p.hidden && len(p.centroids) > 0 {
			out = append(out, p)
		}
	}
	return out
}

// ignoredEntries scores all ignored clusters for the filter (cached until people change); caller holds e.mu.
func (e *faceEngine) ignoredEntries(flt rowFilter) []ignoredEntry {
	e.ignFlt = flt
	if c := e.ignored; c != nil && c.minBlur == flt.minBlur && c.minScore == flt.minScore {
		return c.entries
	}
	var rows []*faceRow
	for _, p := range e.persons {
		if !p.hidden {
			continue
		}
		for _, cl := range p.clusters {
			if fs := e.filteredFaces(cl, flt); len(fs) > 0 {
				row := &faceRow{key: cl.key, faces: fs}
				e.sortRow(row)
				rows = append(rows, row)
			}
		}
	}
	persons := e.visiblePersons()
	entries := make([]ignoredEntry, len(rows))
	var wg sync.WaitGroup
	next := make(chan int, 256)
	for w := 0; w < runtime.NumCPU(); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range next {
				entries[i] = ignoredEntry{rows[i], e.scoreRow(rows[i], persons)}
			}
		}()
	}
	for i := range rows {
		next <- i
	}
	close(next)
	wg.Wait()
	e.ignored = &ignoredCache{minBlur: flt.minBlur, minScore: flt.minScore, entries: entries}
	return entries
}

func topOf(m map[string]float32) float32 {
	best := float32(-1)
	for _, v := range m {
		best = max(best, v)
	}
	return best
}

// ignoredRowsPage lists ignored clusters like rowsPage; "confidence" puts the likeliest matches first.
func (e *faceEngine) ignoredRowsPage(flt rowFilter, sortBy string, offset, limit int) (int, []rowView) {
	var list []ignoredEntry
	for _, en := range e.ignoredEntries(flt) {
		n := len(en.row.faces)
		if n < flt.minFaces || (flt.maxFaces > 0 && n > flt.maxFaces) {
			continue
		}
		list = append(list, en)
	}
	top := make(map[string]float32, len(list))
	for _, en := range list {
		top[en.row.key] = topOf(en.scores)
	}
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i].row, list[j].row
		if sortBy == "confidence" && top[a.key] != top[b.key] {
			return top[a.key] > top[b.key]
		}
		if len(a.faces) != len(b.faces) {
			return len(a.faces) > len(b.faces)
		}
		return a.key < b.key
	})
	total := len(list)
	offset = min(offset, total)
	end := min(total, offset+limit)
	out := make([]rowView, 0, end-offset)
	for _, en := range list[offset:end] {
		out = append(out, e.viewScored(en.row, en.row.faces, en.scores))
	}
	return total, out
}

// ignoredRowByKey renders one ignored cluster with the last filter (nil if it no longer has faces).
func (e *faceEngine) ignoredRowByKey(key string) *rowView {
	rest := strings.TrimPrefix(key, "h:")
	i := strings.LastIndex(rest, ":")
	if i < 0 {
		return nil
	}
	p := e.persons[rest[:i]]
	if p == nil || !p.hidden {
		return nil
	}
	for _, cl := range p.clusters {
		if cl.key != key {
			continue
		}
		fs := e.filteredFaces(cl, e.ignFlt)
		if len(fs) == 0 {
			return nil
		}
		row := &faceRow{key: key, faces: fs}
		e.sortRow(row)
		v := e.viewScored(row, fs, e.scoreRow(row, e.visiblePersons()))
		return &v
	}
	return nil
}
