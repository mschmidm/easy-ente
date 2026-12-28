# Faces API (easy-ente backend ↔ web UI contract)

All endpoints need the per-launch token like the rest of the API (`X-Easy-Ente` header,
or `?t=<token>` for images). JSON in/out. Errors: HTTP 4xx/5xx with `{"error": "..."}`.

Terms:
- **faceID**: Ente face ID, `"<fileID>_<x1>_<y1>_<x2>_<y2>"`.
- **cluster row**: a group of *unassigned* faces that look like the same person
  (computed locally, like the apps do). `key` is a local ID, stable until the next
  re-clustering (`POST /api/faces/recluster` or a sync).
- **person**: an Ente "cgroup". `hidden` = ignored persons (strangers).

## State

`GET /api/faces/state`
```json
{
  "ready": true,                 // false while syncing / clustering
  "message": "…",                // status text for the header
  "people": [{"id":"cgroup_…","name":"Anna","hidden":false,"faceCount":412,"avatarFaceID":"123_…"}],
  "stats": {"faces": 52311, "assigned": 40100, "ignored": 3021, "unassigned": 9190, "rows": 2310},
  "undo": [{"id": 7, "message": "12 Gesichter → Anna"}]   // newest first, max 20
}
```

`POST /api/faces/recluster` `{}` → `{"ok":true}`; re-pulls people and rebuilds rows in the background (`ready` becomes false, then true).

## Rows

`GET /api/faces/rows?offset=0&limit=30&sort=size|confidence&minFaces=1&minBlur=10&minScore=0.8`
- `sort=size`: most faces first. `sort=confidence`: highest top-suggestion probability first.
- `minFaces`: hide rows with fewer faces. `minBlur` (sharpness, higher = sharper, 10…1000) and
  `minScore` (detection confidence 0.8…1): faces below are removed from rows (rows that become empty disappear).
- `source=ignored`: instead of open rows, list every cluster of an ignored person as a row
  (key `h:<personID>:<clusterID>`), with suggestions from the visible people and the same filters —
  for finding ignored strangers who have since been created as people.
```json
{
  "total": 2310,
  "rows": [{
    "key": "r_42",
    "faceCount": 37,
    "coverFaceID": "123_…",            // best-quality face of the row
    "faceIDs": ["123_…", "…"],         // all faces of the row (sorted best quality first)
    "suggestions": [                   // max 5, best first; may be empty
      {"personID":"cgroup_…","name":"Anna","similarity":0.71,"probability":0.93,
       "bestFaceID":"456_…",           // the person's face most similar to this row
       "faceCount":412}
    ]
  }]
}
```

`GET /api/faces/row?key=r_42` → `{"row": <row as above>}` or `{"row": null}` if gone.

## Images

- `GET /api/face/<faceID>?t=<token>` → JPEG crop of the face (padded, short side ≈ 256 px).
- `GET /api/face-context/<faceID>` →
  `{"fileID":123,"title":"IMG_1.jpg","creationTime":<µs>,"albums":["…"],"box":{"x":0.1,"y":0.2,"w":0.1,"h":0.12}}`
  (box relative 0..1 to the photo). The full photo thumbnail is `/api/thumb/<fileID>?t=<token>`.

## Actions on rows

All take the faces to act on (the whole row, or the subset the user kept checked when the
row is expanded). Faces not included stay in the row. All return
```json
{"ok": true, "undoID": 8, "message": "37 Gesichter → Anna", "row": <remaining row or null>}
```
- `POST /api/faces/assign` `{"faceIDs":[…], "personID":"cgroup_…"}`
- `POST /api/faces/new-person` `{"faceIDs":[…], "name":"Anna"}` (response also has `"personID"`)
  Both also take the faces out of any ignored person (an unnamed one that becomes empty is deleted).
  For ignored rows pass `"rowKey":"h:…"` (also to `reject`); `row` is then what is left of that ignored cluster.
- `POST /api/faces/ignore` `{"faceIDs":[…]}` — creates a hidden person (never suggested again)
- `POST /api/faces/reject` `{"faceIDs":[…], "personID":"cgroup_…"}` — "Not this person":
  the row stays; the returned `row` has the new suggestions without that person.
- `POST /api/faces/ignore-rows` `{"keys":["r_1","r_2"]}` — bulk ignore of whole rows
  (one hidden person holding all of them). Response: `{"ok":true,"undoID":9,"message":"…","count":120}`.

`POST /api/faces/undo` `{}` → `{"ok":true,"message":"Undone: 37 faces → Anna","restoredKeys":["r_42"]}`
(undoes the newest action; restored rows are available again via `/rows` / `/row`).

## People

- `GET /api/people/<personID>/faces?sort=outlier|recent` →
  `{"person": {...}, "faces": [{"faceID":"…","fileID":123,"distance":0.41}]}` — `outlier`: worst fitting first
  (`distance` = 1 − cosine similarity to the person's centroid).
- `POST /api/people/remove-faces` `{"personID":"…","faceIDs":[…]}` — "Not this person" for assigned faces
  (removed and remembered as rejected). → action response (without `row`).
- `POST /api/people/exclude-faces` `{"personID":"…","faceIDs":[…], "rowKey":"r_42"?}` — "Exclude from
  matching": the photos stay with the person (Ente `manuallyAssigned` = file IDs), but these faces no
  longer count for matching/suggestions (removed from the person's faces, remembered as rejected) and are
  never shown as unassigned rows. With `rowKey`, the response's `row` is that row with recomputed suggestions
  (use it on a suggestion card whose `bestFaceID` is a bad/blurry face). → action response.
- `POST /api/people/merge` `{"fromID":"…","intoID":"…"}` → action response.
- `POST /api/people/rename` `{"personID":"…","name":"…"}` → action response.
- `POST /api/people/avatar` `{"personID":"…","faceID":"…"}` → action response.
- `POST /api/people/unhide` `{"personID":"…"}` → action response (un-ignore).

Every action is undoable via `/api/faces/undo`.
