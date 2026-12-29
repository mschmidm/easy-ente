package app

// Changes to people, each recorded for undo. Semantics follow the official apps
// (see docs/faces-api.md): assign = add a new cluster to the person, ignore =
// hidden person without name, reject = rejectedFaceIDs, exclude = rejected face
// whose photo stays via manuallyAssigned.

import (
	"context"
	"errors"
	"fmt"
	"sort"
)

// peopleTx records the previous version of every person it touches; caller holds people.mu.
type peopleTx struct {
	ctx    context.Context
	s      *peopleStore
	before map[string]*cgroup
}

// remember notes the version to go back to. Called only once a change is on the server:
// an entry for a change that failed would make undo hit the wrong one.
func (tx *peopleTx) remember(id string, previous *cgroup) {
	if _, ok := tx.before[id]; !ok {
		tx.before[id] = previous
	}
}

// current returns a copy of the person as it is now, nil if there is none.
func (tx *peopleTx) current(id string) *cgroup {
	if g := tx.s.get(id); g != nil {
		return g.clone()
	}
	return nil
}

func (tx *peopleTx) person(id string) (*cgroup, error) {
	g := tx.s.get(id)
	if g == nil {
		return nil, errUnknownPerson
	}
	return g.clone(), nil
}

func (tx *peopleTx) save(g *cgroup) error {
	previous := tx.current(g.ID) // nil: created by this action
	if err := tx.s.write(tx.ctx, g); err != nil {
		return err
	}
	tx.remember(g.ID, previous)
	return nil
}

func (tx *peopleTx) remove(id string) error {
	previous := tx.current(id)
	if err := tx.s.remove(tx.ctx, id); err != nil {
		return err
	}
	tx.remember(id, previous)
	return nil
}

// unignore takes the faces out of ignored persons, deleting unnamed ones that become empty,
// so a face assigned from the ignored review doesn't stay ignored as well.
func (tx *peopleTx) unignore(faceIDs []string) error {
	drop := toSet(faceIDs)
	var hits []*cgroup
	for _, g := range tx.s.all() {
		if !g.Hidden() {
			continue
		}
		for _, c := range g.Assigned() {
			if len(minus(c.Faces, drop)) != len(c.Faces) {
				hits = append(hits, g)
				break
			}
		}
	}
	for _, orig := range hits {
		g := orig.clone()
		var assigned []faceCluster
		for _, c := range g.Assigned() {
			c.Faces = minus(c.Faces, drop)
			if len(c.Faces) > 0 {
				assigned = append(assigned, c)
			}
		}
		if len(assigned) == 0 {
			if n := g.Name(); n == "" || n == "(hidden)" || n == "(ignored)" {
				if err := tx.remove(g.ID); err != nil {
					return err
				}
				continue
			}
			assigned = []faceCluster{}
		}
		g.set("assigned", assigned)
		if err := tx.save(g); err != nil {
			return err
		}
	}
	return nil
}

// act pulls the latest people, applies fn and updates rows; it returns the undo entry.
func (e *faceEngine) act(ctx context.Context, masterKey []byte, message string, fn func(tx *peopleTx) error) (*undoAction, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if !e.built {
		return nil, errors.New("faces are still being grouped")
	}
	e.people.mu.Lock()
	if e.people.api != nil {
		if err := e.people.pull(ctx, masterKey); err != nil {
			e.people.mu.Unlock()
			return nil, err
		}
	}
	tx := &peopleTx{ctx: ctx, s: e.people, before: map[string]*cgroup{}}
	err := fn(tx)
	e.people.mu.Unlock()
	if len(tx.before) == 0 {
		return nil, err
	}
	// Even a partly failed action is recorded, so it can be undone.
	e.nextUndo++
	u := &undoAction{id: e.nextUndo, message: message, before: tx.before}
	e.undo = append(e.undo, u)
	if len(e.undo) > 50 {
		e.undo = e.undo[len(e.undo)-50:]
	}
	e.reconcile()
	return u, err
}

