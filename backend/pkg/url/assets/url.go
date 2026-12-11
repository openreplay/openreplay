package assets

import (
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/cespare/xxhash/v2"

	"openreplay/backend/pkg/flakeid"
)

const (
	// KeySchemeDaily — legacy: key = <escaped-url>.<day-of-month>
	KeySchemeDaily = "daily"
	// KeySchemeHash — key = <escaped-url>.<xxhash64(origin body)>
	KeySchemeHash = "hash"
)

const MaxCachePathLen = 1024

func ValidKeyScheme(scheme string) bool {
	return scheme == KeySchemeDaily || scheme == KeySchemeHash
}

func getSessionKey(sessionID uint64) string {
	return strconv.FormatUint(
		uint64(time.UnixMilli(
			int64(flakeid.ExtractTimestamp(sessionID)),
		).Day()),
		10,
	)
}

// target is a reference resolved against its base url.
type target struct {
	url       string
	fragment  string // the fragment is never sent to the origin, so it must not name a separate object
	cachable  bool   // a cachable target keeps the fragment apart
	allocated bool   // url is a new string, not a slice of the input
}

func parseBase(baseurl string) *url.URL {
	if i := strings.IndexByte(baseurl, '#'); i >= 0 {
		baseurl = baseurl[:i]
	}
	base, _ := url.ParseRequestURI(baseurl)
	return base
}

func resolve(base *url.URL, ref string) target {
	ref = strings.Trim(ref, " ")
	if ref == "" || ref[0] == '#' || hasForeignScheme(ref) {
		return target{url: ref}
	}
	u, _ := url.Parse(ref)
	if u == nil {
		return target{url: ref}
	}
	full, allocated := ref, false
	if base != nil {
		u = base.ResolveReference(u)
		full, allocated = u.String(), true
	}
	if !isCachable(u) {
		return target{url: full, allocated: allocated}
	}
	t := target{url: full, cachable: true, allocated: allocated}
	if i := strings.IndexByte(full, '#'); i >= 0 {
		t.url, t.fragment = full[:i], full[i:]
	}
	return t
}

func hasForeignScheme(ref string) bool {
	for i := 0; i < len(ref); i++ {
		c := ref[i]
		switch {
		case 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z':
		case i > 0 && ('0' <= c && c <= '9' || c == '+' || c == '-' || c == '.'):
		case c == ':' && i > 0:
			return !strings.EqualFold(ref[:i], "http") && !strings.EqualFold(ref[:i], "https")
		default:
			return false
		}
	}
	return false
}

func isCachable(u *url.URL) bool {
	if u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	switch strings.ToLower(path.Ext(u.Path)) {
	case ".css", ".woff", ".woff2", ".ttf", ".otf", ".eot",
		".ashx": // ASP .NET
		return true
	}
	return false
}

func ResolveURL(baseurl string, rawurl string) string {
	t := resolve(parseBase(baseurl), rawurl)
	return t.url + t.fragment
}

func getCachePath(rawurl string) string {
	return "/" + strings.ReplaceAll(url.QueryEscape(rawurl), "%", "!") // s3 keys are ok with "!"
}

func getCachePathWithKey(sessionID uint64, rawurl string) string {
	return getCachePath(rawurl) + "." + getSessionKey(sessionID) // Be carefull with slashes
}

func HashBody(body string) string {
	return strconv.FormatUint(xxhash.Sum64String(body), 16)
}

func GetCachePathWithHash(rawurl string, hash string) string {
	return getCachePath(rawurl) + "." + hash
}

func (r *Rewriter) CachePathForAssets(sessionID uint64, rawurl string) string {
	if r.scheme == KeySchemeHash {
		return getCachePath(rawurl)
	}
	return getCachePathWithKey(sessionID, rawurl)
}

func (r *Rewriter) rewritePath(sessionID uint64, fullURL string, hashes map[string]string) string {
	if r.scheme != KeySchemeHash {
		return getCachePathWithKey(sessionID, fullURL)
	}
	hash, ok := hashes[fullURL]
	if hashes == nil && r.resolver != nil {
		hash, ok = r.resolver.Lookup(fullURL)
	}
	if ok {
		return GetCachePathWithHash(fullURL, hash)
	}
	return getCachePath(fullURL) // mapping cold: fall back to the current-version pointer
}

func (r *Rewriter) rewrite(sessionID uint64, t target, hashes map[string]string) string {
	if !t.cachable {
		return t.url
	}
	u := url.URL{
		Path:   r.assetsURL.Path + r.rewritePath(sessionID, t.url, hashes),
		Host:   r.assetsURL.Host,
		Scheme: r.assetsURL.Scheme,
	}
	return u.String() + t.fragment
}

func (r *Rewriter) RewriteURL(sessionID uint64, baseURL string, relativeURL string) (rewritten string, cacheURL string) {
	t := resolve(parseBase(baseURL), relativeURL)
	if !t.cachable {
		return t.url, ""
	}
	return r.rewrite(sessionID, t, nil), t.url
}
