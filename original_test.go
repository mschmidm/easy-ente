package main

import (
	"archive/zip"
	"bytes"
	"context"
	"image/color"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestMakeViewable(t *testing.T) {
	dir := t.TempDir()
	png := filepath.Join(dir, "a.png")
	if err := os.WriteFile(png, demoThumb(rgbaArr{200, 10, 10, 255}.rgba(), 0), 0o600); err != nil {
		t.Fatal(err)
	}
	heic := filepath.Join(dir, "a.heic")
	if out, err := exec.Command("sips", "-s", "format", "heic", png, "--out", heic).CombinedOutput(); err != nil {
		t.Skipf("sips cannot write heic: %v %s", err, out)
	}
	data, _ := os.ReadFile(heic)
	v, err := makeViewable(context.Background(), data)
	if err != nil || v.contentType != "image/jpeg" || !v.converted {
		t.Fatalf("heic: %v %+v", err, v)
	}
	// Live photo zip with the HEIC still and a fake video.
	var b bytes.Buffer
	zw := zip.NewWriter(&b)
	w, _ := zw.Create("IMG_1.mov")
	w.Write([]byte("video"))
	w, _ = zw.Create("IMG_1.heic")
	w.Write(data)
	zw.Close()
	v, err = makeViewable(context.Background(), b.Bytes())
	if err != nil || v.contentType != "image/jpeg" {
		t.Fatalf("live: %v", err)
	}
	pngData, _ := os.ReadFile(png)
	v, _ = makeViewable(context.Background(), pngData)
	if v.contentType != "image/png" || v.converted {
		t.Fatalf("png should pass through: %+v", v.contentType)
	}
}

// Linux and Windows have no sips: HEIC is decoded in-process there.
func TestHEICWithoutSips(t *testing.T) {
	data, err := os.ReadFile("testdata/quadrant.heic") // 96x64, blue with a red top-left quarter
	if err != nil {
		t.Fatal(err)
	}
	if !isHEIC(data) {
		t.Fatalf("not recognised as HEIC: brand %q", isoBrand(data))
	}
	out, err := heicToJPEG(data)
	if err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatal(err)
	}
	if b := img.Bounds(); b.Dx() != 96 || b.Dy() != 64 {
		t.Fatalf("size %v", b)
	}
	if r, _, b, _ := img.At(20, 14).RGBA(); r < 0xC000 || b > 0x4000 {
		t.Errorf("top left should be red, got r=%x b=%x", r, b)
	}
	if r, _, b, _ := img.At(75, 50).RGBA(); b < 0xC000 || r > 0x4000 {
		t.Errorf("bottom right should be blue, got r=%x b=%x", r, b)
	}
}

type rgbaArr [4]uint8

func (a rgbaArr) rgba() color.RGBA { return color.RGBA{a[0], a[1], a[2], a[3]} }
