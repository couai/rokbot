//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// payloadWithPrefix writes a synthetic installer whose archive carries name/top as its
// folder. A shipped build used "RokBot Local", the renamed build uses "RokBot".
func payloadWithPrefix(t *testing.T, self, top, version string) {
	t.Helper()
	var body bytes.Buffer
	z := zip.NewWriter(&body)
	if err := z.SetComment(version); err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct{ name, data string }{
		{exeName, "client " + version},
		{markerName, `{"appUserModelId":"dev.rokbot.local"}`},
		{"resources/app.asar", "asar " + version},
	} {
		w, err := z.CreateHeader(&zip.FileHeader{Name: top + "/" + item.name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = w.Write([]byte(item.data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	head := []byte("synthetic stub")
	var footer [footerLength]byte
	binary.LittleEndian.PutUint64(footer[:], uint64(len(head)))
	binary.LittleEndian.PutUint64(footer[8:], uint64(body.Len()))
	copy(footer[16:], footerMagic)
	put(t, self, string(bytes.Join([][]byte{head, body.Bytes(), footer[:]}, nil)))
}

// A payload built before the rename had to install into the renamed folder; rejecting
// its top folder made every in-app upgrade from 1.3.10 fail (T-90).
func TestEitherPayloadFolderInstallsIntoTheRenamedDirectory(t *testing.T) {
	for _, top := range []string{appName, "RokBot Local"} {
		s := disposable(t)
		payloadWithPrefix(t, s.self, top, "1.3.11")
		if err := installTo(s.self, s.dir, "1.3.11", s.shell, installOptions{}); err != nil {
			t.Fatalf("payload under %q was rejected: %v", top, err)
		}
		r, _, err := inspectDirectory(s.dir, false)
		if err != nil {
			t.Fatal(err)
		}
		if contents(t, filepath.Join(s.dir, exeName)) != "client 1.3.11" || contents(t, filepath.Join(s.dir, "resources", "app.asar")) != "asar 1.3.11" {
			t.Fatalf("payload under %q was not extracted", top)
		}
		if len(r.Files) < 4 {
			t.Fatalf("payload under %q left an incomplete receipt: %d files", top, len(r.Files))
		}
		s.clean(t)
	}
	// A foreign top folder is still refused, and nothing is published.
	s := disposable(t)
	payloadWithPrefix(t, s.self, "Somewhere Else", "1")
	if err := installTo(s.self, s.dir, "1", s.shell, installOptions{}); err == nil || !strings.Contains(err.Error(), "unexpected payload path") {
		t.Fatalf("foreign payload folder accepted: %v", err)
	}
	if _, err := os.Lstat(s.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a rejected payload created the install directory")
	}
}

// holdOpen keeps the uninstaller file locked without DELETE sharing, the way a
// running or half-exited client does. inUse() checks exactly this file.
func holdOpen(t *testing.T, name string) func() {
	t.Helper()
	h, err := syscall.CreateFile(winPath(name), syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	return func() { syscall.CloseHandle(h) }
}

// A holder that the process sweep cannot stop -- here a delete-sharing lock, the
// same condition a client exiting or a stub in TMP produces -- must still make a
// silent install fail with errInUse, and that reason is what gets recorded (T-90).
func TestSilentInstallFailureRecordsItsReasonForTheClient(t *testing.T) {
	s := disposable(t)
	profile := filepath.Join(os.Getenv("APPDATA"), "RokBot Local")
	t.Setenv("ROKBOT_PROFILE_DIR", profile)
	s.payload(t, "1", nil)
	if err := install(s.self, s.dir, "1", s.shell); err != nil {
		t.Fatal(err)
	}
	worker := filepath.Join(s.root, "temp")
	if err := os.MkdirAll(worker, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMP", worker)
	t.Setenv("TEMP", worker)
	release := holdOpen(t, filepath.Join(s.dir, uninstaller))
	s.payload(t, "2", nil)
	err := install(s.self, s.dir, "2", s.shell)
	release()
	if !errors.Is(err, errInUse) {
		t.Fatalf("a cabinet-locked install should fail with errInUse: %v", err)
	}
	if code := writeInstallError("2", errInUse); code != "app_running" {
		t.Fatalf("unexpected recorded code: %q", code)
	}
	raw, err := os.ReadFile(filepath.Join(profile, "updates", installErrorFile))
	if err != nil {
		t.Fatal(err)
	}
	var got installFailure
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if got.Version != "2" || got.Code != "app_running" || !strings.Contains(got.Message, "running") || got.At == 0 {
		t.Fatalf("unexpected recorded failure: %+v", got)
	}
	// The client's own profile (settings, pairings) is untouched apart from the log.
	if !maps.Equal(snapshot(t, profile), map[string]string{"updates/install-error.json": string(raw)}) {
		t.Fatal("recording the failure touched anything besides the log")
	}
	// A newer reason replaces the older one atomically.
	if code := writeInstallError("2", errors.New("unexpected payload layout")); code != "install_failed" {
		t.Fatalf("unexpected second code: %q", code)
	}
	again, err := os.ReadFile(filepath.Join(profile, "updates", installErrorFile))
	if err != nil || !strings.Contains(string(again), "install_failed") {
		t.Fatalf("the newest reason was not kept: %v", err)
	}
}

func TestInstallFailureCodesTellTheClientWhatToDo(t *testing.T) {
	for _, c := range []struct {
		err  error
		want string
	}{
		{errInUse, "app_running"},
		{&os.LinkError{Op: "move", Old: "a", New: "b", Err: syscall.ERROR_ACCESS_DENIED}, "permission_denied"},
		{&os.PathError{Op: "open", Path: "x", Err: sharingViolation}, "permission_denied"},
		{errors.New("unexpected payload layout"), "install_failed"},
	} {
		if got := failureCode(c.err); got != c.want {
			t.Fatalf("%v: got %q, want %q", c.err, got, c.want)
		}
	}
}
