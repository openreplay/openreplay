package dashboards

import (
	"openreplay/backend/pkg/analytics/cards"
	"time"
)

type Dashboard struct {
	DashboardID int              `json:"dashboardId"`
	ProjectID   int              `json:"projectId"`
	UserID      int              `json:"-"`
	Name        string           `json:"name"`
	Description string           `json:"description"`
	IsPublic    bool             `json:"isPublic"`
	IsPinned    bool             `json:"isPinned"`
	OwnerEmail  string           `json:"ownerEmail"`
	OwnerName   string           `json:"ownerName"`
	CreatedAt   time.Time        `json:"createdAt"`
	Metrics     []cards.CardBase `json:"widgets"`
}

type CreateDashboardResponse struct {
	DashboardID int `json:"dashboard_id"`
}

type GetDashboardResponse struct {
	Dashboard
}

type DashboardListItem struct {
	DashboardID int       `json:"dashboardId"`
	ProjectID   int       `json:"projectId"`
	UserID      int       `json:"-"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
	IsPublic    bool      `json:"isPublic"`
	IsPinned    bool      `json:"isPinned"`
	OwnerEmail  string    `json:"ownerEmail"`
	OwnerName   string    `json:"ownerName"`
	CreatedAt   time.Time `json:"createdAt"`
}

type DashboardCounts struct {
	All     int `json:"all"`
	Team    int `json:"team"`
	Private int `json:"private"`
	Mine    int `json:"mine"`
}

type GetDashboardsResponse struct {
	Dashboards []DashboardListItem `json:"dashboards"`
	Counts     DashboardCounts     `json:"counts"`
}

// REQUESTS

type CreateDashboardRequest struct {
	Name        string `json:"name" validate:"required,min=3,max=150"`
	Description string `json:"description" validate:"max=500"`
	IsPublic    bool   `json:"isPublic"`
	IsPinned    bool   `json:"isPinned"`
	Metrics     []int  `json:"metrics"`
}

type UpdateDashboardRequest struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	IsPublic    bool   `json:"isPublic"`
	IsPinned    bool   `json:"isPinned"`
	Metrics     []int  `json:"metrics"`
}

type PinDashboardRequest struct {
	IsPinned bool `json:"isPinned"`
}

type AddCardToDashboardRequest struct {
	MetricIDs []int                  `json:"metric_ids" validate:"required,min=1,dive,gt=0"`
	Config    map[string]interface{} `json:"config"` // Optional
}

type UpdateWidgetPositionRequest struct {
	Config map[string]interface{} `json:"config" validate:"required"`
}
