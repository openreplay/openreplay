package url

import (
	"unicode/utf8"

	"golang.org/x/net/idna"
)

// ASCIIHost is the host as net/http dials it (IDNA for non-ASCII), ASCII-lowercased; strings.ToLower names a different host for e.g. U+0130.
func ASCIIHost(host string) string {
	for i := 0; i < len(host); i++ {
		if host[i] >= utf8.RuneSelf {
			if ascii, err := idna.Lookup.ToASCII(host); err == nil {
				host = ascii
			}
			break
		}
	}
	b := []byte(host)
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + 'a' - 'A'
		}
	}
	return string(b)
}
