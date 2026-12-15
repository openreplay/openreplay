package audits

import (
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
)

// ReportType is the question an audit answers. It is stored on the audit row
// and decides which report the agent produces: which measured sections it
// carries and which one opens it. The catalogue is mirrored by the audit-report
// job (ee/audits/audits/engine/report_types.py), which reads the type from this row.
type ReportType string

const (
	TypeHealth      ReportType = "health"
	TypeFlow        ReportType = "flow"
	TypePage        ReportType = "page"
	TypeUIUX        ReportType = "uiux"
	TypeReliability ReportType = "reliability"
	TypeSpeed       ReportType = "speed"
	TypeAcquisition ReportType = "acquisition"
	TypeAdoption    ReportType = "adoption"
	TypePaths       ReportType = "paths"
	TypeSegment     ReportType = "segment"
	TypeAccount     ReportType = "account"
	TypeRelease     ReportType = "release"
	// TypeAnalytics is built from sections; it uses AI only when an AI section is
	// chosen. It is only used when chosen: InferReportType never returns it.
	TypeAnalytics ReportType = "analytics"
)

// ReportTypeInfo describes one type for the New audit modal. Needs names the
// TypeInputs fields the type cannot run without.
type ReportTypeInfo struct {
	Key      ReportType `json:"key"`
	Title    string     `json:"title"`
	Question string     `json:"question"`
	Needs    []string   `json:"needs,omitempty"`
	// Sections is the type's preset of report sections (Analytics only).
	Sections []string `json:"sections,omitempty"`
}

// ReportTypes is the catalogue in display order.
var ReportTypes = []ReportTypeInfo{
	{TypeHealth, "Monthly health check", "What are the biggest problems right now?", nil, nil},
	{TypeFlow, "Flow", "Where do people drop out of this flow, and why?", []string{"steps"}, nil},
	{TypePage, "Page or feature", "Is this page or feature easy to use?", nil, nil},
	{TypeUIUX, "UI/UX review", "Which screens and controls cause trouble?", nil, nil},
	{TypeReliability, "Errors and reliability", "Which failures hurt users most, and what did they do next?", nil, nil},
	{TypeSpeed, "Speed and performance", "Which slow pages cost us users?", nil, nil},
	{TypeAcquisition, "Acquisition and campaign", "Which sources bring engaged visitors, and where do the others leave?", nil, nil},
	{TypeAdoption, "Feature adoption", "Who uses each feature, and who never finds it?", nil, nil},
	{TypePaths, "Paths to success", "What do people who succeed do differently from those who leave?", []string{"goal"}, nil},
	{TypeSegment, "Segment", "How is it going for this group compared with everyone else?", nil, nil},
	{TypeAccount, "Customer account", "How is this customer's team doing?", nil, nil},
	{TypeRelease, "Release before and after", "Did things get better or worse after the change?", []string{"compare"}, nil},
	{TypeAnalytics, "Analytics report", "How are traffic, product use, errors and frustration doing, and what changed?", nil, analyticsSections()},
}

// ReportSectionInfo is one building block of a sectioned report. Kind is "data"
// (counted exactly, no AI) or "ai" (written by a model from a sample of
// sessions); Compare says the section shows the change against the
// previous period.
type ReportSectionInfo struct {
	Key     string `json:"key"`
	Group   string `json:"group"`
	Title   string `json:"title"`
	Kind    string `json:"kind"`
	Compare bool   `json:"compare"`
}

// ReportSections and ReportSectionGroups are mirrored by
// ee/audits/audits/engine/sections/registry.py; keep the keys identical.
var ReportSections = []ReportSectionInfo{
	{"web.numbers", "web", "Numbers", "data", true},
	{"web.tops", "web", "Tops", "data", false},
	{"product.tops", "usage", "Tops", "data", false},
	{"product.features", "usage", "Features", "data", false},
	{"errors.numbers", "errors", "Numbers", "data", true},
	{"errors.tops", "errors", "Tops", "data", false},
	{"errors.vitals", "errors", "Web Vitals", "data", true},
	{"adoption.features", "retention", "Feature audit", "data", false},
	{"adoption.retention", "retention", "Retention", "data", true},
	{"ux.numbers", "ux", "Numbers", "data", true},
	{"ux.frustrations", "ux", "Encountered frustrations", "data", false},
	{"ux.quickwins", "ux", "Quick wins", "ai", false},
	{"journeys.overview", "journeys", "Overview", "ai", false},
	{"journeys.popular", "journeys", "Popular journeys", "ai", false},
	{"journeys.actions", "journeys", "Common actions", "ai", false},
	{"journeys.issues", "journeys", "Most impactful issues", "data", false},
}

