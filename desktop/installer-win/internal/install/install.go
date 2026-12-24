// Package install performs per-user atomic installation of RokBot into
// %LOCALAPPDATA%\Programs\RokBot with staging, previous-version backup, and
// automatic rollback on failure.
package install

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"dev.rokbot/installer-win/internal/payload"
	"dev.rokbot/installer-win/internal/registry"
	"dev.rokbot/installer-win/internal/shortcut"
)

// UninstallerExeName is the copy of the installer kept inside the install
// directory so Windows Add/Remove Programs can invoke --uninstall.
const UninstallerExeName = "rokbot-setup.exe"

// DefaultDir returns the per-user install directory (%LOCALAPPDATA%\Programs\RokBot).
func DefaultDir(getenv func(string) string) (string, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	localAppData := getenv("LOCALAPPDATA")
	if localAppData == "" {
		return "", errors.New("install: LOCALAPPDATA is not set; pass --dir to specify an install location")
	}
	return filepath.Join(localAppData, "Programs", registry.ProductName), nil
}

// Options configures an installation run.
type Options struct {
	Payload           *payload.Payload
	TargetDir         string // defaults to DefaultDir(os.Getenv)
	Version           string // overrides payload manifest version when non-empty
	NoDesktopShortcut bool
	Launch            bool
	SelfExe           string // path to installer binary to copy as UninstallerExeName; defaults to os.Executable()

	// Dependencies (default to real OS implementations when nil).
	Registry     registry.Store
	Shortcuts    shortcut.Manager
	ShortcutDirs *shortcut.Dirs
	Limits       payload.Limits

	// Hooks for process handling and testing.
	StopRunningApp func(targetDir string) error
	LaunchApp      func(exePath string) error
	AfterSwap      func(targetDir string) error // optional test hook executed after directory swap
}

// Result describes the outcome of a successful Install.
type Result struct {
	InstallDir     string
	AppExe         string
	UninstallExe   string
	Version        string
	Stats          payload.Stats
	Shortcuts      []string
	ReplacedBackup bool
}

