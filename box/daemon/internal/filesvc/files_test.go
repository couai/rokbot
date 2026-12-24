package filesvc_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"rokbot.dev/boxd/internal/execsvc"
	"rokbot.dev/boxd/internal/filesvc"
	"rokbot.dev/boxd/internal/gui"
	"rokbot.dev/boxd/internal/pathguard"
	"rokbot.dev/boxd/internal/server"
)

const testToken = "0123456789abcdef0123456789abcdef"

func setupFilesServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	root := t.TempDir()
	g, err := pathguard.New([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	h := server.NewExecHandler(server.Deps{
		Token:  testToken,
		Guard:  g,
		Exec:   execsvc.New(g, root, nil),
		Files:  filesvc.New(g),
		Window: gui.NewService(nil),
	})
	ts := httptest.NewServer(h)
	t.Cleanup(ts.Close)
	return ts, root
}

func reqJSON(t *testing.T, method, url string, body any) (int, map[string]any) {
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
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func hexSha(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func TestChunkedWriteReadAndShaVerify(t *testing.T) {
	ts, root := setupFilesServer(t)
	target := filepath.Join(root, "sub", "blob.bin")

	payload := bytes.Repeat([]byte("rokbot-box-chunk-"), 200)
	mid := len(payload) / 2
	c1, c2 := payload[:mid], payload[mid:]
	fullSum := hexSha(payload)

	// Bad chunk sha256 -> 409 conflict.
	st, _ := reqJSON(t, http.MethodPost, ts.URL+"/v1/files/write", map[string]any{
		"path":   target,
		"offset": 0,
		"data":   base64.StdEncoding.EncodeToString(c1),
		"sha256": stringsZeros(),
	})
	if st != http.StatusConflict {
		t.Fatalf("expected 409 on bad chunk hash, got %d", st)
	}

	// Chunk 1.
	st, w1 := reqJSON(t, http.MethodPost, ts.URL+"/v1/files/write", map[string]any{
		"path":     target,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString(c1),
		"sha256":   hexSha(c1),
		"truncate": true,
	})
	if st != 200 || int(w1["written"].(float64)) != len(c1) {
		t.Fatalf("chunk 1 failed: %d %v", st, w1)
	}

	// Chunk 2 + final fileSha256 mismatch -> 409.
	st, _ = reqJSON(t, http.MethodPost, ts.URL+"/v1/files/write", map[string]any{
		"path":       target,
		"offset":     mid,
		"data":       base64.StdEncoding.EncodeToString(c2),
		"sha256":     hexSha(c2),
		"final":      true,
		"fileSha256": stringsZeros(),
	})
	if st != http.StatusConflict {
		t.Fatalf("expected 409 on bad final fileSha256, got %d", st)
	}

	// Chunk 2 + valid final fileSha256.
	st, w2 := reqJSON(t, http.MethodPost, ts.URL+"/v1/files/write", map[string]any{
		"path":       target,
		"offset":     mid,
		"data":       base64.StdEncoding.EncodeToString(c2),
		"sha256":     hexSha(c2),
		"final":      true,
		"fileSha256": fullSum,
	})
	if st != 200 || w2["fileSha256"] != fullSum {
		t.Fatalf("chunk 2 failed: %d %v", st, w2)
	}

	// Stat with hash=1.
	st, stat := reqJSON(t, http.MethodGet, ts.URL+"/v1/files/stat?hash=1&path="+target, nil)
	if st != 200 || stat["exists"] != true || stat["sha256"] != fullSum {
		t.Fatalf("stat mismatch: %d %v", st, stat)
	}

	// Chunked read round trip.
	var rebuilt bytes.Buffer
	offset := 0
	for {
		st, rd := reqJSON(t, http.MethodPost, ts.URL+"/v1/files/read", map[string]any{
			"path":   target,
			"offset": offset,
			"length": 1000,
		})
		if st != 200 {
			t.Fatalf("read failed: %d %v", st, rd)
		}
		chunk, err := base64.StdEncoding.DecodeString(rd["data"].(string))
		if err != nil {
			t.Fatal(err)
		}
		if hexSha(chunk) != rd["sha256"] {
			t.Fatalf("read chunk sha mismatch")
		}
		rebuilt.Write(chunk)
		offset += len(chunk)
		if rd["eof"] == true {
			break
		}
	}
	if !bytes.Equal(rebuilt.Bytes(), payload) {
		t.Fatalf("rebuilt bytes differ from uploaded payload")
	}

	// List, move, remove, and forbidden root removal.
	moved := filepath.Join(root, "sub", "moved.bin")
	st, _ = reqJSON(t, http.MethodPost, ts.URL+"/v1/files/move", map[string]any{"from": target, "to": moved})
	if st != 200 {
		t.Fatalf("move failed: %d", st)
	}
	st, ls := reqJSON(t, http.MethodGet, ts.URL+"/v1/files/list?path="+filepath.Join(root, "sub"), nil)
	if st != 200 || len(ls["entries"].([]any)) != 1 {
		t.Fatalf("list unexpected: %d %v", st, ls)
	}
	st, _ = reqJSON(t, http.MethodPost, ts.URL+"/v1/files/remove", map[string]any{"path": root, "recursive": true})
	if st != http.StatusForbidden {
		t.Fatalf("expected 403 removing fs root, got %d", st)
	}
	st, _ = reqJSON(t, http.MethodPost, ts.URL+"/v1/files/remove", map[string]any{"path": moved})
	if st != 200 {
		t.Fatalf("remove failed: %d", st)
	}
}

func stringsZeros() string {
	return "0000000000000000000000000000000000000000000000000000000000000000"
}
