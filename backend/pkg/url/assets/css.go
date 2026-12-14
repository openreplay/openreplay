package assets

import (
	"strings"
)

const maxCSSURLs = 50_000

// each url() may parse and copy the untrusted base url, so the rewrite is budgeted relative to the css size
const (
	cssRewriteBudgetFactor = 32
	cssRewriteBudgetMin    = 64 << 10
)

const pseudoPrefix = ".-openreplay-"

type cssScan struct {
	refs    [][2]int // bounds of every url the css references
	pseudos []int    // positions of the ':' of every :hover / :focus in a selector
}

const (
	preludeNone = iota
	preludePlain
	preludeImport
)

var cssSpecial = func() (t [256]bool) {
	for _, c := range []byte("\\/\"'@;{}():uUiI") {
		t[c] = true
	}
	return t
}()

func isIdentByte(c byte) bool {
	return 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9' || c == '_' || c == '-' || c >= 0x80
}

func isCSSSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f'
}

func stringEnd(css string, start int, quote byte) (end int, clean bool) {
	clean = true
	for i := start; i < len(css); i++ {
		switch css[i] {
		case quote:
			return i, clean
		case '\n':
			return i, false
		case '\\':
			clean = false
			i++
		}
	}
	return len(css), false
}

func scanCSS(css string, refLimit int) cssScan {
	var s cssScan
	addRef := func(start, end int) {
		if start < end && len(s.refs) < refLimit {
			s.refs = append(s.refs, [2]int{start, end})
		}
	}
	wantPseudos := strings.Contains(css, ":hover") || strings.Contains(css, ":focus")
	prelude := preludeNone
	selectorStart := 0
	importURLPending := false
	imageSetDepth := 0
	n := len(css)
	for i := 0; i < n; {
		c := css[i]
		if !cssSpecial[c] {
			i++
			continue
		}
		switch c {
		case '\\':
			i += 2
		case '/':
			if i+1 < n && css[i+1] == '*' {
				end := strings.Index(css[i+2:], "*/")
				if end < 0 {
					end = n
				}
				i += end + 4
			} else {
				i++
			}
		case '"', '\'':
			end, clean := stringEnd(css, i+1, c)
			if clean && (importURLPending || imageSetDepth == 1) {
				addRef(i+1, end)
			}
			importURLPending = false
			i = end + 1
		case '@':
			j := i + 1
			for j < n && isIdentByte(css[j]) {
				j++
			}
			switch name := css[i+1 : j]; {
			case strings.EqualFold(name, "import"):
				prelude, importURLPending = preludeImport, true
			case strings.EqualFold(name, "media"), strings.EqualFold(name, "custom-media"):
				prelude, importURLPending = preludePlain, false
			}
			i = j
		case ';', '{', '}':
			if c == '{' {
				selectorStart = len(s.pseudos)
			}
			s.pseudos = s.pseudos[:selectorStart]
			prelude, importURLPending, imageSetDepth = preludeNone, false, 0
			i++
		case '(':
			if imageSetDepth > 0 {
				imageSetDepth++
			}
			i++
		case ')':
			if imageSetDepth > 0 {
				imageSetDepth--
			}
			i++
		case ':':
			if wantPseudos && prelude == preludeNone &&
				(strings.HasPrefix(css[i+1:], "hover") || strings.HasPrefix(css[i+1:], "focus")) {
				s.pseudos = append(s.pseudos, i)
				i += 6
			} else {
				i++
			}
		case 'u', 'U':
			if i+4 <= n && css[i+3] == '(' && css[i+1]|0x20 == 'r' && css[i+2]|0x20 == 'l' &&
				(i == 0 || !isIdentByte(css[i-1])) {
				importURLPending = false
				i = scanURLFunc(css, i+4, addRef)
			} else {
				i++
			}
		case 'i', 'I':
			if imageSetDepth == 0 && i+10 <= n && css[i+9] == '(' && strings.EqualFold(css[i:i+9], "image-set") {
				imageSetDepth = 1
				i += 10
			} else {
				i++
			}
		}
	}
	s.pseudos = s.pseudos[:selectorStart]
	return s
}

