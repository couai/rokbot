// Package shortcut creates and removes Windows .lnk shortcuts in the
// per-user Start Menu and Desktop folders.
package shortcut

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

const (
	// ProductShortcutName is the .lnk base name installed for RokBot.
	ProductShortcutName = "RokBot.lnk"
)

// Spec describes a Windows shell link (.lnk).
type Spec struct {
	Path         string // destination .lnk path
	Target       string // executable path
	Args         string // optional command-line arguments
	WorkingDir   string // working directory (defaults to filepath.Dir(Target))
	IconLocation string // optional icon path (e.g. "C:\...\RokBot.exe,0")
	Description  string // optional tooltip/comment
}

// Manager creates and removes .lnk files.
type Manager interface {
	Create(spec Spec) error
	Remove(path string) error
}

// Dirs holds the per-user shortcut directories.
type Dirs struct {
	StartMenu string // e.g. %APPDATA%\Microsoft\Windows\Start Menu\Programs
	Desktop   string // e.g. %USERPROFILE%\Desktop
}

// InstallTargets returns the Start Menu and (if includeDesktop) Desktop .lnk
// paths for RokBot.
func (d Dirs) InstallTargets(includeDesktop bool) []string {
	var out []string
	if d.StartMenu != "" {
		out = append(out, filepath.Join(d.StartMenu, ProductShortcutName))
	}
	if includeDesktop && d.Desktop != "" {
		out = append(out, filepath.Join(d.Desktop, ProductShortcutName))
	}
	return out
}

// DirsFromEnv derives shortcut directories from environment variables.
// On Windows, UserDirs() prefers the Shell known-folder API so redirected
// Desktop folders (e.g. OneDrive) are resolved accurately.
func DirsFromEnv(getenv func(string) string) Dirs {
	var d Dirs
	if appData := getenv("APPDATA"); appData != "" {
		d.StartMenu = filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs")
	}
	if home := getenv("USERPROFILE"); home != "" {
		d.Desktop = filepath.Join(home, "Desktop")
	}
	return d
}

// Validate checks that a Spec has the minimum required fields and contains no
// NUL or newline characters that could corrupt a shortcut.
func (s Spec) Validate() error {
	if s.Path == "" {
		return errors.New("shortcut: Path is required")
	}
	if s.Target == "" {
		return errors.New("shortcut: Target is required")
	}
	for _, field := range []string{s.Path, s.Target, s.Args, s.WorkingDir, s.IconLocation, s.Description} {
		if strings.ContainsAny(field, "\x00\r\n") {
			return errors.New("shortcut: field contains invalid control character")
		}
	}
	return nil
}

// PSQuote quotes s as a single-quoted PowerShell string literal.
func PSQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

// BuildPowerShellScript builds a self-contained PowerShell command that creates
// the .lnk described by spec using WScript.Shell. Values are both single-quote
// escaped and free of control characters (enforced by Validate).
func BuildPowerShellScript(spec Spec) (string, error) {
	if err := spec.Validate(); err != nil {
		return "", err
	}
	workDir := spec.WorkingDir
	if workDir == "" {
		workDir = filepath.Dir(spec.Target)
	}
	var b strings.Builder
	b.WriteString("$ErrorActionPreference = 'Stop'; ")
	b.WriteString("$sh = New-Object -ComObject WScript.Shell; ")
	b.WriteString("$sc = $sh.CreateShortcut(" + PSQuote(spec.Path) + "); ")
	b.WriteString("$sc.TargetPath = " + PSQuote(spec.Target) + "; ")
	b.WriteString("$sc.WorkingDirectory = " + PSQuote(workDir) + "; ")
	if spec.Args != "" {
		b.WriteString("$sc.Arguments = " + PSQuote(spec.Args) + "; ")
	}
	if spec.IconLocation != "" {
		b.WriteString("$sc.IconLocation = " + PSQuote(spec.IconLocation) + "; ")
	}
	if spec.Description != "" {
		b.WriteString("$sc.Description = " + PSQuote(spec.Description) + "; ")
	}
	b.WriteString("$sc.Save()")
	return b.String(), nil
}

// FakeManager records Create and Remove calls for unit tests.
type FakeManager struct {
	Created map[string]Spec
	Removed []string
	Err     error
}

// NewFakeManager returns an initialized FakeManager.
func NewFakeManager() *FakeManager {
	return &FakeManager{
		Created: make(map[string]Spec),
	}
}

func (f *FakeManager) Create(spec Spec) error {
	if err := spec.Validate(); err != nil {
		return err
	}
	if f.Err != nil {
		return f.Err
	}
	f.Created[spec.Path] = spec
	return nil
}

func (f *FakeManager) Remove(path string) error {
	if f.Err != nil {
		return f.Err
	}
	delete(f.Created, path)
	f.Removed = append(f.Removed, path)
	return nil
}

func removeFileIfExists(path string) error {
	err := os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
