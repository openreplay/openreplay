package charts

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/go-playground/validator/v10"

	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
)

func featuresPayload(filters ...model.Filter) *Payload {
	p := heatmapPayload("")
	p.MetricType = MetricTypeFeatures
	p.MetricOf = "userCount"
	p.ViewType = model.ViewTypeScatterPlot
	p.Series = []model.Series{{Name: "s1", Filter: model.FilterGroup{Filters: filters, EventsOrder: "or"}}}
	return p
}

func TestFeaturesQueries(t *testing.T) {
	p := featuresPayload()
	qb, err := NewQueryBuilder(logger.New(), p, nil)
	if err != nil {
		t.Fatal(err)
	}
	f, ok := qb.(*FeaturesQueryBuilder)
	if !ok {
		t.Fatalf("got %T", qb)
	}

	q, params, err := f.buildUsersQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	checkBindable(t, q, params)
	mustContain(t, q,
		"uniqExact(coalesce(user_id, toString(user_uuid))) AS total_users",
		"FROM experimental.sessions AS s",
		"s.project_id = @projectId",
		// the sessions may have started up to 2 hours before the period
		"(s.datetime >= toDateTime(@sessionsStartTimestamp/1000) OR s.datetime >= toDateTime((@sessionsStartTimestamp-s.duration)/1000)) AND",
		"s.datetime <= toDateTime(@endTimestamp/1000)",
	)
	mustNotContain(t, q, "product_analytics.events", "s.datetime >= toDateTime(@startTimestamp/1000)")
	if got := params["sessionsStartTimestamp"]; got != uint64(1700000000000-2*60*60*1000) {
		t.Errorf("sessionsStartTimestamp: %v", got)
	}

	q, params, err = f.buildEventsQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	checkBindable(t, q, params)
	mustContain(t, q,
		"FROM product_analytics.events AS main",
		"main.project_id = @projectId",
		"main.created_at >= toDateTime(@startTimestamp / 1000)",
		// no metricValue: the clicks, the page visits and the custom events
		`((main."$auto_captured" AND main."$event_name" = 'CLICK') OR (main."$auto_captured" AND main."$event_name" = 'LOCATION') OR NOT main."$auto_captured")`,
		// the most recent version of each event
		`argMax(coalesce(nullIf(main."$user_id", ''), main.distinct_id), main._timestamp) AS user_id`,
		`GROUP BY main."$event_name", main."$auto_captured", main.session_id, main.created_at, main.event_id`,
		"HAVING NOT is_deleted",
		"count() AS events_count",
		"uniqExact(user_id) AS users_count",
		// the label of the clicks, the path of the page visits
		"argMax("+featuresValueExpr+", main._timestamp) AS value",
		`toString(getSubcolumn(main."$properties", 'label'))`,
		`toString(main."$current_path")`,
		"GROUP BY event_name, auto_captured, value",
		// the total of all the events, not only the top ones
		"sum(events_count) OVER () AS total_events",
		"ORDER BY events_count DESC, event_name, value",
		"LIMIT @maxEvents",
	)
	mustNotContain(t, q, "experimental.sessions", "session_id IN")
	if params["maxEvents"] != MaxFeaturesEvents {
		t.Errorf("maxEvents: %v", params["maxEvents"])
	}
}

