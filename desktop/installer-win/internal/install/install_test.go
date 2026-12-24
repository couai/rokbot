package install

import (
	"archive/zip"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"dev.rokbot/installer-win/internal/payload"
	"dev.rokbot/installer-win/internal/registry"
	"dev.rokbot/installer-win/internal/shortcut"
)

func buildTestPayload(t *testing.T, version, body string) *payload.Payload {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	add(payload.ManifestName, `{"version":"`+version+`","exe":"RokBot.exe"}`)
	add("RokBot.exe", body)
	add("resources/app.asar", "asar-"+version)
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	p, err := payload.FromBytes(buf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func makeFakeSelf(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "setup.exe")
	if err := os.WriteFile(p, []byte("setup-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestDefaultDir(t *testing.T) {
	dir, err := DefaultDir(func(k string) string {
		if k == "LOCALAPPDATA" {
			return `/tmp/LocalAppData`
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join("/tmp/LocalAppData", "Programs", "RokBot"); dir != want {
		t.Errorf("DefaultDir = %q, want %q", dir, want)
	}
	if _, err := DefaultDir(func(string) string { return "" }); err == nil {
		t.Error("want error when LOCALAPPDATA is unset")
	}
}

func TestFreshInstallAndUpgrade(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "Programs", "RokBot")
	reg := registry.NewFakeStore()
	sc := shortcut.NewFakeManager()
	scDirs := shortcut.Dirs{
		StartMenu: filepath.Join(root, "StartMenu"),
		Desktop:   filepath.Join(root, "Desktop"),
	}
	self := makeFakeSelf(t)

	var stopped, launched string
	res, err := Install(Options{
		Payload:      buildTestPayload(t, "1.0.0", "exe-v1"),
		TargetDir:    target,
		SelfExe:      self,
		Launch:       true,
		Registry:     reg,
		Shortcuts:    sc,
		ShortcutDirs: &scDirs,
		StopRunningApp: func(dir string) error {
			stopped = dir
			return nil
		},
		LaunchApp: func(exe string) error {
			launched = exe
			return nil
		},
	})
	if err != nil {
		t.Fatalf("fresh Install: %v", err)
	}
	if res.ReplacedBackup || res.Version != "1.0.0" {
		t.Errorf("unexpected result: %+v", res)
	}
	if stopped != target || launched != filepath.Join(target, "RokBot.exe") {
		t.Errorf("hooks: stopped=%q launched=%q", stopped, launched)
	}
	if b, _ := os.ReadFile(filepath.Join(target, "RokBot.exe")); string(b) != "exe-v1" {
		t.Errorf("installed exe = %q", b)
	}
	if b, _ := os.ReadFile(filepath.Join(target, UninstallerExeName)); string(b) != "setup-binary" {
		t.Errorf("uninstaller copy = %q", b)
	}
	if len(sc.Created) != 2 {
		t.Errorf("expected Start Menu + Desktop shortcuts, got %d", len(sc.Created))
	}

	// Upgrade without desktop shortcut.
	res2, err := Install(Options{
		Payload:           buildTestPayload(t, "2.0.0", "exe-v2"),
		TargetDir:         target,
		SelfExe:           self,
		NoDesktopShortcut: true,
		Registry:          reg,
		Shortcuts:         sc,
		ShortcutDirs:      &scDirs,
		StopRunningApp:    func(string) error { return nil },
	})
	if err != nil {
		t.Fatalf("upgrade Install: %v", err)
	}
	if !res2.ReplacedBackup || res2.Version != "2.0.0" {
		t.Errorf("unexpected upgrade result: %+v", res2)
	}
	if b, _ := os.ReadFile(filepath.Join(target, "RokBot.exe")); string(b) != "exe-v2" {
		t.Errorf("upgraded exe = %q", b)
	}
	if len(res2.Shortcuts) != 1 {
		t.Errorf("expected only Start Menu shortcut with NoDesktopShortcut, got %v", res2.Shortcuts)
	}
	// Ensure no leftover staging or backup directories remain.
	entries, _ := os.ReadDir(filepath.Dir(target))
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".RokBot.") {
			t.Errorf("leftover temp dir %s", e.Name())
		}
	}
}

func TestRollbackRestoresPreviousVersionOnFailure(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "Programs", "RokBot")
	reg := registry.NewFakeStore()
	sc := shortcut.NewFakeManager()
	scDirs := shortcut.Dirs{StartMenu: filepath.Join(root, "StartMenu"), Desktop: filepath.Join(root, "Desktop")}
	self := makeFakeSelf(t)

	// Install v1 cleanly.
	if _, err := Install(Options{
		Payload:        buildTestPayload(t, "1.0.0", "exe-v1"),
		TargetDir:      target,
		SelfExe:        self,
		Registry:       reg,
		Shortcuts:      sc,
		ShortcutDirs:   &scDirs,
		StopRunningApp: func(string) error { return nil },
	}); err != nil {
		t.Fatal(err)
	}

	t.Run("registry failure rolls back directory", func(t *testing.T) {
		reg.Err = errors.New("reg denied")
		defer func() { reg.Err = nil }()
		_, err := Install(Options{
			Payload:        buildTestPayload(t, "2.0.0", "exe-v2"),
			TargetDir:      target,
			SelfExe:        self,
			Registry:       reg,
			Shortcuts:      sc,
			ShortcutDirs:   &scDirs,
			StopRunningApp: func(string) error { return nil },
		})
		if err == nil {
			t.Fatal("expected install error")
		}
		if b, _ := os.ReadFile(filepath.Join(target, "RokBot.exe")); string(b) != "exe-v1" {
			t.Fatalf("rollback failed: RokBot.exe = %q, want exe-v1", b)
		}
	})

	t.Run("shortcut failure rolls back directory", func(t *testing.T) {
		sc.Err = errors.New("shortcut failed")
		defer func() { sc.Err = nil }()
		_, err := Install(Options{
			Payload:        buildTestPayload(t, "2.0.0", "exe-v2"),
			TargetDir:      target,
			SelfExe:        self,
			Registry:       reg,
			Shortcuts:      sc,
			ShortcutDirs:   &scDirs,
			StopRunningApp: func(string) error { return nil },
		})
		if err == nil {
			t.Fatal("expected install error")
		}
		if b, _ := os.ReadFile(filepath.Join(target, "RokBot.exe")); string(b) != "exe-v1" {
			t.Fatalf("rollback failed: RokBot.exe = %q, want exe-v1", b)
		}
	})

	t.Run("stop hook failure aborts before touching existing install", func(t *testing.T) {
		_, err := Install(Options{
			Payload:        buildTestPayload(t, "2.0.0", "exe-v2"),
			TargetDir:      target,
			SelfExe:        self,
			Registry:       reg,
			Shortcuts:      sc,
			ShortcutDirs:   &scDirs,
			StopRunningApp: func(string) error { return errors.New("app busy") },
		})
		if err == nil {
			t.Fatal("expected error")
		}
		if b, _ := os.ReadFile(filepath.Join(target, "RokBot.exe")); string(b) != "exe-v1" {
			t.Fatalf("existing install modified: %q", b)
		}
	})
}

func TestFreshInstallRollbackRemovesDirectoryAndKeys(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "Programs", "RokBot")
	reg := registry.NewFakeStore()
	sc := shortcut.NewFakeManager()
	sc.Err = errors.New("shortcut failed")
	scDirs := shortcut.Dirs{StartMenu: filepath.Join(root, "StartMenu")}

	_, err := Install(Options{
		Payload:        buildTestPayload(t, "1.0.0", "exe-v1"),
		TargetDir:      target,
		SelfExe:        makeFakeSelf(t),
		Registry:       reg,
		Shortcuts:      sc,
		ShortcutDirs:   &scDirs,
		StopRunningApp: func(string) error { return nil },
	})
	if err == nil {
		t.Fatal("expected error")
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Error("expected fresh target dir removed on rollback")
	}
	if len(reg.Strings) != 0 {
		t.Errorf("expected fresh registry keys cleaned up on rollback, got %v", reg.Strings)
	}
}
