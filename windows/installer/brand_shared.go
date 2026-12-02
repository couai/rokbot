// Package main's installer palette and mark geometry, mirrored for the tests.
//
// brand.go, paint.go and wizard*.go are Windows-only (they call into user32 and
// gdi32), so the node test suite, which runs on any host, cannot import them.
// The values below are the canonical ones: a test parses the Windows files and
// fails when these copies drift.
package main

// InstallerBrandPalette lists the hex colours used by the wizard, by role.
var InstallerBrandPalette = map[string]string{
	"Ink":      "#1b1f29", // chassis, headings, primary button
	"InkSoft":  "#5c6373", // secondary text
	"Sky":      "#38bdf8", // status node, progress fill
	"Mist":     "#edf9fd", // banner top
	"MistLow":  "#d1f1f8", // banner bottom
	"Paper":    "#ffffff", // content background, primary button label
	"Line":     "#e3ecf2", // hairlines and outlined buttons
	"Wash":     "#f5fafd", // progress track
	"Cream":    "#f5f5f4", // the mark's eyes
	"Outline":  "#8b95a8", // chassis rim
	"Disabled": "#9aa3b2", // inactive controls
}

// InstallerBrandWords are the strings the branded surfaces must carry.
var InstallerBrandWords = []string{"RokBot", "Install", "Finish"}

// WindowsAppDisplayName mirrors APP_DISPLAY_NAME in
// windows/patchers/desktop/brand-assets.mjs.
const WindowsAppDisplayName = "RokBot"
