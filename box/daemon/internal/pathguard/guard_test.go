package pathguard_test

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"rokbot.dev/boxd/internal/httpx"
	"rokbot.dev/boxd/internal/pathguard"
)

func TestGuard(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	tokFile := filepath.Join(root, "secret.tok")
	if err := os.WriteFile(tokFile, []byte("token"), 0o600); err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(root, "work")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	// Symlink escaping outside root.
	escLink := filepath.Join(root, "escape")
	if err := os.Symlink(outside, escLink); err != nil {
		t.Fatal(err)
	}
	// Dangling symlink pointing outside root.
	danglingEsc := filepath.Join(root, "dangling-escape")
	if err := os.Symlink(filepath.Join(outside, "future.txt"), danglingEsc); err != nil {
		t.Fatal(err)
	}
	// Valid symlink staying inside root.
	okLink := filepath.Join(root, "oklink")
	if err := os.Symlink(sub, okLink); err != nil {
		t.Fatal(err)
	}

	g, err := pathguard.New([]string{root}, tokFile)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := g.Check(filepath.Join(sub, "newdir", "file.txt")); err != nil {
		t.Fatalf("expected inside path allowed, got %v", err)
	}
	if _, err := g.Check(filepath.Join(okLink, "a.txt")); err != nil {
		t.Fatalf("expected internal symlink allowed, got %v", err)
	}

	expectCode := func(p string, status int, code string) {
		t.Helper()
		_, err := g.Check(p)
		var he *httpx.Error
		if !errors.As(err, &he) {
			t.Fatalf("path %q: expected *httpx.Error, got %v", p, err)
		}
		if he.Status != status || he.Code != code {
			t.Fatalf("path %q: got (%d,%s), want (%d,%s)", p, he.Status, he.Code, status, code)
		}
	}

	expectCode("", http.StatusBadRequest, httpx.CodeBadRequest)
	expectCode("relative/path", http.StatusBadRequest, httpx.CodeBadRequest)
	expectCode(filepath.Join(root, "bad\x00name"), http.StatusBadRequest, httpx.CodeBadRequest)
	expectCode(filepath.Join(outside, "f.txt"), http.StatusForbidden, httpx.CodePathForbidden)
	expectCode(filepath.Join(root, "..", filepath.Base(outside), "f.txt"), http.StatusForbidden, httpx.CodePathForbidden)
	expectCode(filepath.Join(escLink, "f.txt"), http.StatusForbidden, httpx.CodePathForbidden)
	expectCode(danglingEsc, http.StatusForbidden, httpx.CodePathForbidden)
	expectCode("/etc/shadow", http.StatusForbidden, httpx.CodePathForbidden)
	expectCode("/proc/self/environ", http.StatusForbidden, httpx.CodePathForbidden)
	expectCode(tokFile, http.StatusForbidden, httpx.CodePathForbidden)
}
