package cacher

import (
	"fmt"
	"net"
	"strings"

	"golang.org/x/net/idna"
)

// Only these ranges can be exempted: loopback, link-local (cloud metadata) and the rest of blockedNets stay blocked.
var exemptableNets = func() []*net.IPNet {
	cidrs := []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"}
	nets := make([]*net.IPNet, 0, len(cidrs))
	for _, c := range cidrs {
		_, n, err := net.ParseCIDR(c)
		if err != nil {
			panic(err)
		}
		nets = append(nets, n)
	}
	return nets
}()

type privateAllowlist struct {
	hosts    map[string]struct{}
	suffixes []string
	nets     []*net.IPNet
}

func parsePrivateAllowlist(raw string) (privateAllowlist, error) {
	list := privateAllowlist{hosts: map[string]struct{}{}}
	for _, item := range strings.Split(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		if n, isNet, err := parseNet(item); isNet {
			if err != nil {
				return privateAllowlist{}, err
			}
			list.nets = append(list.nets, n)
			continue
		}
		name := normalizeHost(strings.TrimPrefix(item, "*."))
		if !isHostname(name) {
			return privateAllowlist{}, fmt.Errorf("invalid entry %q, expected host, *.domain, IP or CIDR", item)
		}
		if strings.HasPrefix(item, "*.") {
			list.suffixes = append(list.suffixes, "."+name)
		} else {
			list.hosts[name] = struct{}{}
		}
	}
	return list, nil
}

func parseNet(item string) (n *net.IPNet, isNet bool, err error) {
	if strings.Contains(item, "/") {
		if _, n, err = net.ParseCIDR(item); err != nil {
			return nil, true, fmt.Errorf("invalid entry %q, expected host, *.domain, IP or CIDR", item)
		}
	} else if ip := net.ParseIP(item); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			n = &net.IPNet{IP: ip4, Mask: net.CIDRMask(32, 32)}
		} else {
			n = &net.IPNet{IP: ip, Mask: net.CIDRMask(128, 128)}
		}
	} else {
		return nil, false, nil
	}
	if !isExemptableNet(n) {
		return nil, true, fmt.Errorf("%q is not inside a private range (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7)", item)
	}
	return n, true, nil
}

func isExemptableNet(n *net.IPNet) bool {
	ones, bits := n.Mask.Size()
	for _, outer := range exemptableNets {
		outerOnes, outerBits := outer.Mask.Size()
		if bits == outerBits && ones >= outerOnes && outer.Contains(n.IP) {
			return true
		}
	}
	return false
}

func isExemptableIP(ip net.IP) bool {
	for _, n := range exemptableNets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

func normalizeHost(host string) string {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if ascii, err := idna.Lookup.ToASCII(host); err == nil {
		host = ascii
	}
	return host
}

func isHostname(name string) bool {
	if name == "" {
		return false
	}
	for _, label := range strings.Split(name, ".") {
		if label == "" {
			return false
		}
		for _, c := range []byte(label) {
			if !('a' <= c && c <= 'z' || '0' <= c && c <= '9' || c == '-' || c == '_') {
				return false
			}
		}
	}
	return true
}

func (l privateAllowlist) permits(host string, ip net.IP) bool {
	if !isExemptableIP(ip) {
		return false
	}
	for _, n := range l.nets {
		if n.Contains(ip) {
			return true
		}
	}
	host = normalizeHost(host)
	if _, ok := l.hosts[host]; ok {
		return true
	}
	for _, suffix := range l.suffixes {
		if len(host) > len(suffix) && strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}
