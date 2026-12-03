package charts

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"

	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
)

// DefaultRetentionDays is how many days after a date we look for returning users.
const DefaultRetentionDays = 14

const dayMs = uint64(24 * time.Hour / time.Millisecond)

// RetentionDay: the unique identified users of a date, and how many of them had
// a session N days later (Days[0] is date+1, Days[1] is date+2, ...).
// The window shrinks by one for each date after the first one of the range:
// the first date has RetentionQueryBuilder.Days values, the next one a value
// less, and the dates past the window have none.
type RetentionDay struct {
	Date       string   `json:"date"`
	Timestamp  uint64   `json:"timestamp"`
	UsersCount uint64   `json:"usersCount"`
	Days       []uint64 `json:"days"`
}

type RetentionQueryBuilder struct {
	Logger logger.Logger
	// Days is the size of the retention window, DefaultRetentionDays if not set.
	Days int
}

func (r *RetentionQueryBuilder) days() int {
	if r.Days > 0 {
		return r.Days
	}
	return DefaultRetentionDays
}

func (r *RetentionQueryBuilder) Execute(ctx context.Context, p *Payload, conn driver.Conn) (interface{}, error) {
	seriesMap := make(map[string]interface{}, len(p.Series))
	for i, series := range p.Series {
		query, params, err := r.buildQuery(p, series)
		if err != nil {
			r.Logger.Error(ctx, "buildQuery %s: %v", series.Name, err)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}
		_start := time.Now()
		r.Logger.Debug(ctx, "Executing query: %s", query)
		found, err := r.scan(ctx, conn, query, params)
		if err != nil {
			r.Logger.Error(ctx, "Retention %s error: %v, query: %s", series.Name, err, query)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}
		if time.Since(_start) > 2*time.Second {
			r.Logger.Warn(ctx, "Query execution took longer than 2s: %s", query)
		}
		seriesMap[SeriesKey(series.Name, fmt.Sprintf("Series %d", i+1))] = r.fill(p.StartTimestamp, p.EndTimestamp, found)
	}
	return map[string]interface{}{"series": seriesMap}, nil
}

// scan returns the rows of the query by date; every row has the full window.
func (r *RetentionQueryBuilder) scan(ctx context.Context, conn driver.Conn, query string, params map[string]any) (map[string]RetentionDay, error) {
	rows, err := conn.Query(ctx, query, convertParams(params)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	found := map[string]RetentionDay{}
	for rows.Next() {
		var day time.Time
		item := RetentionDay{Days: make([]uint64, r.days())}
		dest := []any{&day, &item.UsersCount}
		for i := range item.Days {
			dest = append(dest, &item.Days[i])
		}
		if err = rows.Scan(dest...); err != nil {
			return nil, err
		}
		found[day.Format(time.DateOnly)] = item
	}
	return found, rows.Err()
}

// fill returns one entry per date of the range: the dates without users are
// zeroed, and each date only keeps what is left of the window.
func (r *RetentionQueryBuilder) fill(startTimestamp, endTimestamp uint64, found map[string]RetentionDay) []RetentionDay {
	res := []RetentionDay{}
	first := startTimestamp - startTimestamp%dayMs
	for i, ts := 0, first; ts < endTimestamp; i, ts = i+1, ts+dayMs {
		size := max(r.days()-i, 0)
		item := RetentionDay{
			Date:      time.UnixMilli(int64(ts)).UTC().Format(time.DateOnly),
			Timestamp: ts,
			Days:      make([]uint64, size),
		}
		if row, ok := found[item.Date]; ok {
			item.UsersCount = row.UsersCount
			copy(item.Days, row.Days)
		}
		res = append(res, item)
	}
	return res
}

func (r *RetentionQueryBuilder) buildQuery(p *Payload, s model.Series) (string, map[string]any, error) {
	qp := NewParams()
	qp.Set("projectId", p.ProjectId)
	qp.Set("startTimestamp", p.StartTimestamp)
	qp.Set("endTimestamp", p.EndTimestamp)

	// (user_id, datetime) of the sessions matching the filters of the series;
	// same source as the userCount timeseries, breakdowns don't apply here.
	metricPayload := *p.MetricPayload
	metricPayload.Breakdowns = nil
	source := *p
	source.MetricPayload = &metricPayload
	ts := &TimeSeriesQueryBuilder{Logger: r.Logger}
	sub, err := ts.buildSubQuery(&source, s, MetricUserCount, qp)
	if err != nil {
		return "", nil, fmt.Errorf("buildSubQuery: %w", err)
	}

	returned := make([]string, 0, r.days())
	for i := 1; i <= r.days(); i++ {
		// users of `day` who also had a session on day + i
		returned = append(returned, fmt.Sprintf("countIf(has(days, day + %d)) AS day_%d", i, i))
	}

	q := fmt.Sprintf(`
WITH user_days AS (
    -- one row per (user, active day)
    SELECT user_id, toDate(datetime, 'UTC') AS day
    FROM (%s) AS ps
    WHERE datetime >= toDateTime(@startTimestamp/1000)
      AND datetime < toDateTime(@endTimestamp/1000)
      AND isNotNull(user_id)
      AND user_id != ''
    GROUP BY user_id, day),
     per_user AS (SELECT user_id, groupArray(day) AS days
                  FROM user_days
                  GROUP BY user_id)
SELECT day,
       count() AS users_count,
       %s
FROM per_user
         ARRAY JOIN days AS day
GROUP BY day
ORDER BY day;`, sub, strings.Join(returned, ",\n       "))
	return q, qp.Values(), nil
}
