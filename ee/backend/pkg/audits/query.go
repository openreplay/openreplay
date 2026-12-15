package audits

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// auditCols is the shared SELECT list. Kept in one place so the row scanners in
// audits.go cannot drift from the column order. It reads from the audit as a
// and its creator as u, so every query that uses it must provide both: reads
// select FROM auditsFrom, writes go through returningAudit.
const auditCols = `a.audit_id, a.project_id, a.user_id, u.name, a.name, a.segment_id, a.segment_name,
	a.filter_group, a.period_days, a.sample_size, a.requested_sample_size, a.matched_sessions,
	a.processed_sessions, a.status, a.error, a.health, a.notify,
	a.pdf_key IS NOT NULL, a.slides_key IS NOT NULL, a.html_key IS NOT NULL, a.report_type, a.type_inputs,
	a.created_at, a.started_at, a.finished_at,
	a.segments, a.period_start, a.period_end, a.period_custom, a.matched_users,
	a.notify_user_ids::bigint[]`

// auditColCount is the number of columns in auditCols, and so the number of
// Scan destinations in scanAudit. Pinned by a test.
const auditColCount = 31

// auditsFrom joins each audit to its creator. LEFT, so an audit whose creator
// row has gone missing is still listed (with an empty name) instead of
// silently dropping out of the table and the counts.
const auditsFrom = `public.audits a LEFT JOIN public.users u ON u.user_id = a.user_id`

// returningAudit turns an INSERT or UPDATE on public.audits into a query whose
// row comes back in auditCols order, creator name included. RETURNING cannot
// join, so the statement runs as a data-modifying CTE named a and the join
// happens on its output. stmt must not carry its own RETURNING clause.
func returningAudit(stmt string) string {
	return `WITH a AS (` + stmt + ` RETURNING *)
		SELECT ` + auditCols + ` FROM a LEFT JOIN public.users u ON u.user_id = a.user_id`
}

// sortColumns is the allow-list of sortable columns. Sort fields are
// interpolated into SQL and can never be bound as parameters, so an unknown
// field fails the request rather than being passed through.
var sortColumns = map[string]string{
	"created_at":  "a.created_at",
	"name":        "a.name",
	"health":      "a.health",
	"status":      "a.status",
	"sample_size": "a.sample_size",
	"sessions":    "a.matched_sessions",
}

var ilikeReplacer = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// escapeILIKE escapes LIKE metacharacters so a user's value matches literally.
func escapeILIKE(s string) string { return ilikeReplacer.Replace(s) }

// parseStatuses splits a comma-separated status filter. Every entry must be a
// known status: a typo fails the request rather than quietly matching nothing.
func parseStatuses(raw string) ([]string, error) {
	var out []string
	for _, s := range strings.Split(raw, ",") {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if !IsStatus(Status(s)) {
			return nil, fmt.Errorf("%w: unknown status %q", ErrInvalidConfig, s)
		}
		out = append(out, s)
	}
	return out, nil
}

// buildFilter assembles the WHERE clause and bound args shared by the list, its
// total, and the tab counts: project scope, status, search and the created_at
// range.
func buildFilter(projectID int, p ListParams) (string, []interface{}, error) {
	conds := []string{"a.project_id = $1", "a.deleted_at IS NULL"}
	args := []interface{}{projectID}

	if p.Status != "" {
		statuses, err := parseStatuses(p.Status)
		if err != nil {
			return "", nil, err
		}
		if len(statuses) > 0 {
			args = append(args, statuses)
			conds = append(conds, fmt.Sprintf("a.status = ANY($%d)", len(args)))
		}
	}
	if p.Search != "" {
		// The row's subtitle is the segment name, so a search for what the
		// user can see on the row has to match it too.
		args = append(args, "%"+escapeILIKE(p.Search)+"%")
		conds = append(conds, fmt.Sprintf(`(a.name ILIKE $%[1]d ESCAPE '\' OR a.segment_name ILIKE $%[1]d ESCAPE '\')`, len(args)))
	}
	if p.SegmentID == "full" {
		conds = append(conds, "a.segments = '[]'::jsonb")
	} else if p.SegmentID != "" {
		ref, err := json.Marshal([]map[string]string{{"id": p.SegmentID}})
		if err != nil {
			return "", nil, fmt.Errorf("%w: bad segmentId", ErrInvalidConfig)
		}
		args = append(args, string(ref))
		conds = append(conds, fmt.Sprintf("a.segments @> $%d::jsonb", len(args)))
	}
	if p.PeriodDays > 0 {
		args = append(args, p.PeriodDays)
		conds = append(conds, fmt.Sprintf("a.period_days = $%d", len(args)))
	}
	if p.UserID > 0 {
		args = append(args, p.UserID)
		conds = append(conds, fmt.Sprintf("a.user_id = $%d", len(args)))
	}
	if p.Chapters != "" {
		var keys []string
		for _, k := range strings.Split(p.Chapters, ",") {
			if k = strings.TrimSpace(k); k != "" {
				if _, ok := chapterSections[k]; !ok {
					return "", nil, fmt.Errorf("%w: unknown chapter %q", ErrInvalidConfig, k)
				}
				keys = append(keys, k)
			}
		}
		if len(keys) > 0 {
			raw, _ := json.Marshal(keys)
			args = append(args, string(raw))
			conds = append(conds, fmt.Sprintf("a.type_inputs->'chapters' @> $%d::jsonb", len(args)))
		}
	}
	if p.StartDate > 0 && p.EndDate > 0 && p.EndDate < p.StartDate {
		return "", nil, fmt.Errorf("%w: endDate is before startDate", ErrInvalidConfig)
	}
	// created_at is a UTC timestamp without time zone; pgx encodes a time.Time
	// into that type by its wall clock, so the bound value must be in UTC.
	if p.StartDate > 0 {
		args = append(args, time.UnixMilli(p.StartDate).UTC())
		conds = append(conds, fmt.Sprintf("a.created_at >= $%d", len(args)))
	}
	if p.EndDate > 0 {
		args = append(args, time.UnixMilli(p.EndDate).UTC())
		conds = append(conds, fmt.Sprintf("a.created_at <= $%d", len(args)))
	}
	return strings.Join(conds, " AND "), args, nil
}

// buildListQuery assembles the WHERE clause, bound args and ORDER BY for the
// list and its total count. It fails when the request names a column or a
// status that does not exist, or an inverted date range.
//
// NULLS LAST keeps running audits (no health yet) at the bottom of a health
// sort in either direction, and audit_id breaks ties so offset pagination over
// a column with many equal values (status, health) is stable between pages.
func buildListQuery(projectID int, p ListParams) (string, []interface{}, string, error) {
	col, found := sortColumns[p.SortField]
	if !found {
		return "", nil, "", fmt.Errorf("%w: unknown sort field %q", ErrInvalidConfig, p.SortField)
	}
	order := "DESC"
	if strings.EqualFold(p.SortOrder, "asc") {
		order = "ASC"
	}
	where, args, err := buildFilter(projectID, p)
	if err != nil {
		return "", nil, "", err
	}
	return where, args, "ORDER BY " + col + " " + order + " NULLS LAST, a.audit_id", nil
}
