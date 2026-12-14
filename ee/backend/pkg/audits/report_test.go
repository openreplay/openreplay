package audits

import (
	"encoding/json"
	"testing"
	"time"
)

func sampleAudit() *Audit {
	matched := 8140
	return &Audit{
		AuditID:         "11111111-1111-1111-1111-111111111111",
		Name:            "Checkout & billing — July",
		SegmentName:     "Billing & checkout",
		PeriodDays:      30,
		SampleSize:      2000,
		MatchedSessions: &matched,
		CreatedAt:       time.Date(2026, 7, 7, 9, 0, 0, 0, time.UTC),
	}
}

// The sample report is the contract the real agent will have to satisfy, so
// every field the UI reads must be populated — an empty slice here becomes an
// empty slide there.
func TestSampleReportPopulatesEveryFieldTheUIReads(t *testing.T) {
	r := SampleReport(sampleAudit())

	if r.SchemaVersion != ReportSchemaVersion {
		t.Errorf("schemaVersion = %d, want %d", r.SchemaVersion, ReportSchemaVersion)
	}
	if r.Health < 0 || r.Health > 100 {
		t.Errorf("health out of range: %d", r.Health)
	}
	if r.Meta.Title == "" || r.Meta.Subtitle == "" || r.Meta.PeriodLabel == "" {
		t.Errorf("meta incomplete: %#v", r.Meta)
	}
	if r.Meta.SampleSize != 2000 || r.Meta.MatchedSessions == nil || *r.Meta.MatchedSessions != 8140 {
		t.Errorf("meta counts not carried from the audit: %#v", r.Meta)
	}
	if r.Summary.Headline == "" || r.Summary.Body == "" || len(r.Summary.Findings) == 0 {
		t.Errorf("summary incomplete: %#v", r.Summary)
	}
	for _, f := range r.Summary.Findings {
		if f.Title == "" {
			t.Errorf("finding without a title: %#v", f)
		}
		switch f.Severity {
		case SeverityCritical, SeverityMajor, SeverityMinor:
		default:
			t.Errorf("finding with unknown severity %q", f.Severity)
		}
	}
	if len(r.Scorecard) != len(ScorecardKeys) {
		t.Fatalf("scorecard has %d dimensions, want %d", len(r.Scorecard), len(ScorecardKeys))
	}
	for i, d := range r.Scorecard {
		if d.Key != ScorecardKeys[i] {
			t.Errorf("scorecard[%d].key = %q, want %q", i, d.Key, ScorecardKeys[i])
		}
		if d.Label == "" || d.Note == "" {
			t.Errorf("scorecard[%d] incomplete: %#v", i, d)
		}
		if d.Score < 0 || d.Score > 100 {
			t.Errorf("scorecard[%d].score out of range: %d", i, d.Score)
		}
	}
	if len(r.Journey.Steps) < 2 || r.Journey.Note == "" || r.Journey.Callout == "" {
		t.Errorf("journey incomplete: %#v", r.Journey)
	}
	for _, s := range r.Journey.Steps {
		if s.Label == "" || s.Sessions <= 0 {
			t.Errorf("journey step incomplete: %#v", s)
		}
	}
}

// The journey funnel must be internally consistent: each step's drop is the
// difference to the next step. A report that contradicts itself is worse than
// no report.
func TestSampleReportJourneyIsSelfConsistent(t *testing.T) {
	steps := SampleReport(sampleAudit()).Journey.Steps
	for i := 0; i < len(steps)-1; i++ {
		want := steps[i].Sessions - steps[i+1].Sessions
		if steps[i].DropSessions != want {
			t.Errorf("step %q drop = %d, want %d", steps[i].Label, steps[i].DropSessions, want)
		}
		if steps[i].Sessions < steps[i+1].Sessions {
			t.Errorf("funnel grows at step %q", steps[i].Label)
		}
	}
	if last := steps[len(steps)-1]; last.DropSessions != 0 {
		t.Errorf("final step must have no drop, got %d", last.DropSessions)
	}
}

func TestReportRoundTripsThroughJSON(t *testing.T) {
	in := SampleReport(sampleAudit())
	b, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var out Report
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if out.Health != in.Health || len(out.Scorecard) != len(in.Scorecard) || out.Meta.Title != in.Meta.Title {
		t.Errorf("round-trip lost data: %#v", out)
	}
}

// TestSampleReportPassesMatchedSessionsThroughVerbatim verifies that
// ReportMeta.MatchedSessions mirrors Audit.MatchedSessions exactly, nil and
// all, rather than substituting the sample size when no estimate is
// available. A nil (no estimate) must stay nil — substituting the sample size
// would fabricate a "100% sample" claim the stored audit row does not make —
// and a real zero-match count must stay the actual zero, not be confused with
// "no estimate" by any fallback.
func TestSampleReportPassesMatchedSessionsThroughVerbatim(t *testing.T) {
	sample := 2000

	// Case 1: nil MatchedSessions → stays nil, no substitution.
	a1 := &Audit{
		SampleSize:      sample,
		MatchedSessions: nil,
		CreatedAt:       time.Date(2026, 7, 7, 9, 0, 0, 0, time.UTC),
	}
	r1 := SampleReport(a1)
	if r1.Meta.MatchedSessions != nil {
		t.Errorf("case 1 (nil MatchedSessions): got %v, want nil (no fallback to sample size)", *r1.Meta.MatchedSessions)
	}

	// Case 2: pointer to 0 MatchedSessions → passed through as 0, not nil.
	zero := 0
	a2 := &Audit{
		SampleSize:      sample,
		MatchedSessions: &zero,
		CreatedAt:       time.Date(2026, 7, 7, 9, 0, 0, 0, time.UTC),
	}
	r2 := SampleReport(a2)
	if r2.Meta.MatchedSessions == nil || *r2.Meta.MatchedSessions != 0 {
		t.Errorf("case 2 (pointer to 0): got %v, want pointer to 0", r2.Meta.MatchedSessions)
	}
}
