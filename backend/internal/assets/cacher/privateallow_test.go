package cacher

import (
	"context"
	"errors"
	"net"
	"testing"
)

func TestParsePrivateAllowlistRejects(t *testing.T) {
	for _, raw := range []string{
		"127.0.0.1", "169.254.169.254", "8.8.8.8", "::1", "fe80::1",
		"0.0.0.0/0", "10.0.0.0/7", "169.254.0.0/16", "::ffff:10.0.0.0/104", "10.0.0.0/33",
		"https://intranet.corp.example", "intranet.corp.example/static", "intranet.corp.example:8443",
		"*", "*.", "a.*.corp.example", "*corp.example", "corp..example", "user@corp.example",
	} {
		if _, err := parsePrivateAllowlist(raw); err == nil {
			t.Errorf("%q must be rejected", raw)
		}
	}
}

func TestPrivateAllowlistPermits(t *testing.T) {
	list, err := parsePrivateAllowlist(" Intranet.Corp.example , *.static.corp.example., 10.20.30.40, 192.168.5.0/24, fd12:3456::/32 ,")
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		host, ip string
		want     bool
	}{
		{"intranet.corp.example", "10.1.1.1", true},
		{"INTRANET.corp.example.", "172.16.0.9", true},
		{"intranet.corp.example", "100.64.0.1", true},
		{"a.static.corp.example", "10.1.1.1", true},
		{"a.b.static.corp.example", "10.1.1.1", true},
		{"evil.example", "10.20.30.40", true},
		{"evil.example", "192.168.5.77", true},
		{"evil.example", "fd12:3456::1", true},
		{"evil.example", "::ffff:10.20.30.40", true},

		{"static.corp.example", "10.1.1.1", false},
		{"evilstatic.corp.example", "10.1.1.1", false},
		{"intranet.corp.example.evil.example", "10.1.1.1", false},
		{"other.corp.example", "10.1.1.1", false},
		{"evil.example", "10.20.30.41", false},
		{"evil.example", "192.168.6.1", false},
		{"evil.example", "fd12:3457::1", false},

		{"intranet.corp.example", "127.0.0.1", false},
		{"intranet.corp.example", "169.254.169.254", false},
		{"intranet.corp.example", "::1", false},
		{"intranet.corp.example", "fe80::1", false},
		{"intranet.corp.example", "168.63.129.16", false},
		{"a.static.corp.example", "0.0.0.0", false},
	}
	for _, c := range cases {
		if got := list.permits(c.host, net.ParseIP(c.ip)); got != c.want {
			t.Errorf("permits(%q, %s) = %v, want %v", c.host, c.ip, got, c.want)
		}
	}
	if (privateAllowlist{}).permits("intranet.corp.example", net.ParseIP("10.1.1.1")) {
		t.Error("empty allowlist must not permit anything")
	}
}

func TestGuardedDialerHonoursPrivateAllowlist(t *testing.T) {
	saved := lookupIPAddr
	defer func() { lookupIPAddr = saved }()
	resolved := "10.1.1.1"
	lookupIPAddr = func(_ context.Context, _ string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP(resolved)}}, nil
	}
	list, err := parsePrivateAllowlist("*.corp.example, 10.20.30.40")
	if err != nil {
		t.Fatal(err)
	}
	dial := guardedDialer(false, nil, list)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	reaches := func(addr string) bool {
		_, err := dial(ctx, "tcp", addr)
		var blocked *blockedAddrError
		return err != nil && !errors.As(err, &blocked)
	}

	if !reaches("intranet.corp.example:443") {
		t.Error("allowlisted host must reach its private address")
	}
	if reaches("evil.example:443") {
		t.Error("a foreign host pointing at a private address must stay blocked")
	}
	resolved = "127.0.0.1"
	if reaches("intranet.corp.example:443") {
		t.Error("loopback must stay blocked for an allowlisted host")
	}
	resolved = "169.254.169.254"
	if reaches("intranet.corp.example:80") {
		t.Error("link-local must stay blocked for an allowlisted host")
	}
	resolved = "10.20.30.40"
	if !reaches("evil.example:80") || !reaches("10.20.30.40:80") {
		t.Error("allowlisted address must be reachable")
	}
}