func scanURLFunc(css string, start int, addRef func(start, end int)) int {
	n := len(css)
	i := start
	for i < n && isCSSSpace(css[i]) {
		i++
	}
	if i < n && (css[i] == '"' || css[i] == '\'') {
		end, clean := stringEnd(css, i+1, css[i])
		if clean {
			addRef(i+1, end)
		}
		if end >= n {
			return n
		}
		closing := strings.IndexByte(css[end+1:], ')')
		if closing < 0 {
			return n
		}
		return end + closing + 2
	}
	end, clean := i, true
	for end < n && css[end] != ')' {
		if css[end] == '\\' {
			clean = false
			end++
		}
		end++
	}
	if end > n {
		end = n
	}
	if clean {
		last := end
		for last > i && isCSSSpace(css[last-1]) {
			last--
		}
		addRef(i, last)
	}
	return end + 1
}

func unlimited(int) bool { return true }

func applyEdits(css string, refs [][2]int, replacements []string, pseudos []int, grow func(n int) bool) (string, bool) {
	if len(refs) == 0 && len(pseudos) == 0 {
		return css, true
	}
	size := len(css) + len(pseudos)*len(pseudoPrefix)
	for i, ref := range refs {
		size += len(replacements[i]) - (ref[1] - ref[0])
	}
	if !grow(size) {
		return css, false
	}
	var b strings.Builder
	b.Grow(size)
	last, r, p := 0, 0, 0
	for r < len(refs) || p < len(pseudos) {
		if p == len(pseudos) || (r < len(refs) && refs[r][0] < pseudos[p]) {
			b.WriteString(css[last:refs[r][0]])
			b.WriteString(replacements[r])
			last = refs[r][1]
			r++
		} else {
			b.WriteString(css[last:pseudos[p]])
			b.WriteString(pseudoPrefix)
			last = pseudos[p] + 1
			p++
		}
	}
	b.WriteString(css[last:])
	return b.String(), true
}

func rewritePseudoclasses(css string) string {
	out, _ := applyEdits(css, nil, nil, scanCSS(css, 0).pseudos, unlimited)
	return out
}

func rewriteCSS(baseURL string, css string, prepare func(targets []target), rewrite func(t target) string, grow func(n int) bool) (string, bool) {
	scan := scanCSS(css, maxCSSURLs)
	if len(scan.refs) == 0 {
		return applyEdits(css, nil, nil, scan.pseudos, grow)
	}
	base := parseBase(baseURL)
	budget := max(cssRewriteBudgetMin, cssRewriteBudgetFactor*len(css))

	targets := make([]target, len(scan.refs))
	resolveBudget := budget
	for i, ref := range scan.refs {
		targets[i] = resolve(base, css[ref[0]:ref[1]])
		resolveBudget -= max(len(baseURL), len(targets[i].url))
		if resolveBudget < 0 {
			return applyEdits(css, nil, nil, scan.pseudos, grow)
		}
		if t := targets[i]; t.allocated && !grow(len(t.url)+len(t.fragment)) {
			return css, false
		}
	}
	if prepare != nil {
		prepare(targets)
	}
	replacements := make([]string, len(targets))
	for i, t := range targets {
		replacements[i] = rewrite(t)
		budget -= len(replacements[i])
		if budget < 0 {
			return applyEdits(css, nil, nil, scan.pseudos, grow)
		}
		if r := replacements[i]; r != t.url && !grow(len(r)) {
			return css, false
		}
	}
	return applyEdits(css, scan.refs, replacements, scan.pseudos, grow)
}

func ResolveCSS(baseURL string, css string) string {
	out, _ := rewriteCSS(baseURL, css, nil, func(t target) string { return t.url + t.fragment }, unlimited)
	return out
}

func (r *Rewriter) RewriteCSSAndExtract(sessionID uint64, baseURL string, css string, grow func(n int) bool) (string, []string, bool) {
	if grow == nil {
		grow = unlimited
	}
	var cacheURLs []string
	var hashes map[string]string
	out, ok := rewriteCSS(baseURL, css, func(targets []target) {
		for _, t := range targets {
			if t.cachable {
				cacheURLs = append(cacheURLs, t.url)
			}
		}
		if r.scheme == KeySchemeHash && r.resolver != nil && len(cacheURLs) > 0 {
			hashes = r.resolver.LookupMany(cacheURLs)
		}
	}, func(t target) string {
		return r.rewrite(sessionID, t, hashes)
	}, grow)
	if !ok {
		return css, nil, false
	}
	return out, cacheURLs, true
}
