// Package forksvc manages isolated sub-agent fork environments on ports
// 14000+N, each with its own working directory, optional Xvnc display and
// websockify token entry. See PROTOCOL.md §5.
package forksvc

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"rokbot.dev/boxd/internal/execsvc"
	"rokbot.dev/boxd/internal/filesvc"
	"rokbot.dev/boxd/internal/gui"
	"rokbot.dev/boxd/internal/httpx"
	"rokbot.dev/boxd/internal/pathguard"
	"rokbot.dev/boxd/internal/server"
)

// Config controls fork creation and listening.
type Config struct {
	Token        string
	Version      string
	StartedAtMs  int64
	BasePort     int
	MaxForks     int
	BindHost     string
	ForkRootDir  string // e.g. /home/box/forks
	Guard        *pathguard.Guard
	Files        *filesvc.Service
	GUIMode      string // "x11", "fake", "none"
	XServerCmd   string // e.g. "Xvnc"
	VNCTokenFile string // e.g. /run/boxd/vnc-tokens
	VNCPort      int
	DesktopPort  int
	ExecPort     int
	WindowPort   int
	MainDisplay  string
}

type forkInstance struct {
	summary  server.ForkSummary
	execSvc  *execsvc.Service
	srv      *http.Server
	ln       net.Listener
	xvnc     *exec.Cmd
	openbox  *exec.Cmd
	tint2    *exec.Cmd
	tint2Log string
}

// Manager implements server.ForkManager.
type Manager struct {
	cfg      Config
	mu       sync.Mutex
	forks    map[int]*forkInstance
	creating map[int]chan struct{}
	closed   bool
}

// NewManager creates a fork Manager and initializes the VNC token file with
// the main desktop slot ("1: 127.0.0.1:5901").
func NewManager(cfg Config) *Manager {
	if cfg.BasePort <= 0 {
		cfg.BasePort = 14000
	}
	if cfg.MaxForks <= 0 {
		cfg.MaxForks = 8
	}
	if cfg.BindHost == "" {
		cfg.BindHost = "0.0.0.0"
	}
	if cfg.XServerCmd == "" {
		cfg.XServerCmd = "Xvnc"
	}
	m := &Manager{
		cfg:      cfg,
		forks:    make(map[int]*forkInstance),
		creating: make(map[int]chan struct{}),
	}
	_ = m.writeVNCTokensLocked()
	return m
}

// Stats returns (basePort, max, active).
func (m *Manager) Stats() (int, int, int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg.BasePort, m.cfg.MaxForks, len(m.forks)
}

// CloseAll tears down all active forks on daemon shutdown.
func (m *Manager) CloseAll() {
	m.mu.Lock()
	m.closed = true
	ids := make([]int, 0, len(m.forks))
	for id := range m.forks {
		ids = append(ids, id)
	}
	waitChs := make([]chan struct{}, 0, len(m.creating))
	for _, ch := range m.creating {
		waitChs = append(waitChs, ch)
	}
	m.mu.Unlock()
	for _, id := range ids {
		_ = m.destroy(id, false)
	}
	for _, ch := range waitChs {
		<-ch
	}
}

