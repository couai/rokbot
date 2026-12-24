package payload

import (
	"archive/zip"
	"bytes"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type entry struct {
	name string
	body string
	mode fs.FileMode // 0 = regular file
}

func makeZip(t *testing.T, entries []entry) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		h := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		if e.mode != 0 {
			h.SetMode(e.mode)
		}
		w, err := zw.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(e.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func open(t *testing.T, entries []entry) *Payload {
	t.Helper()
	p, err := FromBytes(makeZip(t, entries))
	if err != nil {
		t.Fatalf("FromBytes: %v", err)
	}
	return p
}

func TestSafePath(t *testing.T) {
	good := map[string]string{
		"RokBot.exe":                "RokBot.exe",
		"resources/app.asar":        filepath.Join("resources", "app.asar"),
		`locales\en-US.pak`:         filepath.Join("locales", "en-US.pak"),
		"./a/./b":                   filepath.Join("a", "b"),
		"dir/":                      "dir",
		"console.log":               "console.log", // "console" is not "CON"
		"resources/app.asar.unpack": filepath.Join("resources", "app.asar.unpack"),
	}
	for in, want := range good {
		got, err := SafePath(in)
		if err != nil || got != want {
			t.Errorf("SafePath(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	bad := []string{
		"", "../evil.exe", "a/../../evil", `..\evil.exe`, `a\..\..\evil`,
		"/etc/passwd", `\Windows\System32\evil.dll`, `C:\evil.exe`, "C:evil",
		"file.txt:stream", "a/../b", "nul", "CON.txt", "dir/com1", "LPT9.log",
		"..", ".", "a\x00b",
	}
	for _, in := range bad {
		if got, err := SafePath(in); err == nil {
			t.Errorf("SafePath(%q) = %q, want error", in, got)
		}
	}
}

func TestExtractRejectsZipSlip(t *testing.T) {
	for _, name := range []string{"../evil.txt", `..\evil.txt`, "a/../../evil.txt", "/abs.txt", `C:\evil.txt`} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			dest := filepath.Join(root, "dest")
			data := makeZip(t, []entry{{name: "ok.txt", body: "ok"}, {name: name, body: "pwned"}})
			p, err := FromBytes(data)
			if err != nil {
				return // rejected at open time (GODEBUG zipinsecurepath=0) is also fine
			}
			if _, err := p.Extract(dest, DefaultLimits); err == nil {
				t.Fatal("expected zip-slip rejection")
			}
			if _, err := os.Stat(filepath.Join(root, "evil.txt")); !os.IsNotExist(err) {
				t.Fatal("file escaped destination")
			}
			// Validation happens before any write.
			if _, err := os.Stat(filepath.Join(dest, "ok.txt")); !os.IsNotExist(err) {
				t.Fatal("expected nothing extracted when an entry is unsafe")
			}
		})
	}
}

func TestExtractRejectsSymlink(t *testing.T) {
	p := open(t, []entry{{name: "link", body: "/etc/passwd", mode: fs.ModeSymlink | 0o777}})
	if _, err := p.Extract(t.TempDir(), DefaultLimits); err == nil || !strings.Contains(err.Error(), "symlink") {
		t.Fatalf("want symlink rejection, got %v", err)
	}
}

func TestExtractRejectsDuplicates(t *testing.T) {
	p := open(t, []entry{{name: "a.txt", body: "1"}, {name: "a.txt", body: "2"}})
	if _, err := p.Extract(t.TempDir(), DefaultLimits); err == nil {
		t.Fatal("want duplicate rejection")
	}
}

func TestExtractLimits(t *testing.T) {
	big := strings.Repeat("A", 4096)
	entries := []entry{{name: "a.bin", body: big}, {name: "b.bin", body: big}}

	p := open(t, entries)
	if _, err := p.Extract(t.TempDir(), Limits{MaxFileBytes: 1000}); err == nil {
		t.Error("want per-file limit error")
	}
	p = open(t, entries)
	if _, err := p.Extract(t.TempDir(), Limits{MaxTotalBytes: 6000}); err == nil {
		t.Error("want total limit error")
	}
	p = open(t, entries)
	if _, err := p.Extract(t.TempDir(), Limits{MaxFiles: 1}); err == nil {
		t.Error("want file count error")
	}
	p = open(t, entries)
	st, err := p.Extract(t.TempDir(), Limits{MaxFiles: 2, MaxFileBytes: 4096, MaxTotalBytes: 8192})
	if err != nil || st.Files != 2 || st.Bytes != 8192 {
		t.Errorf("exact limits: %+v %v", st, err)
	}
}

func TestExtractLimitIgnoresLyingHeader(t *testing.T) {
	data := makeZip(t, []entry{{name: "bomb.bin", body: strings.Repeat("Z", 10000)}})
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	zr.File[0].UncompressedSize64 = 10 // header lies
	p, err := newPayload(zr, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Extract(t.TempDir(), Limits{MaxFileBytes: 100}); err == nil {
		t.Fatal("want limit error despite lying header")
	}
}

func TestExtractAndManifest(t *testing.T) {
	p := open(t, []entry{
		{name: ManifestName, body: `{"version":"1.2.3","exe":"RokBot.exe"}`},
		{name: "resources/", mode: fs.ModeDir | 0o755},
		{name: "RokBot.exe", body: "MZ"},
		{name: "resources/app.asar", body: "asar"},
		{name: `locales\en-US.pak`, body: "pak"},
	})
	if p.Manifest.Version != "1.2.3" || p.Manifest.Exe != "RokBot.exe" {
		t.Fatalf("manifest = %+v", p.Manifest)
	}
	dest := filepath.Join(t.TempDir(), "out")
	st, err := p.Extract(dest, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	if st.Files != 3 || st.Dirs != 1 || st.Bytes != int64(len("MZ")+len("asar")+len("pak")) {
		t.Errorf("stats = %+v", st)
	}
	for rel, want := range map[string]string{
		"RokBot.exe":                                "MZ",
		filepath.Join("resources", "app.asar"):     "asar",
		filepath.Join("locales", "en-US.pak"):      "pak",
	} {
		b, err := os.ReadFile(filepath.Join(dest, rel))
		if err != nil || string(b) != want {
			t.Errorf("%s = %q, %v", rel, b, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dest, ManifestName)); !os.IsNotExist(err) {
		t.Error("manifest should not be extracted")
	}
}

func TestManifestDefaultsAndValidation(t *testing.T) {
	p := open(t, []entry{{name: "RokBot.exe", body: "MZ"}})
	if p.Manifest.Exe != DefaultExe {
		t.Errorf("default exe = %q", p.Manifest.Exe)
	}
	if _, err := FromBytes(makeZip(t, []entry{{name: ManifestName, body: `{"exe":"../x.exe"}`}})); err == nil {
		t.Error("want error for unsafe manifest exe")
	}
	if _, err := FromBytes(makeZip(t, []entry{{name: ManifestName, body: `{`}})); err == nil {
		t.Error("want error for malformed manifest")
	}
}

func TestWriteZipRoundTrip(t *testing.T) {
	src := t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(src, "resources"), 0o755))
	must(os.WriteFile(filepath.Join(src, "RokBot.exe"), []byte("MZ"), 0o755))
	must(os.WriteFile(filepath.Join(src, "resources", "app.asar"), []byte("asar"), 0o644))

	var a, b bytes.Buffer
	must(WriteZip(&a, src, &Manifest{Version: "9.9.9"}))
	must(WriteZip(&b, src, &Manifest{Version: "9.9.9"}))
	if !bytes.Equal(a.Bytes(), b.Bytes()) {
		t.Error("WriteZip is not reproducible")
	}
	p, err := FromBytes(a.Bytes())
	must(err)
	if p.Manifest.Version != "9.9.9" || p.Manifest.Exe != DefaultExe {
		t.Errorf("manifest = %+v", p.Manifest)
	}
	dest := t.TempDir()
	_, err = p.Extract(dest, DefaultLimits)
	must(err)
	if b, _ := os.ReadFile(filepath.Join(dest, "resources", "app.asar")); string(b) != "asar" {
		t.Errorf("round trip content = %q", b)
	}
}

func TestOpenFromDisk(t *testing.T) {
	f := filepath.Join(t.TempDir(), "app.zip")
	if err := os.WriteFile(f, makeZip(t, []entry{{name: "RokBot.exe", body: "MZ"}}), 0o644); err != nil {
		t.Fatal(err)
	}
	p, err := Open(f)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if got := p.Files(); len(got) != 1 || got[0] != "RokBot.exe" {
		t.Errorf("Files = %v", got)
	}
	if _, err := Open(filepath.Join(t.TempDir(), "missing.zip")); err == nil {
		t.Error("want error for missing file")
	}
}

func TestEmbeddedPlaceholder(t *testing.T) {
	// The repository ships only a README placeholder, so unless a developer has
	// dropped in app.zip, Embedded reports ErrNoPayload.
	if HasEmbedded() {
		t.Skip("real payload embedded")
	}
	if _, err := Embedded(); err != ErrNoPayload {
		t.Fatalf("Embedded() err = %v, want ErrNoPayload", err)
	}
}
