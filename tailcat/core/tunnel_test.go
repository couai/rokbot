package core

import (
	"bytes"
	"io"
	"testing"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/tailcfg"
)

func TestSanitizeDERPRegionStripsManagedHardcodedIPsWithoutMutatingSource(t *testing.T) {
	src := &tailcfg.DERPRegion{
		RegionID:   302,
		RegionCode: "tc302a",
		RegionName: "tc302a",
		Nodes: []*tailcfg.DERPNode{
			{
				Name:     "tc302a.ipn.dev",
				RegionID: 302,
				HostName: "tc302a.ipn.dev",
				IPv4:     "208.111.39.38",
				IPv6:     "2607:f740:0:3f::720",
			},
		},
	}

	got := sanitizeDERPRegion(src, true)
	if got == nil || len(got.Nodes) != 1 {
		t.Fatalf("unexpected sanitized region: %+v", got)
	}
	if got.Nodes[0].IPv4 != "" || got.Nodes[0].IPv6 != "" {
		t.Fatalf("expected literal IPs stripped, got IPv4=%q IPv6=%q", got.Nodes[0].IPv4, got.Nodes[0].IPv6)
	}
	if got.Nodes[0].HostName != "tc302a.ipn.dev" {
		t.Fatalf("expected HostName preserved, got %q", got.Nodes[0].HostName)
	}
	if src.Nodes[0].IPv4 != "208.111.39.38" || src.Nodes[0].IPv6 != "2607:f740:0:3f::720" {
		t.Fatalf("source region was mutated: IPv4=%q IPv6=%q", src.Nodes[0].IPv4, src.Nodes[0].IPv6)
	}
}

func TestSanitizeDERPRegionPreservesNoneSentinelEmptyHostAndCustomHost(t *testing.T) {
	src := &tailcfg.DERPRegion{
		RegionID: 999,
		Nodes: []*tailcfg.DERPNode{
			{
				Name:     "none-sentinel",
				RegionID: 999,
				HostName: "tc304a.ipn.dev",
				IPv4:     "192.0.2.1",
				IPv6:     "none",
			},
			{
				Name:     "empty-host",
				RegionID: 999,
				HostName: "",
				IPv4:     "192.0.2.2",
				IPv6:     "2001:db8::2",
			},
			{
				Name:     "custom-host",
				RegionID: 999,
				HostName: "derp.internal.example",
				IPv4:     "10.0.0.5",
				IPv6:     "fd00::5",
			},
		},
	}

	got := sanitizeDERPRegion(src, true)
	if got.Nodes[0].IPv4 != "" || got.Nodes[0].IPv6 != "none" {
		t.Fatalf("expected IPv4 cleared and IPv6=none preserved, got %+v", got.Nodes[0])
	}
	if got.Nodes[1].IPv4 != "192.0.2.2" || got.Nodes[1].IPv6 != "2001:db8::2" {
		t.Fatalf("expected empty-hostname IPs preserved, got %+v", got.Nodes[1])
	}
	if got.Nodes[2].IPv4 != "10.0.0.5" || got.Nodes[2].IPv6 != "fd00::5" {
		t.Fatalf("expected custom-hostname IPs preserved, got %+v", got.Nodes[2])
	}
}

func TestSanitizeTailcatAddressForForward(t *testing.T) {
	pk := tailcat.NewPrivateKey()
	origInfo := pk.Public
	origInfo.Region = []*tailcfg.DERPRegion{
		{
			RegionID:   302,
			RegionCode: "tc302a",
			RegionName: "tc302a",
			Nodes: []*tailcfg.DERPNode{
				{
					Name:     "tc302a.ipn.dev",
					RegionID: 302,
					HostName: "tc302a.ipn.dev",
					IPv4:     "208.111.39.38",
					IPv6:     "2607:f740:0:3f::720",
				},
			},
		},
	}
	origAddr := origInfo.Addr()

	origParsed, err := tailcat.ParseAddr(origAddr)
	if err != nil {
		t.Fatalf("ParseAddr(origAddr) failed: %v", err)
	}
	sanitizedAddr := sanitizeTailcatAddressForForward(origAddr)
	parsed, err := tailcat.ParseAddr(sanitizedAddr)
	if err != nil {
		t.Fatalf("ParseAddr failed: %v", err)
	}
	if parsed.ServerPublic != origInfo.ServerPublic || parsed.PresharedKey != origInfo.PresharedKey {
		t.Fatalf("keys changed after sanitization")
	}
	if len(parsed.Region) != 1 || len(parsed.Region[0].Nodes) != 1 {
		t.Fatalf("unexpected region count: %+v", parsed.Region)
	}
	node := parsed.Region[0].Nodes[0]
	if node.HostName != "tc302a.ipn.dev" || node.IPv4 != "" || node.IPv6 != "" {
		t.Fatalf("unexpected sanitized node: %+v", node)
	}
	if node.RegionID != origParsed.Region[0].Nodes[0].RegionID {
		t.Fatalf("expected RegionID=%d preserved, got %d", origParsed.Region[0].Nodes[0].RegionID, node.RegionID)
	}

	// Custom private DERP address must be left untouched.
	customInfo := pk.Public
	customInfo.Region = []*tailcfg.DERPRegion{
		{
			RegionID:   999,
			RegionCode: "custom",
			RegionName: "Custom",
			Nodes: []*tailcfg.DERPNode{
				{
					Name:     "custom",
					RegionID: 999,
					HostName: "derp.internal.example",
					IPv4:     "10.0.0.5",
				},
			},
		},
	}
	customAddr := customInfo.Addr()
	if got := sanitizeTailcatAddressForForward(customAddr); got != customAddr {
		t.Fatalf("expected custom address unchanged")
	}
}

