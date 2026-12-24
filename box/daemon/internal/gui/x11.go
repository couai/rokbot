package gui

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"math"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"rokbot.dev/boxd/internal/httpx"
)

// X11Backend drives a real X11 display using xdotool, scrot (or ImageMagick
// import), xrandr, and wmctrl/xprop.
type X11Backend struct {
	display string
}

// NewX11 constructs an X11Backend bound to the given DISPLAY (default ":1").
func NewX11(display string) *X11Backend {
	if display == "" {
		display = ":1"
	}
	return &X11Backend{display: display}
}

func (x *X11Backend) Name() string    { return "x11" }
func (x *X11Backend) Display() string { return x.display }

func (x *X11Backend) Available(ctx context.Context) bool {
	if _, err := exec.LookPath("xdotool"); err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	_, _, err := x.run(ctx, "xdotool", "getdisplaygeometry")
	return err == nil
}

func scrubbedX11Env(display string) []string {
	raw := os.Environ()
	out := make([]string, 0, len(raw)+1)
	for _, entry := range raw {
		if strings.HasPrefix(entry, "BOXD_TOKEN=") || strings.HasPrefix(entry, "BOXD_TOKEN_FILE=") || strings.HasPrefix(entry, "DISPLAY=") {
			continue
		}
		out = append(out, entry)
	}
	return append(out, "DISPLAY="+display)
}

func (x *X11Backend) run(ctx context.Context, name string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = scrubbedX11Env(x.display)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	if err != nil {
		return outBuf.String(), errBuf.String(), formatErr(name, err, errBuf.String())
	}
	return outBuf.String(), errBuf.String(), nil
}

func (x *X11Backend) Screen(ctx context.Context) (ScreenInfo, error) {
	out, _, err := x.run(ctx, "xdotool", "getdisplaygeometry")
	if err != nil {
		return ScreenInfo{}, httpx.Errorf(http.StatusServiceUnavailable, httpx.CodeUnavailable, "%v", err)
	}
	fields := strings.Fields(out)
	if len(fields) < 2 {
		return ScreenInfo{}, httpx.Errorf(http.StatusInternalServerError, httpx.CodeInternal, "unexpected getdisplaygeometry output: %q", out)
	}
	w, err1 := strconv.Atoi(fields[0])
	h, err2 := strconv.Atoi(fields[1])
	if err1 != nil || err2 != nil || w <= 0 || h <= 0 {
		return ScreenInfo{}, httpx.Errorf(http.StatusInternalServerError, httpx.CodeInternal, "invalid geometry: %q", out)
	}
	return ScreenInfo{Display: x.display, Width: w, Height: h}, nil
}

func (x *X11Backend) Screenshot(ctx context.Context, format string, quality int, scale float64) (ScreenshotResult, error) {
	tmp, err := os.CreateTemp("", "boxd-shot-*.png")
	if err != nil {
		return ScreenshotResult{}, err
	}
	tmpPath := tmp.Name()
	_ = tmp.Close()
	defer os.Remove(tmpPath)

	if _, err := exec.LookPath("scrot"); err == nil {
		if _, _, err := x.run(ctx, "scrot", "-o", tmpPath); err != nil {
			return ScreenshotResult{}, err
		}
	} else if _, err := exec.LookPath("import"); err == nil {
		if _, _, err := x.run(ctx, "import", "-window", "root", tmpPath); err != nil {
			return ScreenshotResult{}, err
		}
	} else {
		return ScreenshotResult{}, httpx.Errorf(http.StatusNotImplemented, httpx.CodeUnsupported, "neither scrot nor import is installed")
	}

	raw, err := os.ReadFile(tmpPath)
	if err != nil {
		return ScreenshotResult{}, err
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return ScreenshotResult{}, err
	}
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()

	// Fast path: full-scale PNG can return the captured bytes directly.
	if format == "png" && scale >= 1.0 {
		return ScreenshotResult{Data: raw, ContentType: "image/png", Width: w, Height: h}, nil
	}

	if scale < 1.0 {
		nw, nh := scaleSize(w, h, scale)
		img = downscaleNearest(img, nw, nh)
		w, h = nw, nh
	}
	var out bytes.Buffer
	ct := "image/png"
	if format == "jpeg" {
		ct = "image/jpeg"
		if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: quality}); err != nil {
			return ScreenshotResult{}, err
		}
	} else {
		if err := png.Encode(&out, img); err != nil {
			return ScreenshotResult{}, err
		}
	}
	return ScreenshotResult{Data: out.Bytes(), ContentType: ct, Width: w, Height: h}, nil
}

func downscaleNearest(src image.Image, nw, nh int) image.Image {
	sb := src.Bounds()
	dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
	sx := float64(sb.Dx()) / float64(nw)
	sy := float64(sb.Dy()) / float64(nh)
	for y := 0; y < nh; y++ {
		srcY := sb.Min.Y + int(math.Floor(float64(y)*sy))
		for x := 0; x < nw; x++ {
			srcX := sb.Min.X + int(math.Floor(float64(x)*sx))
			dst.Set(x, y, src.At(srcX, srcY))
		}
	}
	return dst
}

