# easy-ente

A small local client for Ente Photos that gives a few things a fast, simple UI —
things the official apps make cumbersome or don't offer at all:

- **Similar images**: find near-duplicates (e.g. an original and its
  compressed copy) and clean them up in bulk, keeping the smallest file per group by default.
- **Faces & People**: assign unrecognised faces to people, fix wrong matches, and
  merge/rename people — with an undo-able, keyboard-driven flow.
- **Map**: a 2D map of everyone in your library, grouped by who appears together most.

Everything runs locally against your own (self-hosted or hosted) Ente server; the app
just gives you a better UI on top of it, nothing is sent anywhere else.

This is an unofficial project, not affiliated with or endorsed by Ente.

| Similar images | Faces |
|---|---|
| ![Similar images: the original marked for deletion, the compressed copy kept](docs/screenshots/similar.jpg) | ![Faces: groups of unassigned faces with suggested people](docs/screenshots/faces.jpg) |
| **People** | **Map** |
| ![People: grid of everyone in the library](docs/screenshots/people.jpg) | ![Map: people who are often on the same photos are close together](docs/screenshots/map.jpg) |

<sub>Nobody in the screenshots exists: the faces are AI-generated, from
[Synthetic Identity Faces](https://huggingface.co/datasets/willalexm/synthetic-identity-faces) by willalexm
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), cropped, resized, recoloured and combined).</sub>

## Install

