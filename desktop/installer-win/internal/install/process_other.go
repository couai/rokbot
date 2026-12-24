//go:build !windows

package install

import "os/exec"

// DefaultStopApp is a no-op on non-Windows hosts; tests inject StopRunningApp.
func DefaultStopApp(string) error { return nil }

// DefaultLaunchApp starts exePath asynchronously.
func DefaultLaunchApp(exePath string) error {
	return exec.Command(exePath).Start()
}
