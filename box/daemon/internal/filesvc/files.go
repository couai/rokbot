// Package filesvc implements path-guarded, chunked file operations with
// SHA-256 verification. See PROTOCOL.md §3.5.
package filesvc

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"rokbot.dev/boxd/internal/httpx"
	"rokbot.dev/boxd/internal/pathguard"
)

const (
	DefaultReadLength = 1 << 20  // 1 MiB
	MaxChunkBytes     = 8 << 20  // 8 MiB
	MaxWriteBodyBytes = 12 << 20 // room for base64 + metadata
)

// Service serves file routes under a pathguard.Guard.
type Service struct {
	Guard *pathguard.Guard
}

// New creates a file Service.
func New(guard *pathguard.Guard) *Service { return &Service{Guard: guard} }

// HandleStat implements GET /v1/files/stat?path=P[&hash=1].
func (s *Service) HandleStat(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "GET required")
	}
	rawPath := r.URL.Query().Get("path")
	clean, err := s.Guard.Check(rawPath)
	if err != nil {
		return err
	}
	fi, err := os.Lstat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			httpx.WriteJSON(w, http.StatusOK, map[string]any{"path": clean, "exists": false})
			return nil
		}
		return err
	}
	resp := map[string]any{
		"path":    clean,
		"exists":  true,
		"type":    entryType(fi.Mode()),
		"size":    fi.Size(),
		"mode":    fmt.Sprintf("%04o", fi.Mode().Perm()),
		"mtimeMs": fi.ModTime().UnixMilli(),
	}
	if r.URL.Query().Get("hash") == "1" && fi.Mode().IsRegular() {
		sum, err := hashFile(clean)
		if err != nil {
			return err
		}
		resp["sha256"] = sum
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

// HandleList implements GET /v1/files/list?path=P[&hidden=1].
func (s *Service) HandleList(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "GET required")
	}
	rawPath := r.URL.Query().Get("path")
	clean, err := s.Guard.Check(rawPath)
	if err != nil {
		return err
	}
	fi, err := os.Stat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return httpx.NotFound("directory not found: %s", rawPath)
		}
		return err
	}
	if !fi.IsDir() {
		return httpx.BadRequest("not a directory: %s", rawPath)
	}
	showHidden := r.URL.Query().Get("hidden") == "1"
	dirEntries, err := os.ReadDir(clean)
	if err != nil {
		return err
	}
	type item struct {
		Name    string `json:"name"`
		Type    string `json:"type"`
		Size    int64  `json:"size"`
		Mode    string `json:"mode"`
		MtimeMs int64  `json:"mtimeMs"`
	}
	out := make([]item, 0, len(dirEntries))
	for _, de := range dirEntries {
		name := de.Name()
		if !showHidden && strings.HasPrefix(name, ".") {
			continue
		}
		info, ierr := de.Info()
		if ierr != nil {
			continue
		}
		out = append(out, item{
			Name:    name,
			Type:    entryType(info.Mode()),
			Size:    info.Size(),
			Mode:    fmt.Sprintf("%04o", info.Mode().Perm()),
			MtimeMs: info.ModTime().UnixMilli(),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"path": clean, "entries": out})
	return nil
}

