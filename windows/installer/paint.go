//go:build windows

package main

import (
	"math"
	"syscall"
	"unsafe"
)

var (
	createCompatibleDC  = gdi32.NewProc("CreateCompatibleDC")
	createDIBSection    = gdi32.NewProc("CreateDIBSection")
	createSolidBrush    = gdi32.NewProc("CreateSolidBrush")
	createPen           = gdi32.NewProc("CreatePen")
	selectObject        = gdi32.NewProc("SelectObject")
	polygon             = gdi32.NewProc("Polygon")
	polyline            = gdi32.NewProc("Polyline")
	fillRect            = user32.NewProc("FillRect")
	frameRect           = user32.NewProc("FrameRect")
	setPixel            = gdi32.NewProc("SetPixel")
	bitBlt              = gdi32.NewProc("BitBlt")
	deleteDC            = gdi32.NewProc("DeleteDC")
	createFontIndirectW = gdi32.NewProc("CreateFontIndirectW")
	drawTextW           = user32.NewProc("DrawTextW")
)

const (
	psSolid       = 0
	psNull        = 8
	biRGB         = 0
	dibRGBColors  = 0
	srcCopy       = 0x00CC0020
	dtLeft        = 0x0000
	dtCenter      = 0x0001
	dtVCenter     = 0x0004
	dtSingleLine  = 0x0020
	dtNoPrefix    = 0x0800
	dtCalcRect    = 0x0400
	dtWordBreak   = 0x0010
	dtEndEllipsis = 0x00008000
	clearType     = 4
)

type bitmapInfoHeader struct {
	biSize          uint32
	biWidth         int32
	biHeight        int32
	biPlanes        uint16
	biBitCount      uint16
	biCompression   uint32
	biSizeImage     uint32
	biXPelsPerMeter int32
	biYPelsPerMeter int32
	biClrUsed       uint32
	biClrImportant  uint32
}

type bitmapInfo struct {
	bmiHeader bitmapInfoHeader
	bmiColors [1]uint32
}

type logFontW struct {
	lfHeight         int32
	lfWidth          int32
	lfEscapement     int32
	lfOrientation    int32
	lfWeight         int32
	lfItalic         byte
	lfUnderline      byte
	lfStrikeOut      byte
	lfCharSet        byte
	lfOutPrecision   byte
	lfClipPrecision  byte
	lfQuality        byte
	lfPitchAndFamily byte
	lfFaceName       [32]uint16
}

// canvas is a 32-bit top-down DIB memory surface painted with GDI and then
// blitted onto the window in WM_PAINT. A DIB (unlike a DDB) keeps the alpha
// channel, so the rounded corners of the mark can simply be filled with white.
type canvas struct {
	bmp  uintptr
	old  uintptr
	dc   uintptr
	bits []byte
	w, h int32
}

