package audits

import (
	"fmt"
	"time"
)

// ReportSchemaVersion is bumped whenever a field changes meaning or is removed.
// It ships in every report so a stored report can always be read back by the
// code that understands the version it was written with.
const ReportSchemaVersion = 1

// Severity ranks a finding's impact. The scale is stated on the report itself:
// critical blocks task completion, major causes significant friction, minor is
// recoverable with effort.
type Severity string

const (
	SeverityCritical Severity = "critical"
	SeverityMajor    Severity = "major"
	SeverityMinor    Severity = "minor"
)

// ScorecardKeys is the fixed set of scored dimensions, in display order.
var ScorecardKeys = []string{"feedback", "errorRecovery", "clarity", "consistency", "efficiency", "trust"}

// Report is the whole audit output. It is stored as jsonb and served as-is.
//
// Score-to-colour thresholds (75+ healthy, 50-74 needs attention, below 50 at
// risk) are deliberately absent: they are presentation, and baking them in
// means a palette change needs a backend deploy.
type Report struct {
	SchemaVersion int              `json:"schemaVersion"`
	Health        int              `json:"health"`
	Meta          ReportMeta       `json:"meta"`
	Summary       ReportSummary    `json:"summary"`
	Scorecard     []ScoreDimension `json:"scorecard"`
	Journey       ReportJourney    `json:"journey"`
	Artifacts     Artifacts        `json:"artifacts"`
}

// ReportMeta is the title slide and the running footer.
type ReportMeta struct {
	Title       string `json:"title"`
	Subtitle    string `json:"subtitle"`
	SegmentName string `json:"segmentName,omitempty"`
	PeriodLabel string `json:"periodLabel"`
	SampleSize  int    `json:"sampleSize"`
	// MatchedSessions mirrors Audit.MatchedSessions verbatim, including nil:
	// nil means no estimate was available at create time, and must not be
	// confused with a real zero-match result by substituting the sample size.
	MatchedSessions *int      `json:"matchedSessions"`
	GeneratedAt     time.Time `json:"generatedAt"`
}

// ReportSummary is the executive-summary slide.
type ReportSummary struct {
	Headline string    `json:"headline"`
	Body     string    `json:"body"`
	Findings []Finding `json:"findings"`
}

// Finding is one severity-tagged headline problem.
type Finding struct {
	Severity Severity `json:"severity"`
	Title    string   `json:"title"`
}

// ScoreDimension is one row of the scorecard slide.
type ScoreDimension struct {
	Key   string `json:"key"`
	Label string `json:"label"`
	Score int    `json:"score"`
	Note  string `json:"note"`
}

// ReportJourney is the funnel slide.
type ReportJourney struct {
	Steps   []JourneyStep `json:"steps"`
	Note    string        `json:"note"`
	Callout string        `json:"callout"`
}

// JourneyStep is one funnel bar. DropSessions and DropPct describe the loss
// between this step and the next; the final step has neither.
type JourneyStep struct {
	Label        string  `json:"label"`
	Sessions     int     `json:"sessions"`
	DropSessions int     `json:"dropSessions"`
	DropPct      float64 `json:"dropPct"`
}

// PeriodLabel names the audit's period for the report header: "Last 24 hours",
// "Last N days", or the dates of a custom range ("1-14 Nov 2026").
func PeriodLabel(a *Audit) string {
	if a.PeriodCustom && a.PeriodStart != nil && a.PeriodEnd != nil {
		from := a.PeriodStart.UTC()
		// The end is exclusive (the next midnight) or now; a nanosecond back lands on the last day read.
		to := a.PeriodEnd.UTC().Add(-time.Nanosecond)
		switch {
		case from.Year() != to.Year():
			return from.Format("2 Jan 2006") + " - " + to.Format("2 Jan 2006")
		case from.Month() != to.Month():
			return from.Format("2 Jan") + " - " + to.Format("2 Jan 2006")
		case from.Day() != to.Day():
			return fmt.Sprintf("%d-%s", from.Day(), to.Format("2 Jan 2006"))
		}
		return to.Format("2 Jan 2006")
	}
	if a.PeriodDays == 1 {
		return "Last 24 hours"
	}
	return fmt.Sprintf("Last %d days", a.PeriodDays)
}

