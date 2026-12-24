//go:build windows

package install

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
)

// DefaultStopApp terminates any running RokBot.exe process whose executable
// path lives inside targetDir so the directory can be replaced atomically.
func DefaultStopApp(targetDir string) error {
	prefix := strings.TrimRight(filepath.Clean(targetDir), `\`) + `\`
	escaped := strings.ReplaceAll(prefix, "'", "''")
	script := fmt.Sprintf(
		"$p = '%s'; Get-Process -Name 'RokBot' -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($p, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue; $_.WaitForExit(5000) | Out-Null }",
		escaped,
	)
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	if err := cmd.Run(); err != nil {
		// Fallback to taskkill by image name if PowerShell cannot inspect paths.
		_ = exec.Command("taskkill.exe", "/F", "/IM", "RokBot.exe").Run()
	}
	return nil
}

// DefaultLaunchApp starts the installed application asynchronously.
func DefaultLaunchApp(exePath string) error {
	cmd := exec.Command(exePath)
	cmd.Dir = filepath.Dir(exePath)
	return cmd.Start()
}