// HandleCreate handles POST /v1/forks.
func (m *Manager) HandleCreate(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		Name   string `json:"name"`
		GUI    *bool  `json:"gui"`
		Width  int    `json:"width"`
		Height int    `json:"height"`
	}
	if err := httpx.DecodeJSON(r, &req, 16*1024); err != nil {
		return err
	}
	useGUI := true
	if req.GUI != nil {
		useGUI = *req.GUI
	}
	if m.cfg.GUIMode == "none" {
		useGUI = false
	}
	width, height := req.Width, req.Height
	if width <= 0 {
		width = 1280
	}
	if height <= 0 {
		height = 800
	}
	if width < 320 || width > 4096 || height < 240 || height > 4096 {
		return httpx.BadRequest("dimensions out of range (320..4096 x 240..4096)")
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return httpx.Errorf(http.StatusServiceUnavailable, httpx.CodeUnavailable, "fork manager is shutting down")
	}
	id := 0
	for n := 1; n <= m.cfg.MaxForks; n++ {
		if m.forks[n] == nil && m.creating[n] == nil {
			id = n
			break
		}
	}
	if id == 0 {
		m.mu.Unlock()
		return httpx.Errorf(http.StatusConflict, httpx.CodeConflict, "fork limit (%d) reached", m.cfg.MaxForks)
	}
	doneCh := make(chan struct{})
	m.creating[id] = doneCh
	m.mu.Unlock()

	committed := false
	var ln net.Listener
	var xvncCmd, openboxCmd, tint2Cmd *exec.Cmd
	var tint2Log string
	defer func() {
		if committed {
			return
		}
		if ln != nil {
			_ = ln.Close()
		}
		killProcessGroup(tint2Cmd)
		killProcessGroup(openboxCmd)
		killProcessGroup(xvncCmd)
		if tint2Log != "" {
			_ = os.Remove(tint2Log)
		}
		m.mu.Lock()
		delete(m.creating, id)
		close(doneCh)
		m.mu.Unlock()
	}()

	port := m.cfg.BasePort + id
	var err error
	ln, err = net.Listen("tcp", fmt.Sprintf("%s:%d", m.cfg.BindHost, port))
	if err != nil {
		return fmt.Errorf("listen fork port %d: %w", port, err)
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port

	forkDir := filepath.Join(m.cfg.ForkRootDir, strconv.Itoa(id))
	if checked, cerr := m.cfg.Guard.Check(forkDir); cerr == nil {
		forkDir = checked
	}
	if err := os.MkdirAll(forkDir, 0o755); err != nil {
		return err
	}

	var displayPtr, tokenPtr *string
	var winBackend gui.Backend
	defaultEnv := map[string]string{"ROKBOT_FORK_ID": strconv.Itoa(id)}

	if useGUI {
		dispNum := 10 + id
		disp := fmt.Sprintf(":%d", dispNum)
		tok := strconv.Itoa(dispNum)
		displayPtr = &disp
		tokenPtr = &tok
		defaultEnv["DISPLAY"] = disp

		switch m.cfg.GUIMode {
		case "fake":
			winBackend = gui.NewFake(disp, width, height)
		case "x11":
			cmd, serr := startXvnc(m.cfg.XServerCmd, dispNum, width, height)
			if serr != nil {
				return fmt.Errorf("start display %s: %w", disp, serr)
			}
			xvncCmd = cmd
			openboxCmd = startForkOpenbox(disp)
			applyForkWallpaper(disp)
			tint2Cmd, tint2Log = startForkTint2(disp, dispNum)
			winBackend = gui.NewX11(disp)
		}
	}

	execSvc := execsvc.New(m.cfg.Guard, forkDir, defaultEnv)
	winSvc := gui.NewService(winBackend)
	dispStr := ""
	if displayPtr != nil {
		dispStr = *displayPtr
	}
	tokStr := "1"
	if tokenPtr != nil {
		tokStr = *tokenPtr
	}

	handler := server.NewForkHandler(server.Deps{
		Token: m.cfg.Token,
		Meta: server.HealthMeta{
			Version:     m.cfg.Version,
			StartedAtMs: m.cfg.StartedAtMs,
			ExecPort:    actualPort,
			WindowPort:  actualPort,
			VNCPort:     m.cfg.VNCPort,
			DesktopPort: m.cfg.DesktopPort,
			VNCToken:    tokStr,
			MainDisplay: dispStr,
			Fork: &server.ForkHealthInfo{
				ID:      id,
				Port:    actualPort,
				Display: dispStr,
			},
		},
		Guard:  m.cfg.Guard,
		Exec:   execSvc,
		Files:  m.cfg.Files,
		Window: winSvc,
	})

	srv := &http.Server{Handler: handler}
	summary := server.ForkSummary{
		ID:          id,
		Name:        strings.TrimSpace(req.Name),
		Port:        actualPort,
		Display:     displayPtr,
		VNCToken:    tokenPtr,
		Cwd:         forkDir,
		GUI:         useGUI,
		CreatedAtMs: time.Now().UnixMilli(),
	}
	inst := &forkInstance{
		summary:  summary,
		execSvc:  execSvc,
		srv:      srv,
		ln:       ln,
		xvnc:     xvncCmd,
		openbox:  openboxCmd,
		tint2:    tint2Cmd,
		tint2Log: tint2Log,
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return httpx.Errorf(http.StatusServiceUnavailable, httpx.CodeUnavailable, "fork manager is shutting down")
	}
	delete(m.creating, id)
	m.forks[id] = inst
	_ = m.writeVNCTokensLocked()
	committed = true
	close(doneCh)
	m.mu.Unlock()

	go func() {
		_ = srv.Serve(ln)
	}()

	httpx.WriteJSON(w, http.StatusCreated, summary)
	return nil
}

