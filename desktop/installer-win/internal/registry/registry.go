// Package registry manages per-user Windows Registry entries for RokBot
// (Add/Remove Programs uninstall metadata and the rokbot-local URL protocol).
//
// All operations target HKEY_CURRENT_USER via the Store interface so unit tests
// on macOS/Linux can exercise the exact registry layout against an in-memory fake.
package registry

import (
	"errors"
	"fmt"
	"strings"
)

const (
	AppID          = "dev.rokbot.app"
	ProductName    = "RokBot"
	Publisher      = "RokBot Contributors"
	ProtocolScheme = "rokbot-local"

	UninstallRoot = `Software\Microsoft\Windows\CurrentVersion\Uninstall`
	ClassesRoot   = `Software\Classes`
)

// ErrNotExist is returned when a requested key or value does not exist.
var ErrNotExist = errors.New("registry: key or value does not exist")

// Store abstracts HKCU registry writes and recursive key deletion.
type Store interface {
	SetString(subkey, name, value string) error
	SetDWORD(subkey, name string, value uint32) error
	DeleteTree(subkey string) error
}

// UninstallInfo describes the Add/Remove Programs entry for RokBot.
type UninstallInfo struct {
	AppID           string // defaults to AppID ("dev.rokbot.app")
	DisplayName     string // defaults to ProductName ("RokBot")
	DisplayVersion  string
	Publisher       string // defaults to Publisher ("RokBot Contributors")
	InstallLocation string
	UninstallExe    string // full path to the installed setup/uninstaller exe
	DisplayIcon     string // optional; defaults to "<UninstallExe>,0" or "<InstallLocation>\RokBot.exe,0"
	EstimatedBytes  int64  // converted to KiB (DWORD EstimatedSize)
}

// ProtocolInfo describes a per-user custom URL scheme under HKCU\Software\Classes.
type ProtocolInfo struct {
	Scheme      string // defaults to ProtocolScheme ("rokbot-local")
	Description string // defaults to "URL:RokBot Protocol"
	ExePath     string // full path to RokBot.exe
}

