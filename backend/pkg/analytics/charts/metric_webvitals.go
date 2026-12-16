package charts

import (
	"context"
	"fmt"
	"math"
	"openreplay/backend/pkg/logger"
	"strings"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
)

type WebVitalsMetric struct {
	Min       float64   `json:"Min"`
	MinStatus string    `json:"MinStatus"`
	Avg       float64   `json:"Avg"`
	AvgStatus string    `json:"AvgStatus"`
	Max       float64   `json:"Max"`
	MaxStatus string    `json:"MaxStatus"`
	P50       float64   `json:"P50"`
	P50Status string    `json:"P50Status"`
	P75       float64   `json:"P75"`
	P75Status string    `json:"P75Status"`
	P90       float64   `json:"P90"`
	P90Status string    `json:"P90Status"`
	Good      []float64 `json:"good"`
	Medium    []float64 `json:"medium"`
	Bad       []float64 `json:"bad"`
}

type WebVitalsResponse struct {
	DomBuildingTime          WebVitalsMetric `json:"domBuildingTime"`
	Ttfb                     WebVitalsMetric `json:"ttfb"`
	SpeedIndex               WebVitalsMetric `json:"speedIndex"`
	FirstContentfulPaintTime WebVitalsMetric `json:"firstContentfulPaintTime"`
	Lcp                      WebVitalsMetric `json:"lcp"`
	Cls                      WebVitalsMetric `json:"cls"`
}

// webVitalsRanges are also sent to the UI, which filters sessions with them.
// The values are decimals: a rating goes up to its upper edge, included, and
// the next one starts right above it (see statusFor). CLS is a score, not ms.
var webVitalsRanges = map[string]struct{ good, medium, bad []float64 }{
	"dom_building_time":           {good: []float64{0, 300}, medium: []float64{301, 600}, bad: []float64{601}},
	"ttfb":                        {good: []float64{0, 200}, medium: []float64{201, 600}, bad: []float64{601}},
	"speed_index":                 {good: []float64{0, 3400}, medium: []float64{3401, 5800}, bad: []float64{5801}},
	"first_contentful_paint_time": {good: []float64{0, 1800}, medium: []float64{1801, 3000}, bad: []float64{3001}},
	"largest_contentful_paint":    {good: []float64{0, 2500}, medium: []float64{2501, 4000}, bad: []float64{4001}},
	"cumulative_layout_shift":     {good: []float64{0, 0.1}, medium: []float64{0.1, 0.25}, bad: []float64{0.25}},
}

type scannedValues struct {
	domMin, domMax                     *float64
	domAvg, domP50, domP75, domP90     *float64
	ttfbMin, ttfbMax                   *float64
	ttfbAvg, ttfbP50, ttfbP75, ttfbP90 *float64
	siMin, siMax                       *float64
	siAvg, siP50, siP75, siP90         *float64
	fcpMin, fcpMax                     *float64
	fcpAvg, fcpP50, fcpP75, fcpP90     *float64
	lcpMin, lcpMax                     *float64
	lcpAvg, lcpP50, lcpP75, lcpP90     *float64
	clsMin, clsMax                     *float64
	clsAvg, clsP50, clsP75, clsP90     *float64
}

type WebVitalsQueryBuilder struct {
	Logger logger.Logger
}

