package execsvc_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"rokbot.dev/boxd/internal/execsvc"
	"rokbot.dev/boxd/internal/filesvc"
	"rokbot.dev/boxd/internal/gui"
	"rokbot.dev/boxd/internal/pathguard"
	"rokbot.dev/boxd/internal/server"
)

const testToken = "0123456789abcdef0123456789abcdef"

func newTestExecServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	root := t.TempDir()
	g, err := pathguard.New([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	es := execsvc.New(g, root, map[string]string{"ROKBOT_TEST": "1"})
	fs := filesvc.New(g)
	ws := gui.NewService(gui.NewFake(":1", 800, 600))
	h := server.NewExecHandler(server.Deps{
		Token:  testToken,
		Guard:  g,
		Exec:   es,
		Files:  fs,
		Window: ws,
	})
	ts := httptest.NewServer(h)
	t.Cleanup(func() {
		es.KillAll()
		ts.Close()
	})
	return ts, root
}

func doJSON(t *testing.T, url, method string, body any) *http.Response {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req, err := http.NewRequest(method, url, &buf)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestExecShellArgvEnvAndCaps(t *testing.T) {
	ts, root := newTestExecServer(t)
	t.Setenv("BOXD_TOKEN", "should-never-leak-to-child-0123456789")

	// 1. Shell echo + env + secret scrub.
	resp := doJSON(t, ts.URL+"/v1/exec", http.MethodPost, map[string]any{
		"cmd": `printf "%s|%s|%s" "$ROKBOT_TEST" "$CUSTOM" "${BOXD_TOKEN:-clean}"`,
		"env": map[string]string{"CUSTOM": "val"},
	})
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("status=%d", resp.StatusCode)
	}
	var res execsvc.ExecResponse
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatal(err)
	}
	if res.ExitCode != 0 || res.Stdout != "1|val|clean" {
		t.Fatalf("unexpected res: %+v", res)
	}

	// 2. Output cap + truncation.
	resp2 := doJSON(t, ts.URL+"/v1/exec", http.MethodPost, map[string]any{
		"cmd":            []string{"/bin/sh", "-c", "printf '0123456789abcdef'"},
		"maxOutputBytes": 6,
		"cwd":            root,
	})
	defer resp2.Body.Close()
	var res2 execsvc.ExecResponse
	if err := json.NewDecoder(resp2.Body).Decode(&res2); err != nil {
		t.Fatal(err)
	}
	if !res2.Truncated || res2.Stdout != "012345" {
		t.Fatalf("expected truncated '012345', got %+v", res2)
	}

	// 3. Forbidden cwd -> 403.
	resp3 := doJSON(t, ts.URL+"/v1/exec", http.MethodPost, map[string]any{
		"cmd": "pwd",
		"cwd": "/etc",
	})
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for /etc cwd, got %d", resp3.StatusCode)
	}
}

func TestExecTimeoutKillsProcessGroup(t *testing.T) {
	ts, root := newTestExecServer(t)
	marker := filepath.Join(root, "child-still-alive")

	// Spawn a background child in the same process group that would touch marker after 800ms.
	resp := doJSON(t, ts.URL+"/v1/exec", http.MethodPost, map[string]any{
		"cmd":       "(sleep 0.8 && touch " + marker + ") & wait",
		"timeoutMs": 150,
	})
	defer resp.Body.Close()
	var res execsvc.ExecResponse
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatal(err)
	}
	if !res.TimedOut {
		t.Fatalf("expected timedOut=true, got %+v", res)
	}
	time.Sleep(950 * time.Millisecond)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("grandchild survived process-group kill (marker exists)")
	}
}

