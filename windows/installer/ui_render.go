package main

import (
	"bytes"
	_ "embed"
	"image"
	"image/png"
	"math"
	"sync"
)

//go:embed assets/rokbot-icon.png
var embeddedRokBotIconPNG []byte

var (
	decodedIconOnce sync.Once
	decodedIconImg  *image.NRGBA
)

func getRokBotIcon() *image.NRGBA {
	decodedIconOnce.Do(func() {
		img, err := png.Decode(bytes.NewReader(embeddedRokBotIconPNG))
		if err != nil {
			return
		}
		b := img.Bounds()
		nrgba := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
		for y := 0; y < b.Dy(); y++ {
			for x := 0; x < b.Dx(); x++ {
				r, g, bl, a := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
				off := nrgba.PixOffset(x, y)
				nrgba.Pix[off+0] = uint8(r >> 8)
				nrgba.Pix[off+1] = uint8(g >> 8)
				nrgba.Pix[off+2] = uint8(bl >> 8)
				nrgba.Pix[off+3] = uint8(a >> 8)
			}
		}
		decodedIconImg = nrgba
	})
	return decodedIconImg
}

// pixelSurface wraps a 32-bit top-down BGRA DIB pixel slice so all anti-aliased
// geometry, gradients and embedded PNG compositing can be unit-tested on any OS.
type pixelSurface struct {
	bits []byte
	w, h int32
}

func colorChannels(c uint32) (r, g, b uint8) {
	return uint8(c & 0xff), uint8((c >> 8) & 0xff), uint8((c >> 16) & 0xff)
}

func makeColor(r, g, b uint8) uint32 {
	return uint32(r) | uint32(g)<<8 | uint32(b)<<16
}

func mixColor(a, b uint32, t float64) uint32 {
	if t <= 0 {
		return a
	}
	if t >= 1 {
		return b
	}
	ar, ag, ab := colorChannels(a)
	br, bg, bb := colorChannels(b)
	lerp := func(x, y uint8) uint8 {
		return uint8(math.Round(float64(x)*(1-t) + float64(y)*t))
	}
	return makeColor(lerp(ar, br), lerp(ag, bg), lerp(ab, bb))
}

func clamp01(v float64) float64 {
	if v <= 0 {
		return 0
	}
	if v >= 1 {
		return 1
	}
	return v
}

func (s *pixelSurface) fillRectColor(x0, y0, x1, y1 int32, color uint32) {
	if s == nil || len(s.bits) == 0 {
		return
	}
	if x0 < 0 {
		x0 = 0
	}
	if y0 < 0 {
		y0 = 0
	}
	if x1 > s.w {
		x1 = s.w
	}
	if y1 > s.h {
		y1 = s.h
	}
	r, g, b := colorChannels(color)
	for y := y0; y < y1; y++ {
		row := int(y) * int(s.w) * 4
		for x := x0; x < x1; x++ {
			off := row + int(x)*4
			s.bits[off+0] = b
			s.bits[off+1] = g
			s.bits[off+2] = r
			s.bits[off+3] = 0xff
		}
	}
}

func (s *pixelSurface) fillVerticalGradient(x0, y0, x1, y1 int32, top, bottom uint32) {
	h := y1 - y0
	if h <= 0 {
		return
	}
	for y := y0; y < y1; y++ {
		t := float64(y-y0) / float64(h)
		s.fillRectColor(x0, y, x1, y+1, mixColor(top, bottom, t))
	}
}

func (s *pixelSurface) blendPixel(x, y int32, sr, sg, sb uint8, alpha float64) {
	if s == nil || x < 0 || y < 0 || x >= s.w || y >= s.h || alpha <= 0 {
		return
	}
	off := (int(y)*int(s.w) + int(x)) * 4
	if off+3 >= len(s.bits) {
		return
	}
	if alpha >= 1 {
		s.bits[off+0] = sb
		s.bits[off+1] = sg
		s.bits[off+2] = sr
		s.bits[off+3] = 0xff
		return
	}
	inv := 1 - alpha
	db := float64(s.bits[off+0])
	dg := float64(s.bits[off+1])
	dr := float64(s.bits[off+2])
	s.bits[off+0] = uint8(math.Round(db*inv + float64(sb)*alpha))
	s.bits[off+1] = uint8(math.Round(dg*inv + float64(sg)*alpha))
	s.bits[off+2] = uint8(math.Round(dr*inv + float64(sr)*alpha))
	s.bits[off+3] = 0xff
}

// sdRoundedBox returns the signed distance from (px, py) to an axis-aligned
// box centered at (cx, cy) with half-extents (hx, hy) and corner radius r.
func sdRoundedBox(px, py, cx, cy, hx, hy, r float64) float64 {
	qx := math.Abs(px-cx) - (hx - r)
	qy := math.Abs(py-cy) - (hy - r)
	ox := math.Max(qx, 0)
	oy := math.Max(qy, 0)
	return math.Hypot(ox, oy) + math.Min(math.Max(qx, qy), 0) - r
}

