// Command rokbot-setup is the per-user Windows installer and uninstaller for RokBot.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"dev.rokbot/installer-win/internal/install"
	"dev.rokbot/installer-win/internal/payload"
	"dev.rokbot/installer-win/internal/registry"
	"dev.rokbot/installer-win/internal/uninstall"
)

// Version is overridden at build time via -ldflags "-X main.Version=x.y.z".
var Version = "0.0.0-dev"

type config struct {
	Silent            bool
	Dir               string
	NoDesktopShortcut bool
	Launch            bool
	Uninstall         bool
	Version           bool
	PayloadPath       string
}

func parseArgs(args []string, stderr io.Writer) (config, error) {
	var cfg config
	fs := flag.NewFlagSet("rokbot-setup", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.BoolVar(&cfg.Silent, "silent", false, "suppress progress output")
	fs.StringVar(&cfg.Dir, "dir", "", `install/uninstall directory (default %LOCALAPPDATA%\Programs\RokBot)`)
	fs.BoolVar(&cfg.NoDesktopShortcut, "no-desktop-shortcut", false, "do not create a Desktop shortcut")
	fs.BoolVar(&cfg.Launch, "launch", false, "launch RokBot after installation completes")
	fs.BoolVar(&cfg.Uninstall, "uninstall", false, "uninstall RokBot")
	fs.BoolVar(&cfg.Version, "version", false, "print installer version and exit")
	fs.StringVar(&cfg.PayloadPath, "payload", "", "path to app payload zip (overrides embedded payload)")
	if err := fs.Parse(args); err != nil {
		return cfg, err
	}
	if fs.NArg() > 0 {
		return cfg, fmt.Errorf("unexpected positional arguments: %s", strings.Join(fs.Args(), " "))
	}
	return cfg, nil
}

type deps struct {
	Stdout io.Writer
	Stderr io.Writer
	InstallFn   func(install.Options) (install.Result, error)
	UninstallFn func(uninstall.Options) (uninstall.Result, error)
}

func run(args []string, d deps) int {
	if d.Stdout == nil {
		d.Stdout = os.Stdout
	}
	if d.Stderr == nil {
		d.Stderr = os.Stderr
	}
	if d.InstallFn == nil {
		d.InstallFn = install.Install
	}
	if d.UninstallFn == nil {
		d.UninstallFn = uninstall.Uninstall
	}

	cfg, err := parseArgs(args, d.Stderr)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	if cfg.Version {
		fmt.Fprintf(d.Stdout, "%s %s (%s)\n", registry.ProductName, Version, registry.AppID)
		return 0
	}

	if cfg.Uninstall {
		res, err := d.UninstallFn(uninstall.Options{
			TargetDir: cfg.Dir,
			Silent:    cfg.Silent,
		})
		if err != nil {
			fmt.Fprintf(d.Stderr, "uninstall failed: %v\n", err)
			return 1
		}
		if !cfg.Silent && !res.Relocated {
			fmt.Fprintf(d.Stdout, "Uninstalled %s from %s\n", registry.ProductName, res.InstallDir)
		}
		return 0
	}

	var p *payload.Payload
	if cfg.PayloadPath != "" {
		p, err = payload.Open(cfg.PayloadPath)
	} else {
		p, err = payload.Embedded()
	}
	if err != nil {
		fmt.Fprintf(d.Stderr, "payload error: %v\n", err)
		return 1
	}
	defer p.Close()

	ver := p.Manifest.Version
	if ver == "" && Version != "0.0.0-dev" {
		ver = Version
	}

	res, err := d.InstallFn(install.Options{
		Payload:           p,
		TargetDir:         cfg.Dir,
		Version:           ver,
		NoDesktopShortcut: cfg.NoDesktopShortcut,
		Launch:            cfg.Launch,
	})
	if err != nil {
		fmt.Fprintf(d.Stderr, "install failed: %v\n", err)
		return 1
	}
	if !cfg.Silent {
		fmt.Fprintf(d.Stdout, "Installed %s %s to %s (%d files)\n",
			registry.ProductName, res.Version, res.InstallDir, res.Stats.Files)
	}
	return 0
}

func main() {
	os.Exit(run(os.Args[1:], deps{}))
}
