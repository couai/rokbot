//go:build windows

package main

import "math"

// The installer paints with the product palette rather than the grey system
// dialog colours: the mark's dark chassis (#1b1f29), its sky-blue status node
// (#38bdf8) and the pale sky tint of the app-icon tile (#edf9fd -> #d1f1f8).
// brand_shared.go holds the same palette as a reviewable list; a node test parses
// this file and fails when the two drift.
var (
	brandInk      = rgb(0x1b, 0x1f, 0x29) // chassis, headings
	brandInkSoft  = rgb(0x5c, 0x63, 0x73) // secondary text
	brandSky      = rgb(0x38, 0xbd, 0xf8) // status node, progress fill
	brandMist     = rgb(0xed, 0xf9, 0xfd) // banner top
	brandMistLow  = rgb(0xd1, 0xf1, 0xf8) // banner bottom
	brandPaper    = rgb(0xff, 0xff, 0xff) // content background
	brandLine     = rgb(0xe3, 0xec, 0xf2) // hairlines
	brandWash     = rgb(0xf5, 0xfa, 0xfd) // field wash
	brandCream    = rgb(0xf5, 0xf5, 0xf4) // the mark's eyes
	brandOutline  = rgb(0x8b, 0x95, 0xa8) // chassis rim
	brandDisabled = rgb(0x9a, 0xa3, 0xb2) // inactive controls
)

// rgb builds a GDI COLORREF (0x00BBGGRR) from components.
func rgb(r, g, b uint32) uint32 {
	return r | g<<8 | b<<16
}

// brandBannerWidth and brandBannerHeight are the sidebar's size at 96 dpi.
const (
	brandBannerWidth  = 176
	brandBannerHeight = 420
)

// point is a signed pixel coordinate; polygons are drawn in ints so the marks
// stay crisp at every DPI without a canvas or vector renderer.
type point struct{ x, y int }

// ellipse returns points along an elliptical arc; angles in degrees, 0 = east
// and 90 = south (+y down).
func arc(cx, cy, rx, ry, a0, a1 float64, steps int) []point {
	var out []point
	for i := 0; i <= steps; i++ {
		t := (a0 + (a1-a0)*float64(i)/float64(steps)) * pi / 180
		out = append(out, point{int(math.Round(cx + rx*math.Cos(t))), int(math.Round(cy + ry*math.Sin(t)))})
	}
	return out
}

// capsule returns the outline of a pill with half-length hl and half-height hh,
// rotated by deg degrees (negative tilts it up to the right, as in the mark).
func capsule(cx, cy, hl, hh, deg float64) []point {
	var out []point
	// Right cap: -90..90, then left cap: 90..270. hl is the distance from the
	// centre to the cap centre.
	for _, cap := range []struct {
		ox    float64
		a0    float64
		steps int
	}{{hl - hh, -90, 12}, {-hl + hh, 90, 12}} {
		for _, p := range arc(cx+cap.ox, cy, hh, hh, cap.a0, cap.a0+180, cap.steps) {
			rx, ry := rotate(float64(p.x), float64(p.y), cx, cy, deg)
			out = append(out, point{rx, ry})
		}
	}
	return out
}

// rotate maps a point by deg degrees around (cx, cy).
func rotate(x, y, cx, cy, deg float64) (int, int) {
	t := deg * pi / 180
	s, c := math.Sin(t), math.Cos(t)
	dx, dy := x-cx, y-cy
	return int(math.Round(cx + dx*c - dy*s)), int(math.Round(cy + dx*s + dy*c))
}

// chassis is the RokBot head: a soft blob with a lifted top-right lobe that
// carries the status node, sampling the same -26 degree lean as the master art.
func chassis(size float64) []point {
	w, h := size, size
	// Four elliptical corners, clockwise from the top-left. The top-right lobe
	// is the widest and highest, which is what gives the mark its "leaning
	// head"; the lower-left corner sags to keep the blob off-axis.
	corners := []struct {
		cx, cy, rx, ry, a0, a1 float64
		steps                  int
	}{
		{0.34 * w, 0.28 * h, 0.30 * w, 0.24 * h, 180, 250, 9},
		{0.66 * w, 0.26 * h, 0.28 * w, 0.24 * h, 290, 360, 9},
		{0.74 * w, 0.72 * h, 0.24 * w, 0.26 * h, 0, 110, 9},
		{0.30 * w, 0.74 * h, 0.26 * w, 0.24 * h, 70, 180, 9},
	}
	var out []point
	for _, c := range corners {
		out = append(out, arc(c.cx, c.cy, c.rx, c.ry, c.a0, c.a1, c.steps)...)
	}
	return out
}

// pi is the usual circle constant, spelled out so no caller has to qualify it.
const pi = 3.14159265358979323846
