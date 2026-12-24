// Package uninstall removes RokBot's installed files, shortcuts, and HKCU
// registry entries. When invoked from inside the install directory, it copies
// itself to %TEMP% and respawns there so the install directory can be deleted.
package uninstall

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"dev.rokbot/installer-win/internal/install"
	"dev.rokbot/installer-win/internal/registry"
	"dev.rokbot/installer-win/internal/shortcut"
)

// WorkerEnvVar marks a relocated uninstaller process spawned in %TEMP%.
const WorkerEnvVar = "ROKBOT_UNINSTALL_WORKER"

// Options configures an uninstall run.
type Options struct {
	TargetDir    string
	Silent       bool
	SelfExe      string // defaults to os.Executable()
	TempDir      string // defaults to TEMP / os.TempDir()
	IsWorker     bool   // true when already running as the relocated temp copy
	SkipSelfDel  bool   // skip scheduling deletion of the temp exe after worker finishes
	RetryTimeout time.Duration

	Registry       registry.Store
	Shortcuts      shortcut.Manager
	ShortcutDirs   *shortcut.Dirs
	StopRunningApp func(targetDir string) error
	Spawn          func(exe string, args []string, env []string) error
}

// Result summarizes what Uninstall did.
type Result struct {
	Relocated   bool   // true if copied to TempDir and respawned
	TempExe     string // path of the relocated copy when Relocated is true
	InstallDir  string
	RemovedDirs bool
	Shortcuts   []string
}

// IsInsideDir reports whether filePath is located within dir.
func IsInsideDir(filePath, dir string) bool {
	if filePath == "" || dir == "" {
		return false
	}
	absFile, err1 := filepath.Abs(filePath)
	absDir, err2 := filepath.Abs(dir)
	if err1 != nil || err2 != nil {
		return false
	}
	rel, err := filepath.Rel(absDir, absFile)
	if err != nil {
		return false
	}
	// On Windows paths are case-insensitive; filepath.Rel preserves case, so
	// check both "." and lack of leading "..".
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return true
}

// ShouldRelocate reports whether the uninstaller must copy itself to %TEMP%
// before deleting targetDir.
func ShouldRelocate(selfExe, targetDir string, isWorker bool) bool {
	if isWorker {
		return false
	}
	if runtime.GOOS == "windows" {
		// Case-insensitive comparison for Windows paths.
		return isInsideDirCaseInsensitive(selfExe, targetDir)
	}
	return IsInsideDir(selfExe, targetDir)
}

func isInsideDirCaseInsensitive(filePath, dir string) bool {
	if filePath == "" || dir == "" {
		return false
	}
	absFile, err1 := filepath.Abs(filePath)
	absDir, err2 := filepath.Abs(dir)
	if err1 != nil || err2 != nil {
		return false
	}
	lf := strings.ToLower(filepath.Clean(absFile))
	ld := strings.ToLower(filepath.Clean(absDir))
	return lf == ld || strings.HasPrefix(lf, strings.TrimRight(ld, `\/`)+string(filepath.Separator))
}

// Uninstall removes shortcuts, registry keys, and the installation directory.
// If running from inside TargetDir, it copies itself to TempDir and spawns
// the copy so TargetDir is not locked by this process.
func Uninstall(opts Options) (Result, error) {
	var res Result
	targetDir := opts.TargetDir
	if targetDir == "" {
		var err error
		targetDir, err = install.DefaultDir(os.Getenv)
		if err != nil {
			return res, err
		}
	}
	absTarget, err := filepath.Abs(targetDir)
	if err != nil {
		return res, err
	}
	targetDir = absTarget
	res.InstallDir = targetDir

	selfExe := opts.SelfExe
	if selfExe == "" {
		selfExe, err = os.Executable()
		if err != nil {
			return res, fmt.Errorf("uninstall: locate executable: %w", err)
		}
	}
	isWorker := opts.IsWorker || os.Getenv(WorkerEnvVar) == "1"

	if ShouldRelocate(selfExe, targetDir, isWorker) {
		tempDir := opts.TempDir
		if tempDir == "" {
			tempDir = defaultTempDir()
		}
		tmpExe, err := copyToTemp(selfExe, tempDir)
		if err != nil {
			return res, fmt.Errorf("uninstall: copy self to temp: %w", err)
		}
		args := []string{"--uninstall", "--dir", targetDir}
		if opts.Silent {
			args = append(args, "--silent")
		}
		env := append(os.Environ(), WorkerEnvVar+"=1")
		spawn := opts.Spawn
		if spawn == nil {
			spawn = defaultSpawn
		}
		if err := spawn(tmpExe, args, env); err != nil {
			_ = os.Remove(tmpExe)
			return res, fmt.Errorf("uninstall: spawn temp uninstaller: %w", err)
		}
		res.Relocated = true
		res.TempExe = tmpExe
		return res, nil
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
	stopApp := opts.StopRunningApp
	if stopApp == nil {
		stopApp = install.DefaultStopApp
	}

	if err := stopApp(targetDir); err != nil {
		return res, fmt.Errorf("uninstall: stop running app: %w", err)
	}

	var errs []error
	for _, lnk := range scDirs.InstallTargets(true) {
		if err := scMgr.Remove(lnk); err != nil {
			errs = append(errs, fmt.Errorf("remove shortcut %s: %w", lnk, err))
		} else {
			res.Shortcuts = append(res.Shortcuts, lnk)
		}
	}

	if err := registry.RemoveUninstall(regStore, ""); err != nil {
		errs = append(errs, fmt.Errorf("remove uninstall registry: %w", err))
	}
	if err := registry.UnregisterProtocol(regStore, ""); err != nil {
		errs = append(errs, fmt.Errorf("unregister protocol: %w", err))
	}

	retryTimeout := opts.RetryTimeout
	if retryTimeout == 0 {
		retryTimeout = 5 * time.Second
	}
	if err := removeAllWithRetry(targetDir, retryTimeout); err != nil {
		errs = append(errs, fmt.Errorf("remove install dir %s: %w", targetDir, err))
	} else {
		res.RemovedDirs = true
	}

	if isWorker && !opts.SkipSelfDel {
		scheduleSelfDelete(selfExe)
	}

	return res, errors.Join(errs...)
}

func defaultTempDir() string {
	if t := os.Getenv("TEMP"); t != "" {
		return t
	}
	return os.TempDir()
}

func copyToTemp(src, tempDir string) (string, error) {
	if err := os.MkdirAll(tempDir, 0o755); err != nil {
		return "", err
	}
	in, err := os.Open(src)
	if err != nil {
		return "", err
	}
	defer in.Close()

	out, err := os.CreateTemp(tempDir, "rokbot-uninstall-*.exe")
	if err != nil {
		return "", err
	}
	tmpPath := out.Name()
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		_ = os.Remove(tmpPath)
		return "", err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", err
	}
	_ = os.Chmod(tmpPath, 0o755)
	return tmpPath, nil
}

func defaultSpawn(exe string, args []string, env []string) error {
	cmd := exec.Command(exe, args...)
	cmd.Env = env
	return cmd.Start()
}

func removeAllWithRetry(dir string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		err := os.RemoveAll(dir)
		if err == nil {
			return nil
		}
		if time.Now().After(deadline) {
			return err
		}
		time.Sleep(150 * time.Millisecond)
	}
}