// HandleRead implements POST /v1/files/read.
func (s *Service) HandleRead(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var req struct {
		Path   string `json:"path"`
		Offset int64  `json:"offset"`
		Length int64  `json:"length"`
	}
	if err := httpx.DecodeJSON(r, &req, 64*1024); err != nil {
		return err
	}
	if req.Offset < 0 {
		return httpx.BadRequest("offset must be >= 0")
	}
	length := req.Length
	if length <= 0 {
		length = DefaultReadLength
	}
	if length > MaxChunkBytes {
		return httpx.Errorf(http.StatusRequestEntityTooLarge, httpx.CodeTooLarge, "length exceeds %d bytes", MaxChunkBytes)
	}
	clean, err := s.Guard.Check(req.Path)
	if err != nil {
		return err
	}
	f, err := os.Open(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return httpx.NotFound("file not found: %s", req.Path)
		}
		return err
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if fi.IsDir() {
		return httpx.BadRequest("cannot read a directory")
	}
	size := fi.Size()
	if req.Offset > size {
		return httpx.BadRequest("offset %d exceeds file size %d", req.Offset, size)
	}
	buf := make([]byte, length)
	n, err := readFullAt(f, buf, req.Offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	chunk := buf[:n]
	sum := sha256.Sum256(chunk)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"path":   clean,
		"offset": req.Offset,
		"length": n,
		"size":   size,
		"eof":    req.Offset+int64(n) >= size,
		"data":   base64.StdEncoding.EncodeToString(chunk),
		"sha256": hex.EncodeToString(sum[:]),
	})
	return nil
}

// HandleWrite implements POST /v1/files/write.
func (s *Service) HandleWrite(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var req struct {
		Path       string `json:"path"`
		Offset     int64  `json:"offset"`
		Data       string `json:"data"`
		Sha256     string `json:"sha256"`
		Truncate   bool   `json:"truncate"`
		Mkdirs     *bool  `json:"mkdirs"`
		Mode       string `json:"mode"`
		Final      bool   `json:"final"`
		FileSha256 string `json:"fileSha256"`
	}
	if err := httpx.DecodeJSON(r, &req, MaxWriteBodyBytes); err != nil {
		return err
	}
	if req.Offset < 0 {
		return httpx.BadRequest("offset must be >= 0")
	}
	raw, err := base64.StdEncoding.DecodeString(req.Data)
	if err != nil {
		return httpx.BadRequest("invalid base64 data: %v", err)
	}
	if len(raw) > MaxChunkBytes {
		return httpx.Errorf(http.StatusRequestEntityTooLarge, httpx.CodeTooLarge, "decoded chunk exceeds %d bytes", MaxChunkBytes)
	}
	chunkSumBytes := sha256.Sum256(raw)
	chunkSum := hex.EncodeToString(chunkSumBytes[:])
	if req.Sha256 != "" && !strings.EqualFold(req.Sha256, chunkSum) {
		return httpx.Errorf(http.StatusConflict, httpx.CodeChecksumMismatch, "chunk sha256 mismatch: expected %s got %s", req.Sha256, chunkSum)
	}

	clean, err := s.Guard.Check(req.Path)
	if err != nil {
		return err
	}
	mkdirs := true
	if req.Mkdirs != nil {
		mkdirs = *req.Mkdirs
	}
	if mkdirs {
		if err := os.MkdirAll(filepath.Dir(clean), 0o755); err != nil {
			return err
		}
	}
	perm := fs.FileMode(0o644)
	if req.Mode != "" {
		v, perr := strconv.ParseUint(req.Mode, 8, 32)
		if perr != nil {
			return httpx.BadRequest("invalid mode %q", req.Mode)
		}
		perm = fs.FileMode(v)
	}

	f, err := os.OpenFile(clean, os.O_CREATE|os.O_RDWR, perm)
	if err != nil {
		return err
	}
	defer f.Close()

	if req.Truncate {
		if err := f.Truncate(req.Offset); err != nil {
			return err
		}
	}
	if len(raw) > 0 {
		if _, err := f.WriteAt(raw, req.Offset); err != nil {
			return err
		}
	}
	if req.Final {
		if err := f.Truncate(req.Offset + int64(len(raw))); err != nil {
			return err
		}
	}
	if err := f.Sync(); err != nil {
		return err
	}
	fi, err := f.Stat()
	if err != nil {
		return err
	}

	resp := map[string]any{
		"path":    clean,
		"offset":  req.Offset,
		"written": len(raw),
		"size":    fi.Size(),
		"sha256":  chunkSum,
	}
	if req.Final || req.FileSha256 != "" {
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return err
		}
		h := sha256.New()
		if _, err := io.Copy(h, f); err != nil {
			return err
		}
		fileSum := hex.EncodeToString(h.Sum(nil))
		resp["fileSha256"] = fileSum
		if req.FileSha256 != "" && !strings.EqualFold(req.FileSha256, fileSum) {
			return httpx.Errorf(http.StatusConflict, httpx.CodeChecksumMismatch, "file sha256 mismatch: expected %s got %s", req.FileSha256, fileSum)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

// HandleMkdir implements POST /v1/files/mkdir.
func (s *Service) HandleMkdir(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var req struct {
		Path    string `json:"path"`
		Parents *bool  `json:"parents"`
		Mode    string `json:"mode"`
	}
	if err := httpx.DecodeJSON(r, &req, 64*1024); err != nil {
		return err
	}
	clean, err := s.Guard.Check(req.Path)
	if err != nil {
		return err
	}
	perm := fs.FileMode(0o755)
	if req.Mode != "" {
		v, perr := strconv.ParseUint(req.Mode, 8, 32)
		if perr != nil {
			return httpx.BadRequest("invalid mode %q", req.Mode)
		}
		perm = fs.FileMode(v)
	}
	parents := true
	if req.Parents != nil {
		parents = *req.Parents
	}
	if parents {
		if err := os.MkdirAll(clean, perm); err != nil {
			return err
		}
	} else {
		if err := os.Mkdir(clean, perm); err != nil {
			return err
		}
	}
	httpx.WriteOK(w)
	return nil
}

// HandleRemove implements POST /v1/files/remove.
func (s *Service) HandleRemove(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var req struct {
		Path      string `json:"path"`
		Recursive bool   `json:"recursive"`
	}
	if err := httpx.DecodeJSON(r, &req, 64*1024); err != nil {
		return err
	}
	clean, err := s.Guard.Check(req.Path)
	if err != nil {
		return err
	}
	if s.Guard.IsRoot(clean) {
		return httpx.Errorf(http.StatusForbidden, httpx.CodePathForbidden, "cannot remove fs root %s", clean)
	}
	if _, err := os.Lstat(clean); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return httpx.NotFound("path not found: %s", req.Path)
		}
		return err
	}
	if req.Recursive {
		if err := os.RemoveAll(clean); err != nil {
			return err
		}
	} else {
		if err := os.Remove(clean); err != nil {
			return err
		}
	}
	httpx.WriteOK(w)
	return nil
}