func (x *X11Backend) Cursor(ctx context.Context) (Point, error) {
	out, _, err := x.run(ctx, "xdotool", "getmouselocation", "--shell")
	if err != nil {
		return Point{}, err
	}
	var pt Point
	for _, line := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(line), "="); ok {
			switch k {
			case "X":
				pt.X, _ = strconv.Atoi(v)
			case "Y":
				pt.Y, _ = strconv.Atoi(v)
			}
		}
	}
	return pt, nil
}

func buttonNum(button string) string {
	switch button {
	case "middle":
		return "2"
	case "right":
		return "3"
	default:
		return "1"
	}
}

func (x *X11Backend) MouseMove(ctx context.Context, px, py int) error {
	_, _, err := x.run(ctx, "xdotool", "mousemove", "--sync", strconv.Itoa(px), strconv.Itoa(py))
	return err
}

func (x *X11Backend) MouseClick(ctx context.Context, px, py *int, button string, count int) error {
	args := []string{}
	if px != nil && py != nil {
		args = append(args, "mousemove", "--sync", strconv.Itoa(*px), strconv.Itoa(*py))
	}
	args = append(args, "click", "--repeat", strconv.Itoa(count), "--delay", "35", buttonNum(button))
	_, _, err := x.run(ctx, "xdotool", args...)
	return err
}

func (x *X11Backend) MouseDown(ctx context.Context, button string) error {
	_, _, err := x.run(ctx, "xdotool", "mousedown", buttonNum(button))
	return err
}

func (x *X11Backend) MouseUp(ctx context.Context, button string) error {
	_, _, err := x.run(ctx, "xdotool", "mouseup", buttonNum(button))
	return err
}

func (x *X11Backend) MouseDrag(ctx context.Context, fromX, fromY, toX, toY int, button string, durationMs int) error {
	btn := buttonNum(button)
	if _, _, err := x.run(ctx, "xdotool", "mousemove", "--sync", strconv.Itoa(fromX), strconv.Itoa(fromY), "mousedown", btn); err != nil {
		return err
	}
	steps := durationMs / 25
	if steps < 4 {
		steps = 4
	}
	if steps > 30 {
		steps = 30
	}
	stepDelay := time.Duration(durationMs/steps) * time.Millisecond
	for i := 1; i <= steps; i++ {
		t := float64(i) / float64(steps)
		nx := fromX + int(math.Round(float64(toX-fromX)*t))
		ny := fromY + int(math.Round(float64(toY-fromY)*t))
		if _, _, err := x.run(ctx, "xdotool", "mousemove", "--sync", strconv.Itoa(nx), strconv.Itoa(ny)); err != nil {
			_, _, _ = x.run(ctx, "xdotool", "mouseup", btn)
			return err
		}
		if i < steps && stepDelay > 0 {
			select {
			case <-ctx.Done():
				_, _, _ = x.run(context.Background(), "xdotool", "mouseup", btn)
				return ctx.Err()
			case <-time.After(stepDelay):
			}
		}
	}
	_, _, err := x.run(ctx, "xdotool", "mouseup", btn)
	return err
}

func (x *X11Backend) MouseScroll(ctx context.Context, px, py *int, dx, dy int) error {
	if px != nil && py != nil {
		if err := x.MouseMove(ctx, *px, *py); err != nil {
			return err
		}
	}
	scrollAxis := func(delta int, posBtn, negBtn string) error {
		if delta == 0 {
			return nil
		}
		btn := posBtn
		n := delta
		if delta < 0 {
			btn = negBtn
			n = -delta
		}
		_, _, err := x.run(ctx, "xdotool", "click", "--repeat", strconv.Itoa(n), "--delay", "15", btn)
		return err
	}
	// X11 wheel buttons: 4=up(-dy), 5=down(+dy), 6=left(-dx), 7=right(+dx).
	if err := scrollAxis(dy, "5", "4"); err != nil {
		return err
	}
	return scrollAxis(dx, "7", "6")
}

func (x *X11Backend) Key(ctx context.Context, keys []string) error {
	args := append([]string{"key", "--clearmodifiers"}, keys...)
	_, _, err := x.run(ctx, "xdotool", args...)
	return err
}

func hasNonASCII(s string) bool {
	for _, r := range s {
		if r > 0x7f {
			return true
		}
	}
	return false
}

func (x *X11Backend) TypeText(ctx context.Context, text string, delayMs int) error {
	if hasNonASCII(text) {
		if err := x.ClipboardSet(ctx, text); err == nil {
			if _, _, kerr := x.run(ctx, "xdotool", "key", "--clearmodifiers", "ctrl+v"); kerr == nil {
				return nil
			}
		}
	}
	_, _, err := x.run(ctx, "xdotool", "type", "--clearmodifiers", "--delay", strconv.Itoa(delayMs), "--", text)
	return err
}

