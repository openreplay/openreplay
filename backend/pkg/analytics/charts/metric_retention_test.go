package charts

import (
	"fmt"
	"testing"

	"github.com/go-playground/validator/v10"

	"openreplay/backend/pkg/analytics/cards"
	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
)

func retentionPayload(filters ...model.Filter) *Payload {
	p := heatmapPayload("")
	p.MetricType = MetricTypeRetention
	p.MetricOf = "userCount"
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
		"user_id != ''",
		"count() AS users_count",
		"countIf(has(days, day + 1)) AS day_1",
		"countIf(has(days, day + 14)) AS day_14",
		"ARRAY JOIN days AS day",
	)
	mustNotContain(t, q, "day_15", "returned_day", "product_analytics.events")
}

func TestRetentionWindowIsConfigurable(t *testing.T) {
	p := retentionPayload()
	q, _, err := (&RetentionQueryBuilder{Logger: logger.New(), Days: 3}).buildQuery(p, p.Series[0])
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
	mustContain(t, q, "product_analytics.events", `main."$event_name" = @p`, "AS day_14")
	// breakdowns are not part of retention
	mustNotContain(t, q, "bd_")
	if len(p.Breakdowns) != 1 {
		t.Error("the payload must not be modified")
	}
}

func TestRetentionFill(t *testing.T) {
	const start = uint64(1700000000000) // 2023-11-14 22:13:20 UTC
	rb := &RetentionQueryBuilder{Days: 3}
	full := func(v uint64) []uint64 { return []uint64{v, v, v} }
	res := rb.fill(start, start+5*dayMs, map[string]RetentionDay{
		"2023-11-14": {UsersCount: 10, Days: full(4)},
		"2023-11-16": {UsersCount: 7, Days: full(2)},
		"2023-11-18": {UsersCount: 5, Days: full(1)},
	})
	want := []RetentionDay{
		{Date: "2023-11-14", UsersCount: 10, Days: []uint64{4, 4, 4}},
		{Date: "2023-11-15", UsersCount: 0, Days: []uint64{0, 0}}, // missing date
		{Date: "2023-11-16", UsersCount: 7, Days: []uint64{2}},
		{Date: "2023-11-17", UsersCount: 0, Days: []uint64{}}, // past the window
		{Date: "2023-11-18", UsersCount: 5, Days: []uint64{}},
		{Date: "2023-11-19", UsersCount: 0, Days: []uint64{}}, // the range ends during that day
	}
	if len(res) != len(want) {
		t.Fatalf("got %d dates, want %d: %+v", len(res), len(want), res)
	}
	for i, w := range want {
		g := res[i]
		if g.Date != w.Date || g.UsersCount != w.UsersCount || fmt.Sprint(g.Days) != fmt.Sprint(w.Days) || g.Days == nil {
			t.Errorf("date %d: got %+v, want %+v", i, g, w)
		}
		if g.Timestamp%dayMs != 0 {
			t.Errorf("date %d: timestamp %d is not a day start", i, g.Timestamp)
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
