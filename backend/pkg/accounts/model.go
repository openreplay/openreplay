package accounts

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const (
	maxNameLength   = 100
	apiKeyLength    = 20
	apiKeyAlphabet  = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	scopeSpotOnly   = 1
	scopeFull       = 2
	settingsModules = "modules"
	settingsWeekend = "weekend"
)

var (
	ErrUserNotFound   = errors.New("current user not found")
	ErrTenantNotFound = errors.New("current tenant not found")
)

var (
	accountNamePattern = regexp.MustCompile(`^[\p{L}\p{M}\p{N}_\s\-'.&@]+$`)
	moduleTypes        = []string{"assist", "notes", "bug-reports", "offline-recordings", "alerts", "assist-stats",
		"recommendations", "feature-flags", "usability-tests"}
)

func normalizeSpaces(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func validateAccountName(field, value string) error {
	if utf8.RuneCountInString(value) > maxNameLength {
		return fmt.Errorf("%s must be at most %d characters", field, maxNameLength)
	}
	if !accountNamePattern.MatchString(value) {
		return fmt.Errorf("%s contains invalid characters. Only letters, numbers, spaces, hyphens, apostrophes, and periods are allowed", field)
	}
	return nil
}

type userInfo struct {
	UserID      uint64         `json:"userId"`
	Email       string         `json:"email"`
	Role        string         `json:"role"`
	Name        string         `json:"name"`
	SuperAdmin  bool           `json:"superAdmin"`
	Admin       bool           `json:"admin"`
	Member      bool           `json:"member"`
	HasPassword bool           `json:"hasPassword"`
	Settings    map[string]any `json:"settings"`
}

func (u *userInfo) setRole(role string) {
	u.Role = role
	u.SuperAdmin = role == "owner"
	u.Admin = role == "admin"
	u.Member = role == "member"
}

func normalizeSettings(settings map[string]any) map[string]any {
	if settings == nil {
		settings = map[string]any{}
	}
	if modules, ok := settings[settingsModules].([]any); !ok || len(modules) == 0 {
		settings[settingsModules] = []any{}
	}
	if !validWeekend(settings[settingsWeekend]) {
		settings[settingsWeekend] = []any{6.0, 0.0}
	}
	return settings
}

func validWeekend(value any) bool {
	days, ok := value.([]any)
	if !ok || len(days) != 2 {
		return false
	}
	var seen [7]bool
	for _, d := range days {
		n, ok := d.(float64)
		if !ok || n != math.Trunc(n) || n < 0 || n > 6 || seen[int(n)] {
			return false
		}
		seen[int(n)] = true
	}
	return true
}

type tenantInfo struct {
	TenantID      uint64  `json:"tenantId"`
	TenantName    string  `json:"tenantName"`
	APIKey        *string `json:"apiKey,omitempty"`
	TenantKey     *string `json:"tenantKey,omitempty"`
	CreatedAt     int64   `json:"createdAt"`
	Edition       string  `json:"edition"`
	VersionNumber string  `json:"versionNumber"`
	OptOut        bool    `json:"optOut"`
	ScopeState    int     `json:"scopeState"`
}

type Account struct {
	userInfo
	userExtra
	tenantInfo
	HasActivePlan  bool  `json:"hasActivePlan"`
	ExpirationDate int64 `json:"expirationDate"`
	SMTP           bool  `json:"smtp"`
	accountExtra
}

type AccountRequest struct {
	Name       *string `json:"name"`
	TenantName *string `json:"tenantName"`
	OptOut     *bool   `json:"optOut"`
}

type ValidationError struct {
	error
}

func (r *AccountRequest) Normalize() error {
	if r.Name != nil {
		name := normalizeSpaces(*r.Name)
		r.Name = &name
	}
	if r.TenantName != nil {
		tenantName := normalizeSpaces(*r.TenantName)
		r.TenantName = &tenantName
	}
	return nil
}

type accountChanges struct {
	renameUser   bool
	renameTenant bool
	changeOptOut bool
}

func (r *AccountRequest) changes(current *AccountInfo, isAdmin bool) (accountChanges, error) {
	c := accountChanges{
		renameUser:   r.Name != nil && *r.Name != "" && *r.Name != current.Name,
		renameTenant: r.TenantName != nil && *r.TenantName != "" && *r.TenantName != current.TenantName,
		changeOptOut: r.OptOut != nil && *r.OptOut != current.OptOut,
	}
	if (c.renameTenant || c.changeOptOut) && !isAdmin {
		return c, ErrUnauthorized
	}
	if c.renameUser {
		if err := validateAccountName("name", *r.Name); err != nil {
			return c, ValidationError{err}
		}
	}
	if c.renameTenant {
		if err := validateAccountName("tenantName", *r.TenantName); err != nil {
			return c, ValidationError{err}
		}
	}
	return c, nil
}

type AccountInfo struct {
	Name       string `json:"name"`
	TenantName string `json:"tenantName"`
	OptOut     bool   `json:"optOut"`
}

type ScopeRequest struct {
	Scope *int `json:"scope"`
}

func (r *ScopeRequest) Value() (int, error) {
	if r.Scope == nil {
		return 0, errors.New("scope is required")
	}
	if *r.Scope != scopeSpotOnly && *r.Scope != scopeFull {
		return 0, errors.New("scope must be 1 or 2")
	}
	return *r.Scope, nil
}

type APIKey struct {
	APIKey string `json:"apiKey"`
}

type WeeklyReport struct {
	WeeklyReport bool `json:"weeklyReport"`
}

type WeeklyReportRequest struct {
	WeeklyReport json.RawMessage `json:"weeklyReport"`
}

func (r *WeeklyReportRequest) Value() (bool, error) {
	if r.WeeklyReport == nil {
		return true, nil
	}
	var enabled *bool
	if err := json.Unmarshal(r.WeeklyReport, &enabled); err != nil || enabled == nil {
		return false, errors.New("weeklyReport must be true or false")
	}
	return *enabled, nil
}

type ModuleRequest struct {
	Module string `json:"module"`
	Status *bool  `json:"status"`
}

func (r *ModuleRequest) Validate() error {
	if !slices.Contains(moduleTypes, r.Module) {
		return fmt.Errorf("module must be one of: %s", strings.Join(moduleTypes, ", "))
	}
	if r.Status == nil {
		return errors.New("status is required")
	}
	return nil
}

type UserSettings struct {
	Settings map[string]any `json:"settings"`
}

type SettingsRequest struct {
	Weekend []int `json:"weekend"`
}

func (r *SettingsRequest) Validate() error {
	if r.Weekend == nil {
		return errors.New("weekend is required")
	}
	if !validWeekend(r.weekend()) {
		return errors.New("weekend must be two different days from 0 (Sunday) to 6 (Saturday)")
	}
	return nil
}

func (r *SettingsRequest) weekend() []any {
	days := make([]any, len(r.Weekend))
	for i, d := range r.Weekend {
		days[i] = float64(d)
	}
	return days
}

func (r *SettingsRequest) apply(settings map[string]any) map[string]any {
	settings = normalizeSettings(settings)
	settings[settingsWeekend] = r.weekend()
	return settings
}

func applyModule(settings map[string]any, module string, status bool) map[string]any {
	settings = normalizeSettings(settings)
	modules := settings[settingsModules].([]any)
	idx := slices.IndexFunc(modules, func(m any) bool { return m == module })
	switch {
	case status && idx < 0:
		modules = append(modules, module)
	case !status && idx >= 0:
		modules = slices.Delete(modules, idx, idx+1)
	}
	settings[settingsModules] = modules
	return settings
}
