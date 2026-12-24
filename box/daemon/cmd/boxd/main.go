// Command boxd is the cleanroom RokBot Box daemon (rokbot-box/v1).
// It serves the exec + file + fork API on :1337, the window/GUI API on :1339,
// and dynamically spawned fork listeners on 14000+N.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"rokbot.dev/boxd/internal/execsvc"
	"rokbot.dev/boxd/internal/filesvc"
	"rokbot.dev/boxd/internal/forksvc"
	"rokbot.dev/boxd/internal/gui"
	"rokbot.dev/boxd/internal/httpx"
	"rokbot.dev/boxd/internal/pathguard"
	"rokbot.dev/boxd/internal/server"
)

const version = "0.1.0"

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envIntOr(key string, fallback int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return fallback
}

func main() {
	defaultGUI := "fake"
	if runtime.GOOS == "linux" {
		defaultGUI = "x11"
	}
	homeDir, _ := os.UserHomeDir()
	if homeDir == "" {
		homeDir = "/tmp"
	}

	tokenFlag := flag.String("token", os.Getenv("BOXD_TOKEN"), "Bearer auth token (32-256 chars)")
	tokenFileFlag := flag.String("token-file", os.Getenv("BOXD_TOKEN_FILE"), "Path to file containing bearer auth token")
	execAddr := flag.String("exec-addr", envOr("BOXD_EXEC_ADDR", "0.0.0.0:1337"), "Exec service listen address")
	windowAddr := flag.String("window-addr", envOr("BOXD_WINDOW_ADDR", "0.0.0.0:1339"), "Window service listen address (or 'off')")
	fsRoots := flag.String("fs-roots", envOr("BOXD_FS_ROOTS", "/home/box:/workspace:/tmp"), "Colon-separated allowed filesystem roots")
	homeFlag := flag.String("home", envOr("BOXD_HOME", homeDir), "Default working directory for exec")
	guiMode := flag.String("gui", envOr("BOXD_GUI", defaultGUI), "GUI backend: x11, fake, none")
	display := flag.String("display", envOr("BOXD_DISPLAY", ":1"), "Main X11 display")
	forkBasePort := flag.Int("fork-base-port", envIntOr("BOXD_FORK_BASE_PORT", 14000), "Base TCP port for fork instances")
	forkMax := flag.Int("fork-max", envIntOr("BOXD_FORK_MAX", 8), "Maximum concurrent forks")
	forkBind := flag.String("fork-bind", envOr("BOXD_FORK_BIND", "0.0.0.0"), "Bind host for fork listeners")
	vncTokenFile := flag.String("vnc-token-file", envOr("BOXD_VNC_TOKEN_FILE", "/run/boxd/vnc-tokens"), "websockify token file path")
	xserver := flag.String("xserver", envOr("BOXD_XSERVER", "Xvnc"), "X server binary used for fork displays")
	vncPort := flag.Int("vnc-port", envIntOr("BOXD_VNC_PORT", 6081), "noVNC token-slot port advertised in /health")
	desktopPort := flag.Int("desktop-port", envIntOr("BOXD_DESKTOP_PORT", 6080), "noVNC main-desktop port advertised in /health")
	flag.Parse()

	token := strings.TrimSpace(*tokenFlag)
	var extraDeny []string
	if token == "" && *tokenFileFlag != "" {
		b, err := os.ReadFile(*tokenFileFlag)
		if err != nil {
			log.Fatalf("boxd: read token file: %v", err)
		}
		token = strings.TrimSpace(string(b))
		extraDeny = append(extraDeny, *tokenFileFlag)
	}
	if err := httpx.ValidToken(token); err != nil {
		log.Fatalf("boxd: invalid token: %v", err)
	}
	_ = os.Unsetenv("BOXD_TOKEN")
	_ = os.Unsetenv("BOXD_TOKEN_FILE")

	roots := strings.Split(*fsRoots, ":")
	guard, err := pathguard.New(roots, extraDeny...)
	if err != nil {
		log.Fatalf("boxd: fs-roots: %v", err)
	}

	var winBackend gui.Backend
	switch strings.ToLower(strings.TrimSpace(*guiMode)) {
	case "x11":
		winBackend = gui.NewX11(*display)
	case "fake":
		winBackend = gui.NewFake(*display, 1280, 800)
	case "none", "off":
		winBackend = nil
	default:
		log.Fatalf("boxd: unknown gui mode %q (expected x11, fake, none)", *guiMode)
	}

	startedAt := time.Now().UnixMilli()
	execSvc := execsvc.New(guard, *homeFlag, map[string]string{"DISPLAY": *display})
	fileSvc := filesvc.New(guard)
	winSvc := gui.NewService(winBackend)

	execLn, err := net.Listen("tcp", *execAddr)
	if err != nil {
		log.Fatalf("boxd: listen exec %s: %v", *execAddr, err)
	}
	execPort := execLn.Addr().(*net.TCPAddr).Port

	var winLn net.Listener
	winPort := 0
	if *windowAddr != "" && !strings.EqualFold(*windowAddr, "off") {
		winLn, err = net.Listen("tcp", *windowAddr)
		if err != nil {
			log.Fatalf("boxd: listen window %s: %v", *windowAddr, err)
		}
		winPort = winLn.Addr().(*net.TCPAddr).Port
	}

	forkMgr := forksvc.NewManager(forksvc.Config{
		Token:        token,
		Version:      version,
		StartedAtMs:  startedAt,
		BasePort:     *forkBasePort,
		MaxForks:     *forkMax,
		BindHost:     *forkBind,
		ForkRootDir:  filepath.Join(*homeFlag, "forks"),
		Guard:        guard,
		Files:        fileSvc,
		GUIMode:      strings.ToLower(*guiMode),
		XServerCmd:   *xserver,
		VNCTokenFile: *vncTokenFile,
		VNCPort:      *vncPort,
		DesktopPort:  *desktopPort,
		ExecPort:     execPort,
		WindowPort:   winPort,
		MainDisplay:  *display,
	})

	meta := server.HealthMeta{
		Version:     version,
		StartedAtMs: startedAt,
		ExecPort:    execPort,
		WindowPort:  winPort,
		VNCPort:     *vncPort,
		DesktopPort: *desktopPort,
		VNCToken:    "1",
		MainDisplay: *display,
	}
	deps := server.Deps{
		Token:  token,
		Meta:   meta,
		Guard:  guard,
		Exec:   execSvc,
		Files:  fileSvc,
		Window: winSvc,
		Forks:  forkMgr,
	}

	execSrv := &http.Server{Handler: server.NewExecHandler(deps)}
	var winSrv *http.Server
	if winLn != nil {
		winSrv = &http.Server{Handler: server.NewWindowHandler(deps)}
	}

	errCh := make(chan error, 2)
	go func() {
		log.Printf("boxd: exec service listening on %s", execLn.Addr())
		if err := execSrv.Serve(execLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- fmt.Errorf("exec server: %w", err)
		}
	}()
	if winSrv != nil {
		go func() {
			log.Printf("boxd: window service listening on %s (backend=%s)", winLn.Addr(), *guiMode)
			if err := winSrv.Serve(winLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
				errCh <- fmt.Errorf("window server: %w", err)
			}
		}()
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		log.Printf("boxd: shutting down (%s)", sig)
	case err := <-errCh:
		log.Printf("boxd: fatal error: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	forkMgr.CloseAll()
	execSvc.KillAll()
	_ = execSrv.Shutdown(ctx)
	if winSrv != nil {
		_ = winSrv.Shutdown(ctx)
	}
}
