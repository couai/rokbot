//go:build windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDirectoryOwnership(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "installation")
	check := func(install, want bool) {
		t.Helper()
		if _, _, err := inspectDirectory(dir, install); (err == nil) != want {
			t.Fatalf("install=%v want=%v error=%v", install, want, err)
		}
	}
	check(true, true)
	check(false, false)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	check(true, true)
	check(false, false)
	put := func(name, data string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put("personal.txt", "keep")
	check(true, false)
	put(exeName, "official")
	check(false, false)
	put(uninstaller, "stub")
	check(true, false)
	if err := os.Mkdir(filepath.Join(dir, "resources"), 0700); err != nil {
		t.Fatal(err)
	}
	put("resources/rokbot-local.patch.json", `{}`)
	check(false, false)
	put("resources/rokbot-local.patch.json", `{"appUserModelId":"dev.rokbot.local"}`)
	check(true, false)
	check(false, false)
	for _, invalid := range []string{".", "", filepath.VolumeName(dir) + `\`} {
		if _, _, err := inspectDirectory(invalid, true); err == nil {
			t.Fatalf("accepted %q", invalid)
		}
	}
	if len(footerMagic) != 16 || footerMagic != "ROKBOT-SETUP-V1\x00" {
		t.Fatalf("unexpected footerMagic: %q (%d)", footerMagic, len(footerMagic))
	}
	if appName != "RokBot" || uninstaller != "Uninstall RokBot.exe" {
		t.Fatalf("unexpected branding constants: appName=%q uninstaller=%q", appName, uninstaller)
	}
}
