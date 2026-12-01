package uaparser

import (
	"os"
	"runtime"
	"strings"
	"unicode/utf8"

	"github.com/ua-parser/uap-go/uaparser"
	"gopkg.in/yaml.v3"
)

const maxUserAgentLen = 512

type UAParser struct {
	p     *uaparser.Parser
	slots chan struct{}
}

func NewUAParser(regexFile string) (*UAParser, error) {
	data, err := os.ReadFile(regexFile)
	if err != nil {
		return nil, err
	}
	var def uaparser.RegexDefinitions
	if err := yaml.Unmarshal(data, &def); err != nil {
		return nil, err
	}
	p, err := uaparser.New(uaparser.WithRegexDefinitions(def))
	if err != nil {
		return nil, err
	}
	return &UAParser{p: p, slots: make(chan struct{}, runtime.GOMAXPROCS(0))}, nil
}

type UA struct {
	OS             string
	OSVersion      string
	Browser        string
	BrowserVersion string
	Device         string
	DeviceType     string
}

func (parser *UAParser) Parse(str string) *UA {
	if str == "" {
		return nil
	}
	if len(str) > maxUserAgentLen {
		n := maxUserAgentLen
		for n > maxUserAgentLen-utf8.UTFMax && !utf8.RuneStart(str[n]) {
			n--
		}
		str = strings.Clone(str[:n])
	}
	data := parser.p.Parse(str)
	if data == nil {
		return nil
	}
	ua := &UA{
		OS:      data.Os.Family,
		Browser: strings.Split(data.UserAgent.Family, "/")[0],
		Device:  data.Device.Family,
	}
	if ua.OS == "" || ua.Browser == "" || ua.Device == "Spider" {
		return nil
	}
	if ua.Device == "Other" || ua.Device == "Mac" {
		ua.Device = ""
	}
	if data.Os.Major != "" {
		ua.OSVersion += data.Os.Major
		if data.Os.Minor != "" {
			ua.OSVersion += "." + data.Os.Minor
			if data.Os.Patch != "" {
				ua.OSVersion += "." + data.Os.Patch
			}
		}
	}
	if data.UserAgent.Major != "" {
		ua.BrowserVersion += data.UserAgent.Major
		if data.UserAgent.Minor != "" {
			ua.BrowserVersion += "." + data.UserAgent.Minor
			if data.UserAgent.Patch != "" {
				ua.BrowserVersion += "." + data.UserAgent.Patch
			}
		}
	}
	switch ua.OS {
	case "Chrome OS", "Fedora", "FreeBSD", "Linux", "Mac OS X", "NetBSD", "Ubuntu", "Windows":
		ua.DeviceType = "desktop"
	case "Android", "BlackBerry OS", "BlackBerry Tablet OS", "iOS", "Windows Phone":
		ua.DeviceType = "mobile"
	default:
		ua.DeviceType = "other"
	}
	return ua
}
