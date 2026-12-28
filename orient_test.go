package main

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// A face box in the top-left of the upright image must be cropped from there,
// even when the JPEG stores the pixels rotated by 180° with EXIF orientation 3.
func TestCropHonoursOrientation(t *testing.T) {
	upright := image.NewRGBA(image.Rect(0, 0, 200, 100))
	for y := 0; y < 100; y++ {
		for x := 0; x < 200; x++ {
			c := color.RGBA{0, 0, 255, 255} // blue background
			if x < 50 && y < 50 {
				c = color.RGBA{255, 0, 0, 255} // red "face" top-left
			}
			upright.Set(x, y, c)
		}
	}
	// Store rotated by 180° and tag with orientation 3, like the Samsung photos.
	stored := orient(upright, 3)
	dir := t.TempDir()
	path := filepath.Join(dir, "t.jpg")
	var b bytes.Buffer
	_ = jpeg.Encode(&b, stored, &jpeg.Options{Quality: 95})
	_ = os.WriteFile(path, b.Bytes(), 0o600)
	if out, err := exec.Command("exiftool", "-overwrite_original", "-Orientation#=3", path).CombinedOutput(); err != nil {
		// No exiftool: write the APP1 segment ourselves.
		_ = out
		data := b.Bytes()
		exif := []byte("Exif\x00\x00MM\x00\x2a\x00\x00\x00\x08\x00\x01\x01\x12\x00\x03\x00\x00\x00\x01\x00\x03\x00\x00\x00\x00\x00\x00")
		seg := append([]byte{0xFF, 0xE1, byte((len(exif) + 2) >> 8), byte(len(exif) + 2)}, exif...)
		data = append(append(append([]byte{}, data[:2]...), seg...), data[2:]...)
		_ = os.WriteFile(path, data, 0o600)
	}
	data, _ := os.ReadFile(path)
	if o := jpegOrientation(data); o != 3 {
		t.Fatalf("orientation = %d, want 3", o)
	}
	crop, err := cropFace(data, &face{X: 0.05, Y: 0.1, W: 0.1, H: 0.3})
	if err != nil {
		t.Fatal(err)
	}
	img, _ := jpeg.Decode(bytes.NewReader(crop))
	cb := img.Bounds()
	r, _, bl, _ := img.At(cb.Dx()/2, cb.Dy()/2).RGBA()
	if r < bl {
		t.Fatalf("crop centre is blue, the face was cropped from the wrong place")
	}
}
