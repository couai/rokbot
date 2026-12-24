package gui_test

import (
	"bytes"
	"encoding/json"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"rokbot.dev/boxd/internal/execsvc"
	"rokbot.dev/boxd/internal/filesvc"
	"rokbot.dev/boxd/internal/gui"
	"rokbot.dev/boxd/internal/pathguard"
	"rokbot.dev/boxd/internal/server"
)

const testToken = "0123456789abcdef0123456789abcdef"

func setupWindowServer(t *testing.T, b gui.Backend) *httptest.Server {
	t.Helper()
	root := t.TempDir()
	g, _ := pathguard.New([]string{root})
	h := server.NewWindowHandler(server.Deps{
		Token:  testToken,
		Guard:  g,
		Exec:   execsvc.New(g, root, nil),
		Files:  filesvc.New(g),
		Window: gui.NewService(b),
	})
	ts := httptest.NewServer(h)
	t.Cleanup(ts.Close)
	return ts
}

func callWin(t *testing.T, method, url string, body any) (int, http.Header, []byte) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req, _ := http.NewRequest(method, url, &buf)
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, b
}

func TestFakeWindowService(t *testing.T) {
	fake := gui.NewFake(":1", 1280, 800)
	ts := setupWindowServer(t, fake)

	// Screen.
	st, _, b := callWin(t, http.MethodGet, ts.URL+"/v1/screen", nil)
	if st != 200 {
		t.Fatalf("screen status=%d", st)
	}
	var sc gui.ScreenInfo
	_ = json.Unmarshal(b, &sc)
	if sc.Width != 1280 || sc.Height != 800 {
		t.Fatalf("unexpected screen: %+v", sc)
	}

	// PNG + JPEG scaled screenshots.
	st, hdr, imgBytes := callWin(t, http.MethodGet, ts.URL+"/v1/screenshot?format=png&scale=0.5", nil)
	if st != 200 || hdr.Get("Content-Type") != "image/png" {
		t.Fatalf("png screenshot failed: %d %v", st, hdr)
	}
	img, err := png.Decode(bytes.NewReader(imgBytes))
	if err != nil || img.Bounds().Dx() != 640 || img.Bounds().Dy() != 400 {
		t.Fatalf("unexpected png dims: err=%v bounds=%v", err, img.Bounds())
	}

	st, hdr, jpgBytes := callWin(t, http.MethodGet, ts.URL+"/v1/screenshot?format=jpeg&quality=75", nil)
	if st != 200 || hdr.Get("Content-Type") != "image/jpeg" {
		t.Fatalf("jpeg screenshot failed: %d %v", st, hdr)
	}
	if _, err := jpeg.Decode(bytes.NewReader(jpgBytes)); err != nil {
		t.Fatalf("invalid jpeg: %v", err)
	}

	// Mouse move / click / double / drag / scroll / cursor + bounds check.
	st, _, _ = callWin(t, http.MethodPost, ts.URL+"/v1/mouse/move", map[string]any{"x": 2000, "y": 100})
	if st != http.StatusBadRequest {
		t.Fatalf("expected 400 for out-of-bounds move, got %d", st)
	}
	st, _, _ = callWin(t, http.MethodPost, ts.URL+"/v1/mouse/click", map[string]any{"x": 100, "y": 200, "button": "left"})
	if st != 200 {
		t.Fatalf("click failed: %d", st)
	}
	st, _, b = callWin(t, http.MethodGet, ts.URL+"/v1/cursor", nil)
	var pt gui.Point
	_ = json.Unmarshal(b, &pt)
	if pt.X != 100 || pt.Y != 200 {
		t.Fatalf("expected cursor (100,200), got %+v", pt)
	}

	for _, call := range []struct {
		path string
		body any
	}{
		{"/v1/mouse/double", map[string]any{"x": 150, "y": 250}},
		{"/v1/mouse/down", map[string]any{"button": "left"}},
		{"/v1/mouse/up", map[string]any{"button": "left"}},
		{"/v1/mouse/drag", map[string]any{"fromX": 10, "fromY": 20, "toX": 300, "toY": 400}},
		{"/v1/mouse/scroll", map[string]any{"dy": 5}},
		{"/v1/keyboard/key", map[string]any{"keys": []string{"ctrl+l", "Return"}}},
		{"/v1/keyboard/type", map[string]any{"text": "https://rokbot.dev"}},
	} {
		st, _, rb := callWin(t, http.MethodPost, ts.URL+call.path, call.body)
		if st != 200 {
			t.Fatalf("%s failed: %d %s", call.path, st, string(rb))
		}
	}

	// Windows + focus + 404.
	st, _, b = callWin(t, http.MethodGet, ts.URL+"/v1/windows", nil)
	if st != 200 {
		t.Fatalf("windows status=%d", st)
	}
	var wl struct {
		Windows []gui.Window `json:"windows"`
	}
	_ = json.Unmarshal(b, &wl)
	if len(wl.Windows) < 2 {
		t.Fatalf("expected >=2 fake windows, got %+v", wl.Windows)
	}
	st, _, _ = callWin(t, http.MethodPost, ts.URL+"/v1/windows/0x1000002/focus", nil)
	if st != 200 {
		t.Fatalf("focus failed: %d", st)
	}
	st, _, _ = callWin(t, http.MethodPost, ts.URL+"/v1/windows/0xdeadbeef/focus", nil)
	if st != http.StatusNotFound {
		t.Fatalf("expected 404 focusing unknown window, got %d", st)
	}
}

func TestDisabledWindowServiceReturns501(t *testing.T) {
	ts := setupWindowServer(t, nil)
	st, _, _ := callWin(t, http.MethodGet, ts.URL+"/v1/screen", nil)
	if st != http.StatusNotImplemented {
		t.Fatalf("expected 501 when GUI disabled, got %d", st)
	}
}

func TestFakeClipboardRoute(t *testing.T) {
	fake := gui.NewFake(":1", 1280, 800)
	ts := setupWindowServer(t, fake)

	st, _, _ := callWin(t, http.MethodPost, ts.URL+"/v1/clipboard", map[string]any{"text": "你好 RokBot"})
	if st != http.StatusOK {
		t.Fatalf("clipboard set failed: %d", st)
	}
	st, _, b := callWin(t, http.MethodGet, ts.URL+"/v1/clipboard", nil)
	if st != http.StatusOK {
		t.Fatalf("clipboard get failed: %d", st)
	}
	var out struct {
		Text string `json:"text"`
	}
	_ = json.Unmarshal(b, &out)
	if out.Text != "你好 RokBot" {
		t.Fatalf("unexpected clipboard text: %q", out.Text)
	}
}