// ReportSectionGroups are the report's chapters in report order. Features and
// retention come before UX and frustrations.
var ReportSectionGroups = []struct{ Key, Title string }{
	{"web", "Web analytics"},
	{"usage", "Product usage"},
	{"errors", "Errors and performance"},
	{"retention", "Features and retention"},
	{"ux", "UX and frustrations"},
	{"journeys", "Issues and journeys"},
}

// chapterSections maps a chapter to the sections it expands to: base always,
// ai only for a project with AI access. Without AI the UX chapter is its
// numbers alone, and the journeys chapter is not available at all.
var chapterSections = map[string]struct{ base, ai []string }{
	"web":       {[]string{"web.numbers", "web.tops"}, nil},
	"usage":     {[]string{"product.tops", "product.features"}, nil},
	"errors":    {[]string{"errors.numbers", "errors.tops", "errors.vitals"}, nil},
	"retention": {[]string{"adoption.features", "adoption.retention"}, nil},
	"ux":        {[]string{"ux.numbers"}, []string{"ux.frustrations", "ux.quickwins"}},
	"journeys":  {nil, []string{"journeys.overview", "journeys.popular", "journeys.actions", "journeys.issues"}},
}

// ErrJourneysNeedAI is the 400 for asking for the journeys chapter on a project
// without AI access.
var ErrJourneysNeedAI = fmt.Errorf("%w: Issues and journeys needs AI access", ErrInvalidConfig)

var ErrNeedsAI = fmt.Errorf("%w: this report needs AI, which is not set up on this deployment", ErrInvalidConfig)

func requireNoAI(t ReportType, in *TypeInputs) error {
	if t != TypeAnalytics {
		return ErrNeedsAI
	}
	base := ExpandChapters(ChaptersFor(false), false)
	if len(in.Sections) == 0 {
		in.Sections = base
		return nil
	}
	allowed := map[string]bool{}
	for _, k := range base {
		allowed[k] = true
	}
	for _, k := range in.Sections {
		if !allowed[k] {
			return fmt.Errorf("%w: section %q needs AI, which is not set up on this deployment", ErrInvalidConfig, k)
		}
	}
	return nil
}

// ChaptersFor returns the chapters a project may use, in report order: every
// one, except journeys without AI access.
func ChaptersFor(ai bool) []string {
	var out []string
	for _, g := range ReportSectionGroups {
		if g.Key == "journeys" && !ai {
			continue
		}
		out = append(out, g.Key)
	}
	return out
}

// ExpandChapters turns chapter keys (already validated) into the engine's
// section keys, in report order.
func ExpandChapters(chapters []string, ai bool) []string {
	var out []string
	for _, g := range ReportSectionGroups {
		for _, c := range chapters {
			if c != g.Key {
				continue
			}
			cs := chapterSections[c]
			out = append(out, cs.base...)
			if ai {
				out = append(out, cs.ai...)
			}
		}
	}
	return out
}

// ChaptersOf lists the chapters that have a section among sections, for audits
// whose sections were chosen directly and carry no chapter list.
func ChaptersOf(sections []string) []string {
	have := map[string]bool{}
	for _, k := range sections {
		for _, s := range ReportSections {
			if s.Key == k {
				have[s.Group] = true
			}
		}
	}
	var out []string
	for _, g := range ReportSectionGroups {
		if have[g.Key] {
			out = append(out, g.Key)
		}
	}
	return out
}

// checkChapters rejects an unknown or repeated chapter key, and chapters on any
// report but Analytics. Whether the project may use a chapter is Resolve's check.
func checkChapters(t ReportType, keys []string) error {
	seen := map[string]bool{}
	for _, k := range keys {
		if _, ok := chapterSections[k]; !ok {
			return fmt.Errorf("%w: unknown chapter %q", ErrInvalidConfig, k)
		}
		if seen[k] {
			return fmt.Errorf("%w: chapter %q is listed twice", ErrInvalidConfig, k)
		}
		seen[k] = true
	}
	if len(keys) > 0 && t != TypeAnalytics {
		return fmt.Errorf("%w: sections are only supported for the Analytics report", ErrInvalidConfig)
	}
	return nil
}

// sortChapters orders chapter keys the way the report lists them.
func sortChapters(keys []string) []string {
	var out []string
	for _, g := range ReportSectionGroups {
		for _, k := range keys {
			if k == g.Key {
				out = append(out, k)
			}
		}
	}
	return out
}

