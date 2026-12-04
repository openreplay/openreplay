package charts

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/go-playground/validator/v10"

	"openreplay/backend/pkg/analytics/cards"
	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
)

func retentionPayload(filters ...model.Filter) *Payload {
	p := heatmapPayload("")
	p.MetricType = MetricTypeRetention
	p.MetricOf = "userCount"
	p.Density = 14
	p.ViewType = model.ViewTypeCohort
	p.Series = []model.Series{{Name: "s1", Filter: model.FilterGroup{Filters: filters}}}
	return p
}

func TestRetentionQuery(t *testing.T) {
	p := retentionPayload()
	qb, err := NewQueryBuilder(logger.New(), p, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprintf("%T", qb); got != "*charts.RetentionQueryBuilder" {
		t.Fatalf("got %s", got)
	}

	q, params, err := qb.(*RetentionQueryBuilder).buildQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	checkBindable(t, q, params)
	mustContain(t, q,
		"FROM experimental.sessions AS s",
		"s.project_id = @projectId",
		"datetime >= toDateTime(@startTimestamp/1000)",
		"datetime < toDateTime(@endTimestamp/1000)",
		"s.user_id AS user_id, s.user_uuid AS user_uuid, s.datetime AS datetime",
		"coalesce(nullIf(user_id, ''), toString(user_uuid)) AS uid",
		"isNull(nullIf(user_id, ''))",
		"countIf(NOT is_uuid) AS users_count",
		"countIf(is_uuid) AS uuid_users_count",
		"countIf(NOT is_uuid AND has(days, day + 1)) AS day_1",
		"countIf(is_uuid AND has(days, day + 1)) AS u_day_1",
		"countIf(NOT is_uuid AND has(days, day + 14)) AS day_14",
		"countIf(is_uuid AND has(days, day + 14)) AS u_day_14",
		"ARRAY JOIN days AS day",
	)
	mustNotContain(t, q, "day_15", "returned_day", "product_analytics.events")
}

func TestRetentionWindowIsConfigurable(t *testing.T) {
	p := retentionPayload()
	p.Density = 3
	q, _, err := (&RetentionQueryBuilder{Logger: logger.New()}).buildQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	mustContain(t, q, "AS day_3")
	mustNotContain(t, q, "AS day_4")
}

func TestRetentionFilters(t *testing.T) {
	// session filter: stays on the sessions table
	p := retentionPayload(model.Filter{Name: "userCountry", Operator: "is", Value: []string{"FR"}, AutoCaptured: true})
	rb := &RetentionQueryBuilder{Logger: logger.New()}
	q, params, err := rb.buildQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	checkBindable(t, q, params)
	mustContain(t, q, "s.user_country")
	mustNotContain(t, q, "product_analytics.events")

	// event filter: users are taken from the sessions having the event
	p = retentionPayload(model.Filter{
		Name: "CLICK", IsEvent: true, Operator: "isAny", AutoCaptured: true,
		Filters: []model.Filter{{Name: "label", Operator: "is", Value: []string{"buy"}}},
	})
	p.Breakdowns = []model.Breakdown{{Name: "userCountry"}}
	q, params, err = rb.buildQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	checkBindable(t, q, params)
	mustContain(t, q, "product_analytics.events", `main."$event_name" = @p`, "AS day_14",
		// user_uuid only exists on the sessions table
		"s.user_id AS user_id, s.user_uuid AS user_uuid", "INNER JOIN", "AS s ON s.session_id = evt.session_id")
	// breakdowns are not part of retention
	mustNotContain(t, q, "bd_")
	if len(p.Breakdowns) != 1 {
		t.Error("the payload must not be modified")
	}
}

// renders a value as a number, or "null"
func retentionVal(v *uint64) string {
	if v == nil {
		return "null"
	}
	return fmt.Sprint(*v)
}

func retentionVals(vs []*uint64) string {
	out := make([]string, len(vs))
	for i, v := range vs {
		out[i] = retentionVal(v)
	}
	return fmt.Sprint(out)
}

func TestRetentionFill(t *testing.T) {
	const start = uint64(1700000000000) // 2023-11-14 22:13:20 UTC
	// now: 2023-11-17 10:00 UTC, the 18th and after are in the future
	now := time.Date(2023, 11, 17, 10, 0, 0, 0, time.UTC)
	rb := &RetentionQueryBuilder{now: func() time.Time { return now }}
	full := func(v uint64) []uint64 { return []uint64{v, v, v} }
	res := rb.fill(start, start+5*dayMs, 3, map[string]retentionRow{
		"2023-11-14": {users: 10, days: full(4), uuidUsers: 30, uuidDays: full(9)},
		"2023-11-16": {users: 7, days: full(2), uuidDays: full(0)},
	})
	if got := retentionVal(res[0].UuidUsersCount) + retentionVals(res[0].UuidDays) + retentionVal(res[1].UuidUsersCount) + retentionVals(res[1].UuidDays) + retentionVal(res[4].UuidUsersCount); got != "30[9 9 9]0[0 0]null" {
		t.Errorf("uuid users: got %s", got)
	}
	want := []struct{ date, users, days string }{
		{"2023-11-14", "10", "[4 4 4]"},
		{"2023-11-15", "0", "[0 0]"}, // missing date, filled with 0
		{"2023-11-16", "7", "[2]"},   // today (17th) has started: a number
		{"2023-11-17", "0", "[]"},    // past the window
		{"2023-11-18", "null", "[]"}, // future date
		{"2023-11-19", "null", "[]"}, // the range ends during that day
	}
	if len(res) != len(want) {
		t.Fatalf("got %d dates, want %d: %+v", len(res), len(want), res)
	}
	for i, w := range want {
		g := res[i]
		if g.Date != w.date || retentionVal(g.UsersCount) != w.users || retentionVals(g.Days) != w.days || g.Days == nil {
			t.Errorf("date %d: got %s %s %s, want %+v", i, g.Date, retentionVal(g.UsersCount), retentionVals(g.Days), w)
		}
		if g.Timestamp%dayMs != 0 {
			t.Errorf("date %d: timestamp %d is not a day start", i, g.Timestamp)
		}
	}

	// the window reaches the future: the days that have not started are null
	now = time.Date(2023, 11, 16, 10, 0, 0, 0, time.UTC)
	res = rb.fill(start, start+5*dayMs, 3, map[string]retentionRow{"2023-11-14": {users: 10, days: full(4)}})
	for i, w := range []string{"[4 4 null]", "[0 null]", "[null]", "[]"} {
		if got := retentionVals(res[i].Days); got != w {
			t.Errorf("date %d: got %s, want %s", i, got, w)
		}
	}
	b, _ := json.Marshal(res[1])
	if got := string(b); got != `{"date":"2023-11-15","timestamp":1700006400000,"usersCount":0,"uuidUsersCount":0,"days":[0,null],"uuidDays":[0,null]}` {
		t.Errorf("json: %s", got)
	}
}

func TestRetentionDensity(t *testing.T) {
	v := validator.New()
	v.RegisterStructValidation(model.ValidateMetricFields, model.MetricPayload{})
	for density, ok := range map[int]bool{1: false, 2: true, 14: true, 15: false} {
		err := v.Struct(model.MetricPayload{MetricType: "retention", MetricOf: "userCount", Density: density})
		rejected := false
		if errs, isVE := err.(validator.ValidationErrors); isVE {
			for _, fe := range errs {
				if fe.Tag() == "between_2_and_14" {
					rejected = true
				}
			}
		}
		if rejected == ok {
			t.Errorf("density %d: rejected = %v", density, rejected)
		}

		p := retentionPayload()
		p.Density = density
		_, _, err = (&RetentionQueryBuilder{Logger: logger.New()}).buildQuery(p, p.Series[0])
		if (err == nil) != ok {
			t.Errorf("density %d: buildQuery error = %v", density, err)
		}
	}

	// other metric types keep their own density limits
	err := v.Struct(model.MetricPayload{MetricType: "timeseries", MetricOf: "userCount", Density: 30})
	if errs, isVE := err.(validator.ValidationErrors); isVE {
		for _, fe := range errs {
			if fe.Tag() == "between_2_and_14" {
				t.Error("the retention density limit must not apply to timeseries")
			}
		}
	}
}

func TestRetentionMetricOf(t *testing.T) {
	v := validator.New()
	v.RegisterStructValidation(model.ValidateMetricFields, model.MetricPayload{})
	for metricOf, ok := range map[string]bool{"userCount": true, "sessionCount": false} {
		err := v.Struct(model.MetricPayload{MetricType: "retention", MetricOf: metricOf})
		rejected := false
		if errs, isVE := err.(validator.ValidationErrors); isVE {
			for _, fe := range errs {
				if fe.Field() == "MetricOf" || fe.Field() == "MetricType" {
					rejected = true
				}
			}
		}
		if rejected == ok {
			t.Errorf("retention/%s: rejected = %v (%v)", metricOf, rejected, err)
		}
	}
}

func TestRetentionCardType(t *testing.T) {
	err := validator.New().StructPartial(cards.CardBase{MetricType: "retention"}, "MetricType")
	if err != nil {
		t.Errorf("retention must be a valid card type: %v", err)
	}
}

func TestRetentionMaxRange(t *testing.T) {
	v := validator.New()
	v.RegisterStructValidation(model.ValidateMetricFields, model.MetricPayload{})
	const start = uint64(1700000000000)
	for extra, ok := range map[uint64]bool{0: true, 1: false} {
		end := start + model.MaxRetentionRangeMs + extra
		err := v.Struct(model.MetricPayload{MetricType: "retention", MetricOf: "userCount", StartTimestamp: start, EndTimestamp: end})
		rejected := false
		if errs, isVE := err.(validator.ValidationErrors); isVE {
			for _, fe := range errs {
				if fe.Tag() == "max_range_20_days" {
					rejected = true
				}
			}
		}
		if rejected == ok {
			t.Errorf("range of 20 days + %dms: rejected = %v", extra, rejected)
		}

		p := retentionPayload()
		p.StartTimestamp, p.EndTimestamp = start, end
		if !ok {
			// fails before touching the connection
			if _, err := (&RetentionQueryBuilder{Logger: logger.New()}).Execute(context.Background(), p, nil); err == nil {
				t.Error("Execute must reject a range over 20 days")
			}
		}
	}
}

func TestRetentionViewType(t *testing.T) {
	v := validator.New()
	v.RegisterStructValidation(model.ValidateMetricFields, model.MetricPayload{})
	rejects := func(metricType, viewType string) bool {
		err := v.Struct(model.MetricPayload{MetricType: model.MetricType(metricType), MetricOf: "userCount", ViewType: viewType, Density: 7})
		if errs, isVE := err.(validator.ValidationErrors); isVE {
			for _, fe := range errs {
				if fe.Field() == "ViewType" {
					return true
				}
			}
		}
		return false
	}
	for _, c := range []struct {
		metricType, viewType string
		rejected             bool
	}{
		{"retention", "cohort", false},
		{"retention", "lineChart", false},
		{"retention", "table", false}, // falls back to the cohort
		{"retention", "notAView", true},
		{"timeseries", "lineChart", false},
		{"timeseries", "cohort", true},
	} {
		if got := rejects(c.metricType, c.viewType); got != c.rejected {
			t.Errorf("%s/%q: rejected = %v, want %v", c.metricType, c.viewType, got, c.rejected)
		}
	}
	if err := validator.New().StructPartial(cards.CardBase{ViewType: "cohort"}, "ViewType"); err != nil {
		t.Errorf("cohort must be a valid card view type: %v", err)
	}

	rb := &RetentionQueryBuilder{Logger: logger.New()}
	cohort := retentionPayload()
	want, _, err := rb.buildQuery(cohort, cohort.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	// a view that retention doesn't have is a cohort
	for _, viewType := range []string{"table", "barChart", ""} {
		p := retentionPayload()
		p.ViewType = viewType
		q, _, err := rb.buildQuery(p, p.Series[0])
		if err != nil {
			t.Fatal(err)
		}
		if q != want {
			t.Errorf("viewType %q must fall back to the cohort query", viewType)
		}
	}
}

func TestRetentionLineChartQuery(t *testing.T) {
	rb := &RetentionQueryBuilder{Logger: logger.New()}
	p := retentionPayload(model.Filter{Name: "userCountry", Operator: "is", Value: []string{"FR"}, AutoCaptured: true})
	p.ViewType = model.ViewTypeLineChart
	p.Density = 6
	q, params, err := rb.buildQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	checkBindable(t, q, params)
	mustContain(t, q,
		"s.project_id = @projectId",
		"s.user_country", // the filters of the series
		"coalesce(nullIf(user_id, ''), toString(user_uuid)) AS uid",
		"min(day) AS first_day, groupArray(day) AS days",
		"countIf(NOT is_uuid) AS users_count",
		"countIf(is_uuid) AS uuid_users_count",
		"countIf(NOT is_uuid AND has(days, first_day + 1)) AS day_1",
		"countIf(is_uuid AND has(days, first_day + 6)) AS u_day_6",
		"FROM per_user;",
	)
	// one row for the whole range
	mustNotContain(t, q, "ARRAY JOIN", "GROUP BY day", "day_7", "has(days, day +")
}
