package main

import (
	"runtime"
	"sort"
	"sync"
)

// Mirrors mobile/apps/photos/lib/services/machine_learning/similar_images_service.dart
// (_performFullSearch): exact cosine search, up to 100 neighbours per file,
// greedy grouping in file order. Android additionally requires identical
// sets of recognised people per pair; that check is not done here.
const maxNeighbours = 100

type group struct {
	Files            []*photo `json:"files"`
	FurthestDistance float64  `json:"furthestDistance"`
}

type neighbour struct {
	idx  int
	dist float32
}

func dot(a, b []float32) float32 {
	var s0, s1, s2, s3 float32
	n := len(a)
	i := 0
	for ; i+4 <= n; i += 4 {
		s0 += a[i] * b[i]
		s1 += a[i+1] * b[i+1]
		s2 += a[i+2] * b[i+2]
		s3 += a[i+3] * b[i+3]
	}
	for ; i < n; i++ {
		s0 += a[i] * b[i]
	}
	return s0 + s1 + s2 + s3
}

func (l *library) similarGroups(threshold float32) []group {
	l.mu.RLock()
	var files []*photo
	for _, p := range l.photos {
		if p.Embedding != nil {
			files = append(files, p)
		}
	}
	l.mu.RUnlock()
	sortedByTime(files)

	n := len(files)
	if n == 0 {
		return nil
	}
	dim := len(files[0].Embedding)

	// Pairwise search over the upper triangle, split across cores.
	type pair struct {
		i, j int
		d    float32
	}
	workers := runtime.NumCPU()
	results := make([][]pair, workers)
	var wg sync.WaitGroup
	next := make(chan int, 256)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := range next {
				a := files[i].Embedding
				for j := i + 1; j < n; j++ {
					b := files[j].Embedding
					if len(b) != dim {
						continue
					}
					if d := 1 - dot(a, b); d <= threshold {
						results[w] = append(results[w], pair{i, j, d})
					}
				}
			}
		}(w)
	}
	for i := 0; i < n; i++ {
		next <- i
	}
	close(next)
	wg.Wait()

	neighbours := make([][]neighbour, n)
	for _, rs := range results {
		for _, p := range rs {
			neighbours[p.i] = append(neighbours[p.i], neighbour{p.j, p.d})
			neighbours[p.j] = append(neighbours[p.j], neighbour{p.i, p.d})
		}
	}
	for i := range neighbours {
		ns := neighbours[i]
		sort.Slice(ns, func(a, b int) bool { return ns[a].dist < ns[b].dist })
		// usearch returns the query itself as one of the 100 results.
		if len(ns) > maxNeighbours-1 {
			neighbours[i] = ns[:maxNeighbours-1]
		}
	}

	used := make([]bool, n)
	var groups []group
	for i := 0; i < n; i++ {
		if used[i] {
			continue
		}
		g := group{}
		for _, nb := range neighbours[i] {
			if used[nb.idx] {
				continue
			}
			g.Files = append(g.Files, files[nb.idx])
			g.FurthestDistance = max(g.FurthestDistance, float64(nb.dist))
			used[nb.idx] = true
		}
		if len(g.Files) == 0 {
			continue
		}
		g.Files = append(g.Files, files[i])
		used[i] = true
		groups = append(groups, g)
	}
	return groups
}
