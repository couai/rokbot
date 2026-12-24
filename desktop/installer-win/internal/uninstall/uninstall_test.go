package uninstall

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"dev.rokbot/installer-win/internal/install"
	"dev.rokbot/installer-win/internal/registry"
	"dev.rokbot/installer-win/internal/shortcut"
)

func TestRelocatesToTempWhenRunFromInstallDir(t *testing.T) {
	root := t.TempDir()
	installDir := filepath.Join(root, "Programs", "RokBot")
	tempDir := filepath.Join(root, "Temp")
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		t.Fatal(err)
	}
	selfExe := filepath.Join(installDir, install.UninstallerExeName)
	if err := os.WriteFile(selfExe, []byte("uninstaller-bin"), 0o755); err != nil {
		t.Fatal(err)
	}

	var spawnedExe string
	var spawnedArgs, spawnedEnv []string
	res, err := Uninstall(Options{
		TargetDir: installDir,
		Silent:    true,
		SelfExe:   selfExe,
		TempDir:   tempDir,
		Spawn: func(exe string, args []string, env []string) error {
			spawnedExe = exe
			spawnedArgs = args
			spawnedEnv = env
			return nil
		},
	})
	if err != nil {
		t.Fatalf("Uninstall relocate: %v", err)
	}
	if !res.Relocated {
		t.Fatal("expected Relocated=true")
	}
	if filepath.Dir(spawnedExe) != tempDir {
		t.Errorf("spawnedExe %q not in tempDir %q", spawnedExe, tempDir)
	}
	if b, err := os.ReadFile(spawnedExe); err != nil || string(b) != "uninstaller-bin" {
		t.Errorf("temp exe content = %q, %v", b, err)
	}
	if !slices.Contains(spawnedArgs, "--uninstall") || !slices.Contains(spawnedArgs, "--silent") || !slices.Contains(spawnedArgs, installDir) {
		t.Errorf("unexpected spawned args: %v", spawnedArgs)
	}
	if !slices.Contains(spawnedEnv, WorkerEnvVar+"=1") {
		t.Errorf("missing %s=1 in spawned env", WorkerEnvVar)
	}
	// Parent process must leave installDir untouched for the spawned worker.
	if _, err := os.Stat(installDir); err != nil {
		t.Errorf("installDir should still exist during relocation: %v", err)
	}
}

func TestUninstallRemovesFilesShortcutsAndRegistry(t *testing.T) {
	root := t.TempDir()
	installDir := filepath.Join(root, "Programs", "RokBot")
	if err := os.MkdirAll(filepath.Join(installDir, "resources"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, "RokBot.exe"), []byte("MZ"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, "resources", "app.asar"), []byte("asar"), 0o644); err != nil {
		t.Fatal(err)
	}

	reg := registry.NewFakeStore()
	if err := registry.WriteUninstall(reg, registry.UninstallInfo{
		DisplayVersion:  "1.0.0",
		InstallLocation: installDir,
		UninstallExe:    filepath.Join(installDir, install.UninstallerExeName),
	}); err != nil {
		t.Fatal(err)
	}
	if err := registry.RegisterProtocol(reg, registry.ProtocolInfo{
		ExePath: filepath.Join(installDir, "RokBot.exe"),
	}); err != nil {
		t.Fatal(err)
	}

	sc := shortcut.NewFakeManager()
	scDirs := shortcut.Dirs{
		StartMenu: filepath.Join(root, "StartMenu"),
		Desktop:   filepath.Join(root, "Desktop"),
	}
	for _, p := range scDirs.InstallTargets(true) {
		if err := sc.Create(shortcut.Spec{Path: p, Target: filepath.Join(installDir, "RokBot.exe")}); err != nil {
			t.Fatal(err)
		}
	}

	var stoppedDir string
	res, err := Uninstall(Options{
		TargetDir:      installDir,
		SelfExe:        filepath.Join(root, "Temp", "rokbot-uninstall-1.exe"),
		IsWorker:       true,
		SkipSelfDel:    true,
		RetryTimeout:   100 * time.Millisecond,
		Registry:       reg,
		Shortcuts:      sc,
		ShortcutDirs:   &scDirs,
		StopRunningApp: func(dir string) error { stoppedDir = dir; return nil },
	})
	if err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	if res.Relocated || !res.RemovedDirs {
		t.Errorf("unexpected result: %+v", res)
	}
	if stoppedDir != installDir {
		t.Errorf("StopRunningApp got %q, want %q", stoppedDir, installDir)
	}
	if _, err := os.Stat(installDir); !os.IsNotExist(err) {
		t.Errorf("installDir still exists after uninstall")
	}
	if len(sc.Created) != 0 || len(sc.Removed) != 2 {
		t.Errorf("shortcuts not cleaned: created=%v removed=%v", sc.Created, sc.Removed)
	}
	if len(reg.Strings) != 0 || len(reg.DWORDs) != 0 {
		t.Errorf("registry entries remain: str=%v dw=%v", reg.Strings, reg.DWORDs)
	}
}
