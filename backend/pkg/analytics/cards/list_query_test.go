package cards

import (
	"strings"
	"testing"
)

func TestClampLimit(t *testing.T) {
	tests := []struct{ in, want int }{
		{0, 0}, {-1, -1}, {50, 50}, {200, 200}, {201, 200}, {10000, 200},
	}
	for _, tt := range tests {
		if got := clampLimit(tt.in); got != tt.want {
			t.Errorf("clampLimit(%d) = %d, want %d", tt.in, got, tt.want)
		}
	}
}

func TestBuildNamePattern(t *testing.T) {
	tests := []struct{ name, in, want string }{
		{"plain", "abc", "%abc%"},
		{"percent", "50%", `%50\%%`},
		{"underscore", "a_b", `%a\_b%`},
		{"backslash", `a\b`, `%a\\b%`},
		{"mixed", `%_\`, `%\%\_\\%`},
		{"empty", "", "%%"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := buildNamePattern(tt.in); got != tt.want {
				t.Errorf("buildNamePattern(%q) = %q, want %q", tt.in, got, tt.want)
			}
		})
	}
}

func TestDashboardFilterCondChecksAccess(t *testing.T) {
	for _, want := range []string{
		"EXISTS (",
		"dw.metric_id = m.metric_id",
		"dw.dashboard_id = ANY(@dashboardIds)",
		"d.project_id = @projectId",
		"d.deleted_at IS NULL",
		"(d.is_public OR d.user_id = @userId)",
	} {
		if !strings.Contains(dashboardFilterCond, want) {
			t.Errorf("dashboard filter missing %q", want)
		}
	}
}

func TestBuildListQuery(t *testing.T) {
	q := buildListQuery("JOIN x", "WHERE y", "ORDER BY z")
	for _, want := range []string{"LIMIT @limit", "OFFSET @offset", "JOIN x", "WHERE y", "ORDER BY z"} {
		if !strings.Contains(q, want) {
			t.Errorf("query missing %q", want)
		}
	}
}

func TestBuildCountsQuery(t *testing.T) {
	q := buildCountsQuery("JOIN x", "WHERE y")
	for _, want := range []string{"SELECT COUNT(*), COUNT(*) FILTER (WHERE m.user_id = @userId)", "FROM public.metrics m", "JOIN x", "WHERE y"} {
		if !strings.Contains(q, want) {
			t.Errorf("query missing %q", want)
		}
	}
	for _, bad := range []string{"LIMIT", "OFFSET", "ORDER BY"} {
		if strings.Contains(q, bad) {
			t.Errorf("counts query must not contain %q", bad)
		}
	}
}
