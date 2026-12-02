//go:build windows

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// The client reads this file on its next start to replace the generic
// "check folder permissions" dialog with the installer's real reason.
const installErrorFile = "install-error.json"

// syscall.Errno value; the package does not export this one but it is the most
// common cause of "cannot replace a file another process holds".
const sharingViolation = syscall.Errno(32)

// profileDirectory is the client's userData folder. The folder name is kept from
// before the rename so an existing pairing is found. ROKBOT_PROFILE_DIR only
// redirects it for tests and isolated runs.
func profileDirectory() string {
	for _, name := range []string{"ROKBOT_PROFILE_DIR", "RB_PROFILE_DIR"} {
		if override := os.Getenv(name); override != "" {
			return override
		}
	}
	if appData := os.Getenv("APPDATA"); appData != "" {
		return filepath.Join(appData, "RokBot Local")
	}
	return ""
}

type installFailure struct {
	Version string `json:"version"`
	Code    string `json:"code"`
	Message string `json:"message"`
	At      int64  `json:"at"`
}

// failureCode classifies the error so the client can say what to do about it.
func failureCode(err error) string {
	var link *os.LinkError
	var pathErr *os.PathError
	var syscallErr syscall.Errno
	switch {
	case errors.Is(err, errInUse):
		return "app_running"
	case errors.As(err, &syscallErr) && (syscallErr == syscall.ERROR_ACCESS_DENIED || syscallErr == sharingViolation):
		return "permission_denied"
	case errors.As(err, &link) && errors.As(link.Err, &syscallErr) && (syscallErr == syscall.ERROR_ACCESS_DENIED || syscallErr == sharingViolation):
		return "permission_denied"
	case errors.As(err, &pathErr) && errors.As(pathErr.Err, &syscallErr) && (syscallErr == syscall.ERROR_ACCESS_DENIED || syscallErr == sharingViolation):
		return "permission_denied"
	}
	return "install_failed"
}

// writeInstallError best-effort records err for the client and returns the code
// written, or "" when nothing could be written.
func writeInstallError(version string, err error) string {
	profile := profileDirectory()
	if profile == "" {
		return ""
	}
	code := failureCode(err)
	body, marshalErr := json.MarshalIndent(installFailure{
		Version: version,
		Code:    code,
		Message: err.Error(),
		At:      time.Now().UnixMilli(),
	}, "", "  ")
	if marshalErr != nil {
		return ""
	}
	dir := filepath.Join(profile, "updates")
	if mkErr := os.MkdirAll(dir, 0o700); mkErr != nil {
		return ""
	}
	target := filepath.Join(dir, installErrorFile)
	tmp := fmt.Sprintf("%s.tmp-%d", target, os.Getpid())
	if writeErr := os.WriteFile(tmp, body, 0o600); writeErr != nil {
		return ""
	}
	if renameErr := os.Rename(tmp, target); renameErr != nil {
		_ = os.Remove(target)
		if renameErr = os.Rename(tmp, target); renameErr != nil {
			_ = os.Remove(tmp)
			return ""
		}
	}
	return code
}
