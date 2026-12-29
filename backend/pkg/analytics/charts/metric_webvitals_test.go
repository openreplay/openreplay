package charts

import (
	"encoding/json"
	"math"
	"testing"
)

// good is up to the first edge, included; medium up to the second one, included
var webVitalsEdges = []struct {
	metric       string
	good, medium float64
}{
	{"dom_building_time", 300, 600},
	{"ttfb", 200, 600},
	{"speed_index", 3400, 5800},
	{"first_contentful_paint_time", 1800, 3000},
	{"largest_contentful_paint", 2500, 4000},
	{"cumulative_layout_shift", 0.1, 0.25},
}

func TestWebVitalsStatus(t *testing.T) {
	if len(webVitalsEdges) != len(webVitalsRanges) {
		t.Fatalf("%d metrics tested, %d defined", len(webVitalsEdges), len(webVitalsRanges))
	}
	for _, m := range webVitalsEdges {
		r, ok := webVitalsRanges[m.metric]
		if !ok {
			t.Fatalf("no ranges for %s", m.metric)
		}
		// half of the whole-number step for the timings, 0.0005 for CLS
		step := 0.5
		if m.metric == "cumulative_layout_shift" {
			step = 0.0005
		}
		for _, c := range []struct {
			name  string
			value float64
			want  string
		}{
			{"negative", -step, "bad"},
			{"zero", 0, "good"},
			{"below the good edge", m.good - step, "good"},
			{"good edge", m.good, "good"},
			{"right above the good edge", math.Nextafter(m.good, math.Inf(1)), "medium"},
			{"above the good edge", m.good + step, "medium"},
			{"one step above the good edge", m.good + 2*step, "medium"},
			{"below the medium edge", m.medium - step, "medium"},
			{"medium edge", m.medium, "medium"},
			{"right above the medium edge", math.Nextafter(m.medium, math.Inf(1)), "bad"},
			{"above the medium edge", m.medium + step, "bad"},
		} {
			t.Run(m.metric+"/"+c.name, func(t *testing.T) {
				if got := statusFor(c.value, r); got != c.want {
					t.Errorf("%v: got %s, want %s", c.value, got, c.want)
				}
			})
		}
	}
}

// every aggregate gets the status of its own value
func TestWebVitalsMetricStatuses(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	fcp := webVitalsRanges["first_contentful_paint_time"]
	m := buildMetricFromValues(f(1800), f(3000.5), f(1800.5), f(0), f(3000), f(3001), fcp)
	want := WebVitalsMetric{
		Min: 1800, MinStatus: "good",
		Max: 3000.5, MaxStatus: "bad",
		Avg: 1800.5, AvgStatus: "medium",
		P50: 0, P50Status: "good",
		P75: 3000, P75Status: "medium",
		P90: 3001, P90Status: "bad",
		Good: fcp.good, Medium: fcp.medium, Bad: fcp.bad,
	}
	got, _ := json.Marshal(m)
	if exp, _ := json.Marshal(want); string(got) != string(exp) {
		t.Errorf("got  %s\nwant %s", got, exp)
	}
}

// a metric nobody reported is NULL, or NaN for an average: both are a 0 rated good
func TestWebVitalsMissingValues(t *testing.T) {
	var none *float64
	nan := math.NaN()
	for name, v := range map[string]*float64{"null": none, "nan": &nan} {
		for metric, r := range webVitalsRanges {
			got, err := json.Marshal(buildMetricFromValues(v, v, v, v, v, v, r))
			if err != nil {
				t.Fatalf("%s %s: %v", name, metric, err)
			}
			if want, _ := json.Marshal(buildDefaultMetric(r)); string(got) != string(want) {
				t.Errorf("%s %s: got %s, want %s", name, metric, got, want)
			}
		}
	}
}

// the ranges are part of the response, the UI builds its session filters on them
func TestWebVitalsRangesJSON(t *testing.T) {
	for metric, want := range map[string]string{
		"dom_building_time":           `[[0,300],[301,600],[601]]`,
		"ttfb":                        `[[0,200],[201,600],[601]]`,
		"speed_index":                 `[[0,3400],[3401,5800],[5801]]`,
		"first_contentful_paint_time": `[[0,1800],[1801,3000],[3001]]`,
		"largest_contentful_paint":    `[[0,2500],[2501,4000],[4001]]`,
		"cumulative_layout_shift":     `[[0,0.1],[0.1,0.25],[0.25]]`,
	} {
		m := buildDefaultMetric(webVitalsRanges[metric])
		if got, _ := json.Marshal([]any{m.Good, m.Medium, m.Bad}); string(got) != want {
			t.Errorf("%s: got %s, want %s", metric, got, want)
		}
	}
}