func (x *X11Backend) ClipboardGet(ctx context.Context) (string, error) {
	if _, err := exec.LookPath("xclip"); err != nil {
		return "", httpx.Errorf(http.StatusNotImplemented, httpx.CodeUnsupported, "xclip is not installed")
	}
	out, _, err := x.run(ctx, "xclip", "-selection", "clipboard", "-o")
	if err != nil {
		// Empty clipboard exits non-zero in xclip when CLIPBOARD target has no owner.
		return "", nil
	}
	return out, nil
}

func (x *X11Backend) ClipboardSet(ctx context.Context, text string) error {
	if _, err := exec.LookPath("xclip"); err != nil {
		return httpx.Errorf(http.StatusNotImplemented, httpx.CodeUnsupported, "xclip is not installed")
	}
	cmd := exec.CommandContext(ctx, "xclip", "-selection", "clipboard", "-i")
	cmd.Env = scrubbedX11Env(x.display)
	cmd.Stdin = strings.NewReader(text)
	// xclip forks a background selection owner that keeps stdout/stderr open;
	// attach /dev/null instead of bytes.Buffer so cmd.Run() does not block forever.
	devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err == nil {
		defer devNull.Close()
		cmd.Stdout = devNull
		cmd.Stderr = devNull
	}
	if err := cmd.Run(); err != nil {
		return formatErr("xclip", err, "")
	}
	return nil
}

func (x *X11Backend) Windows(ctx context.Context) ([]Window, error) {
	activeID := ""
	if out, _, err := x.run(ctx, "xdotool", "getactivewindow"); err == nil {
		if idNum, perr := strconv.ParseInt(strings.TrimSpace(out), 10, 64); perr == nil {
			activeID = "0x" + strconv.FormatInt(idNum, 16)
		}
	}

	if _, err := exec.LookPath("wmctrl"); err == nil {
		out, _, err := x.run(ctx, "wmctrl", "-lGp")
		if err == nil {
			return parseWmctrl(out, activeID), nil
		}
	}

	// Fallback: xdotool search --onlyvisible --name ""
	out, _, err := x.run(ctx, "xdotool", "search", "--onlyvisible", "--name", ".*")
	if err != nil {
		// xdotool exits 1 when no windows match.
		if errors.Is(ctx.Err(), context.Canceled) {
			return nil, ctx.Err()
		}
		return []Window{}, nil
	}
	var wins []Window
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		idNum, err := strconv.ParseInt(line, 10, 64)
		if err != nil {
			continue
		}
		hexID := "0x" + strconv.FormatInt(idNum, 16)
		title, _, _ := x.run(ctx, "xdotool", "getwindowname", line)
		geomOut, _, _ := x.run(ctx, "xdotool", "getwindowgeometry", "--shell", line)
		win := Window{ID: hexID, Title: strings.TrimSpace(title), Focused: hexID == activeID}
		for _, gl := range strings.Split(geomOut, "\n") {
			if k, v, ok := strings.Cut(strings.TrimSpace(gl), "="); ok {
				switch k {
				case "X":
					win.X, _ = strconv.Atoi(v)
				case "Y":
					win.Y, _ = strconv.Atoi(v)
				case "WIDTH":
					win.Width, _ = strconv.Atoi(v)
				case "HEIGHT":
					win.Height, _ = strconv.Atoi(v)
				}
			}
		}
		wins = append(wins, win)
	}
	return wins, nil
}

func parseWmctrl(out, activeHex string) []Window {
	var wins []Window
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		// wmctrl -lGp: <winId> <desktop> <pid> <x> <y> <w> <h> <host> <title...>
		if len(fields) < 9 {
			continue
		}
		id := strings.ToLower(fields[0])
		if idNum, err := strconv.ParseInt(strings.TrimPrefix(id, "0x"), 16, 64); err == nil {
			id = "0x" + strconv.FormatInt(idNum, 16)
		}
		pid, _ := strconv.Atoi(fields[2])
		wx, _ := strconv.Atoi(fields[3])
		wy, _ := strconv.Atoi(fields[4])
		ww, _ := strconv.Atoi(fields[5])
		wh, _ := strconv.Atoi(fields[6])
		title := strings.Join(fields[8:], " ")
		wins = append(wins, Window{
			ID:      id,
			Title:   title,
			X:       wx,
			Y:       wy,
			Width:   ww,
			Height:  wh,
			Focused: id == activeHex,
			PID:     pid,
		})
	}
	return wins
}

func (x *X11Backend) FocusWindow(ctx context.Context, id string) error {
	norm := strings.TrimSpace(id)
	if strings.HasPrefix(norm, "0x") || strings.HasPrefix(norm, "0X") {
		v, err := strconv.ParseInt(norm[2:], 16, 64)
		if err != nil {
			return httpx.BadRequest("invalid window id %q", id)
		}
		norm = strconv.FormatInt(v, 10)
	}
	if _, _, err := x.run(ctx, "xdotool", "windowactivate", "--sync", norm); err != nil {
		return httpx.NotFound("could not focus window %q: %v", id, err)
	}
	return nil
}