func (h WebVitalsQueryBuilder) Execute(ctx context.Context, p *Payload, conn driver.Conn) (interface{}, error) {
	query, params, err := h.buildQuery(p)
	if err != nil {
		return nil, err
	}
	rows, err := conn.Query(ctx, query, convertParams(params)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	resp := WebVitalsResponse{
		DomBuildingTime:          buildDefaultMetric(webVitalsRanges["dom_building_time"]),
		Ttfb:                     buildDefaultMetric(webVitalsRanges["ttfb"]),
		SpeedIndex:               buildDefaultMetric(webVitalsRanges["speed_index"]),
		FirstContentfulPaintTime: buildDefaultMetric(webVitalsRanges["first_contentful_paint_time"]),
		Lcp:                      buildDefaultMetric(webVitalsRanges["largest_contentful_paint"]),
		Cls:                      buildDefaultMetric(webVitalsRanges["cumulative_layout_shift"]),
	}

	if rows.Next() {
		var vals scannedValues
		err = rows.Scan(
			&vals.domMin, &vals.domAvg, &vals.domMax, &vals.domP50, &vals.domP75, &vals.domP90,
			&vals.ttfbMin, &vals.ttfbAvg, &vals.ttfbMax, &vals.ttfbP50, &vals.ttfbP75, &vals.ttfbP90,
			&vals.siMin, &vals.siAvg, &vals.siMax, &vals.siP50, &vals.siP75, &vals.siP90,
			&vals.fcpMin, &vals.fcpAvg, &vals.fcpMax, &vals.fcpP50, &vals.fcpP75, &vals.fcpP90,
			&vals.lcpMin, &vals.lcpAvg, &vals.lcpMax, &vals.lcpP50, &vals.lcpP75, &vals.lcpP90,
			&vals.clsMin, &vals.clsAvg, &vals.clsMax, &vals.clsP50, &vals.clsP75, &vals.clsP90,
		)
		if err != nil {
			return nil, err
		}

		if vals.hasData() {
			resp.DomBuildingTime = buildMetricFromValues(
				vals.domMin, vals.domMax, vals.domAvg, vals.domP50, vals.domP75, vals.domP90,
				webVitalsRanges["dom_building_time"],
			)
			resp.Ttfb = buildMetricFromValues(
				vals.ttfbMin, vals.ttfbMax, vals.ttfbAvg, vals.ttfbP50, vals.ttfbP75, vals.ttfbP90,
				webVitalsRanges["ttfb"],
			)
			resp.SpeedIndex = buildMetricFromValues(
				vals.siMin, vals.siMax, vals.siAvg, vals.siP50, vals.siP75, vals.siP90,
				webVitalsRanges["speed_index"],
			)
			resp.FirstContentfulPaintTime = buildMetricFromValues(
				vals.fcpMin, vals.fcpMax, vals.fcpAvg, vals.fcpP50, vals.fcpP75, vals.fcpP90,
				webVitalsRanges["first_contentful_paint_time"],
			)
			resp.Lcp = buildMetricFromValues(
				vals.lcpMin, vals.lcpMax, vals.lcpAvg, vals.lcpP50, vals.lcpP75, vals.lcpP90,
				webVitalsRanges["largest_contentful_paint"],
			)
			resp.Cls = buildMetricFromValues(
				vals.clsMin, vals.clsMax, vals.clsAvg, vals.clsP50, vals.clsP75, vals.clsP90,
				webVitalsRanges["cumulative_layout_shift"],
			)
		}
	}

	return resp, nil
}

func (v *scannedValues) hasData() bool {
	return v.domMin != nil || v.ttfbMin != nil || v.siMin != nil ||
		v.fcpMin != nil || v.lcpMin != nil || v.clsMin != nil
}

func safeFloat64(val interface{}) float64 {
	switch v := val.(type) {
	case *float64:
		if v != nil && !math.IsNaN(*v) {
			return *v
		}
	}
	return 0
}

func buildDefaultMetric(r struct{ good, medium, bad []float64 }) WebVitalsMetric {
	return WebVitalsMetric{
		Min:       0,
		MinStatus: "good",
		Avg:       0,
		AvgStatus: "good",
		Max:       0,
		MaxStatus: "good",
		P50:       0,
		P50Status: "good",
		P75:       0,
		P75Status: "good",
		P90:       0,
		P90Status: "good",
		Good:      r.good,
		Medium:    r.medium,
		Bad:       r.bad,
	}
}

func buildMetricFromValues(min, max, avg, p50, p75, p90 interface{}, r struct{ good, medium, bad []float64 }) WebVitalsMetric {
	return buildMetric(
		safeFloat64(min), safeFloat64(avg), safeFloat64(max),
		safeFloat64(p50), safeFloat64(p75), safeFloat64(p90), r)
}

func statusFor(v float64, r struct{ good, medium, bad []float64 }) string {
	switch {
	case v >= r.good[0] && v <= r.good[1]:
		return "good"
	case v > r.good[1] && v <= r.medium[1]:
		return "medium"
	default:
		return "bad"
	}
}

func buildMetric(min, avg, max, p50, p75, p90 float64, r struct{ good, medium, bad []float64 }) WebVitalsMetric {
	return WebVitalsMetric{
		Min:       min,
		MinStatus: statusFor(min, r),
		Avg:       avg,
		AvgStatus: statusFor(avg, r),
		Max:       max,
		MaxStatus: statusFor(max, r),
		P50:       p50,
		P50Status: statusFor(p50, r),
		P75:       p75,
		P75Status: statusFor(p75, r),
		P90:       p90,
		P90Status: statusFor(p90, r),
		Good:      r.good,
		Medium:    r.medium,
		Bad:       r.bad,
	}
}

func (h WebVitalsQueryBuilder) buildQuery(p *Payload) (string, map[string]any, error) {
	qp := NewParams()
	qp.Set("projectId", p.ProjectId)
	qp.Set("startTimestamp", p.MetricPayload.StartTimestamp)
	qp.Set("endTimestamp", p.MetricPayload.EndTimestamp)

	// Session filters with an events-table equivalent are rendered on the
	// events aliases (2nd return value); sessionsWhere only keeps the
	// session-only ones.
	innerEventsWhere, innerFiltersWhere, _, sessionsWhere := BuildWhere(p.MetricPayload.Series[0].Filter.Filters, string(p.MetricPayload.Series[0].Filter.EventsOrder), "main", "s", qp, true)
	_, outerFiltersWhere, _, _ := BuildWhere(p.MetricPayload.Series[0].Filter.Filters, string(p.MetricPayload.Series[0].Filter.EventsOrder), "events", "s", qp, true)

	innerEventsWhereStr := ""
	if len(innerEventsWhere) > 0 {
		innerEventsWhereStr = " AND " + strings.Join(innerEventsWhere, " AND ")
	}
	if len(innerFiltersWhere) > 0 {
		innerEventsWhereStr += " AND " + strings.Join(innerFiltersWhere, " AND ")
	}

	outerFiltersWhereStr := ""
	if len(outerFiltersWhere) > 0 {
		outerFiltersWhereStr = " AND " + strings.Join(outerFiltersWhere, " AND ")
	}
	if p.SampleRate > 0 && p.SampleRate < 100 {
		qp.Set("sampleRate", p.SampleRate)
		innerEventsWhereStr += " AND main.sample_key < @sampleRate"
		outerFiltersWhereStr += " AND events.sample_key < @sampleRate"
	}

	// Join with experimental.sessions only when the card filters on a
	// session-only attribute; filters available on the events table are
	// already applied on the events scans above.
	sessionsJoinStr := ""
	if len(sessionsWhere) > 0 {
		sessionsWhereStr := " AND " + strings.Join(sessionsWhere, " AND ")
		sessionsJoinStr = fmt.Sprintf(`
            INNER JOIN (SELECT DISTINCT session_id
                    FROM experimental.sessions AS s
                    WHERE s.project_id = @projectId
						%s
						AND s.datetime >= toDateTime(@startTimestamp/1000)
						AND s.datetime <= toDateTime(@endTimestamp/1000)) AS s ON(s.session_id=f.session_id)`,
			sessionsWhereStr)
	}

	query := fmt.Sprintf(`
SELECT minIf(events."$properties".dom_building_time::Float64, isNotNull(events."$properties".dom_building_time)) AS dom_building_time_min,
       avgIf(events."$properties".dom_building_time::Float64, isNotNull(events."$properties".dom_building_time)) AS dom_building_time_avg,
       maxIf(events."$properties".dom_building_time::Float64, isNotNull(events."$properties".dom_building_time)) AS dom_building_time_max,
       quantileIf(0.5)(events."$properties".dom_building_time::Float64, isNotNull(events."$properties".dom_building_time)) AS dom_building_time_p50,
       quantileIf(0.75)(events."$properties".dom_building_time::Float64, isNotNull(events."$properties".dom_building_time)) AS dom_building_time_p75,
       quantileIf(0.90)(events."$properties".dom_building_time::Float64, isNotNull(events."$properties".dom_building_time)) AS dom_building_time_p90,
       minIf(events."$properties".ttfb::Float64, isNotNull(events."$properties".ttfb))              AS ttfb_min,
       avgIf(events."$properties".ttfb::Float64, isNotNull(events."$properties".ttfb))              AS ttfb_avg,
       maxIf(events."$properties".ttfb::Float64, isNotNull(events."$properties".ttfb))              AS ttfb_max,
       quantileIf(0.5)(events."$properties".ttfb::Float64, isNotNull(events."$properties".ttfb))              AS ttfb_p50,
       quantileIf(0.75)(events."$properties".ttfb::Float64, isNotNull(events."$properties".ttfb))              AS ttfb_p75,
       quantileIf(0.90)(events."$properties".ttfb::Float64, isNotNull(events."$properties".ttfb))              AS ttfb_p90,
       minIf(events."$properties".speed_index::Float64, isNotNull(events."$properties".speed_index))       AS speed_index_min,
       avgIf(events."$properties".speed_index::Float64, isNotNull(events."$properties".speed_index))       AS speed_index_avg,
       maxIf(events."$properties".speed_index::Float64, isNotNull(events."$properties".speed_index))       AS speed_index_max,
       quantileIf(0.5)(events."$properties".speed_index::Float64, isNotNull(events."$properties".speed_index))       AS speed_index_p50,
       quantileIf(0.75)(events."$properties".speed_index::Float64, isNotNull(events."$properties".speed_index))       AS speed_index_p75,
       quantileIf(0.90)(events."$properties".speed_index::Float64, isNotNull(events."$properties".speed_index))       AS speed_index_p90,
       minIf(events."$properties".first_contentful_paint_time::Float64, isNotNull(events."$properties".first_contentful_paint_time)) AS first_contentful_paint_time_min,
       avgIf(events."$properties".first_contentful_paint_time::Float64, isNotNull(events."$properties".first_contentful_paint_time)) AS first_contentful_paint_time_avg,
       maxIf(events."$properties".first_contentful_paint_time::Float64, isNotNull(events."$properties".first_contentful_paint_time)) AS first_contentful_paint_time_max,
       quantileIf(0.5)(events."$properties".first_contentful_paint_time::Float64, isNotNull(events."$properties".first_contentful_paint_time)) AS first_contentful_paint_time_p50,
       quantileIf(0.75)(events."$properties".first_contentful_paint_time::Float64, isNotNull(events."$properties".first_contentful_paint_time)) AS first_contentful_paint_time_p75,
       quantileIf(0.90)(events."$properties".first_contentful_paint_time::Float64, isNotNull(events."$properties".first_contentful_paint_time)) AS first_contentful_paint_time_p90,
       minIf(events."$properties".lcp::Float64, isNotNull(events."$properties".lcp)) AS largest_contentful_paint_min,
       avgIf(events."$properties".lcp::Float64, isNotNull(events."$properties".lcp)) AS largest_contentful_paint_avg,
       maxIf(events."$properties".lcp::Float64, isNotNull(events."$properties".lcp)) AS largest_contentful_paint_max,
       quantileIf(0.5)(events."$properties".lcp::Float64, isNotNull(events."$properties".lcp)) AS largest_contentful_paint_p50,
       quantileIf(0.75)(events."$properties".lcp::Float64, isNotNull(events."$properties".lcp)) AS largest_contentful_paint_p75,
       quantileIf(0.90)(events."$properties".lcp::Float64, isNotNull(events."$properties".lcp)) AS largest_contentful_paint_p90,
       minIf(events."$properties".cls::Float64, isNotNull(events."$properties".cls)) AS cumulative_layout_shift_min,
       avgIf(events."$properties".cls::Float64, isNotNull(events."$properties".cls)) AS cumulative_layout_shift_avg,
       maxIf(events."$properties".cls::Float64, isNotNull(events."$properties".cls)) AS cumulative_layout_shift_max,
       quantileIf(0.5)(events."$properties".cls::Float64, isNotNull(events."$properties".cls)) AS cumulative_layout_shift_p50,
       quantileIf(0.75)(events."$properties".cls::Float64, isNotNull(events."$properties".cls)) AS cumulative_layout_shift_p75,
       quantileIf(0.90)(events."$properties".cls::Float64, isNotNull(events."$properties".cls)) AS cumulative_layout_shift_p90
FROM product_analytics.events
	 INNER JOIN (SELECT session_id
				 FROM ( SELECT DISTINCT main.session_id
						FROM product_analytics.events AS main
						WHERE main.project_id = @projectId
							AND main.created_at >= toDateTime(@startTimestamp/1000)
							AND main.created_at <= toDateTime(@endTimestamp/1000)
							%s) AS f
						%s
				  ) AS raw USING (session_id)
WHERE events.project_id = @projectId
  AND events.created_at >= toDateTime(@startTimestamp / 1000)
  AND events.created_at <= toDateTime(@endTimestamp / 1000)
  AND events."$event_name" = 'LOCATION'
  AND events."$auto_captured" %s
  AND (
    isNotNull(events."$properties".dom_building_time)
        OR isNotNull(events."$properties".ttfb)
        OR isNotNull(events."$properties".speed_index)
        OR isNotNull(events."$properties".first_contentful_paint_time)
        OR isNotNull(events."$properties".lcp)
        OR isNotNull(events."$properties".cls)
    )`,
		innerEventsWhereStr,
		sessionsJoinStr,
		outerFiltersWhereStr)

	return query, qp.Values(), nil
}