// UninstallKeyPath returns the HKCU subkey path for an uninstall entry.
func UninstallKeyPath(appID string) string {
	if appID == "" {
		appID = AppID
	}
	return UninstallRoot + `\` + appID
}

// ProtocolKeyPath returns the HKCU subkey path for a custom URL protocol.
func ProtocolKeyPath(scheme string) string {
	if scheme == "" {
		scheme = ProtocolScheme
	}
	return ClassesRoot + `\` + scheme
}

// WriteUninstall writes the per-user uninstall entry to HKCU.
func WriteUninstall(s Store, info UninstallInfo) error {
	if s == nil {
		return errors.New("registry: nil store")
	}
	if info.InstallLocation == "" {
		return errors.New("registry: InstallLocation is required")
	}
	if info.UninstallExe == "" {
		return errors.New("registry: UninstallExe is required")
	}
	if info.DisplayName == "" {
		info.DisplayName = ProductName
	}
	if info.Publisher == "" {
		info.Publisher = Publisher
	}
	if info.DisplayIcon == "" {
		info.DisplayIcon = info.UninstallExe + ",0"
	}

	key := UninstallKeyPath(info.AppID)
	uninstallCmd := fmt.Sprintf(`"%s" --uninstall`, info.UninstallExe)
	quietCmd := fmt.Sprintf(`"%s" --uninstall --silent`, info.UninstallExe)

	strs := []struct{ name, val string }{
		{"DisplayName", info.DisplayName},
		{"DisplayVersion", info.DisplayVersion},
		{"Publisher", info.Publisher},
		{"InstallLocation", info.InstallLocation},
		{"UninstallString", uninstallCmd},
		{"QuietUninstallString", quietCmd},
		{"DisplayIcon", info.DisplayIcon},
	}
	for _, kv := range strs {
		if kv.val == "" && kv.name == "DisplayVersion" {
			continue
		}
		if err := s.SetString(key, kv.name, kv.val); err != nil {
			return err
		}
	}

	var sizeKiB uint32
	if info.EstimatedBytes > 0 {
		kib := (info.EstimatedBytes + 1023) / 1024
		if kib > int64(^uint32(0)) {
			sizeKiB = ^uint32(0)
		} else {
			sizeKiB = uint32(kib)
		}
	}
	for _, dw := range []struct {
		name string
		val  uint32
	}{
		{"EstimatedSize", sizeKiB},
		{"NoModify", 1},
		{"NoRepair", 1},
	} {
		if err := s.SetDWORD(key, dw.name, dw.val); err != nil {
			return err
		}
	}
	return nil
}

// RemoveUninstall deletes the per-user uninstall entry. Missing keys succeed.
func RemoveUninstall(s Store, appID string) error {
	if s == nil {
		return errors.New("registry: nil store")
	}
	err := s.DeleteTree(UninstallKeyPath(appID))
	if errors.Is(err, ErrNotExist) {
		return nil
	}
	return err
}

// RegisterProtocol writes HKCU\Software\Classes\<scheme> so Windows routes
// rokbot-local:// links to RokBot.exe.
func RegisterProtocol(s Store, info ProtocolInfo) error {
	if s == nil {
		return errors.New("registry: nil store")
	}
	if info.ExePath == "" {
		return errors.New("registry: ExePath is required")
	}
	if info.Description == "" {
		info.Description = "URL:RokBot Protocol"
	}
	base := ProtocolKeyPath(info.Scheme)

	writes := []struct{ subkey, name, val string }{
		{base, "", info.Description},
		{base, "URL Protocol", ""},
		{base + `\DefaultIcon`, "", info.ExePath + ",0"},
		{base + `\shell\open\command`, "", fmt.Sprintf(`"%s" "%%1"`, info.ExePath)},
	}
	for _, w := range writes {
		if err := s.SetString(w.subkey, w.name, w.val); err != nil {
			return err
		}
	}
	return nil
}

// UnregisterProtocol deletes HKCU\Software\Classes\<scheme>. Missing keys succeed.
func UnregisterProtocol(s Store, scheme string) error {
	if s == nil {
		return errors.New("registry: nil store")
	}
	err := s.DeleteTree(ProtocolKeyPath(scheme))
	if errors.Is(err, ErrNotExist) {
		return nil
	}
	return err
}

// FakeStore is an in-memory HKCU store for unit tests.
type FakeStore struct {
	Strings map[string]map[string]string
	DWORDs  map[string]map[string]uint32
	Err     error // optional injected error for SetString/SetDWORD/DeleteTree
}

// NewFakeStore returns an initialized FakeStore.
func NewFakeStore() *FakeStore {
	return &FakeStore{
		Strings: make(map[string]map[string]string),
		DWORDs:  make(map[string]map[string]uint32),
	}
}

func normKey(k string) string { return strings.Trim(k, `\`) }

func (f *FakeStore) SetString(subkey, name, value string) error {
	if f.Err != nil {
		return f.Err
	}
	k := normKey(subkey)
	if f.Strings[k] == nil {
		f.Strings[k] = make(map[string]string)
	}
	f.Strings[k][name] = value
	return nil
}

func (f *FakeStore) SetDWORD(subkey, name string, value uint32) error {
	if f.Err != nil {
		return f.Err
	}
	k := normKey(subkey)
	if f.DWORDs[k] == nil {
		f.DWORDs[k] = make(map[string]uint32)
	}
	f.DWORDs[k][name] = value
	return nil
}

func (f *FakeStore) DeleteTree(subkey string) error {
	if f.Err != nil {
		return f.Err
	}
	prefix := strings.ToLower(normKey(subkey))
	found := false
	for k := range f.Strings {
		lk := strings.ToLower(k)
		if lk == prefix || strings.HasPrefix(lk, prefix+`\`) {
			delete(f.Strings, k)
			found = true
		}
	}
	for k := range f.DWORDs {
		lk := strings.ToLower(k)
		if lk == prefix || strings.HasPrefix(lk, prefix+`\`) {
			delete(f.DWORDs, k)
			found = true
		}
	}
	if !found {
		return ErrNotExist
	}
	return nil
}
