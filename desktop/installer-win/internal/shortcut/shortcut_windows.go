//go:build windows

package shortcut

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

var (
	shell32            = syscall.NewLazyDLL("shell32.dll")
	procSHGetFolderW   = shell32.NewProc("SHGetFolderPathW")
)

const (
	csidlPrograms         = 0x0002
	csidlDesktopDirectory = 0x0010
	maxPath               = 260
)

// PowerShellManager creates .lnk shortcuts using powershell.exe + WScript.Shell.
type PowerShellManager struct{}

// NewManager returns the Windows shortcut Manager.
func NewManager() Manager { return PowerShellManager{} }

func (PowerShellManager) Create(spec Spec) error {
	script, err := BuildPowerShellScript(spec)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(spec.Path), 0o755); err != nil {
		return fmt.Errorf("shortcut: mkdir %s: %w", filepath.Dir(spec.Path), err)
	}
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("shortcut: powershell create %s: %w (%s)", spec.Path, err, stderr.String())
	}
	return nil
}

func (PowerShellManager) Remove(path string) error {
	return removeFileIfExists(path)
}

// UserDirs resolves the current user's Start Menu Programs and Desktop folders
// via SHGetFolderPathW, falling back to environment variables.
func UserDirs() Dirs {
	d := DirsFromEnv(os.Getenv)
	if p := shGetFolderPath(csidlPrograms); p != "" {
		d.StartMenu = p
	}
	if p := shGetFolderPath(csidlDesktopDirectory); p != "" {
		d.Desktop = p
	}
	return d
}

func shGetFolderPath(csidl uintptr) string {
	var buf [maxPath]uint16
	r0, _, _ := procSHGetFolderW.Call(0, csidl, 0, 0, uintptr(unsafe.Pointer(&buf[0])))
	if r0 != 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:])
}
