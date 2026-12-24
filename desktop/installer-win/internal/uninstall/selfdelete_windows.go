//go:build windows

package uninstall

import (
	"fmt"
	"os/exec"
)

func scheduleSelfDelete(exePath string) {
	// Wait briefly for this process to exit, then delete the temporary exe.
	cmdLine := fmt.Sprintf(`ping -n 2 127.0.0.1 >nul & del /f /q "%s"`, exePath)
	_ = exec.Command("cmd.exe", "/C", cmdLine).Start()
}
