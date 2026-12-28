// easy-ente: a small local client for Ente Photos.
//
// It logs in to your Ente account, downloads the CLIP embeddings that Ente's
// ML indexing already stored, groups similar photos like the Android app does,
// and lets you choose which copy to keep before moving the rest to trash.
package main

import (
	"embed"

	"easy-ente/internal/app"
)

// The web UI is built with `pnpm -C web build` (see README).
//
//go:generate pnpm -C web build
//go:embed web/dist
var webFS embed.FS

func main() { app.Run(webFS) }