Download the file for your system from the [latest release](https://github.com/mschmidm/easy-ente/releases/latest),
unpack it and start `easy-ente`. It opens in your browser at http://127.0.0.1:8765; quit it with Ctrl+C.

On **macOS**, the terminal is easiest (the app is not signed by Apple, so macOS blocks it when downloaded with a browser):

```sh
# Apple Silicon; for Intel Macs use easy-ente-macos-x64.tar.gz
curl -fL https://github.com/mschmidm/easy-ente/releases/latest/download/easy-ente-macos-arm64.tar.gz | tar xz easy-ente
./easy-ente
```

> [!WARNING]
> **Linux and Windows are experimental.** These builds pass the automated tests, but have not been used with a real
> Ente library yet. Please [report problems](https://github.com/mschmidm/easy-ente/issues).

On **Linux (experimental)** use `easy-ente-linux-x64-experimental.tar.gz` or `easy-ente-linux-arm64-experimental.tar.gz`
the same way. On **Windows (experimental)**, unpack `easy-ente-windows-x64-experimental.zip` and run `easy-ente.exe`;
if SmartScreen warns, choose "More info" → "Run anyway".

All systems:

```sh
./easy-ente -endpoint ente.example.com/api  # self-hosted server (default: https://api.ente.com)
./easy-ente -demo                           # try it with synthetic data, nothing is sent to Ente
```

## Build from source

You need [Go](https://go.dev/dl/) 1.26+, [Node.js](https://nodejs.org/) and [pnpm](https://pnpm.io/installation).

```sh
pnpm -C web install                       # once
go generate && go build -tags nodynamic -o easy-ente . && ./easy-ente     # builds the web UI, opens http://127.0.0.1:8765
```

The web UI lives in `web/` (Vite, plain ES modules in `web/src/`); `go generate` runs
`pnpm -C web build` and the binary embeds `web/dist`. For UI work with hot reload:

```sh
./easy-ente -dev -no-open          # backend accepts the fixed API token "dev"
pnpm -C web dev                    # http://localhost:5173 (EASY_ENTE_PORT=… if the backend uses another port)
```

With a self-hosted server, thumbnails and originals are loaded like the web app does:
`/files/{thumbnail,download}/v3/:id` (pre-signed URL), or on older servers
`/files/{preview,download}/:id?token=…` (redirect to storage).
The grid only shows Ente's small thumbnails; the original is downloaded only via ⤢.

### Platforms

Developed and used on macOS. Linux and Windows are experimental (see [Install](#install)):

- HEIC originals work everywhere; RAW, TIFF etc. need [ImageMagick 7](https://imagemagick.org/) (`magick`) on Linux and Windows.
- On Linux the login is only remembered if a Secret Service keyring (GNOME Keyring, KWallet, …) is running.

## Local data

- Login (token + keys): system keyring, entry "easy-ente" (macOS Keychain, Windows Credential Manager,
  Secret Service on Linux). "Log out" removes it.
- Library cache (file list, file keys, metadata, CLIP embeddings), unencrypted, mode 0600:
  `~/Library/Application Support/easy-ente/<server>/<userID>/library.gob`
- Thumbnails: `~/Library/Caches/easy-ente/<server>/<userID>/thumbs/`
- On Linux these are in `~/.config/easy-ente` and `~/.cache/easy-ente`, on Windows in `%AppData%\easy-ente` and
  `%LocalAppData%\easy-ente`.
- Manual keep/delete clicks: the browser's localStorage.

On startup the cache loads right away; the app then syncs only changed albums
and missing embeddings in the background.

Log in with your Ente email and password (TOTP, email code and passkey are supported).
The password is never stored; see "Local data" for what is.

## Similar images

1. Loads all albums and files you own (excluding hidden albums and videos) and decrypts them locally.
2. Downloads the CLIP embeddings Ente already computed (`/files/data/fetch`, type `mldata`).
   Photos that were never indexed on a device do not show up.
3. Groups them like `similar_images_service.dart` on Android: cosine distance ≤ threshold
   (default 0.04), at most 100 neighbours, same tabs (≤0.001 / ≤0.02 / above).
   Difference: Android also requires the same recognised people in every photo of a group;
   easy-ente skips that check.
4. Pre-selection by strategy ("keep smallest" is the default). Favourites are never pre-selected,
   and groups where every file is marked are skipped.
5. "Move to trash" uses `/files/trash`; files stay recoverable in Ente for 30 days.

### Checking match quality

- Sort by "Least similar first" to see the weakest matches first.
- Each group shows the difference in capture time. Compressed copies usually share the capture
  time of their original; groups more than 60 s apart are shown in red and can be sorted with
  "Largest time difference".

### Reference code

`internal/app/stream.go` and `stream_utils.go` are copied from `ente-io/ente` (cli, AGPL-3.0).
A sparse clone of `ente-io/ente` for reference lives in `ente/` (git-ignored; update with `git -C ente pull`).


## Faces & People

Assign unrecognised faces to people, compatible with the Ente apps (people are Ente "cgroups").
Open directly with `http://127.0.0.1:8765/#faces` or `#people`.

- **Changes are written to Ente right away** (visible in all Ente apps); every action can be undone with `Z`.
- **Rows:** each row is a group of unassigned faces (clustering ported from the Ente web app,
  seeded by existing and ignored people). On the right: up to 5 suggested people with the
  person's most similar face; suggestions below ~7 % are not offered.
- **Keyboard** (always acts on the green "ACTIVE" row): `1–5` assign · `⇧1–5` not this person ·
  `⌥1–5` exclude that person's shown face from matching · `N` new person · `I` ignore ·
  `Space` skip · `E` show all faces (uncheck faces to act on a subset) · `/` search · `Z` undo · `↑/↓`.
- **Exclude from matching:** the face leaves the person's face list but the photo stays with the
  person (Ente `manuallyAssigned`), so blurry faces stop pulling in wrong matches.
- **People:** people grid, rename, merge, profile picture, un-ignore; per person the worst-fitting
  faces first, to remove wrong ones ("Not this person") or exclude them from matching.
- Every action can be undone (`Z`). API contract: `docs/faces-api.md`.


## Map (people map)

`http://127.0.0.1:8765/#map`: every named person on a 2D map. People who are often on the same photos
end up close together (ForceAtlas2 layout of the co-occurrence graph, via sigma.js + graphology);
the ring colour marks circles of people (Louvain communities). Ignored people are left out.

- **Relative closeness** (default): shared photos / √(photos A · photos B), so people with many photos don't pull
  everyone to themselves. **Absolute**: number of shared photos.
- **Min. shared** ignores weaker links; **Connected only** hides people without a visible link.
- Click a person: who they are on photos with and how often; click a name to see the shared photos (click one for the original).
  `/` search, `Esc` back. The layout is deterministic; "Rearrange" tries a different arrangement.
- API: `GET /api/people/graph` → `{"nodes":[{"id","name","avatarFaceID","photos"}],"edges":[{"a","b","together"}]}`,
  `GET /api/people/together?a=…&b=…` → `{"files":[{"id","title","creationTime"}]}` (409 while faces are not ready).

## License

[AGPL-3.0](LICENSE), like Ente itself, from which parts of the code are copied or ported. The screenshots use
CC BY 4.0 images, see above.