// fillRoundedBox paints an anti-aliased rounded rectangle with optional border
// in a single SDF pass so fill and stroke meet cleanly without seams.
func (s *pixelSurface) fillRoundedBox(x0, y0, x1, y1 int32, radius float64, fill, stroke uint32, strokeWidth float64) {
	if s == nil || x1 <= x0 || y1 <= y0 {
		return
	}
	w := float64(x1 - x0)
	h := float64(y1 - y0)
	hx, hy := w/2, h/2
	if radius > hx {
		radius = hx
	}
	if radius > hy {
		radius = hy
	}
	if radius < 0 {
		radius = 0
	}
	cx := float64(x0) + hx
	cy := float64(y0) + hy

	bx0, by0 := x0-1, y0-1
	bx1, by1 := x1+1, y1+1
	if bx0 < 0 {
		bx0 = 0
	}
	if by0 < 0 {
		by0 = 0
	}
	if bx1 > s.w {
		bx1 = s.w
	}
	if by1 > s.h {
		by1 = s.h
	}

	fr, fg, fb := colorChannels(fill)
	sr, sg, sb := colorChannels(stroke)
	for y := by0; y < by1; y++ {
		py := float64(y) + 0.5
		for x := bx0; x < bx1; x++ {
			px := float64(x) + 0.5
			d := sdRoundedBox(px, py, cx, cy, hx, hy, radius)
			outer := clamp01(0.5 - d)
			if outer <= 0 {
				continue
			}
			if strokeWidth <= 0 {
				s.blendPixel(x, y, fr, fg, fb, outer)
				continue
			}
			inner := clamp01(0.5 - (d + strokeWidth))
			cr := uint8(math.Round(float64(sr)*(1-inner) + float64(fr)*inner))
			cg := uint8(math.Round(float64(sg)*(1-inner) + float64(fg)*inner))
			cb := uint8(math.Round(float64(sb)*(1-inner) + float64(fb)*inner))
			s.blendPixel(x, y, cr, cg, cb, outer)
		}
	}
}

func (s *pixelSurface) fillDisc(cx, cy, r float64, color uint32, alpha float64) {
	if s == nil || r <= 0 || alpha <= 0 {
		return
	}
	x0 := int32(math.Floor(cx - r - 1))
	y0 := int32(math.Floor(cy - r - 1))
	x1 := int32(math.Ceil(cx + r + 1))
	y1 := int32(math.Ceil(cy + r + 1))
	if x0 < 0 {
		x0 = 0
	}
	if y0 < 0 {
		y0 = 0
	}
	if x1 > s.w {
		x1 = s.w
	}
	if y1 > s.h {
		y1 = s.h
	}
	cr, cg, cb := colorChannels(color)
	for y := y0; y < y1; y++ {
		py := float64(y) + 0.5
		for x := x0; x < x1; x++ {
			px := float64(x) + 0.5
			d := math.Hypot(px-cx, py-cy) - r
			cov := clamp01(0.5 - d)
			if cov > 0 {
				s.blendPixel(x, y, cr, cg, cb, cov*alpha)
			}
		}
	}
}

func (s *pixelSurface) strokeRing(cx, cy, r, strokeW float64, color uint32) {
	if s == nil || r <= 0 || strokeW <= 0 {
		return
	}
	half := strokeW / 2
	x0 := int32(math.Floor(cx - r - half - 1))
	y0 := int32(math.Floor(cy - r - half - 1))
	x1 := int32(math.Ceil(cx + r + half + 1))
	y1 := int32(math.Ceil(cy + r + half + 1))
	if x0 < 0 {
		x0 = 0
	}
	if y0 < 0 {
		y0 = 0
	}
	if x1 > s.w {
		x1 = s.w
	}
	if y1 > s.h {
		y1 = s.h
	}
	cr, cg, cb := colorChannels(color)
	for y := y0; y < y1; y++ {
		py := float64(y) + 0.5
		for x := x0; x < x1; x++ {
			px := float64(x) + 0.5
			d := math.Abs(math.Hypot(px-cx, py-cy)-r) - half
			cov := clamp01(0.5 - d)
			if cov > 0 {
				s.blendPixel(x, y, cr, cg, cb, cov)
			}
		}
	}
}

func sdSegment(px, py, ax, ay, bx, by float64) float64 {
	pax, pay := px-ax, py-ay
	bax, bay := bx-ax, by-ay
	denom := bax*bax + bay*bay
	h := 0.0
	if denom > 0 {
		h = clamp01((pax*bax + pay*bay) / denom)
	}
	return math.Hypot(pax-bax*h, pay-bay*h)
}

