package search

import (
	"strings"
	"testing"

	"openreplay/backend/pkg/analytics/charts"
	"openreplay/backend/pkg/analytics/model"
)

func TestBuildCountsQueryNoFilters(t *testing.T) {
	q := buildCountsQuery(42, &model.SessionsSearchRequest{
		StartDate: 1_700_000_000_000,
		EndDate:   1_700_604_800_000,
	}, charts.NewParams())

	if strings.Contains(q, "product_analytics.events") {
		t.Errorf("unfiltered counts query still reads the events table:\n%s", q)
	}
	for _, banned := range []string{"JOIN", "distinct_id", "countDistinct"} {
		if strings.Contains(q, banned) {
			t.Errorf("query contains %q, want it gone:\n%s", banned, q)
		}
	}
	for _, want := range []string{
		"uniq(s.session_id) AS sessions_count",
		"uniqIf(s.user_id, ifNull(s.user_id, '') != '') AS users_count",
		"FROM experimental.sessions AS s",
		"s.project_id = @projectId",
		"s.datetime >= toDateTime(@startSec)",
		"s.datetime < toDateTime(@endSec)",
		"SETTINGS " + countsQuerySettings,
	} {
		if !strings.Contains(q, want) {
			t.Errorf("query missing %q:\n%s", want, q)
		}
	}
	if strings.Contains(q, "BETWEEN") {
		t.Errorf("query uses BETWEEN, want a half-open range:\n%s", q)
	}
}

func TestBuildCountsQueryUsesSemiJoinNotJoin(t *testing.T) {
	q := buildCountsQuery(7, &model.SessionsSearchRequest{
		StartDate:   1_700_000_000_000,
		EndDate:     1_700_604_800_000,
		EventsOrder: "and",
		Filters: []model.Filter{
			{IsEvent: true, Name: "CLICK", Operator: "=", Value: []string{"buy"}},
		},
	}, charts.NewParams())

	if strings.Contains(q, "JOIN") {
		t.Errorf("event-filtered query still uses a JOIN, want IN:\n%s", q)
	}
	if !strings.Contains(q, "s.session_id IN (") {
		t.Errorf("event-filtered query missing the IN semi-join:\n%s", q)
	}
	if strings.Contains(q, "any(distinct_id)") {
		t.Errorf("query still aggregates distinct_id:\n%s", q)
	}
}

func TestEventSessionsSubqueryNone(t *testing.T) {
	if got := eventSessionsSubquery(nil, nil, "and"); got != "" {
		t.Errorf("no event filters should yield no subquery, got:\n%s", got)
	}
}

func TestEventSessionsSubquerySingleEventPushedDown(t *testing.T) {
	got := eventSessionsSubquery([]string{`e."$event_name" = 'CLICK'`}, nil, "and")

	if !strings.Contains(got, `e."$event_name" = 'CLICK'`) {
		t.Errorf("single event condition not pushed into WHERE:\n%s", got)
	}
	if strings.Contains(got, "GROUP BY") {
		t.Errorf("single-event subquery should not aggregate:\n%s", got)
	}
}

func TestEventSessionsSubqueryMultiEventGetsOrPrefilter(t *testing.T) {
	evs := []string{`e."$event_name" = 'CLICK'`, `e."$event_name" = 'LOCATION'`}

	for _, order := range []string{"and", "or", "then"} {
		got := eventSessionsSubquery(evs, nil, order)

		want := `(e."$event_name" = 'CLICK' OR e."$event_name" = 'LOCATION')`
		if !strings.Contains(got, want) {
			t.Errorf("order %q: missing OR prefilter %q:\n%s", order, want, got)
		}
		if !strings.Contains(got, "HAVING") {
			t.Errorf("order %q: prefilter must not replace the HAVING:\n%s", order, got)
		}
		if !strings.Contains(got, "GROUP BY") {
			t.Errorf("order %q: missing GROUP BY:\n%s", order, got)
		}
	}
}

