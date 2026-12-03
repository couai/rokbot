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
	dtRight       = 0x0002
	dtVCenter     = 0x0004
	dtSingleLine  = 0x0020
	dtNoPrefix    = 0x0800
	dtCalcRect    = 0x0400
	dtWordBreak   = 0x0010
	dtEndEllipsis = 0x00008000
	clearType     = 5 // CLEARTYPE_QUALITY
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

// canvas is a 32-bit top-down DIB memory surface painted with both direct
// anti-aliased pixel ops and ClearType GDI text, then blitted onto the window.
type canvas struct {
	bmp  uintptr
	old  uintptr
	dc   uintptr
	bits []byte
	w, h int32
}

func scaleDPI(px, dpi int32) int32 {
	return int32(math.Round(float64(px) * float64(dpi) / 96.0))
}

func newCanvas(dc uintptr, w, h int32) *canvas {
	if w <= 0 || h <= 0 {
		return nil
	}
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

func (c *canvas) surface() *pixelSurface {
	if c == nil {
		return nil
	}
	return &pixelSurface{bits: c.bits, w: c.w, h: c.h}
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

func (c *canvas) fill(color uint32) {
	c.surface().fillRectColor(0, 0, c.w, c.h, color)
}

type rect struct{ left, top, right, bottom int32 }

func (c *canvas) box(r rect, color uint32) {
	c.surface().fillRectColor(r.left, r.top, r.right, r.bottom, color)
}

func (c *canvas) verticalGradient(r rect, top, bottom uint32) {
	c.surface().fillVerticalGradient(r.left, r.top, r.right, r.bottom, top, bottom)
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

// banner renders the branded sidebar: soft sky gradient, the official RokBot
// squircle icon with drop shadow, wordmark, tagline and bottom trust caption.
func banner(dc uintptr, dpi int32) *canvas {
	scale := func(v int32) int32 { return scaleDPI(v, dpi) }
	w, h := scale(brandBannerWidth), scale(brandBannerHeight)
	c := newCanvas(dc, w, h)
	if c == nil {
		return nil
	}
	surf := c.surface()
	surf.fillVerticalGradient(0, 0, w, h, brandMist, brandMistLow)

	tile := scale(80)
	tileX, tileY := (w-tile)/2, scale(30)
	if !surf.drawRokBotIcon(tileX, tileY, tile, tile, true, brandInk) {
		// Vector fallback if embedded PNG fails to decode.
		surf.fillRoundedBox(tileX, tileY, tileX+tile, tileY+tile, float64(tile)*0.24, brandPaper, brandLine, 1)
		mark := float64(tile) * 0.68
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
		surf.fillDisc(offX+0.72*mark, offY+0.22*mark, float64(scale(6)), brandSky, 1)
	}

	c.text("RokBot", rect{0, tileY + tile + scale(12), w, tileY + tile + scale(40)}, dpi, 15, 700, brandInk, dtCenter|dtSingleLine)
	c.text(text("连接你自己的 Bot", "Your own Bot, locally"), rect{scale(14), tileY + tile + scale(40), w - scale(14), tileY + tile + scale(64)}, dpi, 8.5, 400, brandInkSoft, dtCenter|dtSingleLine)

	// Footer: thin divider and deployment note.
	ruleColor := mixColor(brandMistLow, brandOutline, 0.35)
	surf.fillRectColor(scale(22), h-scale(44), w-scale(22), h-scale(43), ruleColor)
	c.text(text("本地部署 · 无需官方账户", "Local-first deployment"), rect{scale(10), h - scale(32), w - scale(10), h - scale(12)}, dpi, 8, 400, brandInkSoft, dtCenter|dtSingleLine)
	return c
}

// brandIcon draws the small crisp RokBot mark used beside the wizard heading
// and inside the async progress window.
func brandIcon(dc uintptr, size int32) *canvas {
	c := newCanvas(dc, size, size)
	if c == nil {
		return nil
	}
	c.fill(brandPaper)
	if !c.surface().drawRokBotIcon(0, 0, size, size, false, 0) {
		mark := float64(size) * 0.90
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
		c.surface().fillDisc(off+0.72*mark, off+0.22*mark, math.Max(2, mark*0.075), brandSky, 1)
	}
	return c
}
