package registry

import (
	"errors"
	"testing"
)

func TestWriteAndRemoveUninstall(t *testing.T) {
	s := NewFakeStore()
	dir := `C:\Users\alice\AppData\Local\Programs\RokBot`
	exe := dir + `\rokbot-setup.exe`
	appExe := dir + `\RokBot.exe`

	err := WriteUninstall(s, UninstallInfo{
		DisplayVersion:  "1.4.0",
		InstallLocation: dir,
		UninstallExe:    exe,
		DisplayIcon:     appExe + ",0",
		EstimatedBytes:  1025, // rounds up to 2 KiB
	})
	if err != nil {
		t.Fatalf("WriteUninstall: %v", err)
	}

	key := `Software\Microsoft\Windows\CurrentVersion\Uninstall\dev.rokbot.app`
	gotStr := s.Strings[key]
	wantStr := map[string]string{
		"DisplayName":          "RokBot",
		"DisplayVersion":       "1.4.0",
		"Publisher":            "RokBot Contributors",
		"InstallLocation":      dir,
		"UninstallString":      `"` + exe + `" --uninstall`,
		"QuietUninstallString": `"` + exe + `" --uninstall --silent`,
		"DisplayIcon":          appExe + ",0",
	}
	for k, w := range wantStr {
		if gotStr[k] != w {
			t.Errorf("string[%q] = %q, want %q", k, gotStr[k], w)
		}
	}

	gotDW := s.DWORDs[key]
	if gotDW["EstimatedSize"] != 2 {
		t.Errorf("EstimatedSize = %d, want 2", gotDW["EstimatedSize"])
	}
	if gotDW["NoModify"] != 1 || gotDW["NoRepair"] != 1 {
		t.Errorf("NoModify/NoRepair = %v", gotDW)
	}

	if err := RemoveUninstall(s, ""); err != nil {
		t.Fatalf("RemoveUninstall: %v", err)
	}
	if _, ok := s.Strings[key]; ok {
		t.Error("uninstall string entries still present after removal")
	}
	if _, ok := s.DWORDs[key]; ok {
		t.Error("uninstall dword entries still present after removal")
	}
	// Idempotent when already missing.
	if err := RemoveUninstall(s, ""); err != nil {
		t.Fatalf("second RemoveUninstall: %v", err)
	}
}

func TestWriteUninstallValidation(t *testing.T) {
	s := NewFakeStore()
	if err := WriteUninstall(nil, UninstallInfo{}); err == nil {
		t.Error("want error for nil store")
	}
	if err := WriteUninstall(s, UninstallInfo{UninstallExe: "x"}); err == nil {
		t.Error("want error for missing InstallLocation")
	}
	if err := WriteUninstall(s, UninstallInfo{InstallLocation: "x"}); err == nil {
		t.Error("want error for missing UninstallExe")
	}
	s.Err = errors.New("boom")
	if err := WriteUninstall(s, UninstallInfo{InstallLocation: "d", UninstallExe: "e"}); err == nil {
		t.Error("want propagated store error")
	}
}

func TestRegisterAndUnregisterProtocol(t *testing.T) {
	s := NewFakeStore()
	exe := `C:\Users\alice\AppData\Local\Programs\RokBot\RokBot.exe`
	if err := RegisterProtocol(s, ProtocolInfo{ExePath: exe}); err != nil {
		t.Fatalf("RegisterProtocol: %v", err)
	}

	base := `Software\Classes\rokbot-local`
	if s.Strings[base][""] != "URL:RokBot Protocol" {
		t.Errorf("protocol default = %q", s.Strings[base][""])
	}
	if v, ok := s.Strings[base]["URL Protocol"]; !ok || v != "" {
		t.Errorf("URL Protocol = %q (ok=%v)", v, ok)
	}
	if s.Strings[base+`\DefaultIcon`][""] != exe+",0" {
		t.Errorf("DefaultIcon = %q", s.Strings[base+`\DefaultIcon`][""])
	}
	if s.Strings[base+`\shell\open\command`][""] != `"`+exe+`" "%1"` {
		t.Errorf("command = %q", s.Strings[base+`\shell\open\command`][""])
	}

	if err := UnregisterProtocol(s, ""); err != nil {
		t.Fatalf("UnregisterProtocol: %v", err)
	}
	if len(s.Strings) != 0 {
		t.Errorf("expected all subkeys deleted, remaining = %v", s.Strings)
	}
	// Missing key is not an error.
	if err := UnregisterProtocol(s, ""); err != nil {
		t.Fatalf("second UnregisterProtocol: %v", err)
	}
}