func newCanvas(dc uintptr, w, h int32) *canvas {
	mem, _, _ := createCompatibleDC.Call(dc)
	if mem == 0 {
		return nil
	}
	bmi := bitmapInfo{}
	bmi.bmiHeader = bitmapInfoHeader{
		biSize:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
		biWidth:       w,
		biHeight:      -h, // top-down
		biPlanes:      1,
		biBitCount:    32,
		biCompression: biRGB,
	}
	var bits unsafe.Pointer
	bmp, _, _ := createDIBSection.Call(dc, uintptr(unsafe.Pointer(&bmi)), dibRGBColors, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if bmp == 0 || bits == nil {
		deleteDC.Call(mem)
		return nil
	}
	old, _, _ := selectObject.Call(mem, bmp)
	c := &canvas{bmp: bmp, old: old, dc: mem, w: w, h: h}
	c.bits = unsafe.Slice((*byte)(bits), int(w)*int(h)*4)
	return c
}

func (c *canvas) release() {
	if c == nil {
		return
	}
	if c.old != 0 {
		selectObject.Call(c.dc, c.old)
	}
	deleteObject.Call(c.bmp)
	deleteDC.Call(c.dc)
}

func (c *canvas) clip(dst uintptr) {
	bitBlt.Call(dst, 0, 0, uintptr(c.w), uintptr(c.h), c.dc, 0, 0, srcCopy)
}

// fill paints the whole surface. GDI colours are COLORREFs.
func (c *canvas) fill(color uint32) {
	brush, _, _ := createSolidBrush.Call(uintptr(color))
	if brush == 0 {
		return
	}
	r := rect{0, 0, c.w, c.h}
	fillRect.Call(c.dc, uintptr(unsafe.Pointer(&r)), brush)
	deleteObject.Call(brush)
}

type rect struct{ left, top, right, bottom int32 }

func (c *canvas) box(r rect, color uint32) {
	brush, _, _ := createSolidBrush.Call(uintptr(color))
	if brush == 0 {
		return
	}
	fillRect.Call(c.dc, uintptr(unsafe.Pointer(&r)), brush)
	deleteObject.Call(brush)
}

// verticalGradient paints r top-to-bottom from top to bottom colour.
func (c *canvas) verticalGradient(r rect, top, bottom uint32) {
	lerp := func(a, b uint32, t float64) uint32 {
		mix := func(x, y uint32) uint32 {
			return uint32(float64(x&0xff)*(1-t) + float64(y&0xff)*t)
		}
		return mix(a, b) | mix(a>>8, b>>8)<<8 | mix(a>>16, b>>16)<<16
	}
	h := r.bottom - r.top
	if h <= 0 {
		return
	}
	for y := r.top; y < r.bottom; y++ {
		t := float64(y-r.top) / float64(h)
		c.box(rect{r.left, y, r.right, y + 1}, lerp(top, bottom, t))
	}
}

func (c *canvas) shape(points []point, color uint32) {
	if len(points) < 3 {
		return
	}
	pts := make([]struct{ x, y int32 }, len(points))
	for i, p := range points {
		pts[i].x, pts[i].y = int32(p.x), int32(p.y)
	}
	brush, _, _ := createSolidBrush.Call(uintptr(color))
	pen, _, _ := createPen.Call(psNull, 1, uintptr(color))
	if brush == 0 || pen == 0 {
		return
	}
	oldBrush, _, _ := selectObject.Call(c.dc, brush)
	oldPen, _, _ := selectObject.Call(c.dc, pen)
	polygon.Call(c.dc, uintptr(unsafe.Pointer(&pts[0])), uintptr(len(pts)))
	selectObject.Call(c.dc, oldBrush)
	selectObject.Call(c.dc, oldPen)
	deleteObject.Call(brush)
	deleteObject.Call(pen)
}

func (c *canvas) stroke(points []point, color uint32, width int32) {
	if len(points) < 2 {
		return
	}
	pts := make([]struct{ x, y int32 }, len(points))
	for i, p := range points {
		pts[i].x, pts[i].y = int32(p.x), int32(p.y)
	}
	pen, _, _ := createPen.Call(psSolid, uintptr(width), uintptr(color))
	if pen == 0 {
		return
	}
	oldPen, _, _ := selectObject.Call(c.dc, pen)
	polyline.Call(c.dc, uintptr(unsafe.Pointer(&pts[0])), uintptr(len(pts)))
	selectObject.Call(c.dc, oldPen)
	deleteObject.Call(pen)
}

func (c *canvas) disc(cx, cy, r int32, color uint32) {
	if r <= 0 {
		return
	}
	var out []point
	steps := 24
	for i := 0; i < steps; i++ {
		t := 2 * math.Pi * float64(i) / float64(steps)
		out = append(out, point{int(float64(cx) + float64(r)*math.Cos(t)), int(float64(cy) + float64(r)*math.Sin(t))})
	}
	c.shape(out, color)
}

func (c *canvas) text(value string, r rect, dpi int32, pt float64, weight int32, color uint32, flags uint32) {
	font := createFont(c.dc, dpi, pt, weight)
	if font == 0 {
		return
	}
	old, _, _ := selectObject.Call(c.dc, font)
	setBkMode.Call(c.dc, transparentMode)
	setTextColor.Call(c.dc, uintptr(color))
	buf, _ := syscall.UTF16FromString(value)
	drawTextW.Call(c.dc, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)-1), uintptr(unsafe.Pointer(&r)),
		uintptr(flags|dtNoPrefix))
	selectObject.Call(c.dc, old)
	deleteObject.Call(font)
}

// measure returns the logical text height for r's width.
func measure(dc uintptr, value string, dpi int32, pt float64, weight int32) (int32, int32) {
	font := createFont(dc, dpi, pt, weight)
	if font == 0 {
		return 0, 0
	}
	defer deleteObject.Call(font)
	mem, _, _ := createCompatibleDC.Call(dc)
	if mem == 0 {
		return 0, 0
	}
	defer deleteDC.Call(mem)
	old, _, _ := selectObject.Call(mem, font)
	r := rect{0, 0, 100000, 0}
	buf, _ := syscall.UTF16FromString(value)
	drawTextW.Call(mem, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)-1), uintptr(unsafe.Pointer(&r)),
		uintptr(dtCalcRect|dtSingleLine|dtNoPrefix))
	selectObject.Call(mem, old)
	return r.right - r.left, r.bottom - r.top
}

