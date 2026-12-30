package core

import (
	"testing"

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
