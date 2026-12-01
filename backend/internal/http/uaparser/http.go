package uaparser

import "net/http"

func (parser *UAParser) ParseFromHTTPRequest(r *http.Request) *UA {
	str := r.Header.Get("User-Agent")
	select {
	case parser.slots <- struct{}{}:
		defer func() { <-parser.slots }()
	case <-r.Context().Done():
		return nil
	}
	return parser.Parse(str)
}