// analyticsSections is the Analytics report's preset: every data section, in
// order. AI sections are only used when chosen in inputs.sections.
func analyticsSections() []string {
	var keys []string
	for _, s := range ReportSections {
		if s.Kind == "data" {
			keys = append(keys, s.Key)
		}
	}
	return keys
}

// UsesAI says whether a report of type t with inputs in sends a sample of
// sessions to a model. Every type but Analytics does; Analytics does only when
// its sections (the chosen ones, else the preset) include an AI section.
func UsesAI(t ReportType, in *TypeInputs) bool {
	if t != TypeAnalytics {
		return true
	}
	keys := analyticsSections()
	if in != nil && len(in.Sections) > 0 {
		keys = in.Sections
	}
	for _, k := range keys {
		for _, s := range ReportSections {
			if s.Key == k && s.Kind == "ai" {
				return true
			}
		}
	}
	return false
}

// LookupReportType returns the catalogue entry for t.
func LookupReportType(t ReportType) (ReportTypeInfo, bool) {
	for _, i := range ReportTypes {
		if i.Key == t {
			return i, true
		}
	}
	return ReportTypeInfo{}, false
}

// Matcher selects events: product events by name, page views by path pattern
// (":id" is one path segment, a leading or trailing "*" means "contains",
// "starts with" or "ends with"), clicks by their visible text.
type Matcher struct {
	Events []string `json:"events,omitempty"`
	Pages  []string `json:"pages,omitempty"`
	Clicks []string `json:"clicks,omitempty"`
}

func (m Matcher) empty() bool { return len(m.Events) == 0 && len(m.Pages) == 0 && len(m.Clicks) == 0 }

// FlowStep is one step of a Flow audit, counted in order.
type FlowStep struct {
	Label string  `json:"label"`
	Match Matcher `json:"match"`
}

// Feature is one feature of an Adoption audit; Goal is what a Paths audit
// counts as success. Both embed the matcher, so their JSON is flat:
// {"name": "Dashboards", "pages": ["/:id/dashboard*"]}.
type Feature struct {
	Name string `json:"name"`
	Matcher
}

type Goal struct {
	Name string `json:"name"`
	Matcher
}

// CompareInput splits a Release audit's period: sessions from SplitAt on are
// compared with the same length of time before it.
type CompareInput struct {
	SplitAt string `json:"splitAt"`
}

// Breakdown splits adoption by a session field, for example the plan held in
// a metadata column.
type Breakdown struct {
	Field string `json:"field"`
	Label string `json:"label,omitempty"`
}

// TypeInputs holds what some types need beyond the audit's scope. Fields a type
// does not use are kept but ignored.
type TypeInputs struct {
	FlowName  string        `json:"flowName,omitempty"`
	Steps     []FlowStep    `json:"steps,omitempty"`
	Features  []Feature     `json:"features,omitempty"`
	Goal      *Goal         `json:"goal,omitempty"`
	Pages     []string      `json:"pages,omitempty"`
	Compare   *CompareInput `json:"compare,omitempty"`
	Breakdown *Breakdown    `json:"breakdown,omitempty"`
	// Sections picks the report sections (Analytics only); empty means the preset.
	// When Chapters is set it is the expansion of Chapters.
	Sections []string `json:"sections,omitempty"`
	// Chapters are the chosen report chapters, in report order (Analytics only).
	Chapters []string `json:"chapters,omitempty"`
}

const (
	maxSteps       = 12
	maxFeatures    = 20
	maxMatchValues = 20
	maxInputText   = 200
	splitDateFmt   = "2006-01-02"
)

var breakdownFields = regexp.MustCompile(`^(metadata_([1-9]|10)|user_country|user_device_type|user_browser)$`)

