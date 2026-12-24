package gui

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"math"
	"sync"

	"rokbot.dev/boxd/internal/httpx"
)

// FakeEvent records an input event received by FakeBackend for test assertions.
type FakeEvent struct {
	Kind string
	Args map[string]any
}

// FakeBackend is an in-memory GUI backend for unit tests and non-Linux hosts.
type FakeBackend struct {
	mu        sync.Mutex
	display   string
	width     int
	height    int
	cursor    Point
	buttons   map[string]bool
	clipboard string
	windows   []Window
	Events    []FakeEvent
}

// NewFake creates a FakeBackend with the given display name and resolution.
func NewFake(display string, width, height int) *FakeBackend {
	if display == "" {
		display = ":1"
	}
	if width <= 0 {
		width = 1280
	}
	if height <= 0 {
		height = 800
	}
	return &FakeBackend{
		display: display,
		width:   width,
		height:  height,
		cursor:  Point{X: width / 2, Y: height / 2},
		buttons: make(map[string]bool),
		windows: []Window{
			{
				ID:      "0x1000001",
				Title:   "Chromium",
				X:       40,
				Y:       40,
				Width:   1120,
				Height:  700,
				Focused: true,
				PID:     101,
			},
			{
				ID:      "0x1000002",
				Title:   "Terminal",
				X:       120,
				Y:       100,
				Width:   800,
				Height:  520,
				Focused: false,
				PID:     102,
			},
		},
	}
}

func (f *FakeBackend) Name() string                      { return "fake" }
func (f *FakeBackend) Display() string                   { return f.display }
func (f *FakeBackend) Available(_ context.Context) bool  { return true }
func (f *FakeBackend) Screen(_ context.Context) (ScreenInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return ScreenInfo{Display: f.display, Width: f.width, Height: f.height}, nil
}

func (f *FakeBackend) Screenshot(_ context.Context, format string, quality int, scale float64) (ScreenshotResult, error) {
	f.mu.Lock()
	w, h := f.width, f.height
	cx, cy := f.cursor.X, f.cursor.Y
	wins := append([]Window(nil), f.windows...)
	f.mu.Unlock()

	sw, sh := scaleSize(w, h, scale)
	img := image.NewRGBA(image.Rect(0, 0, sw, sh))
	draw.Draw(img, img.Bounds(), &image.Uniform{C: color.RGBA{R: 22, G: 26, B: 34, A: 255}}, image.Point{}, draw.Src)

	sx := float64(sw) / float64(w)
	sy := float64(sh) / float64(h)
	for _, win := range wins {
		r := image.Rect(
			int(math.Round(float64(win.X)*sx)),
			int(math.Round(float64(win.Y)*sy)),
			int(math.Round(float64(win.X+win.Width)*sx)),
			int(math.Round(float64(win.Y+win.Height)*sy)),
		).Intersect(img.Bounds())
		bg := color.RGBA{R: 46, G: 52, B: 64, A: 255}
		if win.Focused {
			bg = color.RGBA{R: 59, G: 66, B: 82, A: 255}
		}
		draw.Draw(img, r, &image.Uniform{C: bg}, image.Point{}, draw.Src)
	}
	// Draw a small crosshair at cursor.
	pcx := int(math.Round(float64(cx) * sx))
	pcy := int(math.Round(float64(cy) * sy))
	dot := image.Rect(pcx-3, pcy-3, pcx+4, pcy+4).Intersect(img.Bounds())
	draw.Draw(img, dot, &image.Uniform{C: color.RGBA{R: 235, G: 203, B: 139, A: 255}}, image.Point{}, draw.Src)

	var buf bytes.Buffer
	ct := "image/png"
	if format == "jpeg" {
		ct = "image/jpeg"
		if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
			return ScreenshotResult{}, err
		}
	} else {
		if err := png.Encode(&buf, img); err != nil {
			return ScreenshotResult{}, err
		}
	}
	return ScreenshotResult{Data: buf.Bytes(), ContentType: ct, Width: sw, Height: sh}, nil
}

func (f *FakeBackend) Cursor(_ context.Context) (Point, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.cursor, nil
}

func (f *FakeBackend) MouseMove(_ context.Context, x, y int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cursor = Point{X: x, Y: y}
	f.Events = append(f.Events, FakeEvent{Kind: "mouse.move", Args: map[string]any{"x": x, "y": y}})
	return nil
}

func (f *FakeBackend) MouseClick(_ context.Context, x, y *int, button string, count int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if x != nil && y != nil {
		f.cursor = Point{X: *x, Y: *y}
	}
	f.Events = append(f.Events, FakeEvent{Kind: "mouse.click", Args: map[string]any{
		"x": f.cursor.X, "y": f.cursor.Y, "button": button, "count": count,
	}})
	return nil
}

func (f *FakeBackend) MouseDown(_ context.Context, button string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.buttons[button] = true
	f.Events = append(f.Events, FakeEvent{Kind: "mouse.down", Args: map[string]any{"button": button}})
	return nil
}

func (f *FakeBackend) MouseUp(_ context.Context, button string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.buttons[button] = false
	f.Events = append(f.Events, FakeEvent{Kind: "mouse.up", Args: map[string]any{"button": button}})
	return nil
}

func (f *FakeBackend) MouseDrag(_ context.Context, fromX, fromY, toX, toY int, button string, durationMs int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cursor = Point{X: toX, Y: toY}
	f.Events = append(f.Events, FakeEvent{Kind: "mouse.drag", Args: map[string]any{
		"fromX": fromX, "fromY": fromY, "toX": toX, "toY": toY, "button": button, "durationMs": durationMs,
	}})
	return nil
}

func (f *FakeBackend) MouseScroll(_ context.Context, x, y *int, dx, dy int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if x != nil && y != nil {
		f.cursor = Point{X: *x, Y: *y}
	}
	f.Events = append(f.Events, FakeEvent{Kind: "mouse.scroll", Args: map[string]any{
		"x": f.cursor.X, "y": f.cursor.Y, "dx": dx, "dy": dy,
	}})
	return nil
}

func (f *FakeBackend) Key(_ context.Context, keys []string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Events = append(f.Events, FakeEvent{Kind: "keyboard.key", Args: map[string]any{"keys": keys}})
	return nil
}

func (f *FakeBackend) TypeText(_ context.Context, text string, delayMs int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Events = append(f.Events, FakeEvent{Kind: "keyboard.type", Args: map[string]any{"text": text, "delayMs": delayMs}})
	return nil
}

func (f *FakeBackend) ClipboardGet(_ context.Context) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.clipboard, nil
}

func (f *FakeBackend) ClipboardSet(_ context.Context, text string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clipboard = text
	f.Events = append(f.Events, FakeEvent{Kind: "clipboard.set", Args: map[string]any{"text": text}})
	return nil
}

func (f *FakeBackend) Windows(_ context.Context) ([]Window, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Window(nil), f.windows...), nil
}

func (f *FakeBackend) FocusWindow(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := false
	for i := range f.windows {
		if f.windows[i].ID == id {
			f.windows[i].Focused = true
			found = true
		} else {
			f.windows[i].Focused = false
		}
	}
	if !found {
		return httpx.NotFound("window %q not found", id)
	}
	f.Events = append(f.Events, FakeEvent{Kind: "window.focus", Args: map[string]any{"id": id}})
	return nil
}
