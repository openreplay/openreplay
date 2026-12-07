package charts

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/go-playground/validator/v10"

	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
	tagAdmin "openreplay/backend/pkg/tags/admin"
)

var storedTags = []tagAdmin.TagsForFiltersItem{
	{TagID: 147, Name: "checkout"},
	{TagID: 152, Name: "search"},
	{TagID: 160, Name: "wishlist"},
}

func tagFilter(operator string, ids ...string) model.Filter {
	return model.Filter{Name: "TAG_TRIGGER", IsEvent: true, Operator: operator, PropertyOrder: "and", Value: ids}
}

func featuresPayload(filters ...model.Filter) *Payload {
	p := heatmapPayload("")
	p.MetricType = MetricTypeFeatures
	p.MetricOf = "userCount"
	p.ViewType = model.ViewTypeScatterPlot
	p.Series = []model.Series{{Name: "s1", Filter: model.FilterGroup{Filters: filters, EventsOrder: "or"}}}
	return p
}

func TestFeaturesSelectTags(t *testing.T) {
	byProperty := model.Filter{Name: "TAG_TRIGGER", IsEvent: true, Operator: "isAny", AutoCaptured: true,
		Filters: []model.Filter{{Name: "tag_id", Operator: "is", Value: []string{"160"}}}}
	cases := []struct {
		name    string
		filters []model.Filter
		want    string
	}{
		{"no filter: all the stored tags", nil, "147:checkout 152:search 160:wishlist"},
		{"the tags of the filters, in their order", []model.Filter{tagFilter("is", "152"), tagFilter("is", "147", "152")}, "152:search 147:checkout"},
		{"a tag_id property", []model.Filter{byProperty}, "160:wishlist"},
		{"a filter without a tag: all the stored tags", []model.Filter{tagFilter("isAny")}, "147:checkout 152:search 160:wishlist"},
		{"excluded tags", []model.Filter{tagFilter("isNot", "152")}, "147:checkout 160:wishlist"},
		{"a tag that is not stored anymore", []model.Filter{tagFilter("is", "999", "abc")}, "999:"},
	}
	for _, c := range cases {
		tagFilters, others := splitTagFilters(c.filters)
		if len(others) != 0 {
			t.Errorf("%s: unexpected other filters %v", c.name, others)
		}
		got := ""
		for i, tag := range selectTags(tagFilters, storedTags) {
			if i > 0 {
				got += " "
			}
			got += fmt.Sprintf("%d:%s", tag.TagID, tag.TagName)
		}
		if got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

func TestFeaturesQueries(t *testing.T) {
	p := featuresPayload(tagFilter("is", "152"), tagFilter("is", "147"))
	qb, err := NewQueryBuilder(logger.New(), p, nil)
	if err != nil {
		t.Fatal(err)
	}
	f, ok := qb.(*FeaturesQueryBuilder)
	if !ok {
		t.Fatalf("got %T", qb)
	}

	tagFilters, others := splitTagFilters(p.Series[0].Filter.Filters)
	tags := selectTags(tagFilters, storedTags)
	q, params, err := f.buildTagsQuery(p, p.Series[0], others, tags)
	if err != nil {
		t.Fatal(err)
	}
	checkBindable(t, q, params)
	mustContain(t, q,
		"uniqExact(main.distinct_id) AS users_count",
		"FROM product_analytics.events AS main",
		"main.project_id = @projectId",
		`main."$event_name" = 'TAG_TRIGGER'`,
		"main.created_at >= toDateTime(@startTimestamp / 1000)",
		"tag_id IN (@p1, @p2)",
		"GROUP BY tag_id",
	)
	mustNotContain(t, q, "experimental.sessions", "session_id IN")
	if params["p1"] != int64(152) || params["p2"] != int64(147) {
		t.Errorf("tag ids: %v", params)
	}

	q, params, err = f.buildTotalQuery(p, p.Series[0], others)
	if err != nil {
		t.Fatal(err)
	}
	checkBindable(t, q, params)
	mustContain(t, q,
		"uniqExact(coalesce(nullIf(user_id, ''), toString(user_uuid))) AS total_users",
		"FROM experimental.sessions AS s",
		"s.project_id = @projectId",
	)
	// the tags don't narrow the users of the period
	mustNotContain(t, q, "TAG_TRIGGER", "product_analytics.events")
}

func TestFeaturesQueriesWithFilters(t *testing.T) {
	f := &FeaturesQueryBuilder{Logger: logger.New()}
	browser := model.Filter{Name: "userBrowser", Operator: "is", Value: []string{"Chrome"}, AutoCaptured: true}
	duration := model.Filter{Name: "duration", Operator: "is", Value: []string{"1000", "5000"}, AutoCaptured: true}
	click := model.Filter{Name: "CLICK", IsEvent: true, Operator: "isAny", AutoCaptured: true, PropertyOrder: "and",
		Filters: []model.Filter{{Name: "label", Operator: "is", Value: []string{"buy"}}}}

	build := func(filters ...model.Filter) (string, string) {
		t.Helper()
		p := featuresPayload(append([]model.Filter{tagFilter("is", "152")}, filters...)...)
		tagFilters, others := splitTagFilters(p.Series[0].Filter.Filters)
		if len(others) != len(filters) {
			t.Fatalf("other filters: %v", others)
		}
		tagsQ, params, err := f.buildTagsQuery(p, p.Series[0], others, selectTags(tagFilters, storedTags))
		if err != nil {
			t.Fatal(err)
		}
		checkBindable(t, tagsQ, params)
		totalQ, params, err := f.buildTotalQuery(p, p.Series[0], others)
		if err != nil {
			t.Fatal(err)
		}
		checkBindable(t, totalQ, params)
		return tagsQ, totalQ
	}

	// a session filter that exists on the events table: no sessions table for the tags
	tagsQ, totalQ := build(browser)
	mustContain(t, tagsQ, `main."$browser"`)
	mustNotContain(t, tagsQ, "experimental.sessions", "session_id IN")
	mustContain(t, totalQ, "FROM experimental.sessions AS s", "s.user_browser")

	// a session-only filter: the tags are narrowed to the matching sessions
	tagsQ, totalQ = build(browser, duration)
	mustContain(t, tagsQ, "main.session_id IN (SELECT session_id FROM (", "experimental.sessions")
	mustContain(t, totalQ, "s.duration")

	// an event filter: both queries are narrowed to the sessions with that event
	tagsQ, totalQ = build(click)
	mustContain(t, tagsQ, "main.session_id IN (SELECT session_id FROM (", `main."$event_name" = 'TAG_TRIGGER'`)
	mustContain(t, totalQ, "product_analytics.events", "experimental.sessions", "total_users")
	mustNotContain(t, totalQ, "TAG_TRIGGER")
}

func TestFeaturesValidation(t *testing.T) {
	v := validator.New()
	v.RegisterStructValidation(model.ValidateMetricFields, model.MetricPayload{})
	rejected := func(p model.MetricPayload, tag string) bool {
		if errs, ok := v.Struct(p).(validator.ValidationErrors); ok {
			for _, fe := range errs {
				if fe.Tag() == tag {
					return true
				}
			}
		}
		return false
	}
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
	p := base
	p.ViewType, p.MetricOf = "scatterPlot", "sessionCount"
	if !rejected(p, "oneof:userCount") {
		t.Error("features only counts users")
	}
	p = base
	p.ViewType, p.MetricType = "scatterPlot", "timeseries"
	if !rejected(p, "features_only") {
		t.Error("scatterPlot is only for features")
	}
}

func TestFeaturesJSON(t *testing.T) {
	b, _ := json.Marshal(FeaturesData{Tags: []FeatureUsers{{TagID: 152, TagName: "search", UsersCount: 40}}, TagsUsersCount: 40, TotalUsersCount: 900})
	if got := string(b); got != `{"tags":[{"tagId":152,"tagName":"search","usersCount":40}],"tagsUsersCount":40,"totalUsersCount":900}` {
		t.Errorf("json: %s", got)
	}
}
