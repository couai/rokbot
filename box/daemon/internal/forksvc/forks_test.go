package forksvc_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"rokbot.dev/boxd/internal/execsvc"
	"rokbot.dev/boxd/internal/filesvc"
	"rokbot.dev/boxd/internal/forksvc"
	"rokbot.dev/boxd/internal/gui"
	"rokbot.dev/boxd/internal/pathguard"
	"rokbot.dev/boxd/internal/server"
)

const testToken = "0123456789abcdef0123456789abcdef"

func TestForkLifecycleAndAuth(t *testing.T) {
	root := t.TempDir()
	g, err := pathguard.New([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	vncTokFile := filepath.Join(root, "vnc-tokens")
	fs := filesvc.New(g)
	es := execsvc.New(g, root, nil)
	ws := gui.NewService(gui.NewFake(":1", 1280, 800))

	mgr := forksvc.NewManager(forksvc.Config{
		Token:        testToken,
		Version:      "0.1.0",
		StartedAtMs:  1000,
		BasePort:     41000,
		MaxForks:     2,
		BindHost:     "127.0.0.1",
		ForkRootDir:  filepath.Join(root, "forks"),
		Guard:        g,
		Files:        fs,
		GUIMode:      "fake",
		VNCTokenFile: vncTokFile,
		VNCPort:      6081,
		DesktopPort:  6080,
		ExecPort:     1337,
		WindowPort:   1339,
		MainDisplay:  ":1",
	})
	defer mgr.CloseAll()

	ts := httptest.NewServer(server.NewExecHandler(server.Deps{
		Token: testToken,
		Meta: server.HealthMeta{
			Version:     "0.1.0",
			StartedAtMs: 1000,
			ExecPort:    1337,
			WindowPort:  1339,
			VNCPort:     6081,
			DesktopPort: 6080,
			VNCToken:    "1",
			MainDisplay: ":1",
		},
		Guard:  g,
		Exec:   es,
		Files:  fs,
		Window: ws,
		Forks:  mgr,
	}))
	defer ts.Close()

	// Unauthenticated /health returns minimal payload; other routes return 401.
	rUnauth, err := http.Get(ts.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	var hMin map[string]any
	_ = json.NewDecoder(rUnauth.Body).Decode(&hMin)
	rUnauth.Body.Close()
	if hMin["protocol"] != server.ProtocolVersion || hMin["services"] != nil {
		t.Fatalf("unexpected unauth health: %v", hMin)
	}

	r401, err := http.Get(ts.URL + "/v1/forks")
	if err != nil {
		t.Fatal(err)
	}
	r401.Body.Close()
	if r401.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", r401.StatusCode)
	}

	doAuth := func(method, url string, body any) (int, map[string]any) {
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
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// Authenticated /health has services.
	st, hFull := doAuth(http.MethodGet, ts.URL+"/health", nil)
	if st != 200 || hFull["services"] == nil {
		t.Fatalf("expected full health, got %d %v", st, hFull)
	}

	// Create 2 forks (limit=2), 3rd returns 409.
	st, f1 := doAuth(http.MethodPost, ts.URL+"/v1/forks", map[string]any{"name": "sub-1", "gui": true})
	if st != http.StatusCreated || int(f1["id"].(float64)) != 1 || f1["vncToken"] != "11" {
		t.Fatalf("fork 1 create failed: %d %v", st, f1)
	}
	st, f2 := doAuth(http.MethodPost, ts.URL+"/v1/forks", map[string]any{"name": "sub-2", "gui": false})
	if st != http.StatusCreated || int(f2["id"].(float64)) != 2 {
		t.Fatalf("fork 2 create failed: %d %v", st, f2)
	}
	st, _ = doAuth(http.MethodPost, ts.URL+"/v1/forks", map[string]any{"name": "sub-3"})
	if st != http.StatusConflict {
		t.Fatalf("expected 409 at fork limit, got %d", st)
	}

	// Check websockify token file has main + fork 1.
	tokBytes, err := os.ReadFile(vncTokFile)
	if err != nil {
		t.Fatal(err)
	}
	tokStr := string(tokBytes)
	if !strings.Contains(tokStr, "1: 127.0.0.1:5901") || !strings.Contains(tokStr, "11: 127.0.0.1:5911") {
		t.Fatalf("unexpected vnc token file:\n%s", tokStr)
	}

	// Talk directly to fork 1's port for both exec (cwd=fork dir) and GUI.
	forkBase := fmt.Sprintf("http://127.0.0.1:%d", int(f1["port"].(float64)))
	st, ex := doAuth(http.MethodPost, forkBase+"/v1/exec", map[string]any{"cmd": "pwd"})
	if st != 200 || strings.TrimSpace(ex["stdout"].(string)) == "" {
		t.Fatalf("fork exec failed: %d %v", st, ex)
	}
	st, sc := doAuth(http.MethodGet, forkBase+"/v1/screen", nil)
	if st != 200 || sc["display"] != ":11" {
		t.Fatalf("fork screen failed: %d %v", st, sc)
	}

	// Delete fork 1 with purge=1 and confirm ID 1 is reused on next create.
	forkDir := f1["cwd"].(string)
	st, _ = doAuth(http.MethodDelete, ts.URL+"/v1/forks/1?purge=1", nil)
	if st != 200 {
		t.Fatalf("delete fork 1 failed: %d", st)
	}
	if _, err := os.Stat(forkDir); !os.IsNotExist(err) {
		t.Fatalf("expected purged fork dir %s to be deleted", forkDir)
	}
	st, fReused := doAuth(http.MethodPost, ts.URL+"/v1/forks", map[string]any{"name": "reused"})
	if st != http.StatusCreated || int(fReused["id"].(float64)) != 1 {
		t.Fatalf("expected fork id 1 to be reused, got %d %v", st, fReused)
	}

	// Park and unpark fork 1.
	st, parked := doAuth(http.MethodPost, ts.URL+"/v1/forks/1/park", map[string]any{"parked": true})
	if st != http.StatusOK || parked["parked"] != true {
		t.Fatalf("expected fork 1 parked=true, got %d %v", st, parked)
	}
	st, unparked := doAuth(http.MethodPost, ts.URL+"/v1/forks/1/park", map[string]any{"parked": false})
	if st != http.StatusOK || unparked["parked"] != nil {
		t.Fatalf("expected fork 1 unparked, got %d %v", st, unparked)
	}
}

func TestForkCreateDoesNotStallOtherCallsAndKillsProcessGroup(t *testing.T) {
	root := t.TempDir()
	g, err := pathguard.New([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	fs := filesvc.New(g)
	es := execsvc.New(g, root, nil)
	ws := gui.NewService(gui.NewFake(":1", 1280, 800))

	childPidFile := filepath.Join(root, "child.pid")
	fakeX := filepath.Join(root, "fake-xvnc.sh")
	script := fmt.Sprintf(`#!/bin/sh
sleep 30 &
echo $! > %q
wait
`, childPidFile)
	if err := os.WriteFile(fakeX, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	mgr := forksvc.NewManager(forksvc.Config{
		Token:        testToken,
		Version:      "0.1.0",
		StartedAtMs:  1000,
		BasePort:     42000,
		MaxForks:     1,
		BindHost:     "127.0.0.1",
		ForkRootDir:  filepath.Join(root, "forks"),
		Guard:        g,
		Files:        fs,
		GUIMode:      "x11",
		XServerCmd:   fakeX,
		VNCTokenFile: filepath.Join(root, "vnc-tokens"),
		VNCPort:      6081,
		DesktopPort:  6080,
		ExecPort:     1337,
		WindowPort:   1339,
		MainDisplay:  ":1",
	})
	defer mgr.CloseAll()

	ts := httptest.NewServer(server.NewExecHandler(server.Deps{
		Token:  testToken,
		Guard:  g,
		Exec:   es,
		Files:  fs,
		Window: ws,
		Forks:  mgr,
	}))
	defer ts.Close()

	doAuth := func(method, url string, body any) (int, map[string]any) {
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
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// Start a slow x11 fork creation in the background (startXvnc polls up to 3s for /tmp/.X11-unix/X11).
	var createWG sync.WaitGroup
	var createStatus int
	createWG.Add(1)
	go func() {
		defer createWG.Done()
		createStatus, _ = doAuth(http.MethodPost, ts.URL+"/v1/forks", map[string]any{"name": "slow-gui", "gui": true})
	}()

	// Wait until fake-xvnc has started and written its grandchild pid.
	var childPID int
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if b, rerr := os.ReadFile(childPidFile); rerr == nil {
			if pid, perr := strconv.Atoi(strings.TrimSpace(string(b))); perr == nil && pid > 0 {
				childPID = pid
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if childPID == 0 {
		t.Fatalf("fake-xvnc did not start in time")
	}

	// While fork 1 is still starting (holding slot 1 in transitional state),
	// GET /v1/forks and POST /v1/forks (limit=1 -> 409) must return immediately without stalling on Xvnc polling.
	start := time.Now()
	listStatus, _ := doAuth(http.MethodGet, ts.URL+"/v1/forks", nil)
	conflictStatus, _ := doAuth(http.MethodPost, ts.URL+"/v1/forks", map[string]any{"name": "overflow"})
	elapsed := time.Since(start)
	if listStatus != http.StatusOK {
		t.Fatalf("expected 200 on list during slow create, got %d", listStatus)
	}
	if conflictStatus != http.StatusConflict {
		t.Fatalf("expected 409 on reserved fork limit during slow create, got %d", conflictStatus)
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("expected list+conflict calls not to stall behind slow Xvnc launch, took %v", elapsed)
	}

	createWG.Wait()
	if createStatus != http.StatusCreated {
		t.Fatalf("expected 201 from slow create, got %d", createStatus)
	}

	// Delete fork 1 and verify grandchild process in its process group is killed.
	delStatus, _ := doAuth(http.MethodDelete, ts.URL+"/v1/forks/1?purge=1", nil)
	if delStatus != http.StatusOK {
		t.Fatalf("expected 200 on delete, got %d", delStatus)
	}
	killDeadline := time.Now().Add(1 * time.Second)
	alive := true
	for time.Now().Before(killDeadline) {
		if err := syscall.Kill(childPID, 0); err != nil {
			alive = false
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if alive {
		_ = syscall.Kill(childPID, syscall.SIGKILL)
		t.Fatalf("expected grandchild pid %d to be killed with process group on fork destroy", childPID)
	}
}
