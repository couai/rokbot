package shortcut

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestPSQuoteAndScriptEscaping(t *testing.T) {
	if got := PSQuote(`C:\O'Reilly\RokBot.exe`); got != `'C:\O''Reilly\RokBot.exe'` {
		t.Fatalf("PSQuote = %s", got)
	}
	script, err := BuildPowerShellScript(Spec{
		Path:         `C:\Users\bob\Desktop\RokBot.lnk`,
		Target:       `C:\Users\O'Bob\AppData\Local\Programs\RokBot\RokBot.exe`,
		Args:         `--from "shortcut" $notExpanded`,
		IconLocation: `C:\Users\O'Bob\AppData\Local\Programs\RokBot\RokBot.exe,0`,
		Description:  `RokBot Desktop`,
	})
	if err != nil {
		t.Fatalf("BuildPowerShellScript: %v", err)
	}
	if !strings.Contains(script, `'C:\Users\O''Bob\AppData\Local\Programs\RokBot\RokBot.exe'`) {
		t.Errorf("single quote was not escaped in script: %s", script)
	}
	if !strings.Contains(script, `'--from "shortcut" $notExpanded'`) {
		t.Errorf("args were not single-quoted: %s", script)
	}
	if !strings.Contains(script, `$sc.Save()`) {
		t.Errorf("missing Save() call: %s", script)
	}
}

func TestSpecRejectsControlChars(t *testing.T) {
	for _, bad := range []Spec{
		{Path: "", Target: "a.exe"},
		{Path: "a.lnk", Target: ""},
		{Path: "a.lnk", Target: "a.exe\n; calc.exe"},
		{Path: "a.lnk", Target: "a.exe", Description: "bad\rline"},
		{Path: "a.lnk", Target: "a.exe", Args: "bad\x00arg"},
	} {
		if _, err := BuildPowerShellScript(bad); err == nil {
			t.Errorf("expected error for %+v", bad)
		}
	}
}

func TestDirsAndFakeManager(t *testing.T) {
	env := map[string]string{
		"APPDATA":     `C:\Users\alice\AppData\Roaming`,
		"USERPROFILE": `C:\Users\alice`,
	}
	dirs := DirsFromEnv(func(k string) string { return env[k] })
	if want := filepath.Join(env["APPDATA"], "Microsoft", "Windows", "Start Menu", "Programs"); dirs.StartMenu != want {
		t.Errorf("StartMenu = %q, want %q", dirs.StartMenu, want)
	}
	if want := filepath.Join(env["USERPROFILE"], "Desktop"); dirs.Desktop != want {
		t.Errorf("Desktop = %q, want %q", dirs.Desktop, want)
	}

	if got := dirs.InstallTargets(false); len(got) != 1 {
		t.Errorf("InstallTargets(false) = %v, want 1", got)
	}
	if got := dirs.InstallTargets(true); len(got) != 2 {
		t.Errorf("InstallTargets(true) = %v, want 2", got)
	}

	fm := NewFakeManager()
	for _, p := range dirs.InstallTargets(true) {
		if err := fm.Create(Spec{Path: p, Target: `C:\RokBot\RokBot.exe`}); err != nil {
			t.Fatal(err)
		}
	}
	if len(fm.Created) != 2 {
		t.Fatalf("Created = %d, want 2", len(fm.Created))
	}
	for _, p := range dirs.InstallTargets(true) {
		if err := fm.Remove(p); err != nil {
			t.Fatal(err)
		}
	}
	if len(fm.Created) != 0 || len(fm.Removed) != 2 {
		t.Errorf("after remove: created=%v removed=%v", fm.Created, fm.Removed)
	}
}