func TestExecStreamInteractiveAndCancel(t *testing.T) {
	ts, _ := newTestExecServer(t)

	// Interactive cat over /v1/exec/stream.
	doneCh := make(chan []map[string]any, 1)
	go func() {
		resp := doJSON(t, ts.URL+"/v1/exec/stream", http.MethodPost, map[string]any{
			"id":          "catjob",
			"cmd":         []string{"/bin/cat"},
			"interactive": true,
		})
		defer resp.Body.Close()
		var frames []map[string]any
		sc := bufio.NewScanner(resp.Body)
		for sc.Scan() {
			var f map[string]any
			if err := json.Unmarshal(sc.Bytes(), &f); err == nil {
				frames = append(frames, f)
			}
		}
		doneCh <- frames
	}()

	// Wait until job appears in GET /v1/exec.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		r := doJSON(t, ts.URL+"/v1/exec", http.MethodGet, nil)
		var lr struct {
			Execs []execsvc.RunningJobInfo `json:"execs"`
		}
		_ = json.NewDecoder(r.Body).Decode(&lr)
		r.Body.Close()
		if len(lr.Execs) == 1 && lr.Execs[0].ID == "catjob" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	rIn := doJSON(t, ts.URL+"/v1/exec/catjob/stdin", http.MethodPost, map[string]any{
		"data": base64.StdEncoding.EncodeToString([]byte("ping\n")),
		"eof":  true,
	})
	rIn.Body.Close()
	if rIn.StatusCode != 200 {
		t.Fatalf("stdin status=%d", rIn.StatusCode)
	}

	frames := <-doneCh
	var out strings.Builder
	sawExit := false
	for _, f := range frames {
		switch f["type"] {
		case "stdout":
			b, _ := base64.StdEncoding.DecodeString(f["data"].(string))
			out.Write(b)
		case "exit":
			sawExit = true
			if int(f["exitCode"].(float64)) != 0 {
				t.Fatalf("unexpected exit frame: %v", f)
			}
		}
	}
	if !sawExit || out.String() != "ping\n" {
		t.Fatalf("unexpected stream output=%q sawExit=%v frames=%v", out.String(), sawExit, frames)
	}

	// Cancel test on a sleeper.
	cancelDone := make(chan map[string]any, 1)
	go func() {
		resp := doJSON(t, ts.URL+"/v1/exec/stream", http.MethodPost, map[string]any{
			"id":  "sleepjob",
			"cmd": "sleep 30",
		})
		defer resp.Body.Close()
		var last map[string]any
		sc := bufio.NewScanner(resp.Body)
		for sc.Scan() {
			_ = json.Unmarshal(sc.Bytes(), &last)
		}
		cancelDone <- last
	}()
	time.Sleep(80 * time.Millisecond)
	rc := doJSON(t, ts.URL+"/v1/exec/sleepjob/cancel", http.MethodPost, map[string]any{"signal": "KILL"})
	rc.Body.Close()
	if rc.StatusCode != 200 {
		t.Fatalf("cancel status=%d", rc.StatusCode)
	}
	last := <-cancelDone
	if last["type"] != "exit" || last["cancelled"] != true {
		t.Fatalf("expected cancelled exit frame, got %v", last)
	}
}

func TestHandleExecStopsContextHookSynchronouslyBeforeReturn(t *testing.T) {
	root := t.TempDir()
	g, err := pathguard.New([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	es := execsvc.New(g, root, nil)
	t.Cleanup(es.KillAll)

	for i := 0; i < 20; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		body, err := json.Marshal(map[string]any{
			"cmd":       []string{"/bin/sh", "-c", "printf ok"},
			"timeoutMs": 5000,
		})
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/v1/exec", bytes.NewReader(body)).WithContext(ctx)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()

		if err := es.HandleExec(rec, req); err != nil {
			cancel()
			t.Fatalf("HandleExec failed: %v", err)
		}
		// Immediately cancel the request context on return; stopCtx must already be stopped.
		cancel()

		var res execsvc.ExecResponse
		if err := json.NewDecoder(rec.Body).Decode(&res); err != nil {
			t.Fatal(err)
		}
		if res.ExitCode != 0 || res.Stdout != "ok" {
			t.Fatalf("unexpected exec response: %+v", res)
		}
		if res.Cancelled || res.TimedOut {
			t.Fatalf("expected clean completion without post-return cancellation/timeout, got %+v", res)
		}
	}
}
