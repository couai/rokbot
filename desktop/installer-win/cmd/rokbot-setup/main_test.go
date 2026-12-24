package main

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"dev.rokbot/installer-win/internal/install"
	"dev.rokbot/installer-win/internal/uninstall"
)

func TestParseArgs(t *testing.T) {
	var errBuf bytes.Buffer
	cfg, err := parseArgs([]string{
		"--silent",
		"--dir", `C:\Apps\RokBot`,
		"--no-desktop-shortcut",
		"--launch",
		"--uninstall",
		"--version",
		"--payload", "app.zip",
	}, &errBuf)
	if err != nil {
		t.Fatalf("parseArgs: %v", err)
	}
	if !cfg.Silent || cfg.Dir != `C:\Apps\RokBot` || !cfg.NoDesktopShortcut ||
		!cfg.Launch || !cfg.Uninstall || !cfg.Version || cfg.PayloadPath != "app.zip" {
		t.Errorf("unexpected config: %+v", cfg)
	}

	if _, err := parseArgs([]string{"extra-arg"}, &errBuf); err == nil {
		t.Error("expected error for positional arg")
	}
	if _, err := parseArgs([]string{"--unknown-flag"}, &errBuf); err == nil {
		t.Error("expected error for unknown flag")
	}
}

func TestRunVersionAndDispatch(t *testing.T) {
	var out, errOut bytes.Buffer
	code := run([]string{"--version"}, deps{Stdout: &out, Stderr: &errOut})
	if code != 0 || !strings.Contains(out.String(), "RokBot") || !strings.Contains(out.String(), "dev.rokbot.app") {
		t.Fatalf("version run: code=%d out=%q err=%q", code, out.String(), errOut.String())
	}

	// Uninstall dispatch
	out.Reset()
	errOut.Reset()
	var gotUninst uninstall.Options
	code = run([]string{"--uninstall", "--silent", "--dir", "/tmp/rb"}, deps{
		Stdout: &out,
		Stderr: &errOut,
		UninstallFn: func(o uninstall.Options) (uninstall.Result, error) {
			gotUninst = o
			return uninstall.Result{InstallDir: o.TargetDir, RemovedDirs: true}, nil
		},
	})
	if code != 0 || !gotUninst.Silent || gotUninst.TargetDir != "/tmp/rb" {
		t.Fatalf("uninstall dispatch: code=%d opts=%+v", code, gotUninst)
	}
	if out.Len() != 0 {
		t.Errorf("expected silent uninstall output, got %q", out.String())
	}

	// Install dispatch with --payload
	zipPath := filepath.Join(t.TempDir(), "payload.zip")
	var zb bytes.Buffer
	zw := zip.NewWriter(&zb)
	w, _ := zw.Create("RokBot.exe")
	_, _ = w.Write([]byte("MZ"))
	_ = zw.Close()
	if err := os.WriteFile(zipPath, zb.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	var gotInst install.Options
	code = run([]string{"--payload", zipPath, "--dir", "/tmp/rb", "--no-desktop-shortcut", "--launch"}, deps{
		Stdout: &out,
		Stderr: &errOut,
		InstallFn: func(o install.Options) (install.Result, error) {
			gotInst = o
			return install.Result{InstallDir: o.TargetDir, Version: "1.2.3"}, nil
		},
	})
	if code != 0 || !gotInst.NoDesktopShortcut || !gotInst.Launch || gotInst.TargetDir != "/tmp/rb" {
		t.Fatalf("install dispatch: code=%d opts=%+v err=%q", code, gotInst, errOut.String())
	}
	if !strings.Contains(out.String(), "Installed RokBot") {
		t.Errorf("expected progress message, got %q", out.String())
	}
}
