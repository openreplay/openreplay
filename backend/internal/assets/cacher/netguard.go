package cacher

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	pkgurl "openreplay/backend/pkg/url"
)

type blockedAddrError struct {
	addr string
}

func (e *blockedAddrError) Error() string {
	return fmt.Sprintf("blocked address %s", e.addr)
}

type unsupportedSchemeError struct {
	scheme string
}

func (e *unsupportedSchemeError) Error() string {
	return fmt.Sprintf("unsupported scheme %q", e.scheme)
}

func checkScheme(u *url.URL) error {
	if u.Scheme != "http" && u.Scheme != "https" {
		return &unsupportedSchemeError{scheme: u.Scheme}
	}
	return nil
}

var blockedNets = func() []*net.IPNet {
	cidrs := []string{
		"0.0.0.0/8",        // "this" network
		"100.64.0.0/10",    // carrier-grade NAT
		"192.0.0.0/24",     // IETF protocol assignments
		"192.0.2.0/24",     // documentation
		"198.18.0.0/15",    // benchmarking
		"198.51.100.0/24",  // documentation
		"203.0.113.0/24",   // documentation
		"240.0.0.0/4",      // reserved + broadcast
		"168.63.129.16/32", // Azure wireserver
		"::/96",            // IPv4-compatible (deprecated)
		"64:ff9b::/96",     // NAT64
		"64:ff9b:1::/48",   // local-use NAT64
		"2001::/32",        // Teredo (embeds IPv4)
		"2001:db8::/32",    // documentation
		"2002::/16",        // 6to4 (embeds IPv4)
		"fec0::/10",        // deprecated site-local
	}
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

func isBlockedIP(ip net.IP) bool {
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsUnspecified() ||
		ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() || ip.IsMulticast() {
		return true
	}
	for _, n := range blockedNets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// sendDialedHost makes req name the host net/http dials: net/http builds the Host header without IDNA.
func sendDialedHost(req *http.Request) {
	host := req.URL.Hostname()
	if strings.Contains(host, ":") || strings.IndexFunc(host, func(r rune) bool { return r >= utf8.RuneSelf }) < 0 {
		return
	}
	host = pkgurl.ASCIIHost(host)
	if port := req.URL.Port(); port != "" {
		host = net.JoinHostPort(host, port)
	}
	req.URL.Host = host
	req.Host = ""
}

var lookupIPAddr = net.DefaultResolver.LookupIPAddr

const (
	dialTimeout        = 5 * time.Second
	minAddrDialTimeout = 2 * time.Second
)

func guardedDialer(allowPrivate bool, allowlist privateAllowlist) dialFunc {
	dialer := &net.Dialer{
		Timeout:   dialTimeout,
		KeepAlive: 30 * time.Second,
	}
	if allowPrivate {
		return dialer.DialContext
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(ctx, dialTimeout)
		defer cancel()
		ips, err := lookupIPAddr(ctx, host)
		if err != nil {
			return nil, err
		}
		ips = slices.DeleteFunc(ips, func(ip net.IPAddr) bool {
			return isBlockedIP(ip.IP) && !allowlist.permits(host, ip.IP)
		})
		deadline, _ := ctx.Deadline()
		var lastErr error = &blockedAddrError{addr: addr}
		for i, ip := range ips {
			timeout := max(time.Until(deadline)/time.Duration(len(ips)-i), minAddrDialTimeout)
			addrCtx, cancelAddr := context.WithTimeout(ctx, timeout)
			conn, err := dialer.DialContext(addrCtx, network, net.JoinHostPort(ip.IP.String(), port))
			cancelAddr()
			if err == nil {
				return conn, nil
			}
			lastErr = err
			if ctx.Err() != nil {
				break
			}
		}
		return nil, lastErr
	}
}

func (c *cacher) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("stopped after 10 redirects")
	}
	if err := checkScheme(req.URL); err != nil {
		return err
	}
	sendDialedHost(req)
	if !c.origins.allows(req.URL) {
		return &originNotAllowedError{origin: originKey(req.URL)}
	}
	if len(via) > 0 && originKey(req.URL) != originKey(via[0].URL) {
		for k := range c.requestHeaders {
			req.Header.Del(k)
		}
	}
	return nil
}