// HandleList handles GET /v1/forks.
func (m *Manager) HandleList(w http.ResponseWriter, _ *http.Request) error {
	m.mu.Lock()
	out := make([]server.ForkSummary, 0, len(m.forks))
	for _, f := range m.forks {
		out = append(out, f.summary)
	}
	m.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"forks": out})
	return nil
}

// HandleGet handles GET /v1/forks/{id}.
func (m *Manager) HandleGet(w http.ResponseWriter, _ *http.Request, id int) error {
	m.mu.Lock()
	inst := m.forks[id]
	m.mu.Unlock()
	if inst == nil {
		return httpx.NotFound("fork %d not found", id)
	}
	httpx.WriteJSON(w, http.StatusOK, inst.summary)
	return nil
}

// HandleDelete handles DELETE /v1/forks/{id}[?purge=1].
func (m *Manager) HandleDelete(w http.ResponseWriter, r *http.Request, id int) error {
	purge := r.URL.Query().Get("purge") == "1"
	if err := m.destroy(id, purge); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

// HandlePark handles POST /v1/forks/{id}/park.
func (m *Manager) HandlePark(w http.ResponseWriter, r *http.Request, id int) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var req struct {
		Parked *bool `json:"parked"`
	}
	if r.Body != nil {
		_ = httpx.DecodeJSON(r, &req, 4096)
	}
	parked := true
	if req.Parked != nil {
		parked = *req.Parked
	}
	m.mu.Lock()
	inst := m.forks[id]
	if inst == nil {
		m.mu.Unlock()
		return httpx.NotFound("fork %d not found", id)
	}
	inst.summary.Parked = parked
	summary := inst.summary
	m.mu.Unlock()

	if parked && inst.execSvc != nil {
		inst.execSvc.KillAll()
	}
	httpx.WriteJSON(w, http.StatusOK, summary)
	return nil
}

func (m *Manager) destroy(id int, purge bool) error {
	m.mu.Lock()
	inst := m.forks[id]
	if inst == nil {
		m.mu.Unlock()
		return httpx.NotFound("fork %d not found", id)
	}
	delete(m.forks, id)
	_ = m.writeVNCTokensLocked()
	m.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	_ = inst.srv.Shutdown(ctx)
	cancel()
	_ = inst.ln.Close()
	inst.execSvc.KillAll()

	killProcessGroup(inst.tint2)
	killProcessGroup(inst.openbox)
	killProcessGroup(inst.xvnc)
	if inst.tint2Log != "" {
		_ = os.Remove(inst.tint2Log)
	}
	if purge && inst.summary.Cwd != "" {
		_ = os.RemoveAll(inst.summary.Cwd)
	}
	return nil
}

func killProcessGroup(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pid > 0 {
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	}
	_ = cmd.Process.Kill()
	_, _ = cmd.Process.Wait()
}

// writeVNCTokensLocked writes websockify's TokenFileConfig lines:
//   1: 127.0.0.1:5901
//   11: 127.0.0.1:5911
func (m *Manager) writeVNCTokensLocked() error {
	if m.cfg.VNCTokenFile == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(m.cfg.VNCTokenFile), 0o755); err != nil {
		return err
	}
	mainDisp := parseDisplayNum(m.cfg.MainDisplay, 1)
	var b strings.Builder
	fmt.Fprintf(&b, "%d: 127.0.0.1:%d\n", mainDisp, 5900+mainDisp)
	ids := make([]int, 0, len(m.forks))
	for id := range m.forks {
		ids = append(ids, id)
	}
	sort.Ints(ids)
	for _, id := range ids {
		if m.forks[id].summary.VNCToken != nil {
			d := 10 + id
			fmt.Fprintf(&b, "%d: 127.0.0.1:%d\n", d, 5900+d)
		}
	}
	tmp := m.cfg.VNCTokenFile + ".tmp"
	if err := os.WriteFile(tmp, []byte(b.String()), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, m.cfg.VNCTokenFile)
}

