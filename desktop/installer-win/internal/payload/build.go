package payload

import (
	"archive/zip"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"time"
)

// fixedTime keeps payload zips reproducible.
var fixedTime = time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)

// WriteZip zips the contents of srcDir (e.g. electron-builder's
// dist/win-unpacked) into w, with entries relative to srcDir. If m is non-nil
// a ManifestName entry is written first. Symlinks and special files are
// rejected so the result always passes Extract's checks.
func WriteZip(w io.Writer, srcDir string, m *Manifest) error {
	zw := zip.NewWriter(w)
	if m != nil {
		data, err := json.MarshalIndent(m, "", "  ")
		if err != nil {
			return err
		}
		fw, err := zw.CreateHeader(&zip.FileHeader{Name: ManifestName, Method: zip.Deflate, Modified: fixedTime})
		if err != nil {
			return err
		}
		if _, err := fw.Write(data); err != nil {
			return err
		}
	}
	var paths []string
	err := filepath.WalkDir(srcDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == srcDir {
			return nil
		}
		paths = append(paths, p)
		return nil
	})
	if err != nil {
		return err
	}
	sort.Strings(paths)
	for _, p := range paths {
		rel, err := filepath.Rel(srcDir, p)
		if err != nil {
			return err
		}
		name := filepath.ToSlash(rel)
		if name == ManifestName {
			return fmt.Errorf("payload: source dir must not contain %s", ManifestName)
		}
		if _, err := SafePath(name); err != nil {
			return fmt.Errorf("payload: %w", err)
		}
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		switch {
		case info.IsDir():
			h := &zip.FileHeader{Name: name + "/", Modified: fixedTime}
			h.SetMode(fs.ModeDir | 0o755)
			if _, err := zw.CreateHeader(h); err != nil {
				return err
			}
		case info.Mode().IsRegular():
			h := &zip.FileHeader{Name: name, Method: zip.Deflate, Modified: fixedTime}
			h.SetMode(info.Mode().Perm())
			fw, err := zw.CreateHeader(h)
			if err != nil {
				return err
			}
			f, err := os.Open(p)
			if err != nil {
				return err
			}
			_, err = io.Copy(fw, f)
			f.Close()
			if err != nil {
				return err
			}
		default:
			return fmt.Errorf("payload: %s: unsupported file type %v (symlinks are not allowed)", name, info.Mode().Type())
		}
	}
	return zw.Close()
}