func TestFeaturesMetricValue(t *testing.T) {
	f := &FeaturesQueryBuilder{Logger: logger.New()}
	click := `(main."$auto_captured" AND main."$event_name" = 'CLICK')`
	location := `(main."$auto_captured" AND main."$event_name" = 'LOCATION')`
	custom := `NOT main."$auto_captured"`
	cases := []struct {
		metricValue []string
		want        string
	}{
		{nil, "(" + click + " OR " + location + " OR " + custom + ")"},
		{[]string{}, "(" + click + " OR " + location + " OR " + custom + ")"},
		{[]string{"click"}, "(" + click + ")"},
		{[]string{"custom"}, "(" + custom + ")"},
		{[]string{"CUSTOM", "Location", "location"}, "(" + location + " OR " + custom + ")"},
	}
	for _, c := range cases {
		p := featuresPayload()
		p.MetricValue = c.metricValue
		q, params, err := f.buildEventsQuery(p, p.Series[0])
		if err != nil {
			t.Fatalf("%v: %v", c.metricValue, err)
		}
		checkBindable(t, q, params)
		mustContain(t, q, "AND "+c.want+"\n")
	}

	p := featuresPayload()
	p.MetricValue = []string{"click", "input"}
	if _, _, err := f.buildEventsQuery(p, p.Series[0]); err == nil {
		t.Error("input is not a kind of events of the features metric")
	}

	// the users of the period don't depend on metricValue
	p.MetricValue = []string{"click"}
	q, _, err := f.buildUsersQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	mustNotContain(t, q, "CLICK", "product_analytics.events")
}

func TestFeaturesQueriesWithFilters(t *testing.T) {
	f := &FeaturesQueryBuilder{Logger: logger.New()}
	browser := model.Filter{Name: "userBrowser", Operator: "is", Value: []string{"Chrome"}, AutoCaptured: true}
	duration := model.Filter{Name: "duration", Operator: "is", Value: []string{"30000", ""}, AutoCaptured: true}
	click := model.Filter{Name: "CLICK", IsEvent: true, Operator: "isAny", AutoCaptured: true, PropertyOrder: "and",
		Filters: []model.Filter{{Name: "label", Operator: "is", Value: []string{"buy"}}}}

	build := func(filters ...model.Filter) (string, string) {
		t.Helper()
		p := featuresPayload(filters...)
		usersQ, params, err := f.buildUsersQuery(p, p.Series[0])
		if err != nil {
			t.Fatal(err)
		}
		checkBindable(t, usersQ, params)
		eventsQ, params, err := f.buildEventsQuery(p, p.Series[0])
		if err != nil {
			t.Fatal(err)
		}
		checkBindable(t, eventsQ, params)
		return usersQ, eventsQ
	}

	// a session filter that exists on the events table: no sessions table for the events
	usersQ, eventsQ := build(browser)
	mustContain(t, usersQ, "FROM experimental.sessions AS s", "s.user_browser")
	mustContain(t, eventsQ, `main."$browser"`)
	mustNotContain(t, eventsQ, "experimental.sessions", "session_id IN")

	// a session-only filter: the events are narrowed to the matching sessions,
	// the ones that started up to 2 hours before the period included
	usersQ, eventsQ = build(duration)
	mustContain(t, usersQ, "s.duration >= ", featuresUsersStartCondition)
	mustContain(t, eventsQ,
		"main.session_id IN (SELECT session_id FROM (",
		"s.duration >= ",
		"s.datetime >= toDateTime(@sessionsStartTimestamp/1000)",
	)
	// the wider bound is only for the users
	mustNotContain(t, eventsQ, "s.duration)/1000")

	// an event filter: both queries are narrowed to the sessions with that event
	usersQ, eventsQ = build(click)
	mustContain(t, usersQ, "product_analytics.events", "experimental.sessions", "total_users")
	mustContain(t, eventsQ, "main.session_id IN (SELECT session_id FROM (")
}

func TestFeaturesValidation(t *testing.T) {
	v := validator.New()
	v.RegisterStructValidation(model.ValidateMetricFields, model.MetricPayload{})
	base := model.MetricPayload{
		StartTimestamp: 1796229000000, EndTimestamp: 1796315400000, Density: 24, Limit: 20, Page: 1,
		MetricType: "features", MetricOf: "userCount", MetricFormat: "sessionCount",
	}
	for viewType, ok := range map[string]bool{"scatterPlot": true, "barChart": true, "lineChart": false} {
		p := base
		p.ViewType = viewType
		if err := v.Struct(p); (err == nil) != ok {
			t.Errorf("viewType %s: %v", viewType, err)
		}
	}
	for metricOf, ok := range map[string]bool{"userCount": true, "eventCount": true, "sessionCount": false} {
		p := base
		p.ViewType, p.MetricOf = "barChart", metricOf
		if err := v.Struct(p); (err == nil) != ok {
			t.Errorf("metricOf %s: %v", metricOf, err)
		}
	}
}

