package charts

import (
	"strings"
	"testing"

	"openreplay/backend/pkg/analytics/model"
)

// The frontend sends the session duration filter as a [min, max] range with
// operator "=". BuildEventConditions skips duration on purpose, so the journey
// builder must render it through BuildDurationWhere on the sessions CTE.
func TestUserJourneyDurationFilterApplied(t *testing.T) {
	h := &UserJourneyQueryBuilder{}
	payload := &model.MetricPayload{
		StartTimestamp: 1704067200000,
		EndTimestamp:   1704153600000,
		Density:        5,
		MetricValue:    []string{"location"},
		Series: []model.Series{{
			Name: "Series 1",
			Filter: model.FilterGroup{
				Filters: []model.Filter{{
					Name:         "duration",
					Operator:     "=",
					DataType:     "number",
					Value:        []string{"20000", "100000"},
					AutoCaptured: true,
				}},
			},
		}},
	}
	p := &Payload{MetricPayload: payload, ProjectId: 1, UserId: 1}

	queries, params, err := h.buildQuery(p)
	if err != nil {
		t.Fatalf("buildQuery error: %v", err)
	}
	joined := strings.Join(queries, "\n")
	if !strings.Contains(joined, "sub_sessions AS (") {
		t.Fatalf("expected sub_sessions CTE when a duration filter is present:\n%s", joined)
	}
	if !strings.Contains(joined, "sessions.duration >= @") || !strings.Contains(joined, "sessions.duration <= @") {
		t.Errorf("expected duration range conditions on the sessions CTE:\n%s", joined)
	}
	if !hasParamValue(params, int64(20000)) || !hasParamValue(params, int64(100000)) {
		t.Errorf("expected duration bounds bound as parameters, params: %v", params)
	}
}