func TestMonitorPollIntervalSpeedsUpWhileRelayed(t *testing.T) {
	if got := monitorPollInterval("ready", "relay", 1); got >= 5*time.Second {
		t.Fatalf("expected fast relay poll on early cycle, got %v", got)
	}
	if got := monitorPollInterval("ready", "direct", 0); got != 10*time.Second {
		t.Fatalf("expected 10s steady poll on direct path, got %v", got)
	}
	if got := monitorPollInterval("ready", "relay", 10); got != 10*time.Second {
		t.Fatalf("expected 10s backoff poll after initial relay cycles, got %v", got)
	}
}

func TestMonitorPollIntervalBoundsUnknownPath(t *testing.T) {
	if got := monitorPollInterval("ready", "unknown", 0); got != 10*time.Second {
		t.Fatalf("expected 10s for unknown cycle 0, got %v", got)
	}
	if got := monitorPollInterval("ready", "unknown", 1); got != 2*time.Second {
		t.Fatalf("expected 2s for unknown cycle 1, got %v", got)
	}
	if got := monitorPollInterval("ready", "unknown", 3); got != 4*time.Second {
		t.Fatalf("expected 4s for unknown cycle 3, got %v", got)
	}
	if got := monitorPollInterval("ready", "unknown", 5); got != 10*time.Second {
		t.Fatalf("expected 10s backoff for unknown cycle 5, got %v", got)
	}
}

type writerToRecorder struct {
	data   []byte
	called bool
}

func (w *writerToRecorder) Read(p []byte) (int, error) {
	return 0, io.EOF
}

func (w *writerToRecorder) WriteTo(dst io.Writer) (int64, error) {
	w.called = true
	n, err := dst.Write(w.data)
	return int64(n), err
}

type readerFromRecorder struct {
	buf    bytes.Buffer
	called bool
}

func (r *readerFromRecorder) Write(p []byte) (int, error) {
	return r.buf.Write(p)
}

func (r *readerFromRecorder) ReadFrom(src io.Reader) (int64, error) {
	r.called = true
	return r.buf.ReadFrom(src)
}

type plainReader struct{ r io.Reader }

func (p plainReader) Read(b []byte) (int, error) { return p.r.Read(b) }

type plainWriter struct{ w io.Writer }

func (p plainWriter) Write(b []byte) (int, error) { return p.w.Write(b) }

func TestCopyBufferedSkipsPoolForWriterToAndReaderFrom(t *testing.T) {
	payload := []byte("tailcat-buffered-copy-test-payload")

	wt := &writerToRecorder{data: payload}
	var dst1 bytes.Buffer
	if n, err := copyBuffered(&dst1, wt); err != nil || n != int64(len(payload)) {
		t.Fatalf("WriterTo copy failed: n=%d err=%v", n, err)
	}
	if !wt.called {
		t.Fatalf("expected WriterTo.WriteTo to be called directly")
	}
	if !bytes.Equal(dst1.Bytes(), payload) {
		t.Fatalf("WriterTo payload mismatch")
	}

	rf := &readerFromRecorder{}
	if n, err := copyBuffered(rf, plainReader{bytes.NewReader(payload)}); err != nil || n != int64(len(payload)) {
		t.Fatalf("ReaderFrom copy failed: n=%d err=%v", n, err)
	}
	if !rf.called {
		t.Fatalf("expected ReaderFrom.ReadFrom to be called directly")
	}
	if !bytes.Equal(rf.buf.Bytes(), payload) {
		t.Fatalf("ReaderFrom payload mismatch")
	}

	var dst3 bytes.Buffer
	if n, err := copyBuffered(plainWriter{&dst3}, plainReader{bytes.NewReader(payload)}); err != nil || n != int64(len(payload)) {
		t.Fatalf("plain pooled copy failed: n=%d err=%v", n, err)
	}
	if !bytes.Equal(dst3.Bytes(), payload) {
		t.Fatalf("plain pooled copy payload mismatch")
	}
}
