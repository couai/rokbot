//go:build !windows

package shortcut

import (
	"errors"
	"os"
)

type unsupportedManager struct{}

// NewManager returns a stub Manager on non-Windows hosts.
func NewManager() Manager { return unsupportedManager{} }

func (unsupportedManager) Create(Spec) error {
	return errors.New("shortcut: .lnk creation is only supported on GOOS=windows")
}

func (unsupportedManager) Remove(path string) error {
	return removeFileIfExists(path)
}

// UserDirs returns shortcut directories derived from the environment.
func UserDirs() Dirs { return DirsFromEnv(os.Getenv) }