func TestEventSessionsSubqueryUnknownOrderKeepsOldBehaviour(t *testing.T) {
	evs := []string{`e."$event_name" = 'CLICK'`, `e."$event_name" = 'LOCATION'`}
	got := eventSessionsSubquery(evs, nil, "somethingelse")

	if strings.Contains(got, " OR ") {
		t.Errorf("unknown order must not gain a prefilter:\n%s", got)
	}
	if strings.Contains(got, "HAVING") {
		t.Errorf("unknown order should produce no HAVING:\n%s", got)
	}
}

func TestEventSessionsSubqueryGlobalPropertyFiltersOnly(t *testing.T) {
	got := eventSessionsSubquery(nil, []string{`e."$browser" = 'Chrome'`}, "and")

	if got == "" {
		t.Fatal("global property filters must still produce a subquery")
	}
	if !strings.Contains(got, `e."$browser" = 'Chrome'`) {
		t.Errorf("global property filter missing:\n%s", got)
	}
	if strings.Contains(got, " OR ") {
		t.Errorf("no event names to prefilter on, got an OR:\n%s", got)
	}
}

func TestBuildCountsQueryNegativeEventsUseNotIn(t *testing.T) {
	q := buildCountsQuery(7, &model.SessionsSearchRequest{
		StartDate:   1_700_000_000_000,
		EndDate:     1_700_604_800_000,
		EventsOrder: "and",
		Filters: []model.Filter{
			{
				IsEvent: true, Name: "CLICK", Operator: "and",
				Filters: []model.Filter{
					{Name: "label", Operator: "isNot", Value: []string{"buy"}},
				},
			},
		},
	}, charts.NewParams())

	if strings.Contains(q, "ANTI JOIN") {
		t.Errorf("negative filters still use LEFT ANTI JOIN:\n%s", q)
	}
	if !strings.Contains(q, "s.session_id NOT IN (") {
		t.Errorf("negative filters missing NOT IN:\n%s", q)
	}
}

func didEvent(name string) model.Filter {
	return model.Filter{IsEvent: true, Name: name, Operator: "="}
}

func TestBuildUnionCountsQueryCountsEachSessionOnceAcrossRequests(t *testing.T) {
	win := model.SessionsSearchRequest{StartDate: 1_700_000_000_000, EndDate: 1_700_086_400_000, EventsOrder: "and"}
	a, b := win, win
	a.Filters = []model.Filter{didEvent("CLICK")}
	b.Filters = []model.Filter{didEvent("LOCATION")}
	qp := charts.NewParams()
	q := buildUnionCountsQuery(7, []*model.SessionsSearchRequest{&a, &b}, qp)

	if n := strings.Count(q, "s.session_id IN ("); n != 2 {
		t.Errorf("want one semi-join per request, got %d:\n%s", n, q)
	}
	if !strings.Contains(q, ")\n      OR (") {
		t.Errorf("the requests' conditions must be OR'ed groups:\n%s", q)
	}
	if strings.Count(q, "s.project_id = @projectId") != 1 {
		t.Errorf("the window must be set once, outside the groups:\n%s", q)
	}
	if !strings.Contains(q, "uniq(s.session_id) AS sessions_count") {
		t.Errorf("sessions must be counted once each:\n%s", q)
	}
	if len(qp.Values()) < 5 { // the window's three plus one value per request
		t.Errorf("both requests' values must be bound under their own names, got %v", qp.Values())
	}
}

func TestBuildUnionCountsQueryARequestWithoutFiltersIsTheWholeWindow(t *testing.T) {
	win := model.SessionsSearchRequest{StartDate: 1_700_000_000_000, EndDate: 1_700_086_400_000, EventsOrder: "and"}
	a, everyone := win, win
	a.Filters = []model.Filter{didEvent("CLICK")}
	q := buildUnionCountsQuery(7, []*model.SessionsSearchRequest{&a, &everyone}, charts.NewParams())

	if strings.Contains(q, "session_id IN (") || strings.Contains(q, " OR ") {
		t.Errorf("a segment with no rules matches every session; want the plain window:\n%s", q)
	}
}
