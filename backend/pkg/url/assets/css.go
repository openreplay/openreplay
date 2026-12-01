package assets

import (
	"regexp"
	"sort"
	"strings"
)

// TODO: ignore  data: , escaped quotes , spaces between brackets?
var cssURLs = regexp.MustCompile(`url\(("[^"]*"|'[^']*'|[^)]*)\)`)
var cssImports = regexp.MustCompile(`@import "(.*?)"`)

var pseudoClasses = regexp.MustCompile(`(?s)/\*.*?\*/|@(?i:media|custom-media|import)[^{;]*|\\.|:(?:hover|focus)`)

const maxCSSURLs = 50_000

func cssUrlsIndex(css string) [][]int {
	var idxs [][]int
	for _, match := range cssURLs.FindAllStringSubmatchIndex(css, maxCSSURLs) {
		idxs = append(idxs, match[2:])
	}
	for _, match := range cssImports.FindAllStringSubmatchIndex(css, maxCSSURLs) {
		idxs = append(idxs, match[2:])
	}
	sort.Slice(idxs, func(i, j int) bool {
		return idxs[i][0] < idxs[j][0]
	})
	return idxs
}

func unquote(str string) (string, string) {
	str = strings.TrimSpace(str)
	if len(str) <= 2 {
		return str, ""
	}
	if str[0] == '"' && str[len(str)-1] == '"' {
		return str[1 : len(str)-1], "\""
	}
	if str[0] == '\'' && str[len(str)-1] == '\'' {
		return str[1 : len(str)-1], "'"
	}
	return str, ""
}

// each url() may parse and copy the untrusted base url, so the rewrite is budgeted relative to the css size
const (
	cssRewriteBudgetFactor = 32
	cssRewriteBudgetMin    = 64 << 10
)

func rewriteAndCollect(baseURL string, css string, rewrite func(rawurl string) string, collect bool) (string, []string) {
	indexes := cssUrlsIndex(css)
	if len(indexes) == 0 {
		return rewritePseudoclasses(css), nil
	}

	budget := max(cssRewriteBudgetMin, cssRewriteBudgetFactor*len(css))
	var b strings.Builder
	b.Grow(len(css))
	var urls []string
	if collect {
		urls = make([]string, 0, len(indexes))
	}
	last := 0
	for _, idx := range indexes {
		f := idx[0]
		t := idx[1]
		if f < last { // skip overlapping/nested matches
			continue
		}
		rawurl, q := unquote(css[f:t])
		if collect {
			urls = append(urls, rawurl)
		}
		rewritten := rewrite(rawurl)
		budget -= max(len(baseURL), len(rewritten))
		if budget < 0 {
			return rewritePseudoclasses(css), nil
		}
		b.WriteString(css[last:f])
		b.WriteString(q)
		b.WriteString(rewritten)
		b.WriteString(q)
		last = t
	}
	b.WriteString(css[last:])
	return rewritePseudoclasses(b.String()), urls
}

func ResolveCSS(baseURL string, css string) string {
	out, _ := rewriteAndCollect(baseURL, css, func(rawurl string) string {
		return ResolveURL(baseURL, rawurl)
	}, false)
	return out
}

func (r *Rewriter) RewriteCSS(sessionID uint64, baseurl string, css string) string {
	out, _ := rewriteAndCollect(baseurl, css, func(rawurl string) string {
		return r.RewriteURL(sessionID, baseurl, rawurl)
	}, false)
	return out
}

func (r *Rewriter) RewriteCSSAndExtract(sessionID uint64, baseurl string, css string) (string, []string) {
	return rewriteAndCollect(baseurl, css, func(rawurl string) string {
		return r.RewriteURL(sessionID, baseurl, rawurl)
	}, true)
}

func rewritePseudoclasses(css string) string {
	if !strings.Contains(css, ":hover") && !strings.Contains(css, ":focus") {
		return css
	}
	return pseudoClasses.ReplaceAllStringFunc(css, func(m string) string {
		if m[0] != ':' {
			return m
		}
		return ".-openreplay-" + m[1:]
	})
}
