// Package payload reads the RokBot app payload (a zip of electron-builder's
// win-unpacked output) and extracts it safely.
//
// The payload is either embedded into the installer at build time
// (internal/payload/payload/app.zip) or supplied at runtime with --payload.
// Extraction rejects zip-slip paths, links, device names and oversize content.
package payload

import (
	"archive/zip"
	"bytes"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// ManifestName is an optional JSON file at the zip root describing the payload.
// It is consumed by the installer and never extracted.
const ManifestName = "rokbot-payload.json"

// DefaultExe is the main executable name produced by electron-builder for the
// product name "RokBot".
const DefaultExe = "RokBot.exe"

// embeddedName is the path of the optional bundled payload inside embedFS.
const embeddedName = "payload/app.zip"

//go:embed payload/*
var embedFS embed.FS

// ErrNoPayload is returned by Embedded when no payload was bundled at build time.
var ErrNoPayload = errors.New("payload: no embedded payload (build with internal/payload/payload/app.zip or pass --payload)")

// Manifest describes the payload. All fields are optional.
type Manifest struct {
	// Version is the app version, e.g. "1.2.3".
	Version string `json:"version"`
	// Exe is the main executable, relative to the zip root. Defaults to DefaultExe.
	Exe string `json:"exe"`
}

// Limits bounds what Extract is willing to write.
type Limits struct {
	MaxFiles      int   // maximum number of zip entries (files + dirs)
	MaxFileBytes  int64 // maximum uncompressed size of a single file
	MaxTotalBytes int64 // maximum total uncompressed bytes
}

// DefaultLimits are generous for an Electron app but stop zip bombs.
var DefaultLimits = Limits{
	MaxFiles:      100_000,
	MaxFileBytes:  1 << 30, // 1 GiB
	MaxTotalBytes: 4 << 30, // 4 GiB
}

// Stats summarises an extraction.
type Stats struct {
	Files int
	Dirs  int
	Bytes int64
}

// Payload is an opened app payload.
type Payload struct {
	zr       *zip.Reader
	closer   io.Closer
	Manifest Manifest
}

// Open opens a payload zip from disk.
func Open(file string) (*Payload, error) {
	rc, err := zip.OpenReader(file)
	if err != nil {
		if rc != nil {
			rc.Close()
		}
		return nil, fmt.Errorf("payload: open %s: %w", file, err)
	}
	p, err := newPayload(&rc.Reader, rc)
	if err != nil {
		rc.Close()
		return nil, err
	}
	return p, nil
}

// FromBytes opens a payload held in memory.
func FromBytes(b []byte) (*Payload, error) {
	zr, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		return nil, fmt.Errorf("payload: read zip: %w", err)
	}
	return newPayload(zr, nil)
}

// Embedded opens the payload bundled into the binary, or returns ErrNoPayload.
func Embedded() (*Payload, error) {
	b, err := embedFS.ReadFile(embeddedName)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNoPayload
	}
	if err != nil {
		return nil, fmt.Errorf("payload: read embedded: %w", err)
	}
	return FromBytes(b)
}

// HasEmbedded reports whether a payload was bundled at build time.
func HasEmbedded() bool {
	_, err := fs.Stat(embedFS, embeddedName)
	return err == nil
}

