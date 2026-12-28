package main

// Serving originals for the comparison view: unpack Live Photos, convert
// formats the browser can't show (HEIC, RAW, …) to JPEG.

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"image/jpeg"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/gen2brain/heic"
)

type viewable struct {
	data        []byte
	contentType string
	converted   bool
}

// originalCache keeps the last few viewable originals in memory; they are large.
type originalCache struct {
	mu    sync.Mutex
	items map[int64]*viewable
	order []int64
}

func (c *originalCache) get(id int64) *viewable {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.items[id]
}

func (c *originalCache) put(id int64, v *viewable) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		c.items = map[int64]*viewable{}
	}
	if _, ok := c.items[id]; !ok {
		c.order = append(c.order, id)
	}
	c.items[id] = v
	for len(c.order) > 8 {
		delete(c.items, c.order[0])
		c.order = c.order[1:]
	}
}

var browserTypes = map[string]bool{"image/jpeg": true, "image/png": true, "image/gif": true, "image/webp": true, "image/bmp": true}

func isoBrand(data []byte) string {
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		return string(data[8:12])
	}
	return ""
}

func makeViewable(ctx context.Context, data []byte) (*viewable, error) {
	// Live Photos are stored as a zip with the still image and the video.
	if bytes.HasPrefix(data, []byte("PK\x03\x04")) {
		img, err := stillFromLivePhoto(data)
		if err != nil {
			return nil, err
		}
		data = img
	}
	ct := http.DetectContentType(data)
	if browserTypes[ct] {
		return &viewable{data: data, contentType: ct}, nil
	}
	if isoBrand(data) == "avif" {
		return &viewable{data: data, contentType: "image/avif"}, nil
	}
	out, err := toJPEG(ctx, data)
	if err != nil {
		return nil, fmt.Errorf("converting %s for the browser: %w", describe(data, ct), err)
	}
	return &viewable{data: out, contentType: "image/jpeg", converted: true}, nil
}

func describe(data []byte, ct string) string {
	if b := isoBrand(data); b != "" {
		return "ftyp " + strings.TrimSpace(b)
	}
	return ct
}

func stillFromLivePhoto(data []byte) ([]byte, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fmt.Errorf("reading live photo: %w", err)
	}
	for _, f := range zr.File {
		ext := strings.ToLower(filepath.Ext(f.Name))
		if ext == ".mov" || ext == ".mp4" || strings.HasPrefix(f.Name, "__MACOSX") {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return nil, err
		}
		defer rc.Close()
		return io.ReadAll(rc)
	}
	return nil, errors.New("live photo has no image")
}

// toJPEG converts formats the browser can't show, at (nearly) maximum quality so the
// conversion adds no visible artifacts. macOS brings a converter for everything; elsewhere
// HEIC is decoded in-process and other formats (RAW, TIFF, …) need ImageMagick 7.
func toJPEG(ctx context.Context, data []byte) ([]byte, error) {
	if runtime.GOOS == "darwin" {
		return convertWith(ctx, data, "sips", func(in, out string) []string {
			return []string{"-s", "format", "jpeg", "-s", "formatOptions", "100", in, "--out", out}
		})
	}
	var heicErr error
	if isHEIC(data) {
		var out []byte
		if out, heicErr = heicToJPEG(data); heicErr == nil {
			return out, nil
		}
	}
	if _, err := exec.LookPath("magick"); err != nil {
		if heicErr != nil {
			return nil, heicErr
		}
		return nil, errors.New("this format needs ImageMagick 7 (magick) to be installed")
	}
	return convertWith(ctx, data, "magick", func(in, out string) []string {
		return []string{in, "-quality", "98", out}
	})
}

func isHEIC(data []byte) bool {
	switch isoBrand(data) {
	case "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1":
		return true
	}
	return false
}

func heicToJPEG(data []byte) ([]byte, error) {
	img, err := heic.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("decoding HEIC: %w", err)
	}
	var b bytes.Buffer
	if err := jpeg.Encode(&b, img, &jpeg.Options{Quality: 98}); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// convertWith runs an external converter on temporary files.
func convertWith(ctx context.Context, data []byte, tool string, args func(in, out string) []string) ([]byte, error) {
	dir, err := os.MkdirTemp("", "easy-ente-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	in, out := filepath.Join(dir, "in"), filepath.Join(dir, "out.jpg")
	if err := os.WriteFile(in, data, 0o600); err != nil {
		return nil, err
	}
	if msg, err := exec.CommandContext(ctx, tool, args(in, out)...).CombinedOutput(); err != nil {
		return nil, fmt.Errorf("%s: %v: %s", tool, err, strings.TrimSpace(string(msg)))
	}
	return os.ReadFile(out)
}
