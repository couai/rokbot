This directory is embedded into the installer binary via `//go:embed payload/*`.

To build an installer with a bundled app, place the app payload here as
`app.zip` (see the top-level installer-win README, "Building a payload").
The zip is git-ignored; only this placeholder README is tracked.

When `app.zip` is absent the installer requires `--payload <zip>` at runtime.
