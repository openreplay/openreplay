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

const dayMs = uint64(24 * time.Hour / time.Millisecond)

// RetentionDay: the unique users of a date, and how many of them had a session
// N days later (Days[0] is date+1, Days[1] is date+2, ...).
// The users are split in two groups that never overlap: the identified ones
// (sessions with a user_id: UsersCount, Days) and the anonymous ones (sessions
// without a user_id, told apart by their user_uuid: UuidUsersCount, UuidDays).
// The size of the window is the density of the payload, and it shrinks by one
// for each date after the first one of the range: the first date has `density`
// values, the next one a value less, and the dates past the window have none.
// A value is nil (null) when its day has not started yet.
type RetentionDay struct {
	Date           string    `json:"date"`
	Timestamp      uint64    `json:"timestamp"`
	UsersCount     *uint64   `json:"usersCount"`
	UuidUsersCount *uint64   `json:"uuidUsersCount"`
	Days           []*uint64 `json:"days"`
	UuidDays       []*uint64 `json:"uuidDays"`
}

// RetentionCurve is the lineChart view: the users are pooled together whatever
// the date of their first session of the range (day 0), and Days[N-1] is how
// many of them had a session N days after that first day. Same two groups as
// RetentionDay.
// Not everyone had the time to come back N days later: Eligible[N-1] counts the
// users whose day N is inside the range and has started, it is what Days[N-1]
// is a share of. A value of Days is nil (null) when nobody is eligible.
type RetentionCurve struct {
	UsersCount     uint64    `json:"usersCount"`
	UuidUsersCount uint64    `json:"uuidUsersCount"`
	Days           []*uint64 `json:"days"`
	UuidDays       []*uint64 `json:"uuidDays"`
	Eligible       []uint64  `json:"eligible"`
	UuidEligible   []uint64  `json:"uuidEligible"`
}

// retentionRow is a row of the query: a date (the first one of its users for the
// line chart) with its full window.
type retentionRow struct {
	users, uuidUsers uint64
	days, uuidDays   []uint64
}

type RetentionQueryBuilder struct {
	Logger logger.Logger
	// now is the clock used to tell the future days, time.Now if not set.
	now func() time.Time
}

func (r *RetentionQueryBuilder) nowMs() uint64 {
	if r.now != nil {
		return uint64(r.now().UnixMilli())
	}
	return uint64(time.Now().UnixMilli())
}

// validate repeats the checks of the payload validation, for the callers that skip it.
func (r *RetentionQueryBuilder) validate(p *Payload) error {
	if p.EndTimestamp > p.StartTimestamp && p.EndTimestamp-p.StartTimestamp > model.MaxRetentionRangeMs {
		return fmt.Errorf("retention: the time range can't exceed %d days", model.MaxRetentionRangeMs/dayMs)
	}
	if p.Density < model.MinRetentionDays || p.Density > model.MaxRetentionDays {
		return fmt.Errorf("retention: density must be between %d and %d", model.MinRetentionDays, model.MaxRetentionDays)
	}
	return nil
}

func (r *RetentionQueryBuilder) Execute(ctx context.Context, p *Payload, conn driver.Conn) (interface{}, error) {
	if err := r.validate(p); err != nil {
		return nil, err
	}
	seriesMap := make(map[string]interface{}, len(p.Series))
	for i, series := range p.Series {
		query, params, err := r.buildQuery(p, series)
		if err != nil {
			r.Logger.Error(ctx, "buildQuery %s: %v", series.Name, err)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}
		_start := time.Now()
		r.Logger.Debug(ctx, "Executing query: %s", query)
		found, err := r.scan(ctx, conn, query, params, p.Density)
		if err != nil {
			r.Logger.Error(ctx, "Retention %s error: %v, query: %s", series.Name, err, query)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}
		if time.Since(_start) > 2*time.Second {
			r.Logger.Warn(ctx, "Query execution took longer than 2s: %s", query)
		}
		var data interface{}
		if p.ViewType == model.ViewTypeLineChart {
			data = r.pool(p.StartTimestamp, p.EndTimestamp, p.Density, found)
		} else {
			data = r.fill(p.StartTimestamp, p.EndTimestamp, p.Density, found)
		}
		seriesMap[SeriesKey(series.Name, fmt.Sprintf("Series %d", i+1))] = data
	}
	return map[string]interface{}{"series": seriesMap}, nil
}

