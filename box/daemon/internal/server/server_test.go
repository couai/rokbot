package server_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"rokbot.dev/boxd/internal/execsvc"
	"rokbot.dev/boxd/internal/filesvc"
	"rokbot.dev/boxd/internal/gui"
	"rokbot.dev/boxd/internal/pathguard"
	"rokbot.dev/boxd/internal/server"
)

const testToken = "0123456789abcdef0123456789abcdef"

func TestDoctorTimezoneClipboardAndEnvScrub(t *testing.T) {
	t.Setenv("BOXD_TOKEN", testToken)
	t.Setenv("BOXD_TOKEN_FILE", "/run/boxd/token")

	root := t.TempDir()
	g, err := pathguard.New([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(server.NewExecHandler(server.Deps{
		Token: testToken,
		Meta: server.HealthMeta{
			Version:     "0.1.0",
			StartedAtMs: 1000,
			ExecPort:    1337,
			WindowPort:  1339,
			MainDisplay: ":1",
		},
		Guard:  g,
		Exec:   execsvc.New(g, root, nil),
		Files:  filesvc.New(g),
		Window: gui.NewService(gui.NewFake(":1", 1280, 800)),
	}))
	defer ts.Close()

	doReq := func(method, path string, body any) (int, map[string]any) {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req, _ := http.NewRequest(method, ts.URL+path, &buf)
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

	// 1. /v1/doctor
	st, doc := doReq(http.MethodGet, "/v1/doctor", nil)
	if st != http.StatusOK || doc["ok"] != true || doc["guiBackend"] != "fake" {
		t.Fatalf("doctor failed: %d %v", st, doc)
	}
	if _, ok := doc["machineIdValid"].(bool); !ok {
		t.Fatalf("doctor missing machineIdValid bool: %v", doc)
	}
	bins, _ := doc["binaries"].(map[string]any)
	for _, key := range []string{"soffice", "pdftoppm", "pdftotext", "rokbot-office", "rokbot-stealth"} {
		if _, exists := bins[key]; !exists {
			t.Fatalf("doctor binaries missing %q: %v", key, bins)
		}
	}

	// 2. /v1/system/timezone (valid + invalid)
	st, _ = doReq(http.MethodPost, "/v1/system/timezone", map[string]any{"timezone": "../etc/passwd"})
	if st != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid timezone, got %d", st)
	}
	st, tzOut := doReq(http.MethodPost, "/v1/system/timezone", map[string]any{"timezone": "UTC"})
	if st != http.StatusOK || tzOut["timezone"] != "UTC" {
		t.Fatalf("timezone UTC failed: %d %v", st, tzOut)
	}

	// 3. /v1/clipboard on exec handler
	st, _ = doReq(http.MethodPost, "/v1/clipboard", map[string]any{"text": "clip-check"})
	if st != http.StatusOK {
		t.Fatalf("clipboard set failed: %d", st)
	}
	st, clip := doReq(http.MethodGet, "/v1/clipboard", nil)
	if st != http.StatusOK || clip["text"] != "clip-check" {
		t.Fatalf("clipboard get failed: %d %v", st, clip)
	}

	// 4. Child env must scrub BOXD_TOKEN and BOXD_TOKEN_FILE
	st, ex := doReq(http.MethodPost, "/v1/exec", map[string]any{"cmd": "env"})
	if st != http.StatusOK {
		t.Fatalf("exec env failed: %d %v", st, ex)
	}
	stdout, _ := ex["stdout"].(string)
	if strings.Contains(stdout, "BOXD_TOKEN=") || strings.Contains(stdout, "BOXD_TOKEN_FILE=") {
		t.Fatalf("secret env leaked into child exec:\n%s", stdout)
	}
}
