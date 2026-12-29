package app

// Demo mode: a synthetic library for trying the UI without an Ente account.

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"math/rand"
	"sort"
)

func (s *server) loadDemo() {
	rng := rand.New(rand.NewSource(1))
	const dim = 512
	photos := map[int64]*photo{}
	id := int64(1000)
	unit := func(v []float32) []float32 {
		var n float64
		for _, x := range v {
			n += float64(x * x)
		}
		n = math.Sqrt(n)
		for i := range v {
			v[i] = float32(float64(v[i]) / n)
		}
		return v
	}
	for i := 0; i < 400; i++ {
		base := make([]float32, dim)
		for j := range base {
			base[j] = float32(rng.NormFloat64())
		}
		unit(base)
		copies := 1
		if i%3 == 0 {
			copies = 2 + rng.Intn(2)
		}
		t := int64(1_600_000_000_000_000) + int64(i)*86_400_000_000
		hue := color.RGBA{uint8(rng.Intn(255)), uint8(rng.Intn(255)), uint8(rng.Intn(255)), 255}
		for c := 0; c < copies; c++ {
			e := make([]float32, dim)
			noise := []float64{0, 0.004, 0.012, 0.03}[rng.Intn(4)] * float64(c)
			for j := range e {
				e[j] = base[j] + float32(rng.NormFloat64()*noise)
			}
			size := int64(4_000_000 + rng.Intn(4_000_000))
			w, h := 4032, 3024
			if c > 0 {
				size = int64(300_000 + rng.Intn(500_000))
				w, h = 2048, 1536
			}
			ct := t
			if c > 0 && i%17 == 0 {
				ct += 3600_000_000
			}
			id++
			photos[id] = &photo{
				ID: id, CollectionID: 1, Albums: []string{fmt.Sprintf("Demo %d", c)},
				Title: fmt.Sprintf("IMG_%04d.jpg", i), CreationTime: ct, Size: size,
				Width: w, Height: h, Embedding: unit(e), Collections: map[int64]bool{1: true},
			}
			s.thumbs.putMem(id, demoThumb(hue, c))
		}
	}
	s.lib.photos = photos
	s.lib.progress = progress{Phase: "ready", Total: len(photos), Done: len(photos), Message: "Demo library"}
	s.session.acc = &account{Email: "demo"}
	s.loadDemoFaces(rng)
}