// undoLast takes back the newest change. The UI names the one it means (0 = whichever is newest),
// so that after a failed undo the next one doesn't hit a different change.
func (e *faceEngine) undoLast(ctx context.Context, masterKey []byte, id int) (string, []string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.undo) == 0 {
		return "", nil, errors.New("nothing to undo")
	}
	u := e.undo[len(e.undo)-1]
	if id != 0 && u.id != id {
		return "", nil, fmt.Errorf("a newer change has to be undone first: %s", u.message)
	}
	e.people.mu.Lock()
	if e.people.api != nil {
		if err := e.people.pull(ctx, masterKey); err != nil {
			e.people.mu.Unlock()
			return "", nil, err
		}
	}
	var firstErr error
	for id, before := range u.before {
		cur := e.people.get(id)
		var err error
		switch {
		case before == nil && cur != nil:
			err = e.people.remove(ctx, id)
		case before != nil && cur == nil:
			// Deleted by the action (merge); cgroups can't be revived, so recreate it.
			g := before.clone()
			g.ID = ""
			err = e.people.write(ctx, g)
		case before != nil:
			err = e.people.write(ctx, before.clone())
		}
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	e.people.mu.Unlock()
	if firstErr != nil {
		return "", nil, firstErr
	}
	e.undo = e.undo[:len(e.undo)-1]
	restored := e.reconcile()
	return "Undone: " + u.message, restored, nil
}

