// Package gui defines the GUI backend interface and the HTTP window service
// (PROTOCOL.md §4). Backends include an X11 driver and an in-memory fake for
// unit tests and non-Linux hosts.
package gui

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"rokbot.dev/boxd/internal/httpx"
)

const MaxTypeBytes = 64 * 1024

// ScreenInfo describes a display's geometry.
type ScreenInfo struct {
	Display string `json:"display"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

// Point is an integer pixel coordinate.
type Point struct {
	X int `json:"x"`
	Y int `json:"y"`
}

// Window describes an open X11 (or fake) window.
type Window struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Focused bool   `json:"focused"`
	PID     int    `json:"pid,omitempty"`
}

// ScreenshotResult holds encoded screenshot bytes and screen dimensions.
type ScreenshotResult struct {
	Data        []byte
	ContentType string
	Width       int
	Height      int
}

// Backend abstracts display capture, mouse/keyboard input, and window listing.
type Backend interface {
	Name() string
	Display() string
	Available(ctx context.Context) bool
	Screen(ctx context.Context) (ScreenInfo, error)
	Screenshot(ctx context.Context, format string, quality int, scale float64) (ScreenshotResult, error)
	Cursor(ctx context.Context) (Point, error)
	MouseMove(ctx context.Context, x, y int) error
	MouseClick(ctx context.Context, x, y *int, button string, count int) error
	MouseDown(ctx context.Context, button string) error
	MouseUp(ctx context.Context, button string) error
	MouseDrag(ctx context.Context, fromX, fromY, toX, toY int, button string, durationMs int) error
	MouseScroll(ctx context.Context, x, y *int, dx, dy int) error
	Key(ctx context.Context, keys []string) error
	TypeText(ctx context.Context, text string, delayMs int) error
	ClipboardGet(ctx context.Context) (string, error)
	ClipboardSet(ctx context.Context, text string) error
	Windows(ctx context.Context) ([]Window, error)
	FocusWindow(ctx context.Context, id string) error
}

// Service exposes Backend over the HTTP routes in PROTOCOL.md §4.
type Service struct {
	Backend Backend
}

// NewService wraps a Backend (which may be nil when GUI is disabled).
func NewService(b Backend) *Service { return &Service{Backend: b} }

// Available reports whether a backend is configured and ready.
func (s *Service) Available(ctx context.Context) bool {
	return s.Backend != nil && s.Backend.Available(ctx)
}

func (s *Service) requireBackend() (Backend, error) {
	if s.Backend == nil {
		return nil, httpx.Errorf(http.StatusNotImplemented, httpx.CodeUnsupported, "GUI backend is disabled")
	}
	return s.Backend, nil
}

func (s *Service) validatePoint(ctx context.Context, b Backend, x, y int) error {
	sc, err := b.Screen(ctx)
	if err != nil {
		return err
	}
	if x < 0 || y < 0 || x >= sc.Width || y >= sc.Height {
		return httpx.BadRequest("coordinates (%d,%d) outside screen %dx%d", x, y, sc.Width, sc.Height)
	}
	return nil
}

func validButton(btn string) (string, error) {
	if btn == "" {
		return "left", nil
	}
	switch strings.ToLower(btn) {
	case "left", "middle", "right":
		return strings.ToLower(btn), nil
	default:
		return "", httpx.BadRequest("invalid mouse button %q", btn)
	}
}

// HandleScreen handles GET /v1/screen.
func (s *Service) HandleScreen(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "GET required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	sc, err := b.Screen(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, sc)
	return nil
}

// HandleScreenshot handles GET /v1/screenshot.
func (s *Service) HandleScreenshot(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "GET required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	q := r.URL.Query()
	format := strings.ToLower(strings.TrimSpace(q.Get("format")))
	if format == "" {
		format = "png"
	}
	if format != "png" && format != "jpeg" && format != "jpg" {
		return httpx.BadRequest("unsupported screenshot format %q", format)
	}
	if format == "jpg" {
		format = "jpeg"
	}
	quality := 80
	if qs := q.Get("quality"); qs != "" {
		v, err := strconv.Atoi(qs)
		if err != nil || v < 1 || v > 100 {
			return httpx.BadRequest("quality must be 1..100")
		}
		quality = v
	}
	scale := 1.0
	if ss := q.Get("scale"); ss != "" {
		v, err := strconv.ParseFloat(ss, 64)
		if err != nil || v <= 0 || v > 1.0 {
			return httpx.BadRequest("scale must be in (0, 1]")
		}
		scale = v
	}
	res, err := b.Screenshot(r.Context(), format, quality, scale)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", res.ContentType)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Screen-Width", strconv.Itoa(res.Width))
	w.Header().Set("X-Screen-Height", strconv.Itoa(res.Height))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(res.Data)
	return nil
}

// HandleCursor handles GET /v1/cursor.
func (s *Service) HandleCursor(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "GET required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	pt, err := b.Cursor(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, pt)
	return nil
}

// HandleMouseMove handles POST /v1/mouse/move.
func (s *Service) HandleMouseMove(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	var req Point
	if err := httpx.DecodeJSON(r, &req, 4096); err != nil {
		return err
	}
	if err := s.validatePoint(r.Context(), b, req.X, req.Y); err != nil {
		return err
	}
	if err := b.MouseMove(r.Context(), req.X, req.Y); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandleMouseClick handles POST /v1/mouse/click and /v1/mouse/double.
func (s *Service) HandleMouseClick(w http.ResponseWriter, r *http.Request, forceDouble bool) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	var req struct {
		X      *int   `json:"x"`
		Y      *int   `json:"y"`
		Button string `json:"button"`
		Count  int    `json:"count"`
	}
	if err := httpx.DecodeJSON(r, &req, 4096); err != nil {
		return err
	}
	if (req.X != nil) != (req.Y != nil) {
		return httpx.BadRequest("x and y must be provided together")
	}
	if req.X != nil {
		if err := s.validatePoint(r.Context(), b, *req.X, *req.Y); err != nil {
			return err
		}
	}
	btn, err := validButton(req.Button)
	if err != nil {
		return err
	}
	count := req.Count
	if forceDouble {
		count = 2
	} else if count <= 0 {
		count = 1
	} else if count > 10 {
		return httpx.BadRequest("click count exceeds 10")
	}
	if err := b.MouseClick(r.Context(), req.X, req.Y, btn, count); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandleMouseButton handles POST /v1/mouse/down and /v1/mouse/up.
func (s *Service) HandleMouseButton(w http.ResponseWriter, r *http.Request, down bool) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	var req struct {
		Button string `json:"button"`
	}
	if err := httpx.DecodeJSON(r, &req, 4096); err != nil {
		return err
	}
	btn, err := validButton(req.Button)
	if err != nil {
		return err
	}
	if down {
		err = b.MouseDown(r.Context(), btn)
	} else {
		err = b.MouseUp(r.Context(), btn)
	}
	if err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandleMouseDrag handles POST /v1/mouse/drag.
func (s *Service) HandleMouseDrag(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	var req struct {
		FromX      int    `json:"fromX"`
		FromY      int    `json:"fromY"`
		ToX        int    `json:"toX"`
		ToY        int    `json:"toY"`
		Button     string `json:"button"`
		DurationMs int    `json:"durationMs"`
	}
	if err := httpx.DecodeJSON(r, &req, 4096); err != nil {
		return err
	}
	if err := s.validatePoint(r.Context(), b, req.FromX, req.FromY); err != nil {
		return err
	}
	if err := s.validatePoint(r.Context(), b, req.ToX, req.ToY); err != nil {
		return err
	}
	btn, err := validButton(req.Button)
	if err != nil {
		return err
	}
	dur := req.DurationMs
	if dur <= 0 {
		dur = 300
	} else if dur > 10_000 {
		dur = 10_000
	}
	if err := b.MouseDrag(r.Context(), req.FromX, req.FromY, req.ToX, req.ToY, btn, dur); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandleMouseScroll handles POST /v1/mouse/scroll.
func (s *Service) HandleMouseScroll(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	var req struct {
		X  *int `json:"x"`
		Y  *int `json:"y"`
		DX int  `json:"dx"`
		DY int  `json:"dy"`
	}
	if err := httpx.DecodeJSON(r, &req, 4096); err != nil {
		return err
	}
	if (req.X != nil) != (req.Y != nil) {
		return httpx.BadRequest("x and y must be provided together")
	}
	if req.X != nil {
		if err := s.validatePoint(r.Context(), b, *req.X, *req.Y); err != nil {
			return err
		}
	}
	if req.DX < -5000 || req.DX > 5000 || req.DY < -5000 || req.DY > 5000 {
		return httpx.BadRequest("scroll delta out of range (-5000..5000)")
	}
	if err := b.MouseScroll(r.Context(), req.X, req.Y, req.DX, req.DY); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandleKey handles POST /v1/keyboard/key.
func (s *Service) HandleKey(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	var req struct {
		Keys json.RawMessage `json:"keys"`
	}
	if err := httpx.DecodeJSON(r, &req, 16*1024); err != nil {
		return err
	}
	if len(req.Keys) == 0 {
		return httpx.BadRequest("keys is required")
	}
	var single string
	var list []string
	if err := json.Unmarshal(req.Keys, &single); err == nil {
		if strings.TrimSpace(single) != "" {
			list = []string{single}
		}
	} else if err := json.Unmarshal(req.Keys, &list); err != nil {
		return httpx.BadRequest("keys must be a string or string[]")
	}
	if len(list) == 0 {
		return httpx.BadRequest("keys cannot be empty")
	}
	for _, k := range list {
		if strings.TrimSpace(k) == "" || strings.ContainsAny(k, "\r\n\x00") {
			return httpx.BadRequest("invalid key sequence %q", k)
		}
	}
	if err := b.Key(r.Context(), list); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandleType handles POST /v1/keyboard/type.
func (s *Service) HandleType(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	var req struct {
		Text    string `json:"text"`
		DelayMs int    `json:"delayMs"`
	}
	if err := httpx.DecodeJSON(r, &req, MaxTypeBytes+4096); err != nil {
		return err
	}
	if len(req.Text) > MaxTypeBytes {
		return httpx.Errorf(http.StatusRequestEntityTooLarge, httpx.CodeTooLarge, "text exceeds %d bytes", MaxTypeBytes)
	}
	delay := req.DelayMs
	if delay < 0 {
		delay = 0
	} else if delay == 0 {
		delay = 2
	} else if delay > 500 {
		delay = 500
	}
	if err := b.TypeText(r.Context(), req.Text, delay); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandleWindows handles GET /v1/windows.
func (s *Service) HandleWindows(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "GET required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	wins, err := b.Windows(r.Context())
	if err != nil {
		return err
	}
	if wins == nil {
		wins = []Window{}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"windows": wins})
	return nil
}

// HandleFocusWindow handles POST /v1/windows/{id}/focus.
func (s *Service) HandleFocusWindow(w http.ResponseWriter, r *http.Request, id string) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	if strings.TrimSpace(id) == "" {
		return httpx.BadRequest("window id is required")
	}
	if err := b.FocusWindow(r.Context(), id); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandleClipboard handles GET|POST /v1/clipboard.
func (s *Service) HandleClipboard(w http.ResponseWriter, r *http.Request) error {
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	switch r.Method {
	case http.MethodGet:
		text, err := b.ClipboardGet(r.Context())
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"text": text})
		return nil
	case http.MethodPost:
		var req struct {
			Text string `json:"text"`
		}
		if err := httpx.DecodeJSON(r, &req, MaxTypeBytes+4096); err != nil {
			return err
		}
		if len(req.Text) > MaxTypeBytes {
			return httpx.Errorf(http.StatusRequestEntityTooLarge, httpx.CodeTooLarge, "clipboard text exceeds %d bytes", MaxTypeBytes)
		}
		if err := b.ClipboardSet(r.Context(), req.Text); err != nil {
			return err
		}
		httpx.WriteOK(w)
		return nil
	default:
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "GET or POST required")
	}
}

func batchSettleMs(lastAction string, explicit *int) int {
	if explicit != nil {
		return min(3000, max(0, *explicit))
	}
	if lastAction == "move" || lastAction == "wait" {
		return 0
	}
	return 120
}

// HandleBatch handles POST /v1/gui/batch (execute 1..20 GUI steps + optional settle & screenshot).
func (s *Service) HandleBatch(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	b, err := s.requireBackend()
	if err != nil {
		return err
	}
	var req struct {
		Actions []struct {
			Action     string   `json:"action"`
			X          *int     `json:"x"`
			Y          *int     `json:"y"`
			FromX      int      `json:"fromX"`
			FromY      int      `json:"fromY"`
			ToX        int      `json:"toX"`
			ToY        int      `json:"toY"`
			Button     string   `json:"button"`
			Count      int      `json:"count"`
			DX         int      `json:"dx"`
			DY         int      `json:"dy"`
			DeltaX     *int     `json:"deltaX"`
			DeltaY     *int     `json:"deltaY"`
			Text       string   `json:"text"`
			DelayMs    int      `json:"delayMs"`
			DurationMs int      `json:"durationMs"`
			Keys       []string `json:"keys"`
			WindowID   string   `json:"windowId"`
		} `json:"actions"`
		SettleMs     *int    `json:"settleMs"`
		CaptureAfter *bool   `json:"captureAfter"`
		Format       string  `json:"format"`
		Quality      int     `json:"quality"`
		Scale        float64 `json:"scale"`
	}
	if err := httpx.DecodeJSON(r, &req, 256*1024); err != nil {
		return err
	}
	if len(req.Actions) == 0 {
		return httpx.BadRequest("actions is required")
	}
	if len(req.Actions) > 20 {
		return httpx.BadRequest("actions supports at most 20 steps")
	}

	stepResults := make([]map[string]any, 0, len(req.Actions))
	allOK := true
	lastAction := ""
	for i, st := range req.Actions {
		act := strings.ToLower(strings.TrimSpace(st.Action))
		lastAction = act
		var stepErr error
		switch act {
		case "move":
			if st.X == nil || st.Y == nil {
				stepErr = httpx.BadRequest("move requires x and y")
			} else if err := s.validatePoint(r.Context(), b, *st.X, *st.Y); err != nil {
				stepErr = err
			} else {
				stepErr = b.MouseMove(r.Context(), *st.X, *st.Y)
			}
		case "click", "double_click", "right_click":
			if (st.X != nil) != (st.Y != nil) {
				stepErr = httpx.BadRequest("x and y must be provided together")
			} else if st.X != nil {
				if err := s.validatePoint(r.Context(), b, *st.X, *st.Y); err != nil {
					stepErr = err
				}
			}
			if stepErr == nil {
				btnName := st.Button
				count := st.Count
				if act == "double_click" {
					count = 2
				} else if act == "right_click" {
					btnName = "right"
				}
				if count <= 0 {
					count = 1
				}
				btn, verr := validButton(btnName)
				if verr != nil {
					stepErr = verr
				} else {
					stepErr = b.MouseClick(r.Context(), st.X, st.Y, btn, count)
				}
			}
		case "drag":
			if err := s.validatePoint(r.Context(), b, st.FromX, st.FromY); err != nil {
				stepErr = err
			} else if err := s.validatePoint(r.Context(), b, st.ToX, st.ToY); err != nil {
				stepErr = err
			} else {
				btn, verr := validButton(st.Button)
				if verr != nil {
					stepErr = verr
				} else {
					dur := st.DurationMs
					if dur <= 0 {
						dur = 250
					} else if dur > 10_000 {
						dur = 10_000
					}
					stepErr = b.MouseDrag(r.Context(), st.FromX, st.FromY, st.ToX, st.ToY, btn, dur)
				}
			}
		case "scroll":
			if (st.X != nil) != (st.Y != nil) {
				stepErr = httpx.BadRequest("x and y must be provided together")
			} else if st.X != nil {
				if err := s.validatePoint(r.Context(), b, *st.X, *st.Y); err != nil {
					stepErr = err
				}
			}
			if stepErr == nil {
				dx, dy := st.DX, st.DY
				if st.DeltaX != nil {
					dx = *st.DeltaX
				}
				if st.DeltaY != nil {
					dy = *st.DeltaY
				}
				stepErr = b.MouseScroll(r.Context(), st.X, st.Y, dx, dy)
			}
		case "type":
			delay := st.DelayMs
			if delay <= 0 {
				delay = 2
			} else if delay > 500 {
				delay = 500
			}
			stepErr = b.TypeText(r.Context(), st.Text, delay)
		case "key", "hotkey":
			if len(st.Keys) == 0 {
				stepErr = httpx.BadRequest("keys is required")
			} else {
				stepErr = b.Key(r.Context(), st.Keys)
			}
		case "wait":
			dur := st.DurationMs
			if dur < 0 {
				dur = 0
			} else if dur > 10_000 {
				dur = 10_000
			}
			if dur > 0 {
				select {
				case <-r.Context().Done():
					stepErr = r.Context().Err()
				case <-time.After(time.Duration(dur) * time.Millisecond):
				}
			}
		case "focus_window":
			if strings.TrimSpace(st.WindowID) == "" {
				stepErr = httpx.BadRequest("windowId is required")
			} else {
				stepErr = b.FocusWindow(r.Context(), st.WindowID)
			}
		default:
			stepErr = httpx.BadRequest("unsupported batch action %q", act)
		}
		if stepErr != nil {
			allOK = false
			stepResults = append(stepResults, map[string]any{
				"index":  i,
				"action": act,
				"ok":     false,
				"error":  stepErr.Error(),
			})
			break
		}
		stepResults = append(stepResults, map[string]any{
			"index":  i,
			"action": act,
			"ok":     true,
		})
	}

	resp := map[string]any{
		"ok":            allOK,
		"executedSteps": len(stepResults),
		"totalSteps":    len(req.Actions),
		"stepResults":   stepResults,
	}

	captureAfter := req.CaptureAfter == nil || *req.CaptureAfter
	if captureAfter {
		if settleMs := batchSettleMs(lastAction, req.SettleMs); allOK && settleMs > 0 {
			select {
			case <-r.Context().Done():
			case <-time.After(time.Duration(settleMs) * time.Millisecond):
			}
		}
		format := strings.ToLower(strings.TrimSpace(req.Format))
		if format == "" || format == "jpg" || (format != "png" && format != "jpeg") {
			format = "jpeg"
		}
		quality := req.Quality
		if quality <= 0 || quality > 100 {
			quality = 80
		}
		scale := req.Scale
		if scale <= 0 || scale > 1.0 {
			scale = 1.0
		}
		if shot, serr := b.Screenshot(r.Context(), format, quality, scale); serr == nil {
			resp["screenshotBase64"] = shot.Data
			resp["mimeType"] = shot.ContentType
			resp["width"] = shot.Width
			resp["height"] = shot.Height
		}
	}

	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

// scaleSize returns scaled dimensions clamped to at least 1x1.
func scaleSize(w, h int, scale float64) (int, int) {
	if scale >= 1.0 || scale <= 0 {
		return w, h
	}
	nw := int(float64(w)*scale + 0.5)
	nh := int(float64(h)*scale + 0.5)
	if nw < 1 {
		nw = 1
	}
	if nh < 1 {
		nh = 1
	}
	return nw, nh
}

func formatErr(prefix string, err error, stderr string) error {
	s := strings.TrimSpace(stderr)
	if s == "" {
		return fmt.Errorf("%s: %w", prefix, err)
	}
	return fmt.Errorf("%s: %w (%s)", prefix, err, s)
}