// ValidateTypeInputs checks a chosen type and its inputs. An empty type is
// legal: Resolve infers one from the audit's scope. now anchors the Release
// split date check (it must fall inside the audit's period).
func ValidateTypeInputs(t ReportType, in *TypeInputs, periodDays int, now time.Time) error {
	if in == nil {
		in = &TypeInputs{}
	}
	if t != "" {
		info, ok := LookupReportType(t)
		if !ok {
			return fmt.Errorf("%w: unknown report type %q", ErrInvalidConfig, t)
		}
		for _, need := range info.Needs {
			missing := (need == "steps" && len(in.Steps) == 0) || (need == "goal" && (in.Goal == nil || in.Goal.empty())) ||
				(need == "compare" && (in.Compare == nil || in.Compare.SplitAt == ""))
			if missing {
				return fmt.Errorf("%w: a %s audit needs inputs.%s", ErrInvalidConfig, info.Title, need)
			}
		}
	}
	if err := checkSections(t, in.Sections); err != nil {
		return err
	}
	if len(in.Steps) > 0 && (len(in.Steps) < 2 || len(in.Steps) > maxSteps) {
		return fmt.Errorf("%w: a flow needs 2 to %d steps", ErrInvalidConfig, maxSteps)
	}
	for i, s := range in.Steps {
		if strings.TrimSpace(s.Label) == "" || len(s.Label) > maxInputText {
			return fmt.Errorf("%w: flow step %d needs a label", ErrInvalidConfig, i+1)
		}
		if err := checkMatcher(fmt.Sprintf("flow step %q", s.Label), s.Match); err != nil {
			return err
		}
	}
	if len(in.Features) > maxFeatures {
		return fmt.Errorf("%w: at most %d features", ErrInvalidConfig, maxFeatures)
	}
	for i, f := range in.Features {
		if strings.TrimSpace(f.Name) == "" || len(f.Name) > maxInputText {
			return fmt.Errorf("%w: feature %d needs a name", ErrInvalidConfig, i+1)
		}
		if err := checkMatcher(fmt.Sprintf("feature %q", f.Name), f.Matcher); err != nil {
			return err
		}
	}
	if in.Goal != nil {
		if len(in.Goal.Name) > maxInputText {
			return fmt.Errorf("%w: goal.name is longer than %d characters", ErrInvalidConfig, maxInputText)
		}
		if err := checkMatcher("the goal", in.Goal.Matcher); err != nil {
			return err
		}
	}
	if len(in.FlowName) > maxInputText {
		return fmt.Errorf("%w: flowName is longer than %d characters", ErrInvalidConfig, maxInputText)
	}
	if in.Breakdown != nil && len(in.Breakdown.Label) > maxInputText {
		return fmt.Errorf("%w: breakdown.label is longer than %d characters", ErrInvalidConfig, maxInputText)
	}
	if err := checkValues("pages", in.Pages, true); err != nil {
		return err
	}
	if in.Compare != nil && in.Compare.SplitAt != "" {
		d, err := time.Parse(splitDateFmt, in.Compare.SplitAt)
		if err != nil {
			return fmt.Errorf("%w: compare.splitAt must be a date like 2026-10-29", ErrInvalidConfig)
		}
		if start := now.AddDate(0, 0, -periodDays); !d.After(start) || !d.Before(now) {
			// A rerun re-checks the stored date against today, so a Release audit's date can
			// age out of its period; say so plainly rather than a bare rule.
			return fmt.Errorf("%w: compare.splitAt %s is outside this audit's period (the last %d days, after %s); pick a later date",
				ErrInvalidConfig, in.Compare.SplitAt, periodDays, start.Format(splitDateFmt))
		}
	}
	if in.Breakdown != nil && !breakdownFields.MatchString(in.Breakdown.Field) {
		return fmt.Errorf("%w: breakdown.field must be metadata_1 to metadata_10, user_country, user_device_type or user_browser", ErrInvalidConfig)
	}
	return nil
}

func checkSections(t ReportType, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	seen := map[string]bool{}
	for _, k := range keys {
		known := false
		for _, s := range ReportSections {
			known = known || s.Key == k
		}
		if !known {
			return fmt.Errorf("%w: unknown report section %q", ErrInvalidConfig, k)
		}
		if seen[k] {
			return fmt.Errorf("%w: report section %q is listed twice", ErrInvalidConfig, k)
		}
		seen[k] = true
	}
	if t != TypeAnalytics {
		return fmt.Errorf("%w: inputs.sections is only supported for the Analytics report for now", ErrInvalidConfig)
	}
	return nil
}

func checkMatcher(what string, m Matcher) error {
	if m.empty() {
		return fmt.Errorf("%w: %s needs at least one event, page or click", ErrInvalidConfig, what)
	}
	if err := checkValues("events", m.Events, false); err != nil {
		return err
	}
	if err := checkValues("pages", m.Pages, true); err != nil {
		return err
	}
	return checkValues("clicks", m.Clicks, false)
}

func checkValues(what string, vs []string, path bool) error {
	if len(vs) > maxMatchValues {
		return fmt.Errorf("%w: at most %d %s per matcher", ErrInvalidConfig, maxMatchValues, what)
	}
	for _, v := range vs {
		if strings.TrimSpace(v) == "" || len(v) > maxInputText {
			return fmt.Errorf("%w: empty or too long value in %s", ErrInvalidConfig, what)
		}
		if path && !strings.HasPrefix(v, "/") && !strings.HasPrefix(v, "*") {
			return fmt.Errorf("%w: page pattern %q must start with / or *", ErrInvalidConfig, v)
		}
	}
	return nil
}