func newPayload(zr *zip.Reader, c io.Closer) (*Payload, error) {
	p := &Payload{zr: zr, closer: c}
	for _, f := range zr.File {
		if strings.TrimLeft(strings.ReplaceAll(f.Name, `\`, "/"), "/") != ManifestName {
			continue
		}
		if f.UncompressedSize64 > 1<<20 {
			return nil, errors.New("payload: manifest too large")
		}
		rc, err := f.Open()
		if err != nil {
			return nil, fmt.Errorf("payload: open manifest: %w", err)
		}
		data, err := io.ReadAll(io.LimitReader(rc, 1<<20))
		rc.Close()
		if err != nil {
			return nil, fmt.Errorf("payload: read manifest: %w", err)
		}
		if err := json.Unmarshal(data, &p.Manifest); err != nil {
			return nil, fmt.Errorf("payload: parse manifest: %w", err)
		}
		break
	}
	if p.Manifest.Exe == "" {
		p.Manifest.Exe = DefaultExe
	}
	if _, err := SafePath(p.Manifest.Exe); err != nil {
		return nil, fmt.Errorf("payload: manifest exe: %w", err)
	}
	return p, nil
}

// Close releases the underlying file, if any.
func (p *Payload) Close() error {
	if p.closer != nil {
		return p.closer.Close()
	}
	return nil
}

// Files lists the entry names in the payload (for diagnostics and tests).
func (p *Payload) Files() []string {
	out := make([]string, 0, len(p.zr.File))
	for _, f := range p.zr.File {
		out = append(out, f.Name)
	}
	return out
}

// windowsReserved are device names Windows refuses (or misbehaves on) as file names.
var windowsReserved = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true,
	"COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true,
	"LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

// SafePath validates a zip entry name and returns it as a clean, relative,
// OS-specific path. It rejects absolute paths, drive letters, alternate data
// streams, ".." components, NUL bytes and Windows device names.
func SafePath(name string) (string, error) {
	if name == "" {
		return "", errors.New("empty entry name")
	}
	if strings.ContainsRune(name, 0) {
		return "", fmt.Errorf("entry %q: contains NUL", name)
	}
	n := strings.ReplaceAll(name, `\`, "/")
	if strings.HasPrefix(n, "/") {
		return "", fmt.Errorf("entry %q: absolute path", name)
	}
	if strings.Contains(n, ":") {
		return "", fmt.Errorf("entry %q: drive letter or stream name", name)
	}
	n = strings.TrimSuffix(n, "/")
	for _, comp := range strings.Split(n, "/") {
		if comp == ".." {
			return "", fmt.Errorf("entry %q: parent directory reference", name)
		}
		base := strings.ToUpper(comp)
		if i := strings.IndexByte(base, '.'); i >= 0 {
			base = base[:i]
		}
		if windowsReserved[strings.TrimRight(base, " ")] {
			return "", fmt.Errorf("entry %q: reserved device name", name)
		}
	}
	clean := path.Clean(n)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("entry %q: escapes destination", name)
	}
	return filepath.FromSlash(clean), nil
}

// Extract writes the payload into dest (which must exist or be creatable).
// Every entry is validated before anything is written; on error the caller is
// expected to discard dest (the installer always extracts into a staging dir).
func (p *Payload) Extract(dest string, lim Limits) (Stats, error) {
	var st Stats
	if lim.MaxFiles > 0 && len(p.zr.File) > lim.MaxFiles {
		return st, fmt.Errorf("payload: %d entries exceeds limit %d", len(p.zr.File), lim.MaxFiles)
	}
	absDest, err := filepath.Abs(dest)
	if err != nil {
		return st, err
	}
	// Validate up front so a malicious entry late in the archive fails fast.
	var declared uint64
	targets := make([]string, len(p.zr.File))
	for i, f := range p.zr.File {
		rel, err := SafePath(f.Name)
		if err != nil {
			return st, fmt.Errorf("payload: %w", err)
		}
		target := filepath.Join(absDest, rel)
		if r, err := filepath.Rel(absDest, target); err != nil || r == ".." || strings.HasPrefix(r, ".."+string(filepath.Separator)) {
			return st, fmt.Errorf("payload: entry %q escapes destination", f.Name)
		}
		mode := f.Mode()
		if mode&fs.ModeSymlink != 0 {
			return st, fmt.Errorf("payload: entry %q: symlinks are not allowed", f.Name)
		}
		if !mode.IsDir() && !mode.IsRegular() {
			return st, fmt.Errorf("payload: entry %q: unsupported file type %v", f.Name, mode.Type())
		}
		if !mode.IsDir() {
			if lim.MaxFileBytes > 0 && f.UncompressedSize64 > uint64(lim.MaxFileBytes) {
				return st, fmt.Errorf("payload: entry %q: %d bytes exceeds per-file limit", f.Name, f.UncompressedSize64)
			}
			declared += f.UncompressedSize64
			if lim.MaxTotalBytes > 0 && declared > uint64(lim.MaxTotalBytes) {
				return st, errors.New("payload: total size exceeds limit")
			}
		}
		targets[i] = target
	}
	if err := os.MkdirAll(absDest, 0o755); err != nil {
		return st, err
	}
	for i, f := range p.zr.File {
		target := targets[i]
		if f.Mode().IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return st, err
			}
			st.Dirs++
			continue
		}
		if filepath.Dir(target) == absDest && filepath.Base(target) == ManifestName {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return st, err
		}
		n, err := extractFile(f, target, lim, st.Bytes)
		st.Bytes += n
		if err != nil {
			return st, err
		}
		st.Files++
	}
	return st, nil
}

func extractFile(f *zip.File, target string, lim Limits, soFar int64) (int64, error) {
	perm := fs.FileMode(0o644)
	if f.Mode().Perm()&0o111 != 0 {
		perm = 0o755
	}
	rc, err := f.Open()
	if err != nil {
		return 0, fmt.Errorf("payload: open %q: %w", f.Name, err)
	}
	defer rc.Close()
	// O_EXCL rejects duplicate entries instead of silently overwriting.
	out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return 0, fmt.Errorf("payload: create %q: %w", f.Name, err)
	}
	// Never trust header sizes: cap what is actually decompressed.
	limit := int64(1<<62 - 1)
	if lim.MaxFileBytes > 0 {
		limit = lim.MaxFileBytes
	}
	if lim.MaxTotalBytes > 0 && lim.MaxTotalBytes-soFar < limit {
		limit = lim.MaxTotalBytes - soFar
	}
	n, err := io.Copy(out, io.LimitReader(rc, limit+1))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return n, fmt.Errorf("payload: write %q: %w", f.Name, err)
	}
	if n > limit {
		return n, fmt.Errorf("payload: entry %q exceeds size limit", f.Name)
	}
	return n, nil
}