func (s *pixelSurface) drawCheckmark(cx, cy, size, strokeW float64, color uint32) {
	if s == nil || size <= 0 {
		return
	}
	p0x, p0y := cx-0.28*size, cy+0.02*size
	p1x, p1y := cx-0.06*size, cy+0.25*size
	p2x, p2y := cx+0.32*size, cy-0.22*size

	pad := strokeW + 2
	x0 := int32(math.Floor(cx - size/2 - pad))
	y0 := int32(math.Floor(cy - size/2 - pad))
	x1 := int32(math.Ceil(cx + size/2 + pad))
	y1 := int32(math.Ceil(cy + size/2 + pad))
	if x0 < 0 {
		x0 = 0
	}
	if y0 < 0 {
		y0 = 0
	}
	if x1 > s.w {
		x1 = s.w
	}
	if y1 > s.h {
		y1 = s.h
	}
	cr, cg, cb := colorChannels(color)
	half := strokeW / 2
	for y := y0; y < y1; y++ {
		py := float64(y) + 0.5
		for x := x0; x < x1; x++ {
			px := float64(x) + 0.5
			d1 := sdSegment(px, py, p0x, p0y, p1x, p1y)
			d2 := sdSegment(px, py, p1x, p1y, p2x, p2y)
			d := math.Min(d1, d2) - half
			cov := clamp01(0.5 - d)
			if cov > 0 {
				s.blendPixel(x, y, cr, cg, cb, cov)
			}
		}
	}
}

// drawRokBotIcon downsamples the embedded official RokBot PNG with area
// averaging and optionally paints a soft squircle drop shadow beneath it.
func (s *pixelSurface) drawRokBotIcon(dstX, dstY, dstW, dstH int32, withShadow bool, shadowColor uint32) bool {
	if s == nil || dstW <= 0 || dstH <= 0 {
		return false
	}
	src := getRokBotIcon()
	if src == nil {
		return false
	}
	srcW := src.Bounds().Dx()
	srcH := src.Bounds().Dy()
	if srcW <= 0 || srcH <= 0 {
		return false
	}

	if withShadow {
		spread := math.Max(4, float64(dstW)*0.11)
		offY := math.Max(2, float64(dstH)*0.05)
		r := float64(dstW) * 0.24
		cx := float64(dstX) + float64(dstW)/2
		cy := float64(dstY) + float64(dstH)/2 + offY
		hx := float64(dstW)/2 - 1
		hy := float64(dstH)/2 - 1
		sr, sg, sb := colorChannels(shadowColor)
		bx0 := int32(math.Floor(float64(dstX) - spread))
		by0 := int32(math.Floor(float64(dstY) - spread + offY))
		bx1 := int32(math.Ceil(float64(dstX+dstW) + spread))
		by1 := int32(math.Ceil(float64(dstY+dstH) + spread + offY))
		if bx0 < 0 {
			bx0 = 0
		}
		if by0 < 0 {
			by0 = 0
		}
		if bx1 > s.w {
			bx1 = s.w
		}
		if by1 > s.h {
			by1 = s.h
		}
		for y := by0; y < by1; y++ {
			py := float64(y) + 0.5
			for x := bx0; x < bx1; x++ {
				px := float64(x) + 0.5
				d := sdRoundedBox(px, py, cx, cy, hx, hy, r)
				if d < 0 {
					s.blendPixel(x, y, sr, sg, sb, 0.10)
				} else if d < spread {
					t := 1 - d/spread
					s.blendPixel(x, y, sr, sg, sb, 0.10*t*t)
				}
			}
		}
	}

	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)
	for dy := int32(0); dy < dstH; dy++ {
		py := dstY + dy
		if py < 0 || py >= s.h {
			continue
		}
		sy0 := float64(dy) * scaleY
		sy1 := float64(dy+1) * scaleY
		iy0 := int(math.Floor(sy0))
		iy1 := int(math.Ceil(sy1)) - 1
		if iy0 < 0 {
			iy0 = 0
		}
		if iy1 >= srcH {
			iy1 = srcH - 1
		}
		for dx := int32(0); dx < dstW; dx++ {
			px := dstX + dx
			if px < 0 || px >= s.w {
				continue
			}
			sx0 := float64(dx) * scaleX
			sx1 := float64(dx+1) * scaleX
			ix0 := int(math.Floor(sx0))
			ix1 := int(math.Ceil(sx1)) - 1
			if ix0 < 0 {
				ix0 = 0
			}
			if ix1 >= srcW {
				ix1 = srcW - 1
			}
			var sumR, sumG, sumB, sumA, sumW float64
			for sy := iy0; sy <= iy1; sy++ {
				wy := math.Min(float64(sy+1), sy1) - math.Max(float64(sy), sy0)
				if wy <= 0 {
					continue
				}
				for sx := ix0; sx <= ix1; sx++ {
					wx := math.Min(float64(sx+1), sx1) - math.Max(float64(sx), sx0)
					if wx <= 0 {
						continue
					}
					w := wx * wy
					off := src.PixOffset(sx, sy)
					a := float64(src.Pix[off+3]) / 255.0
					sumR += float64(src.Pix[off+0]) * a * w
					sumG += float64(src.Pix[off+1]) * a * w
					sumB += float64(src.Pix[off+2]) * a * w
					sumA += a * w
					sumW += w
				}
			}
			if sumW <= 0 || sumA <= 0 {
				continue
			}
			alpha := sumA / sumW
			r := uint8(math.Round(clamp01(sumR/sumA/255.0) * 255.0))
			g := uint8(math.Round(clamp01(sumG/sumA/255.0) * 255.0))
			b := uint8(math.Round(clamp01(sumB/sumA/255.0) * 255.0))
			s.blendPixel(px, py, r, g, b, alpha)
		}
	}
	return true
}