// scan returns the rows of the query by date; every row has the full window.
func (r *RetentionQueryBuilder) scan(ctx context.Context, conn driver.Conn, query string, params map[string]any, days int) (map[string]retentionRow, error) {
	rows, err := conn.Query(ctx, query, convertParams(params)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	found := map[string]retentionRow{}
	for rows.Next() {
		var day time.Time
		row := retentionRow{days: make([]uint64, days), uuidDays: make([]uint64, days)}
		dest := []any{&day, &row.users, &row.uuidUsers}
		for i := range row.days {
			dest = append(dest, &row.days[i], &row.uuidDays[i])
		}
		if err = rows.Scan(dest...); err != nil {
			return nil, err
		}
		found[day.Format(time.DateOnly)] = row
	}
	return found, rows.Err()
}

// pool adds up the rows of the first days of the range into the line chart. The
// users of a first day only count for the days they could have come back on:
// the ones inside the range that have started, as in fill.
func (r *RetentionQueryBuilder) pool(startTimestamp, endTimestamp uint64, days int, found map[string]retentionRow) RetentionCurve {
	res := RetentionCurve{
		Days: make([]*uint64, days), UuidDays: make([]*uint64, days),
		Eligible: make([]uint64, days), UuidEligible: make([]uint64, days),
	}
	now := r.nowMs()
	add := func(total **uint64, eligible *uint64, returned, users uint64) {
		if users == 0 {
			return
		}
		if *total == nil {
			*total = new(uint64)
		}
		**total += returned
		*eligible += users
	}
	for ts := startTimestamp - startTimestamp%dayMs; ts < endTimestamp; ts += dayMs {
		row, ok := found[time.UnixMilli(int64(ts)).UTC().Format(time.DateOnly)]
		if !ok {
			continue
		}
		res.UsersCount += row.users
		res.UuidUsersCount += row.uuidUsers
		for i := 0; i < days; i++ {
			if day := ts + uint64(i+1)*dayMs; day >= endTimestamp || day > now {
				break
			}
			add(&res.Days[i], &res.Eligible[i], row.days[i], row.users)
			add(&res.UuidDays[i], &res.UuidEligible[i], row.uuidDays[i], row.uuidUsers)
		}
	}
	return res
}

// fill returns one entry per date of the range: the dates without users are
// zeroed, each date only keeps what is left of the window, and the days that
// have not started yet are nil.
func (r *RetentionQueryBuilder) fill(startTimestamp, endTimestamp uint64, days int, found map[string]retentionRow) []RetentionDay {
	res := []RetentionDay{}
	now := r.nowMs()
	first := startTimestamp - startTimestamp%dayMs
	for i, ts := 0, first; ts < endTimestamp; i, ts = i+1, ts+dayMs {
		size := max(days-i, 0)
		// the days of the window that have started
		started := 0
		for started < size && ts+uint64(started+1)*dayMs <= now {
			started++
		}
		window := func(values []uint64) []*uint64 {
			out := make([]*uint64, size)
			for j := 0; j < started; j++ {
				var v uint64
				if j < len(values) {
					v = values[j]
				}
				out[j] = &v
			}
			return out
		}
		row := found[time.UnixMilli(int64(ts)).UTC().Format(time.DateOnly)]
		item := RetentionDay{
			Date:      time.UnixMilli(int64(ts)).UTC().Format(time.DateOnly),
			Timestamp: ts,
			Days:      window(row.days),
			UuidDays:  window(row.uuidDays),
		}
		if ts <= now {
			item.UsersCount, item.UuidUsersCount = &row.users, &row.uuidUsers
		}
		res = append(res, item)
	}
	return res
}

func (r *RetentionQueryBuilder) buildQuery(p *Payload, s model.Series) (string, map[string]any, error) {
	if err := r.validate(p); err != nil {
		return "", nil, err
	}
	qp := NewParams()
	qp.Set("projectId", p.ProjectId)
	qp.Set("startTimestamp", p.StartTimestamp)
	qp.Set("endTimestamp", p.EndTimestamp)

	// (user_id, user_uuid, datetime) of the sessions matching the filters of the
	// series; same source as the userCount timeseries, breakdowns don't apply here.
	metricPayload := *p.MetricPayload
	metricPayload.Breakdowns = nil
	source := *p
	source.MetricPayload = &metricPayload
	ts := &TimeSeriesQueryBuilder{Logger: r.Logger}
	sub, err := ts.buildSubQuery(&source, s, metricRetentionUsers, qp)
	if err != nil {
		return "", nil, fmt.Errorf("buildSubQuery: %w", err)
	}

	// one row per (user, active day); user = user_id, or user_uuid when there is no user_id
	userDays := fmt.Sprintf(`user_days AS (
    SELECT coalesce(nullIf(user_id, ''), toString(user_uuid)) AS uid,
           isNull(nullIf(user_id, ''))                        AS is_uuid,
           toDate(datetime, 'UTC')                            AS day
    FROM (%s) AS ps
    WHERE datetime >= toDateTime(@startTimestamp/1000)
      AND datetime < toDateTime(@endTimestamp/1000)
    GROUP BY uid, is_uuid, day)`, sub)

	// the cohort compares to each active day, the line chart to the first day of the user
	origin := "day"
	if p.ViewType == model.ViewTypeLineChart {
		origin = "first_day"
	}
	returned := make([]string, 0, 2*p.Density)
	for i := 1; i <= p.Density; i++ {
		// users who also had a session i days after the origin
		returned = append(returned,
			fmt.Sprintf("countIf(NOT is_uuid AND has(days, %s + %d)) AS day_%d", origin, i, i),
			fmt.Sprintf("countIf(is_uuid AND has(days, %s + %d)) AS u_day_%d", origin, i, i),
		)
	}
	columns := strings.Join(returned, ",\n       ")

	var q string
	if p.ViewType == model.ViewTypeLineChart {
		// retention relative to the first session day of each user (day 0), a row
		// per first day; pool puts the users together
		q = fmt.Sprintf(`
WITH %s,
     per_user AS (SELECT uid, is_uuid, min(day) AS first_day, groupArray(day) AS days
                  FROM user_days
                  GROUP BY uid, is_uuid)
SELECT first_day,
       -- users identified by user_id / by user_uuid only (no user_id); this is day 0
       countIf(NOT is_uuid) AS users_count,
       countIf(is_uuid) AS uuid_users_count,
       %s
FROM per_user
GROUP BY first_day
ORDER BY first_day;`, userDays, columns)
	} else {
		q = fmt.Sprintf(`
WITH %s,
     per_user AS (SELECT uid, is_uuid, groupArray(day) AS days
                  FROM user_days
                  GROUP BY uid, is_uuid)
SELECT day,
       -- users identified by user_id / by user_uuid only (no user_id)
       countIf(NOT is_uuid) AS users_count,
       countIf(is_uuid) AS uuid_users_count,
       %s
FROM per_user
         ARRAY JOIN days AS day
GROUP BY day
ORDER BY day;`, userDays, columns)
	}
	return q, qp.Values(), nil
}
