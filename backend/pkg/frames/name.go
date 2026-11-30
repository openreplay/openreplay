package frames

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// MaxNameLen keeps "<name>.frames" and "<name>.frames.zst" within a 255-byte path component.
const MaxNameLen = 128

var validName = regexp.MustCompile(`^[0-9]+_[0-9]+(_[0-9]+)?\.[a-z]+(\.frames)?$`)

func IsValidName(name string) bool {
	return len(name) <= MaxNameLen && validName.MatchString(name)
}

// Example "1771238515501_33.webp" -> ("1771238515501.webp", 33).
func ParseFrameName(name string) (baseName string, ts uint64, err error) {
	ext := filepath.Ext(name)
	trimmed := strings.TrimSuffix(name, ext)
	// Last segment after '_' is the timestamp.
	idx := strings.LastIndex(trimmed, "_")
	if idx < 0 {
		return "", 0, fmt.Errorf("frame name has no underscore: %s", name)
	}
	baseName = trimmed[:idx] + ext
	ts, err = strconv.ParseUint(trimmed[idx+1:], 10, 64)
	if err != nil {
		return "", 0, fmt.Errorf("can't parse timestamp from frame name %s: %w", name, err)
	}
	return baseName, ts, nil
}
