// Command make-payload packs electron-builder's win-unpacked directory into
// a reproducible zip with an optional rokbot-payload.json manifest.
package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"dev.rokbot/installer-win/internal/payload"
)

func main() {
	src := flag.String("src", "", "path to electron-builder win-unpacked directory (required)")
	out := flag.String("out", filepath.Join("internal", "payload", "payload", "app.zip"), "output zip path")
	version := flag.String("version", "", "app version written into rokbot-payload.json")
	exe := flag.String("exe", payload.DefaultExe, "main executable relative to src")
	flag.Parse()

	if *src == "" {
		fmt.Fprintln(os.Stderr, "make-payload: -src is required")
		flag.Usage()
		os.Exit(2)
	}
	if err := os.MkdirAll(filepath.Dir(*out), 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "make-payload: %v\n", err)
		os.Exit(1)
	}
	f, err := os.Create(*out)
	if err != nil {
		fmt.Fprintf(os.Stderr, "make-payload: %v\n", err)
		os.Exit(1)
	}
	err = payload.WriteZip(f, *src, &payload.Manifest{
		Version: *version,
		Exe:     *exe,
	})
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(*out)
		fmt.Fprintf(os.Stderr, "make-payload: %v\n", err)
		os.Exit(1)
	}
}
