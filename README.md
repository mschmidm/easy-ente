# easy-ente

A small local client for Ente Photos that gives a few things a fast, simple UI —
things the official apps make cumbersome or don't offer at all:

- **Similar images**: find near-duplicates (e.g. an original and its
  compressed copy) and clean them up in bulk; you choose once whether the best quality or the smallest file stays.
- **Faces & People**: assign unrecognised faces to people, fix wrong matches, and
  merge/rename people — with an undo-able, keyboard-driven flow.
- **Map**: a 2D map of everyone in your library, grouped by who appears together most.

Everything runs locally against your own (self-hosted or hosted) Ente server; the app
just gives you a better UI on top of it, nothing is sent anywhere else.

This is an unofficial project, not affiliated with or endorsed by Ente.

![Start page: name faces or free up space](docs/screenshots/start.jpg)

| Name faces | Clean up |
|---|---|
| ![Name faces: one group of photos and the people it could be](docs/screenshots/faces.jpg) | ![Clean up: the original stays, the compressed copies go to the trash](docs/screenshots/similar.jpg) |
| **People** | **Who's with whom** |
| ![People: grid of everyone in the library](docs/screenshots/people.jpg) | ![Map: people who are often on the same photos are close together](docs/screenshots/map.jpg) |

<sub>Nobody in the screenshots exists: the faces are AI-generated, from
[Synthetic Identity Faces](https://huggingface.co/datasets/willalexm/synthetic-identity-faces) by willalexm
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), cropped and resized).</sub>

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

The login page asks for your email, password and server: leave it at `ente.com`, or type the address of your own
Ente server (e.g. `photos.example.com`). The app checks the address and remembers it.

To look around first, without an account:

```sh
./easy-ente -demo   # synthetic data, nothing is sent to Ente
```

<sub>If you prefer the terminal, `-endpoint photos.example.com/api` sets the server too; `./easy-ente -h` lists all options.</sub>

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

Tests: `go test ./...` and `pnpm -C web test`.

After changing the UI, `node scripts/screenshots/take.mjs` takes the screenshots above again (add names such as
`faces map` for only some). It uses the demo with AI-generated photos, which it downloads once (12 MB) into
`docs/demo-images/`, and needs Node 22 or newer and Chrome, Chromium, Brave or Edge.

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
- Address of the server used last: `~/Library/Application Support/easy-ente/server.txt`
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
4. On first use you choose which copy stays: best quality or smallest file (more under "Options").
   Only copies (≤0.001) are marked by themselves; in the other tabs nothing is marked until you ask for it.
   Favourites are never marked by themselves, and one photo of each group always stays.
5. "Move to trash" uses `/files/trash`; files stay recoverable in Ente for 30 days.

### Checking match quality

- Options → Order → "Least alike first" shows the weakest matches first.
- Compressed copies usually share the capture time of their original; groups more than 60 s apart say
  "Taken … apart, look closely" and can be sorted with "Furthest apart in time".
- "Compare" shows two photos of a group on top of each other, with a divider to drag.

### Reference code

`internal/app/stream.go` and `stream_utils.go` are copied from `ente-io/ente` (cli, AGPL-3.0).
A sparse clone of `ente-io/ente` for reference lives in `ente/` (git-ignored; update with `git -C ente pull`).


## Faces & People

Assign unrecognised faces to people, compatible with the Ente apps (people are Ente "cgroups").
Open directly with `http://127.0.0.1:8765/#faces` or `#people`.

- **Changes are written to Ente right away** (visible in all Ente apps); every action can be undone with `Z`.
- **Name faces** shows one group of unassigned faces at a time (clustering ported from the Ente web app,
  seeded by existing and ignored people), next to up to 5 suggested people with the person's most similar
  face; suggestions below ~7 % are not offered. Click a photo of the group to leave it out.
- The next group appears at once: changes are saved in the background, one after the other (`web/src/library.js`),
  and the waiting groups then get fresh suggestions.
- **Keyboard:** `1–5` assign · `⇧1–5` not this person · `⌥1–5` bad photo · `N` type a name · `I` ignore ·
  `Space` skip · `E` show all photos · `←/→` previous/next · `Z` undo · `?` all shortcuts.
- **Bad photo:** the face leaves the person's face list but the photo stays with the person (Ente
  `manuallyAssigned`), so blurry faces stop pulling in wrong matches. A photo that is suggested for many
  groups next to other people is pointed out.
- **People:** people grid, rename, merge, profile picture, un-ignore; per person the worst-fitting
  faces first, to remove wrong ones ("Not …") or mark bad photos.
- Every action can be undone (`Z`). API contract: `docs/faces-api.md`.


## Map (people map)

People → "Who's with whom" (`http://127.0.0.1:8765/#map`): every named person on a 2D map. People who are often on the same photos
end up close together (ForceAtlas2 layout of the co-occurrence graph, via sigma.js + graphology);
the ring colour marks circles of people (Louvain communities). Ignored people are left out.

- Options → "Close together means": **Rarely apart** (default): shared photos / √(photos A · photos B), so people with many photos don't pull
  everyone to themselves. **Most photos together**: number of shared photos.
- **Draw a line from** ignores weaker links; **Hide people without a line** hides unconnected people.
- Click a person: who they are on photos with and how often; click a name to see the shared photos (click one for the original).
  `/` search, `Esc` back. The layout is deterministic; "Arrange differently" tries a different arrangement.
- API: `GET /api/people/graph` → `{"nodes":[{"id","name","avatarFaceID","photos"}],"edges":[{"a","b","together"}]}`,
  `GET /api/people/together?a=…&b=…` → `{"files":[{"id","title","creationTime"}]}` (409 while faces are not ready).

## License

[AGPL-3.0](LICENSE), like Ente itself, from which parts of the code are copied or ported. The screenshots use
CC BY 4.0 images, see above.
