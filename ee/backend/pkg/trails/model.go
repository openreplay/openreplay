package trails

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	defaultLimit = 200
	maxLimit     = 10000
)

type SearchRequest struct {
	Limit     *int    `json:"limit"`
	Page      *int    `json:"page"`
	StartDate *int64  `json:"startDate"`
	EndDate   *int64  `json:"endDate"`
	UserID    *int64  `json:"userId"`
	Query     *string `json:"query"`
	Action    *string `json:"action"`
	Order     *string `json:"order"`
}

type searchParams struct {
	projectID *uint32
	limit     int
	offset    int
	startDate int64
	endDate   int64
	userID    *int64
	query     string
	action    string
	order     string
}

func (r *SearchRequest) params(now time.Time) (*searchParams, error) {
	p := &searchParams{
		limit:     defaultLimit,
		startDate: now.AddDate(0, 0, -7).UnixMilli(),
		endDate:   now.AddDate(0, 0, 1).UnixMilli(),
		userID:    r.UserID,
		order:     "DESC",
	}
	if r.Limit != nil {
		if *r.Limit <= 0 || *r.Limit > maxLimit {
			return nil, fmt.Errorf("limit must be between 1 and %d", maxLimit)
		}
		p.limit = *r.Limit
	}
	page := 1
	if r.Page != nil {
		if *r.Page <= 0 {
			return nil, errors.New("page must be greater than 0")
		}
		page = *r.Page
	}
	if page-1 > math.MaxInt32/p.limit {
		return nil, errors.New("page is too large")
	}
	p.offset = (page - 1) * p.limit
	if r.StartDate != nil {
		p.startDate = *r.StartDate
	}
	if r.EndDate != nil {
		p.endDate = *r.EndDate
	}
	if r.Query != nil {
		p.query = strings.TrimSpace(*r.Query)
	}
	if r.Action != nil {
		p.action = *r.Action
	}
	if r.Order != nil && *r.Order != "" {
		p.order = strings.ToUpper(*r.Order)
		if p.order != "ASC" && p.order != "DESC" {
			return nil, errors.New("order must be asc or desc")
		}
	}
	return p, nil
}

type Trail struct {
	UserID     *int64          `json:"userId"`
	TenantID   int64           `json:"tenantId"`
	CreatedAt  int64           `json:"createdAt"`
	Auth       *string         `json:"auth"`
	Action     string          `json:"action"`
	Method     string          `json:"method"`
	PathFormat string          `json:"pathFormat"`
	Endpoint   string          `json:"endpoint"`
	Payload    json.RawMessage `json:"payload"`
	Parameters json.RawMessage `json:"parameters"`
	Status     *int            `json:"status"`
	Email      *string         `json:"email"`
	Username   *string         `json:"username"`
	Rn         int64           `json:"rn"`
}

type SearchResponse struct {
	Count    int64    `json:"count"`
	Sessions []*Trail `json:"sessions"`
}

func publicSearchRequest(q url.Values) (*SearchRequest, error) {
	req := &SearchRequest{}
	for _, p := range []struct {
		name string
		dst  **int
	}{{"limit", &req.Limit}, {"page", &req.Page}} {
		if raw := q.Get(p.name); raw != "" {
			v, err := strconv.Atoi(raw)
			if err != nil {
				return nil, fmt.Errorf("%s must be an integer", p.name)
			}
			*p.dst = &v
		}
	}
	for _, p := range []struct {
		name string
		dst  **int64
	}{{"startDate", &req.StartDate}, {"endDate", &req.EndDate}, {"userId", &req.UserID}} {
		if raw := q.Get(p.name); raw != "" {
			v, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || v < 0 {
				return nil, fmt.Errorf("%s must be a non-negative integer", p.name)
			}
			*p.dst = &v
		}
	}
	if req.UserID != nil && (*req.UserID == 0 || *req.UserID > math.MaxInt32) {
		return nil, errors.New("userId is out of range")
	}
	if req.StartDate != nil && req.EndDate != nil && *req.StartDate > *req.EndDate {
		return nil, errors.New("startDate must not be after endDate")
	}
	if order := q.Get("order"); order != "" {
		req.Order = &order
	}
	return req, nil
}

type PublicTrail struct {
	CreatedAt  int64           `json:"createdAt"`
	UserID     *int64          `json:"userId"`
	Email      *string         `json:"email"`
	Username   *string         `json:"username"`
	Action     string          `json:"action"`
	Method     string          `json:"method"`
	PathFormat string          `json:"pathFormat"`
	Endpoint   string          `json:"endpoint"`
	Parameters json.RawMessage `json:"parameters"`
	Payload    json.RawMessage `json:"payload"`
	Status     *int            `json:"status"`
}

type PublicSearchResponse struct {
	Total  int64          `json:"total"`
	Trails []*PublicTrail `json:"trails"`
}

func newPublicSearchResponse(res *SearchResponse) *PublicSearchResponse {
	out := &PublicSearchResponse{Total: res.Count, Trails: make([]*PublicTrail, 0, len(res.Sessions))}
	for _, t := range res.Sessions {
		out.Trails = append(out.Trails, &PublicTrail{
			CreatedAt:  t.CreatedAt,
			UserID:     t.UserID,
			Email:      t.Email,
			Username:   t.Username,
			Action:     t.Action,
			Method:     t.Method,
			PathFormat: t.PathFormat,
			Endpoint:   t.Endpoint,
			Parameters: t.Parameters,
			Payload:    t.Payload,
			Status:     t.Status,
		})
	}
	return out
}
