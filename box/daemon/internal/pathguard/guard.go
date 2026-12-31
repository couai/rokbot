// Package pathguard confines file-system access to a set of allowed roots and
// rejects well-known sensitive paths. See PROTOCOL.md §3.1.
package pathguard

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"rokbot.dev/boxd/internal/httpx"
)

// DefaultDeny lists paths that are always refused, even under a root.
// Entries ending in "*" match by string prefix; others match the path itself
// and everything below it.
var DefaultDeny = []string{
	"/proc", "/sys", "/dev",
	"/etc/shadow", "/etc/gshadow", "/etc/sudoers*",
	"/run/boxd",
}

// Guard validates paths.
type Guard struct {
	roots []string // cleaned, symlink-resolved
	deny  []string
}

// New builds a guard. Roots that do not exist yet are kept as cleaned paths.
// extraDeny is appended to DefaultDeny (e.g. the token file).
func New(roots []string, extraDeny ...string) (*Guard, error) {
	g := &Guard{}
	for _, r := range roots {
		r = strings.TrimSpace(r)
		if r == "" {
			continue
		}
		if !filepath.IsAbs(r) {
			return nil, errors.New("pathguard: root must be absolute: " + r)
		}
		g.roots = append(g.roots, resolveExisting(filepath.Clean(r)))
	}
	if len(g.roots) == 0 {
		return nil, errors.New("pathguard: at least one root is required")
	}
	for _, d := range append(append([]string{}, DefaultDeny...), extraDeny...) {
		d = strings.TrimSpace(d)
		if d == "" {
			continue
		}
		g.deny = append(g.deny, d)
		// Also deny the resolved form (macOS /etc -> /private/etc etc.).
		if !strings.HasSuffix(d, "*") {
			if rd := resolveExisting(filepath.Clean(d)); rd != d {
				g.deny = append(g.deny, rd)
			}
		}
	}
	return g, nil
}

// Roots returns the resolved roots.
func (g *Guard) Roots() []string { return append([]string(nil), g.roots...) }

// IsRoot reports whether the (already checked) path is one of the roots.
func (g *Guard) IsRoot(p string) bool {
	for _, r := range g.roots {
		if p == r {
			return true
		}
	}
	return false
}

const maxSymlinkHops = 40

// Check validates p and returns the canonicalized symlink-resolved path to
// operate on. Every symlink along the path (including dangling links) is
// resolved with a 40-hop limit; loops, >= 40 unresolved symlink iterations,
// denied paths, and targets outside allowed roots fail closed.
func (g *Guard) Check(p string) (string, error) {
	if p == "" {
		return "", httpx.BadRequest("path is required")
	}
	if strings.ContainsRune(p, 0) {
		return "", httpx.BadRequest("path contains NUL")
	}
	if !filepath.IsAbs(p) {
		return "", httpx.BadRequest("path must be absolute: %q", p)
	}
	clean := filepath.Clean(p)
	if g.denied(clean) {
		return "", forbidden(p)
	}

	resolved, err := g.resolveWithHops(clean, p)
	if err != nil {
		return "", err
	}
	if !g.allowed(resolved) {
		return "", forbidden(p)
	}
	return resolved, nil
}

func (g *Guard) resolveWithHops(clean, orig string) (string, error) {
	if clean == "/" {
		return "/", nil
	}
	cur := "/"
	parts := splitComponents(clean)
	hops := 0
	nonexistent := false

	for len(parts) > 0 {
		part := parts[0]
		parts = parts[1:]
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			cur = filepath.Dir(cur)
			if g.denied(cur) {
				return "", forbidden(orig)
			}
			if nonexistent {
				if _, err := os.Lstat(cur); err == nil {
					nonexistent = false
				}
			}
			continue
		}

		next := filepath.Join(cur, part)
		if g.denied(next) {
			return "", forbidden(orig)
		}
		if nonexistent {
			cur = next
			continue
		}

		fi, err := os.Lstat(next)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				nonexistent = true
				cur = next
				continue
			}
			return "", forbidden(orig)
		}
		if fi.Mode()&fs.ModeSymlink == 0 {
			cur = next
			continue
		}

		if hops >= maxSymlinkHops {
			return "", forbidden(orig)
		}
		hops++

		link, err := os.Readlink(next)
		if err != nil || link == "" {
			return "", forbidden(orig)
		}
		linkParts := splitComponents(link)
		if filepath.IsAbs(link) {
			cur = "/"
		}
		// Prepend link components before the remaining path components.
		combined := make([]string, 0, len(linkParts)+len(parts))
		combined = append(combined, linkParts...)
		combined = append(combined, parts...)
		parts = combined
	}

	return cur, nil
}

func splitComponents(p string) []string {
	raw := strings.Split(p, string(filepath.Separator))
	out := make([]string, 0, len(raw))
	for _, seg := range raw {
		if seg == "" || seg == "." {
			continue
		}
		out = append(out, seg)
	}
	return out
}

func forbidden(p string) error {
	return httpx.Errorf(http.StatusForbidden, httpx.CodePathForbidden, "path not allowed: %s", p)
}

func (g *Guard) allowed(p string) bool {
	if g.denied(p) {
		return false
	}
	for _, r := range g.roots {
		if within(p, r) {
			return true
		}
	}
	return false
}

func (g *Guard) denied(p string) bool {
	for _, d := range g.deny {
		if strings.HasSuffix(d, "*") {
			if strings.HasPrefix(p, strings.TrimSuffix(d, "*")) {
				return true
			}
			continue
		}
		if within(p, d) {
			return true
		}
	}
	return false
}

// within reports whether p equals base or lies below it.
func within(p, base string) bool {
	if p == base {
		return true
	}
	if base == "/" {
		return strings.HasPrefix(p, "/")
	}
	return strings.HasPrefix(p, base+string(filepath.Separator))
}

// resolveExisting symlink-resolves the longest existing prefix of p and
// re-appends the non-existing remainder.
func resolveExisting(p string) string {
	rest := ""
	cur := p
	for {
		if r, err := filepath.EvalSymlinks(cur); err == nil {
			if rest == "" {
				return r
			}
			return filepath.Join(r, rest)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return p
		}
		if rest == "" {
			rest = filepath.Base(cur)
		} else {
			rest = filepath.Join(filepath.Base(cur), rest)
		}
		cur = parent
	}
}