func uniqueStrings(in []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func minus(list []string, remove map[string]bool) []string {
	out := make([]string, 0, len(list))
	for _, s := range list {
		if !remove[s] {
			out = append(out, s)
		}
	}
	return out
}

func toSet(list []string) map[string]bool {
	m := make(map[string]bool, len(list))
	for _, s := range list {
		m[s] = true
	}
	return m
}

func faceWord(n int) string {
	if n == 1 {
		return "1 face"
	}
	return fmt.Sprintf("%d faces", n)
}

// --- Actions ---

func (e *faceEngine) assign(ctx context.Context, mk []byte, faceIDs []string, personID string) (*undoAction, error) {
	faceIDs = uniqueStrings(faceIDs)
	if len(faceIDs) == 0 {
		return nil, errors.New("no faces")
	}
	name := e.personName(personID)
	return e.act(ctx, mk, fmt.Sprintf("%s → %s", faceWord(len(faceIDs)), name), func(tx *peopleTx) error {
		g, err := tx.person(personID)
		if err != nil {
			return err
		}
		assigned := g.Assigned()
		assigned = append(assigned, faceCluster{ID: newClusterID(), Faces: faceIDs})
		g.set("assigned", assigned)
		g.set("rejectedFaceIDs", minus(g.Rejected(), toSet(faceIDs)))
		if err := tx.save(g); err != nil {
			return err
		}
		return tx.unignore(faceIDs)
	})
}

func (e *faceEngine) newPerson(ctx context.Context, mk []byte, faceIDs []string, name string) (*undoAction, string, error) {
	faceIDs = uniqueStrings(faceIDs)
	if len(faceIDs) == 0 || name == "" {
		return nil, "", errors.New("faces and name are required")
	}
	var id string
	u, err := e.act(ctx, mk, fmt.Sprintf("New person \"%s\" (%s)", name, faceWord(len(faceIDs))), func(tx *peopleTx) error {
		g := &cgroup{}
		g.normalizeFields()
		g.set("name", name)
		g.set("assigned", []faceCluster{{ID: newClusterID(), Faces: faceIDs}})
		if err := tx.save(g); err != nil {
			return err
		}
		id = g.ID
		return tx.unignore(faceIDs)
	})
	return u, id, err
}

// hiddenGroup creates an ignored person holding the given clusters, like the apps' "ignore".
func hiddenGroup(clusters [][]string) *cgroup {
	g := &cgroup{}
	g.normalizeFields()
	g.set("isHidden", true)
	var assigned []faceCluster
	for _, fs := range clusters {
		if len(fs) > 0 {
			assigned = append(assigned, faceCluster{ID: newClusterID(), Faces: fs})
		}
	}
	g.set("assigned", assigned)
	return g
}

func (e *faceEngine) ignore(ctx context.Context, mk []byte, faceIDs []string) (*undoAction, error) {
	faceIDs = uniqueStrings(faceIDs)
	if len(faceIDs) == 0 {
		return nil, errors.New("no faces")
	}
	return e.act(ctx, mk, fmt.Sprintf("%s ignored", faceWord(len(faceIDs))), func(tx *peopleTx) error {
		return tx.save(hiddenGroup([][]string{faceIDs}))
	})
}

func (e *faceEngine) ignoreRows(ctx context.Context, mk []byte, keys []string) (*undoAction, int, error) {
	e.mu.Lock()
	var clusters [][]string
	n := 0
	for _, k := range uniqueStrings(keys) {
		if row := e.rows[k]; row != nil {
			clusters = append(clusters, append([]string(nil), row.faces...))
			n += len(row.faces)
		}
	}
	e.mu.Unlock()
	if len(clusters) == 0 {
		return nil, 0, errors.New("no groups")
	}
	u, err := e.act(ctx, mk, fmt.Sprintf("%d groups (%s) ignored", len(clusters), faceWord(n)), func(tx *peopleTx) error {
		return tx.save(hiddenGroup(clusters))
	})
	return u, len(clusters), err
}

func (e *faceEngine) reject(ctx context.Context, mk []byte, faceIDs []string, personID string) (*undoAction, error) {
	faceIDs = uniqueStrings(faceIDs)
	name := e.personName(personID)
	return e.act(ctx, mk, fmt.Sprintf("Not %s (%s)", name, faceWord(len(faceIDs))), func(tx *peopleTx) error {
		g, err := tx.person(personID)
		if err != nil {
			return err
		}
		g.set("rejectedFaceIDs", uniqueStrings(append(g.Rejected(), faceIDs...)))
		return tx.save(g)
	})
}

// removeFromPerson takes faces out of a person's clusters and remembers them as rejected.
// With keepPhotos the photos stay with the person via manuallyAssigned ("exclude from matching").
func removeFromPerson(g *cgroup, faceIDs []string, keepPhotos bool) {
	drop := toSet(faceIDs)
	var assigned []faceCluster
	for _, c := range g.Assigned() {
		c.Faces = minus(c.Faces, drop)
		if len(c.Faces) > 0 {
			assigned = append(assigned, c)
		}
	}
	if assigned == nil {
		assigned = []faceCluster{}
	}
	g.set("assigned", assigned)
	g.set("rejectedFaceIDs", uniqueStrings(append(g.Rejected(), faceIDs...)))
	if keepPhotos {
		files := manualFiles(g)
		have := map[int64]bool{}
		for _, f := range files {
			have[f] = true
		}
		for _, f := range faceIDs {
			if id := fileIDOfFace(f); id != 0 && !have[id] {
				files = append(files, id)
				have[id] = true
			}
		}
		sort.Slice(files, func(i, j int) bool { return files[i] < files[j] })
		g.set("manuallyAssigned", files)
	}
}

func (e *faceEngine) removeFaces(ctx context.Context, mk []byte, personID string, faceIDs []string) (*undoAction, error) {
	faceIDs = uniqueStrings(faceIDs)
	name := e.personName(personID)
	return e.act(ctx, mk, fmt.Sprintf("%s removed from %s", faceWord(len(faceIDs)), name), func(tx *peopleTx) error {
		g, err := tx.person(personID)
		if err != nil {
			return err
		}
		removeFromPerson(g, faceIDs, false)
		return tx.save(g)
	})
}

func (e *faceEngine) excludeFaces(ctx context.Context, mk []byte, personID string, faceIDs []string) (*undoAction, error) {
	faceIDs = uniqueStrings(faceIDs)
	name := e.personName(personID)
	return e.act(ctx, mk, fmt.Sprintf("%s excluded from %s's matching", faceWord(len(faceIDs)), name), func(tx *peopleTx) error {
		g, err := tx.person(personID)
		if err != nil {
			return err
		}
		removeFromPerson(g, faceIDs, true)
		return tx.save(g)
	})
}

// merge moves everything of fromID into intoID and deletes fromID (no official
// equivalent; rejected faces that the other person has assigned are dropped).
func (e *faceEngine) merge(ctx context.Context, mk []byte, fromID, intoID string) (*undoAction, error) {
	if fromID == intoID {
		return nil, errors.New("same person")
	}
	msg := fmt.Sprintf("%s merged into %s", e.personName(fromID), e.personName(intoID))
	return e.act(ctx, mk, msg, func(tx *peopleTx) error {
		from, err := tx.person(fromID)
		if err != nil {
			return err
		}
		into, err := tx.person(intoID)
		if err != nil {
			return err
		}
		fromFaces := map[string]bool{}
		for _, c := range from.Assigned() {
			for _, f := range c.Faces {
				fromFaces[f] = true
			}
		}
		into.set("assigned", append(into.Assigned(), from.Assigned()...))
		into.set("rejectedFaceIDs", minus(uniqueStrings(append(into.Rejected(), from.Rejected()...)), fromFaces))
		files := manualFiles(into)
		have := map[int64]bool{}
		for _, f := range files {
			have[f] = true
		}
		for _, f := range manualFiles(from) {
			if !have[f] {
				files = append(files, f)
				have[f] = true
			}
		}
		into.set("manuallyAssigned", files)
		if into.AvatarFaceID() == "" && from.AvatarFaceID() != "" {
			into.set("avatarFaceID", from.AvatarFaceID())
		}
		if err := tx.save(into); err != nil {
			return err
		}
		return tx.remove(fromID)
	})
}

func (e *faceEngine) rename(ctx context.Context, mk []byte, personID, name string) (*undoAction, error) {
	if name == "" {
		return nil, errors.New("name is missing")
	}
	return e.act(ctx, mk, fmt.Sprintf("%s renamed to %s", e.personName(personID), name), func(tx *peopleTx) error {
		g, err := tx.person(personID)
		if err != nil {
			return err
		}
		g.set("name", name)
		return tx.save(g)
	})
}

func (e *faceEngine) setAvatar(ctx context.Context, mk []byte, personID, faceID string) (*undoAction, error) {
	return e.act(ctx, mk, fmt.Sprintf("Changed %s's profile picture", e.personName(personID)), func(tx *peopleTx) error {
		g, err := tx.person(personID)
		if err != nil {
			return err
		}
		g.set("avatarFaceID", faceID)
		return tx.save(g)
	})
}

// unhide: unnamed ignored persons are deleted (web), named ones are un-hidden (mobile).
func (e *faceEngine) unhide(ctx context.Context, mk []byte, personID string) (*undoAction, error) {
	return e.act(ctx, mk, "No longer ignored", func(tx *peopleTx) error {
		g, err := tx.person(personID)
		if err != nil {
			return err
		}
		if n := g.Name(); n == "" || n == "(hidden)" || n == "(ignored)" {
			return tx.remove(personID)
		}
		g.set("isHidden", false)
		return tx.save(g)
	})
}

func (e *faceEngine) personName(id string) string {
	e.people.mu.Lock()
	defer e.people.mu.Unlock()
	if g := e.people.get(id); g != nil {
		if g.Name() != "" {
			return g.Name()
		}
		return "ignored person"
	}
	return "?"
}