// HandleMove implements POST /v1/files/move.
func (s *Service) HandleMove(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var req struct {
		From      string `json:"from"`
		To        string `json:"to"`
		Overwrite bool   `json:"overwrite"`
	}
	if err := httpx.DecodeJSON(r, &req, 64*1024); err != nil {
		return err
	}
	from, err := s.Guard.Check(req.From)
	if err != nil {
		return err
	}
	to, err := s.Guard.Check(req.To)
	if err != nil {
		return err
	}
	if _, err := os.Lstat(from); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return httpx.NotFound("source not found: %s", req.From)
		}
		return err
	}
	if !req.Overwrite {
		if _, err := os.Lstat(to); err == nil {
			return httpx.Errorf(http.StatusConflict, httpx.CodeConflict, "destination already exists: %s", req.To)
		}
	}
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		return err
	}
	if err := os.Rename(from, to); err != nil {
		return err
	}
	httpx.WriteOK(w)
	return nil
}

func entryType(m fs.FileMode) string {
	switch {
	case m&fs.ModeSymlink != 0:
		return "symlink"
	case m.IsDir():
		return "dir"
	case m.IsRegular():
		return "file"
	default:
		return "other"
	}
}

func hashFile(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func readFullAt(f *os.File, buf []byte, offset int64) (int, error) {
	total := 0
	for total < len(buf) {
		n, err := f.ReadAt(buf[total:], offset+int64(total))
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}