// createFont builds a scaled font for the destination dc at dpi. The UI font
// matches the product's UI stack (Segoe UI, Microsoft YaHei UI for Chinese).
func createFont(dc uintptr, dpi int32, pt float64, weight int32) uintptr {
	height := int32(-math.Round(pt * float64(dpi) / 72))
	lf := logFontW{lfHeight: height, lfWeight: weight, lfCharSet: 1, lfQuality: clearType}
	face := "Segoe UI"
	if chinese {
		face = "Microsoft YaHei UI"
		lf.lfCharSet = 134
	}
	for i, r := range []rune(face) {
		if i < len(lf.lfFaceName)-1 {
			lf.lfFaceName[i] = uint16(r)
		}
	}
	font, _, _ := createFontIndirectW.Call(uintptr(unsafe.Pointer(&lf)))
	return font
}

// banner renders the branded sidebar: sky gradient, the RokBot mark, the
// wordmark and a short tagline. Everything is generated here, so there is no
// image file to keep in sync or ship.
func banner(dc uintptr, dpi int32) *canvas {
	scale := func(v int32) int32 { return v * dpi / 96 }
	w, h := scale(brandBannerWidth), scale(brandBannerHeight)
	c := newCanvas(dc, w, h)
	if c == nil {
		return nil
	}
	c.fill(brandMist)
	c.verticalGradient(rect{0, scale(90), w, h}, brandMist, brandMistLow)

	// Mark: a white rounded tile carrying the dark chassis.
	tile := scale(92)
	tileX, tileY := (w-tile)/2, scale(34)
	radius := int32(float64(tile) * 0.3)
	c.box(rect{tileX, tileY, tileX + tile, tileY + tile}, brandPaper)
	// Soften the tile's corners with the banner's top tint.
	c.box(rect{tileX, tileY, tileX + radius, tileY + radius}, brandMist)
	c.disc(tileX+radius-cornerOffset(radius), tileY+radius-cornerOffset(radius), radius-1, brandMist)

	mark := float64(tile) * 0.62
	offX := float64(tileX) + (float64(tile)-mark)/2
	offY := float64(tileY) + (float64(tile)-mark)/2
	translate := func(pts []point) []point {
		out := make([]point, len(pts))
		for i, p := range pts {
			out[i] = point{int(offX) + p.x, int(offY) + p.y}
		}
		return out
	}
	c.shape(translate(chassis(mark)), brandInk)
	c.shape(translate(capsule(0.38*mark, 0.52*mark, 0.075*mark, 0.16*mark, -26)), brandCream)
	c.shape(translate(capsule(0.62*mark, 0.50*mark, 0.075*mark, 0.14*mark, -26)), brandCream)
	c.disc(int32(offX+0.72*mark), int32(offY+0.22*mark), scale(7), brandSky)

	c.text("RokBot", rect{0, tileY + tile + scale(12), w, tileY + tile + scale(40)}, dpi, 15, 650, brandInk, dtCenter|dtSingleLine)
	c.text(text("连接你自己的 Bot", "Your own Bot, locally"), rect{scale(12), tileY + tile + scale(38), w - scale(12), tileY + tile + scale(72)}, dpi, 8.5, 400, brandInkSoft, dtCenter|dtWordBreak)

	// Footer: a thin rule and the version, so the sidebar reads as a product surface.
	c.box(rect{scale(24), h - scale(34), w - scale(24), h - scale(33)}, rgb(0xc3, 0xe4, 0xef))
	c.text(text("本地部署 · 无需官方账户", "Local-first deployment"), rect{scale(10), h - scale(28), w - scale(10), h - scale(10)}, dpi, 7.5, 400, brandInkSoft, dtCenter|dtSingleLine)
	return c
}

func cornerOffset(radius int32) int32 {
	if radius <= 1 {
		return 0
	}
	return int32(math.Round(float64(radius) * (1 - 1/math.Sqrt2)))
}

// brandIcon draws the small mark used beside the wizard heading.
func brandIcon(dc uintptr, size int32) *canvas {
	c := newCanvas(dc, size, size)
	if c == nil {
		return nil
	}
	c.fill(brandPaper)
	mark := float64(size) * 0.92
	off := (float64(size) - mark) / 2
	translate := func(pts []point) []point {
		out := make([]point, len(pts))
		for i, p := range pts {
			out[i] = point{int(off) + p.x, int(off) + p.y}
		}
		return out
	}
	c.shape(translate(chassis(mark)), brandInk)
	c.shape(translate(capsule(0.38*mark, 0.52*mark, 0.075*mark, 0.16*mark, -26)), brandCream)
	c.shape(translate(capsule(0.62*mark, 0.50*mark, 0.075*mark, 0.14*mark, -26)), brandCream)
	c.disc(int32(off+0.72*mark), int32(off+0.22*mark), int32(math.Max(2, mark*0.075)), brandSky)
	return c
}
