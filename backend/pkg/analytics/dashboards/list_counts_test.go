package dashboards

import (
	"reflect"
	"testing"
)

func TestCountDashboards(t *testing.T) {
	tests := []struct {
		name   string
		list   []DashboardListItem
		userID uint64
		want   DashboardCounts
	}{
		{"empty", nil, 10, DashboardCounts{}},
		{
			"mixed",
			[]DashboardListItem{
				{UserID: 10, IsPublic: false},
				{UserID: 10, IsPublic: true},
				{UserID: 7, IsPublic: true},
				{UserID: 7, IsPublic: true},
				{UserID: 10, IsPublic: false},
			},
			10,
			DashboardCounts{All: 5, Team: 3, Private: 2, Mine: 3},
		},
		{
			"none mine",
			[]DashboardListItem{{UserID: 7, IsPublic: true}},
			10,
			DashboardCounts{All: 1, Team: 1},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := countDashboards(tt.list, tt.userID); !reflect.DeepEqual(got, tt.want) {
				t.Errorf("countDashboards() = %+v, want %+v", got, tt.want)
			}
		})
	}
}