// snake turns "urlPath" into "url_path" so filter names compare the same way
// whichever spelling the client sent.
func snake(s string) string {
	var b strings.Builder
	for i, r := range s {
		if unicode.IsUpper(r) {
			if i > 0 {
				b.WriteByte('_')
			}
			r = unicode.ToLower(r)
		}
		b.WriteRune(r)
	}
	return b.String()
}

type filterKind int

const (
	kindOther filterKind = iota
	kindPage
	kindUser
	kindSource
	kindIssue
)

func classify(f analyticsmodel.Filter) filterKind {
	name := snake(f.Name)
	if f.IsEvent {
		switch strings.ToUpper(f.Name) {
		case "LOCATION":
			return kindPage
		case "ISSUE", "ERROR", "REQUEST":
			return kindIssue
		}
		return kindOther
	}
	switch name {
	case "url_path", "location", "path":
		return kindPage
	case "user_id", "user_anonymous_id":
		return kindUser
	case "referrer", "utm_source", "utm_medium", "utm_campaign":
		return kindSource
	case "issue", "issue_type":
		return kindIssue
	}
	return kindOther
}

// pagePatterns turns a page filter's values into the agent's page patterns,
// keeping the operator's meaning ("contains" becomes *value*).
func pagePatterns(f analyticsmodel.Filter) []string {
	values, op := f.Value, f.Operator
	if f.IsEvent && len(values) == 0 {
		for _, n := range f.Filters {
			if s := snake(n.Name); s == "url_path" || s == "path" || s == "location" {
				values, op = n.Value, n.Operator
			}
		}
	}
	var out []string
	for _, v := range values {
		v = strings.TrimSpace(v)
		// +2 for the * a pattern may add: an inferred pattern must pass the same check
		// as a chosen one, or the audit could be created but never rerun.
		if v == "" || len(v)+2 > maxInputText {
			continue
		}
		switch op {
		case "contains":
			out = append(out, "*"+v+"*")
		case "startsWith":
			// A path starts with "/"; any other prefix cannot anchor a page pattern, so
			// focus on pages that contain it instead.
			if strings.HasPrefix(v, "/") {
				out = append(out, v+"*")
			} else {
				out = append(out, "*"+v+"*")
			}
		case "endsWith":
			out = append(out, "*"+v)
		case "is", "on", "=":
			if strings.HasPrefix(v, "/") {
				out = append(out, v)
			} else {
				out = append(out, "*"+v+"*")
			}
		}
	}
	return out
}

// InferReportType picks a type from the audit's scope when the creator chose
// none, and fills the inputs that scope implies (the pages of a page-only scope).
// The rules, in order: a saved segment is a Segment audit; no filter is a
// Monthly health check; only page filters is a Page audit of those pages; a
// user id filter is a Customer account; only source filters (referrer, UTM) is
// Acquisition; only issue filters is Errors and reliability; anything else is a
// Segment audit of the sessions it selects.
func InferReportType(segmentID string, g analyticsmodel.FilterGroup) (ReportType, TypeInputs) {
	if segmentID != "" {
		return TypeSegment, TypeInputs{}
	}
	if len(g.Filters) == 0 {
		return TypeHealth, TypeInputs{}
	}
	counts := map[filterKind]int{}
	var pages []string
	for _, f := range g.Filters {
		k := classify(f)
		counts[k]++
		if k == kindPage {
			pages = append(pages, pagePatterns(f)...)
		}
	}
	n := len(g.Filters)
	switch {
	case counts[kindPage] == n:
		in := TypeInputs{}
		if len(pages) > 0 && len(pages) <= maxMatchValues {
			in.Pages = pages
		}
		return TypePage, in
	case counts[kindUser] > 0:
		return TypeAccount, TypeInputs{}
	case counts[kindSource] == n:
		return TypeAcquisition, TypeInputs{}
	case counts[kindIssue] == n:
		return TypeReliability, TypeInputs{}
	}
	return TypeSegment, TypeInputs{}
}

// resolveReportType returns the stored type and inputs: the creator's choice,
// or the inferred type with the inputs its scope implies.
func resolveReportType(t ReportType, in *TypeInputs, segmentID string, g analyticsmodel.FilterGroup) (ReportType, TypeInputs) {
	chosen := TypeInputs{}
	if in != nil {
		chosen = *in
	}
	inferred, implied := InferReportType(segmentID, g)
	if t == "" {
		t = inferred
	}
	// A page-only scope names the pages a Page or UI/UX report should focus on.
	if len(chosen.Pages) == 0 && (t == TypePage || t == TypeUIUX) {
		chosen.Pages = implied.Pages
	}
	return t, chosen
}
