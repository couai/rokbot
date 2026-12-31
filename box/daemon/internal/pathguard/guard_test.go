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
	checkedOkLinkFile, err := g.Check(filepath.Join(okLink, "a.txt"))
	if err != nil {
		t.Fatalf("expected internal symlink allowed, got %v", err)
	}
	realSub, err := filepath.EvalSymlinks(sub)
	if err != nil {
		t.Fatal(err)
	}
	if checkedOkLinkFile != filepath.Join(realSub, "a.txt") {
		t.Fatalf("expected canonicalized path %q, got %q", filepath.Join(realSub, "a.txt"), checkedOkLinkFile)
	}
	checkedOkLinkDir, err := g.Check(okLink)
	if err != nil {
		t.Fatalf("expected direct internal symlink allowed, got %v", err)
	}
	if checkedOkLinkDir != realSub {
		t.Fatalf("expected canonicalized target %q, got %q", realSub, checkedOkLinkDir)
	}

	// Valid multi-hop symlink chain (< 40 hops) returns canonicalized final target.
	chainTarget := filepath.Join(sub, "chain-target.txt")
	if err := os.WriteFile(chainTarget, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	prev := chainTarget
	for i := 0; i < 5; i++ {
		linkPath := filepath.Join(root, "chain-"+string(rune('a'+i)))
		if err := os.Symlink(prev, linkPath); err != nil {
			t.Fatal(err)
		}
		prev = linkPath
	}
	gotChain, err := g.Check(prev)
	if err != nil {
		t.Fatalf("expected 5-hop symlink chain allowed, got %v", err)
	}
	if gotChain != filepath.Join(realSub, "chain-target.txt") {
		t.Fatalf("expected canonicalized chain target %q, got %q", filepath.Join(realSub, "chain-target.txt"), gotChain)
	}

	// Dangling symlink staying inside root resolves to canonicalized target.
	danglingInside := filepath.Join(root, "dangling-inside")
	if err := os.Symlink(filepath.Join(okLink, "future.txt"), danglingInside); err != nil {
		t.Fatal(err)
	}
	gotDangling, err := g.Check(danglingInside)
	if err != nil {
		t.Fatalf("expected internal dangling symlink allowed, got %v", err)
	}
	if gotDangling != filepath.Join(realSub, "future.txt") {
		t.Fatalf("expected canonicalized dangling target %q, got %q", filepath.Join(realSub, "future.txt"), gotDangling)
	}

	// Dangling directory symlink escaping outside root must fail closed even for nested nonexistent paths.
	danglingEscDir := filepath.Join(root, "dangling-esc-dir")
	if err := os.Symlink(filepath.Join(outside, "missing-dir"), danglingEscDir); err != nil {
		t.Fatal(err)
	}

	// Symlink loop must fail closed (>= 40 hops).
	loopA := filepath.Join(root, "loop-a")
	loopB := filepath.Join(root, "loop-b")
	if err := os.Symlink(loopB, loopA); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(loopA, loopB); err != nil {
		t.Fatal(err)
	}

	// Deep symlink chain (>= 40 hops without resolving) must fail closed.
	deepPrev := filepath.Join(sub, "deep-target.txt")
	if err := os.WriteFile(deepPrev, []byte("deep"), 0o600); err != nil {
		t.Fatal(err)
	}
	deepDir := filepath.Join(root, "deep")
	if err := os.MkdirAll(deepDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 42; i++ {
		linkPath := filepath.Join(deepDir, string(rune('a'+(i/26)))+string(rune('a'+(i%26))))
		if err := os.Symlink(deepPrev, linkPath); err != nil {
			t.Fatal(err)
		}
		deepPrev = linkPath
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
	expectCode(filepath.Join(danglingEscDir, "nested.txt"), http.StatusForbidden, httpx.CodePathForbidden)
	expectCode(loopA, http.StatusForbidden, httpx.CodePathForbidden)
	expectCode(filepath.Join(loopA, "nested.txt"), http.StatusForbidden, httpx.CodePathForbidden)
	expectCode(deepPrev, http.StatusForbidden, httpx.CodePathForbidden)
	expectCode("/etc/shadow", http.StatusForbidden, httpx.CodePathForbidden)
	expectCode("/proc/self/environ", http.StatusForbidden, httpx.CodePathForbidden)
	expectCode(tokFile, http.StatusForbidden, httpx.CodePathForbidden)
}