// Install extracts the payload into a sibling staging directory, swaps it into
// TargetDir atomically, writes HKCU registry entries and shortcuts, and rolls
// back to the previous installation on any failure.
func Install(opts Options) (Result, error) {
	var res Result
	if opts.Payload == nil {
		return res, errors.New("install: payload is required")
	}
	targetDir := opts.TargetDir
	if targetDir == "" {
		var err error
		targetDir, err = DefaultDir(os.Getenv)
		if err != nil {
			return res, err
		}
	}
	targetDir = filepath.Clean(targetDir)
	absTarget, err := filepath.Abs(targetDir)
	if err != nil {
		return res, err
	}
	targetDir = absTarget

	version := opts.Version
	if version == "" {
		version = opts.Payload.Manifest.Version
	}
	exeRel := opts.Payload.Manifest.Exe
	if exeRel == "" {
		exeRel = payload.DefaultExe
	}
	if _, err := payload.SafePath(exeRel); err != nil {
		return res, fmt.Errorf("install: invalid main exe %q: %w", exeRel, err)
	}

	regStore := opts.Registry
	if regStore == nil {
		regStore = registry.NewSystemStore()
	}
	scMgr := opts.Shortcuts
	if scMgr == nil {
		scMgr = shortcut.NewManager()
	}
	scDirs := shortcut.UserDirs()
	if opts.ShortcutDirs != nil {
		scDirs = *opts.ShortcutDirs
	}
	limits := opts.Limits
	if limits == (payload.Limits{}) {
		limits = payload.DefaultLimits
	}
	stopApp := opts.StopRunningApp
	if stopApp == nil {
		stopApp = DefaultStopApp
	}
	launchApp := opts.LaunchApp
	if launchApp == nil {
		launchApp = DefaultLaunchApp
	}
	selfExe := opts.SelfExe
	if selfExe == "" {
		selfExe, err = os.Executable()
		if err != nil {
			return res, fmt.Errorf("install: locate current executable: %w", err)
		}
	}

	parentDir := filepath.Dir(targetDir)
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return res, fmt.Errorf("install: create parent dir: %w", err)
	}

	stageDir, err := os.MkdirTemp(parentDir, ".RokBot.staging-*")
	if err != nil {
		return res, fmt.Errorf("install: create staging dir: %w", err)
	}
	stageOwned := true
	defer func() {
		if stageOwned {
			_ = os.RemoveAll(stageDir)
		}
	}()

	stats, err := opts.Payload.Extract(stageDir, limits)
	if err != nil {
		return res, fmt.Errorf("install: extract payload: %w", err)
	}

	stagedAppExe := filepath.Join(stageDir, exeRel)
	if info, err := os.Stat(stagedAppExe); err != nil || info.IsDir() {
		return res, fmt.Errorf("install: payload missing main executable %s", exeRel)
	}

	stagedUninstaller := filepath.Join(stageDir, UninstallerExeName)
	if err := copyFile(selfExe, stagedUninstaller, 0o755); err != nil {
		return res, fmt.Errorf("install: stage uninstaller: %w", err)
	}

	if err := stopApp(targetDir); err != nil {
		return res, fmt.Errorf("install: stop running app: %w", err)
	}

	var backupDir string
	if _, err := os.Stat(targetDir); err == nil {
		backupDir = filepath.Join(parentDir, fmt.Sprintf(".RokBot.backup-%d", time.Now().UnixNano()))
		if err := os.Rename(targetDir, backupDir); err != nil {
			return res, fmt.Errorf("install: backup existing installation: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return res, fmt.Errorf("install: stat target dir: %w", err)
	}

	rollbackFiles := func() {
		if _, err := os.Stat(targetDir); err == nil {
			failedDir := filepath.Join(parentDir, fmt.Sprintf(".RokBot.failed-%d", time.Now().UnixNano()))
			if err := os.Rename(targetDir, failedDir); err == nil {
				_ = os.RemoveAll(failedDir)
			} else {
				_ = os.RemoveAll(targetDir)
			}
		}
		if backupDir != "" {
			_ = os.Rename(backupDir, targetDir)
		}
	}

	if err := os.Rename(stageDir, targetDir); err != nil {
		if backupDir != "" {
			_ = os.Rename(backupDir, targetDir)
		}
		return res, fmt.Errorf("install: activate staged dir: %w", err)
	}
	stageOwned = false

	var createdShortcuts []string
	rollbackAll := func() {
		for _, p := range createdShortcuts {
			_ = scMgr.Remove(p)
		}
		if backupDir == "" {
			_ = registry.RemoveUninstall(regStore, "")
			_ = registry.UnregisterProtocol(regStore, "")
		}
		rollbackFiles()
	}

	if opts.AfterSwap != nil {
		if err := opts.AfterSwap(targetDir); err != nil {
			rollbackAll()
			return res, err
		}
	}

	appExe := filepath.Join(targetDir, exeRel)
	uninstallExe := filepath.Join(targetDir, UninstallerExeName)

	if err := registry.WriteUninstall(regStore, registry.UninstallInfo{
		DisplayVersion:  version,
		InstallLocation: targetDir,
		UninstallExe:    uninstallExe,
		DisplayIcon:     appExe + ",0",
		EstimatedBytes:  stats.Bytes,
	}); err != nil {
		rollbackAll()
		return res, fmt.Errorf("install: write uninstall registry: %w", err)
	}

	if err := registry.RegisterProtocol(regStore, registry.ProtocolInfo{
		ExePath: appExe,
	}); err != nil {
		rollbackAll()
		return res, fmt.Errorf("install: register url protocol: %w", err)
	}

	targets := scDirs.InstallTargets(!opts.NoDesktopShortcut)
	for _, lnk := range targets {
		err := scMgr.Create(shortcut.Spec{
			Path:         lnk,
			Target:       appExe,
			WorkingDir:   targetDir,
			IconLocation: appExe + ",0",
			Description:  registry.ProductName,
		})
		if err != nil {
			rollbackAll()
			return res, fmt.Errorf("install: create shortcut %s: %w", lnk, err)
		}
		createdShortcuts = append(createdShortcuts, lnk)
	}

	if backupDir != "" {
		_ = os.RemoveAll(backupDir)
	}

	if opts.Launch {
		if err := launchApp(appExe); err != nil {
			return res, fmt.Errorf("install: launch %s: %w", appExe, err)
		}
	}

	res = Result{
		InstallDir:     targetDir,
		AppExe:         appExe,
		UninstallExe:   uninstallExe,
		Version:        version,
		Stats:          stats,
		Shortcuts:      createdShortcuts,
		ReplacedBackup: backupDir != "",
	}
	return res, nil
}

func copyFile(src, dst string, perm os.FileMode) error {
	if strings.EqualFold(filepath.Clean(src), filepath.Clean(dst)) {
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	return err
}
