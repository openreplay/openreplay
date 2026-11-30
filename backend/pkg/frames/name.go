package frames

import "regexp"

// MaxNameLen keeps "<name>.frames" and "<name>.frames.zst" within a 255-byte path component.
const MaxNameLen = 128

var validName = regexp.MustCompile(`^[0-9]+_[0-9]+(_[0-9]+)?\.[a-z]+(\.frames)?$`)

func IsValidName(name string) bool {
	return len(name) <= MaxNameLen && validName.MatchString(name)
}