func TestFeaturesMetricValueValidation(t *testing.T) {
	v := validator.New()
	v.RegisterStructValidation(model.ValidateMetricFields, model.MetricPayload{})
	base := model.MetricPayload{
		StartTimestamp: 1796229000000, EndTimestamp: 1796315400000, Density: 24, Limit: 20, Page: 1,
		MetricType: "features", MetricOf: "userCount", MetricFormat: "sessionCount", ViewType: "barChart",
	}
	for _, c := range []struct {
		metricValue []string
		ok          bool
	}{
		{nil, true}, {[]string{}, true}, {[]string{"click", "location", "custom"}, true}, {[]string{"Click"}, true},
		{[]string{"input"}, false}, {[]string{"click", "title"}, false},
		// the empty values are ignored (they are removed from the payload),
		// and don't hide the next ones
		{[]string{""}, true}, {[]string{"", "input"}, false}, {[]string{"", "click"}, true}, {[]string{"click", " "}, true},
	} {
		p := base
		p.MetricValue = c.metricValue
		if err := v.Struct(p); (err == nil) != c.ok {
			t.Errorf("metricValue %q: %v", c.metricValue, err)
		}
		// the query builder agrees with the validation
		fp := featuresPayload()
		fp.MetricValue = c.metricValue
		if _, _, err := (&FeaturesQueryBuilder{Logger: logger.New()}).buildEventsQuery(fp, fp.Series[0]); (err == nil) != c.ok {
			t.Errorf("buildEventsQuery metricValue %q: %v", c.metricValue, err)
		}
	}
	// the other metrics keep their own values
	p := base
	p.MetricType, p.MetricOf, p.ViewType, p.MetricValue = "pathAnalysis", "sessionCount", "sunburst", []string{"input"}
	if err := v.Struct(p); err != nil {
		t.Errorf("pathAnalysis: %v", err)
	}
}

func TestCleanMetricValue(t *testing.T) {
	if got := model.CleanMetricValue(nil); got != nil {
		t.Errorf("nil: %v", got)
	}
	for _, c := range []struct{ in, want []string }{
		{[]string{}, []string{}},
		{[]string{""}, []string{}},
		{[]string{"", "click", " ", "Custom"}, []string{"click", "Custom"}},
		{[]string{"location"}, []string{"location"}},
	} {
		got := model.CleanMetricValue(c.in)
		if got == nil || fmt.Sprint(got) != fmt.Sprint(c.want) {
			t.Errorf("%q: got %q, want %q", c.in, got, c.want)
		}
	}

	// only the empty values: all the kinds of events, as without metricValue
	p := featuresPayload()
	p.MetricValue = []string{"", " "}
	q, _, err := (&FeaturesQueryBuilder{Logger: logger.New()}).buildEventsQuery(p, p.Series[0])
	if err != nil {
		t.Fatal(err)
	}
	mustContain(t, q, `'CLICK'`, `= 'LOCATION')`, `OR NOT main."$auto_captured")`)
}

func TestFeaturesJSON(t *testing.T) {
	label := "Buy now"
	b, _ := json.Marshal(FeaturesData{
		Events: []FeatureEvent{
			{EventName: "CLICK", AutoCaptured: true, Value: &label, EventsCount: 500, UsersCount: 80},
			{EventName: "checkout", EventsCount: 50, UsersCount: 35},
		},
		TotalUsers: 120, TotalEvents: 900,
	})
	if got := string(b); got != `{"events":[{"eventName":"CLICK","autoCaptured":true,"value":"Buy now","eventsCount":500,"usersCount":80},{"eventName":"checkout","autoCaptured":false,"value":null,"eventsCount":50,"usersCount":35}],"totalUsers":120,"totalEvents":900}` {
		t.Errorf("json: %s", got)
	}
}