// loadDemoFaces gives the demo photos faces of 8 synthetic people; 3 of them already exist as persons.
func (s *server) loadDemoFaces(rng *rand.Rand) {
	const dim = 192
	people := make([][]float64, 8)
	for i := range people {
		people[i] = make([]float64, dim)
		for j := range people[i] {
			people[i][j] = rng.NormFloat64()
		}
	}
	drift := make([][]float64, 3)
	for i := range drift {
		drift[i] = make([]float64, dim)
		for j := range drift[i] {
			drift[i][j] = rng.NormFloat64() * 0.9
		}
	}
	ids := make([]int64, 0, len(s.lib.photos))
	for id := range s.lib.photos {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	assigned := map[int][]string{}
	for n, id := range ids {
		p := s.lib.photos[id]
		for k := 0; k < rng.Intn(3); k++ {
			who := rng.Intn(len(people))
			e := make([]float64, dim)
			noise := 0.35
			if rng.Intn(6) == 0 {
				noise = 0.6 // a harder face
			}
			// Known people also appear "older" in odd photos: similar, but not auto-matched.
			aged := who < 3 && n%2 == 1
			for j := range e {
				e[j] = people[who][j] + rng.NormFloat64()*noise
				if aged {
					e[j] += drift[who][j]
				}
			}
			x, y := 0.1+0.4*float32(k), 0.2+0.1*float32(rng.Intn(3))
			fid := fmt.Sprintf("%d_%05d_%05d_%05d_%05d", id, int(x*1e5), int(y*1e5), int((x+0.3)*1e5), int((y+0.4)*1e5))
			blur := float32(20 + rng.Intn(800))
			p.Faces = append(p.Faces, face{ID: fid, X: x, Y: y, W: 0.3, H: 0.4, Score: 0.82 + 0.17*rng.Float32(),
				Blur: blur, Bad: blur < 50, Embedding: normalize(e)})
			if who < 3 && n%2 == 0 {
				assigned[who] = append(assigned[who], fid)
			}
		}
		p.MLParsed = mlParseVersion
	}
	s.people.api = nil
	s.people.groups = map[string]*cgroup{}
	for who, name := range []string{"Anna", "Ben", "Clara"} {
		g := &cgroup{ID: fmt.Sprintf("cgroup_demo%d", who), UpdatedAt: int64(who + 1)}
		g.normalizeFields()
		g.set("name", name)
		g.set("assigned", []faceCluster{{ID: newClusterID(), Faces: assigned[who]}})
		s.people.groups[g.ID] = g
	}
	s.loadDemoCircles(rand.New(rand.NewSource(2)), ids)
	s.loadDemoLookalikes(rand.New(rand.NewSource(3)), ids)
}

// loadDemoCircles adds already-named people in a few friend circles, so the people map has structure:
// people of one circle often share photos, a couple of them bridge to another circle.
func (s *server) loadDemoCircles(rng *rand.Rand, ids []int64) {
	const dim = 192
	circles := [][]string{
		{"Mama", "Papa", "Oma", "Opa", "Lena"},
		{"Jonas", "Mia", "Felix", "Sophie", "Paul", "Emma"},
		{"Karin", "Thomas", "Sabine", "Markus"},
		{"Noah", "Lea", "Elias", "Hannah"},
	}
	bridges := map[string]int{"Lena": 1, "Felix": 3, "Markus": 0}
	type person struct {
		emb   []float64
		faces []string
	}
	people := map[string]*person{}
	var order []string
	for _, c := range circles {
		for _, name := range c {
			emb := make([]float64, dim)
			for j := range emb {
				emb[j] = rng.NormFloat64()
			}
			people[name] = &person{emb: emb}
			order = append(order, name)
		}
	}
	for n, id := range ids {
		if n%4 == 3 {
			continue
		}
		c := rng.Intn(len(circles))
		pool := append([]string{}, circles[c]...)
		for name, other := range bridges {
			if other == c {
				pool = append(pool, name)
			}
		}
		rng.Shuffle(len(pool), func(i, j int) { pool[i], pool[j] = pool[j], pool[i] })
		p := s.lib.photos[id]
		for k, name := range pool[:1+rng.Intn(3)] {
			e := make([]float64, dim)
			for j := range e {
				e[j] = people[name].emb[j] + rng.NormFloat64()*0.3
			}
			x, y := 0.05+0.3*float32(k), float32(0.55)
			fid := fmt.Sprintf("%d_%05d_%05d_%05d_%05d", id, int(x*1e5), int(y*1e5), int((x+0.25)*1e5), int((y+0.4)*1e5))
			p.Faces = append(p.Faces, face{ID: fid, X: x, Y: y, W: 0.25, H: 0.4, Score: 0.95, Blur: 400, Embedding: normalize(e)})
			people[name].faces = append(people[name].faces, fid)
		}
	}
	for i, name := range order {
		g := &cgroup{ID: fmt.Sprintf("cgroup_circle%d", i), UpdatedAt: int64(10 + i)}
		g.normalizeFields()
		g.set("name", name)
		g.set("assigned", []faceCluster{{ID: newClusterID(), Faces: people[name].faces}})
		s.people.groups[g.ID] = g
	}
}

// loadDemoLookalikes adds unnamed groups that resemble several people at once, so that there is more than one
// suggestion, and one blurry photo of Jonas that resembles all of these groups and keeps being suggested.
func (s *server) loadDemoLookalikes(rng *rand.Rand, ids []int64) {
	embeddings := map[string][]float32{}
	for _, p := range s.lib.photos {
		for _, f := range p.Faces {
			embeddings[f.ID] = f.Embedding
		}
	}
	average := func(personID string) []float32 {
		var faces [][]float32
		for _, c := range s.people.groups[personID].Assigned() {
			for _, id := range c.Faces {
				faces = append(faces, embeddings[id])
			}
		}
		return centroidOf(faces)
	}
	added := 0
	addFace := func(photoID int64, embedding []float64, blur float32) string {
		x := 0.02 + 0.01*float32(added%60)
		added++
		id := fmt.Sprintf("%d_%05d_%05d_%05d_%05d", photoID, int(x*1e5), 5000, int((x+0.3)*1e5), 45000)
		p := s.lib.photos[photoID]
		p.Faces = append(p.Faces, face{ID: id, X: x, Y: 0.05, W: 0.3, H: 0.4, Score: 0.95, Blur: blur, Embedding: normalize(embedding)})
		return id
	}

	var known [][]float32
	for _, id := range []string{"cgroup_demo0", "cgroup_demo1", "cgroup_demo2", "cgroup_circle0", "cgroup_circle1", "cgroup_circle2", "cgroup_circle3", "cgroup_circle4"} {
		known = append(known, average(id))
	}
	blurry := make([]float64, len(known[0]))
	for group := 0; group < 14; group++ {
		a, b, c := known[group%8], known[(group+3)%8], known[(group+5)%8]
		mix := make([]float64, len(a))
		for j := range mix {
			mix[j] = 0.62*float64(a[j]) + 0.58*float64(b[j]) + 0.42*float64(c[j]) + rng.NormFloat64()*0.028
			blurry[j] += mix[j]
		}
		for n := 0; n < 2+rng.Intn(7); n++ {
			e := make([]float64, len(mix))
			for j := range e {
				e[j] = mix[j] + rng.NormFloat64()*0.012
			}
			addFace(ids[(group*37+n*11)%len(ids)], e, 300)
		}
	}
	jonas := s.people.groups["cgroup_circle5"]
	jonas.set("assigned", append(jonas.Assigned(), faceCluster{ID: newClusterID(), Faces: []string{addFace(ids[5], blurry, 12)}}))
}

func demoThumb(c color.RGBA, variant int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			k := uint8((x + y) * 2)
			if variant > 0 && (x/8+y/8)%2 == 0 {
				k /= 2
			}
			img.Set(x, y, color.RGBA{c.R ^ k, c.G, c.B ^ k, 255})
		}
	}
	var b bytes.Buffer
	_ = png.Encode(&b, img)
	return b.Bytes()
}