func parseDisplayNum(d string, fallback int) int {
	d = strings.TrimPrefix(strings.TrimSpace(d), ":")
	if idx := strings.IndexByte(d, '.'); idx >= 0 {
		d = d[:idx]
	}
	n, err := strconv.Atoi(d)
	if err != nil || n < 0 {
		return fallback
	}
	return n
}

func scrubbedChildEnv(extra ...string) []string {
	raw := os.Environ()
	out := make([]string, 0, len(raw)+len(extra))
	for _, entry := range raw {
		if strings.HasPrefix(entry, "BOXD_TOKEN=") || strings.HasPrefix(entry, "BOXD_TOKEN_FILE=") {
			continue
		}
		out = append(out, entry)
	}
	return append(out, extra...)
}

func startForkOpenbox(disp string) *exec.Cmd {
	var cmd *exec.Cmd
	if _, err := exec.LookPath("dbus-launch"); err == nil {
		cmd = exec.Command("dbus-launch", "--exit-with-session", "openbox")
	} else if _, err := exec.LookPath("openbox"); err == nil {
		cmd = exec.Command("openbox")
	} else {
		return nil
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Env = scrubbedChildEnv("DISPLAY=" + disp)
	if err := cmd.Start(); err != nil {
		return nil
	}
	return cmd
}

func applyForkWallpaper(disp string) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	const wp = "/usr/share/rokbot/wallpaper.png"
	if feh, err := exec.LookPath("feh"); err == nil {
		if _, serr := os.Stat(wp); serr == nil {
			cmd := exec.CommandContext(ctx, feh, "--no-fehbg", "--bg-scale", wp)
			cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
			cmd.Env = scrubbedChildEnv("DISPLAY=" + disp)
			if cmd.Run() == nil {
				return
			}
		}
	}
	if xset, err := exec.LookPath("xsetroot"); err == nil {
		cmd := exec.CommandContext(ctx, xset, "-solid", "#1e293b")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Env = scrubbedChildEnv("DISPLAY=" + disp)
		_ = cmd.Run()
	}
}

func openTint2Log(dispNum int) (*os.File, string, error) {
	f, err := os.CreateTemp("", fmt.Sprintf("tint2-%d-*.log", dispNum))
	if err != nil {
		return nil, "", err
	}
	return f, f.Name(), nil
}

func startForkTint2(disp string, dispNum int) (*exec.Cmd, string) {
	bin, err := exec.LookPath("tint2")
	if err != nil {
		return nil, ""
	}
	const cfgPath = "/etc/xdg/tint2/tint2rc"
	if _, serr := os.Stat(cfgPath); serr != nil {
		return nil, ""
	}
	// Give Openbox a brief moment to claim the display before mapping the bottom dock.
	time.Sleep(250 * time.Millisecond)
	cmd := exec.Command(bin, "-c", cfgPath)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Env = scrubbedChildEnv("DISPLAY=" + disp)
	logPath := ""
	if f, name, ferr := openTint2Log(dispNum); ferr == nil {
		logPath = name
		cmd.Stdout = f
		cmd.Stderr = f
		defer f.Close()
	}
	if err := cmd.Start(); err != nil {
		if logPath != "" {
			_ = os.Remove(logPath)
		}
		return nil, ""
	}
	return cmd, logPath
}

func startXvnc(bin string, dispNum, width, height int) (*exec.Cmd, error) {
	disp := fmt.Sprintf(":%d", dispNum)
	rfbPort := strconv.Itoa(5900 + dispNum)
	geom := fmt.Sprintf("%dx%d", width, height)
	cmd := exec.Command(bin, disp,
		"-geometry", geom,
		"-depth", "24",
		"-rfbport", rfbPort,
		"-localhost", "yes",
		"-SecurityTypes", "None",
		"-AlwaysShared",
	)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Env = scrubbedChildEnv()
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	// Briefly wait for the X socket to appear on Linux so immediate GUI calls succeed.
	sock := fmt.Sprintf("/tmp/.X11-unix/X%d", dispNum)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(sock); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	return cmd, nil
}
