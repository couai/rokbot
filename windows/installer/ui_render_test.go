package main

import (
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"testing"
)

func surfaceToImage(s *pixelSurface) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, int(s.w), int(s.h)))
	for y := 0; y < int(s.h); y++ {
		for x := 0; x < int(s.w); x++ {
			off := (y*int(s.w) + x) * 4
			doff := img.PixOffset(x, y)
			img.Pix[doff+0] = s.bits[off+2]
			img.Pix[doff+1] = s.bits[off+1]
			img.Pix[doff+2] = s.bits[off+0]
			img.Pix[doff+3] = s.bits[off+3]
		}
	}
	return img
}

func renderPreviewSurface(phase int) *pixelSurface {
	w, h := int32(640), int32(420)
	s := &pixelSurface{bits: make([]byte, int(w)*int(h)*4), w: w, h: h}
	ink := makeColor(0x1b, 0x1f, 0x29)
	inkSoft := makeColor(0x5c, 0x63, 0x73)
	sky := makeColor(0x38, 0xbd, 0xf8)
	mist := makeColor(0xed, 0xf9, 0xfd)
	mistLow := makeColor(0xd1, 0xf1, 0xf8)
	paper := makeColor(0xff, 0xff, 0xff)
	line := makeColor(0xe3, 0xec, 0xf2)
	wash := makeColor(0xf5, 0xfa, 0xfd)
	outline := makeColor(0x8b, 0x95, 0xa8)

	s.fillRectColor(0, 0, w, h, paper)
	bannerW := int32(176)
	s.fillVerticalGradient(0, 0, bannerW, h, mist, mistLow)
	s.drawRokBotIcon((bannerW-80)/2, 30, 80, 80, true, ink)
	s.fillRectColor(22, h-44, bannerW-22, h-43, mixColor(mistLow, outline, 0.35))

	// Stepper
	baseY, stepH, cx := int32(206), int32(38), 34.0
	for i := 0; i < 2; i++ {
		seg := mixColor(line, mistLow, 0.45)
		if i < phase {
			seg = sky
		}
		s.fillRectColor(int32(cx)-1, baseY+int32(i)*stepH+10, int32(cx)+1, baseY+int32(i+1)*stepH+10, seg)
	}
	for i := 0; i < 3; i++ {
		cy := float64(baseY + int32(i)*stepH + 10)
		if i == phase {
			s.fillDisc(cx, cy, 11, sky, 0.22)
			s.fillDisc(cx, cy, 7, sky, 1)
			s.fillDisc(cx, cy, 2, paper, 1)
		} else if i < phase {
			s.fillDisc(cx, cy, 8, sky, 1)
			s.drawCheckmark(cx, cy, 10, 1.8, paper)
		} else {
			s.fillDisc(cx, cy, 7, paper, 0.75)
			s.strokeRing(cx, cy, 7, 1.5, outline)
		}
	}

	s.fillRectColor(bannerW-1, 0, bannerW, h, line)
	contentX, pad := bannerW+1+28, int32(28)
	contentW := w - contentX - pad
	s.drawRokBotIcon(contentX, 26, 36, 36, false, 0)
	s.fillRectColor(contentX, 84, w-pad, 85, line)

	if phase != 2 {
		editBoxW := contentW - 80 - 10
		s.fillRoundedBox(contentX, 128, contentX+editBoxW, 166, 8, paper, mixColor(line, outline, 0.35), 1.0)
		s.fillRoundedBox(contentX+editBoxW+10, 128, contentX+contentW, 166, 8, paper, mixColor(line, outline, 0.4), 1.0)
		s.fillRoundedBox(contentX, 186, contentX+17, 186+17, 5, ink, ink, 1.2)
		s.drawCheckmark(float64(contentX)+8.5, 186+8.5, 17*0.64, 2, paper)
	} else {
		s.fillRoundedBox(contentX, 104, contentX+contentW, 204, 10, wash, mixColor(sky, line, 0.45), 1.0)
		s.fillDisc(float64(contentX+30), float64(104+32), 15, sky, 1)
		s.drawCheckmark(float64(contentX+30), float64(104+32), 16, 2, paper)
		s.fillRoundedBox(contentX, 220, contentX+17, 220+17, 5, ink, ink, 1.2)
		s.drawCheckmark(float64(contentX)+8.5, 220+8.5, 17*0.64, 2, paper)
	}

	// Progress bar
	s.fillRoundedBox(contentX, 288, contentX+contentW, 296, 4, wash, line, 1.0)
	if phase > 0 {
		pct := 0.55
		if phase == 2 {
			pct = 1.0
		}
		fw := int32(math.Round(float64(contentW) * pct))
		s.fillRoundedBox(contentX, 288, contentX+fw, 296, 4, sky, sky, 0)
	}

	// Footer
	footerY := h - 70
	footerBg := mixColor(paper, wash, 0.55)
	s.fillRectColor(bannerW, footerY, w, footerY+1, line)
	s.fillRectColor(bannerW, footerY+1, w, h, footerBg)
	btnW, btnH, btnY := int32(98), int32(36), h-53
	s.fillRoundedBox(w-pad-btnW*2-10, btnY, w-pad-btnW-10, btnY+btnH, 8, ink, ink, 1.0)
	s.fillRoundedBox(w-pad-btnW, btnY, w-pad, btnY+btnH, 8, paper, mixColor(line, outline, 0.4), 1.0)
	_ = inkSoft
	return s
}

func TestPixelSurfaceRendersIconAndRoundedShapes(t *testing.T) {
	s := renderPreviewSurface(0)
	if outDir := os.Getenv("ROKBOT_PREVIEW_OUT"); outDir != "" {
		for _, tc := range []struct {
			name  string
			phase int
		}{{"preview_options.png", 0}, {"preview_done.png", 2}} {
			f, err := os.Create(filepath.Join(outDir, tc.name))
			if err != nil {
				t.Fatal(err)
			}
			if err := png.Encode(f, surfaceToImage(renderPreviewSurface(tc.phase))); err != nil {
				f.Close()
				t.Fatal(err)
			}
			f.Close()
		}
	}

	// Top-left pixel should carry the mist top colour in BGRA order.
	if s.bits[0] != 0xfd || s.bits[1] != 0xf9 || s.bits[2] != 0xed || s.bits[3] != 0xff {
		t.Fatalf("unexpected top-left pixel BGRA: %v", s.bits[:4])
	}
	// Center of the rendered RokBot icon should be dark chassis ink, not mist.
	cx, cy := 176/2, 30+40
	off := (cy*int(s.w) + cx) * 4
	if s.bits[off+2] > 0x40 || s.bits[off+1] > 0x40 || s.bits[off+0] > 0x50 {
		t.Fatalf("expected dark chassis at icon center, got BGR=(%x,%x,%x)", s.bits[off+0], s.bits[off+1], s.bits[off+2])
	}
}