// SampleReport produces the placeholder report served until the agent lands.
//
// It is scaled to the audit's own sample size rather than hardcoding session
// counts, so the funnel and the header agree with what the audit says it read.
func SampleReport(a *Audit) *Report {
	// sample is not defended against being non-positive with a fabricated
	// number: a zero or negative sample size can no longer reach here (create
	// rejects a zero-match audit before it is ever stored), and inventing a
	// number here would repeat the exact bug that guard exists to prevent.
	sample := a.SampleSize

	// Funnel shaped as fractions of the sample so the arithmetic holds at any
	// sample size: cart -> address -> payment -> order placed.
	steps := []JourneyStep{
		{Label: "Cart", Sessions: sample},
		{Label: "Address", Sessions: sample * 84 / 100},
		{Label: "Payment", Sessions: sample * 78 / 100},
		{Label: "Order placed", Sessions: sample * 545 / 1000},
	}
	for i := range steps[:len(steps)-1] {
		steps[i].DropSessions = steps[i].Sessions - steps[i+1].Sessions
		if steps[i].Sessions > 0 {
			steps[i].DropPct = float64(steps[i].DropSessions) * 100 / float64(steps[i].Sessions)
		}
	}

	title := a.SegmentName
	if title == "" {
		title = "Full traffic"
	}
	generated := a.CreatedAt
	if generated.IsZero() {
		generated = time.Now().UTC()
	}

	return &Report{
		SchemaVersion: ReportSchemaVersion,
		Health:        80,
		Meta: ReportMeta{
			Title:           title,
			Subtitle:        fmt.Sprintf("UX audit · %s", generated.Format("January 2006")),
			SegmentName:     a.SegmentName,
			PeriodLabel:     PeriodLabel(a),
			SampleSize:      sample,
			MatchedSessions: a.MatchedSessions,
			GeneratedAt:     generated,
		},
		Summary: ReportSummary{
			Headline: "Checkout scores 80 of 100. Three payment findings account for most of the gap.",
			Body: "The checkout is structurally sound. Users reach payment without hesitation, and the order " +
				"summary keeps them oriented at every step. The lost ground is concentrated in one place: payment. " +
				"A consent banner that covers the primary button on mobile, a silent card-decline failure, and a " +
				"cluster of form-validation friction account for most of the gap. All three are cheap to fix " +
				"relative to the sessions they cost, and all three sit exactly where users currently give up.",
			Findings: []Finding{
				{Severity: SeverityCritical, Title: `The cookie banner covers "Place order" on mobile`},
				{Severity: SeverityCritical, Title: "Cards decline silently at the payment step"},
				{Severity: SeverityMajor, Title: "Valid expiry dates rejected by the card form"},
			},
		},
		Scorecard: []ScoreDimension{
			{Key: "feedback", Label: "Feedback & status", Score: 41, Note: "Payment actions routinely complete or fail with no visible response."},
			{Key: "errorRecovery", Label: "Error recovery", Score: 48, Note: "Validation errors appear far from their fields and offer no fix."},
			{Key: "clarity", Label: "Clarity", Score: 78, Note: "Labels and steps read in the user's language; totals are explicit."},
			{Key: "consistency", Label: "Consistency", Score: 82, Note: "Buttons, chips and steps behave the same across the flow."},
			{Key: "efficiency", Label: "Efficiency", Score: 66, Note: "Guest checkout exists but few users find it; two steps could be skipped."},
			{Key: "trust", Label: "Trust", Score: 71, Note: "Pricing is transparent; slow payment confirmation erodes confidence."},
		},
		Journey: ReportJourney{
			Steps: steps,
			Note: "Sessions move cleanly through cart and address. Both steps lose less than a fifth of their " +
				"traffic, which is within the normal range for guest checkouts. The cliff is at payment: sessions " +
				"that reached the payment page never placed an order.",
			Callout: "Most of the payment drop traces to the three findings in this report.",
		},
		// Nothing produces a PDF or slide deck yet; see Audit.Artifacts.
		Artifacts: Artifacts{},
	}
}
