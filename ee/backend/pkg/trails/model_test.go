package trails

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"

	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/projects"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/server/tenant"
	"openreplay/backend/pkg/server/user"
)

func intPtr(v int) *int       { return &v }
func strPtr(v string) *string { return &v }
func int64Ptr(v int64) *int64 { return &v }

func TestSearchParams(t *testing.T) {
	now := time.UnixMilli(1_800_000_000_000)
	p, err := (&SearchRequest{}).params(now)
	if err != nil {
		t.Fatalf("unexpected error: %s", err)
	}
	if p.limit != 200 || p.offset != 0 || p.order != "DESC" ||
		p.startDate != now.AddDate(0, 0, -7).UnixMilli() || p.endDate != now.AddDate(0, 0, 1).UnixMilli() {
		t.Fatalf("unexpected defaults: %+v", p)
	}

	p, err = (&SearchRequest{Limit: intPtr(20), Page: intPtr(3), Order: strPtr("asc"), Query: strPtr("  ana "), StartDate: int64Ptr(5)}).params(now)
	if err != nil || p.offset != 40 || p.order != "ASC" || p.query != "ana" || p.startDate != 5 {
		t.Fatalf("unexpected params: %+v %v", p, err)
	}

	if p, err = (&SearchRequest{Limit: intPtr(5000)}).params(now); err != nil || p.limit != 5000 {
		t.Fatalf("export-sized pages must be allowed: %+v %v", p, err)
	}

	for name, req := range map[string]*SearchRequest{
		"zero limit":  {Limit: intPtr(0)},
		"huge limit":  {Limit: intPtr(maxLimit + 1)},
		"zero page":   {Page: intPtr(0)},
		"huge page":   {Page: intPtr(1 << 40)},
		"sql in sort": {Order: strPtr("desc; drop table traces")},
	} {
		if _, err := req.params(now); err == nil {
			t.Fatalf("%s must be rejected", name)
		}
	}
}

type fakeTrails struct {
	Trails
	called   bool
	tenantID uint64
	params   *searchParams
	res      *SearchResponse
}

func (f *fakeTrails) Search(_ context.Context, tenantID uint64, p *searchParams) (*SearchResponse, error) {
	f.called = true
	f.tenantID = tenantID
	f.params = p
	if f.res != nil {
		return f.res, nil
	}
	return &SearchResponse{Sessions: make([]*Trail, 0)}, nil
}

func (f *fakeTrails) Actions(context.Context, uint64) ([]string, error) {
	f.called = true
	return []string{}, nil
}

func TestTrailsRequireAdmin(t *testing.T) {
	for _, role := range []string{"member", "service", ""} {
		svc := &fakeTrails{}
		h := &handlersImpl{log: logger.New(), service: svc}
		r := httptest.NewRequest(http.MethodPost, "/", nil)
		r = r.WithContext(context.WithValue(r.Context(), "userData", &user.User{Role: role}))
		for _, call := range []func(*api.RequestContext) (any, int, error){h.searchTrails, h.listActions} {
			if _, code, _ := call(&api.RequestContext{Request: r}); code != http.StatusUnauthorized || svc.called {
				t.Fatalf("role %q: got %d called=%v, want 401", role, code, svc.called)
			}
		}
	}
	svc := &fakeTrails{}
	h := &handlersImpl{log: logger.New(), service: svc}
	r := httptest.NewRequest(http.MethodPost, "/", nil)
	r = r.WithContext(context.WithValue(r.Context(), "userData", &user.User{Role: "owner"}))
	if _, code, _ := h.searchTrails(&api.RequestContext{Request: r, Body: []byte(`{"page":1,"limit":20}`)}); code != 0 || !svc.called {
		t.Fatalf("owner must be able to search, got %d", code)
	}
}

func TestPublicSearchRequest(t *testing.T) {
	q, _ := url.ParseQuery("userId=42&page=3&limit=20&startDate=1000&endDate=2000&order=asc")
	req, err := publicSearchRequest(q)
	if err != nil {
		t.Fatalf("unexpected error: %s", err)
	}
	p, err := req.params(time.UnixMilli(1_800_000_000_000))
	if err != nil {
		t.Fatalf("unexpected error: %s", err)
	}
	if p.userID == nil || *p.userID != 42 || p.limit != 20 || p.offset != 40 ||
		p.startDate != 1000 || p.endDate != 2000 || p.order != "ASC" || p.query != "" || p.action != "" {
		t.Fatalf("unexpected params: %+v", p)
	}

	req, err = publicSearchRequest(url.Values{})
	if err != nil || req.UserID != nil || req.Limit != nil || req.Page != nil || req.Order != nil {
		t.Fatalf("empty query must leave defaults: %+v %v", req, err)
	}

	for _, raw := range []string{
		"limit=abc",
		"page=1.5",
		"userId=abc",
		"userId=-1",
		"userId=0",
		"userId=2147483648",
		"startDate=yesterday",
		"endDate=-5",
		"startDate=2000&endDate=1000",
	} {
		q, _ := url.ParseQuery(raw)
		if _, err := publicSearchRequest(q); err == nil {
			t.Fatalf("%q must be rejected", raw)
		}
	}
}

func publicRequest(target string, tenantID int) *api.RequestContext {
	r := httptest.NewRequest(http.MethodGet, target, nil)
	if tenantID > 0 {
		r = r.WithContext(context.WithValue(r.Context(), "tenantData", &tenant.Tenant{TenantID: tenantID}))
	}
	return &api.RequestContext{Request: r}
}

func TestPublicSearchTrails(t *testing.T) {
	svc := &fakeTrails{}
	h := &handlersImpl{log: logger.New(), service: svc}
	if _, code, _ := h.publicSearchTrails(publicRequest("/public/key/trails", 0)); code != http.StatusUnauthorized || svc.called {
		t.Fatalf("missing tenant: got %d called=%v, want 401", code, svc.called)
	}
	if _, code, _ := h.publicSearchTrails(publicRequest("/public/key/trails?userId=x", 7)); code != http.StatusBadRequest || svc.called {
		t.Fatalf("bad query: got %d called=%v, want 400", code, svc.called)
	}
	if _, code, _ := h.publicSearchTrails(publicRequest("/public/key/trails?order=sideways", 7)); code != http.StatusBadRequest || svc.called {
		t.Fatalf("bad order: got %d called=%v, want 400", code, svc.called)
	}

	uid, email, auth, status := int64(42), "jane@example.com", "jwt", 200
	svc.res = &SearchResponse{Count: 11, Sessions: []*Trail{{
		UserID: &uid, TenantID: 7, CreatedAt: 1500, Auth: &auth, Action: "delete_member", Method: "DELETE",
		PathFormat: "/client/members/{memberId}", Endpoint: "/client/members/9", Payload: json.RawMessage("{}"),
		Parameters: json.RawMessage("{}"), Status: &status, Email: &email, Rn: 11,
	}}}
	out, code, err := h.publicSearchTrails(publicRequest("/public/key/trails?userId=42&page=2&limit=10", 7))
	if err != nil || code != 0 {
		t.Fatalf("unexpected result: %d %v", code, err)
	}
	if svc.tenantID != 7 || svc.params.userID == nil || *svc.params.userID != 42 || svc.params.offset != 10 || svc.params.limit != 10 {
		t.Fatalf("unexpected service call: tenant=%d params=%+v", svc.tenantID, svc.params)
	}
	if svc.params.projectID != nil {
		t.Fatalf("organization route must not filter by project, got %d", *svc.params.projectID)
	}
	resp, ok := out.(*PublicSearchResponse)
	if !ok || resp.Total != 11 || len(resp.Trails) != 1 || resp.Trails[0].Action != "delete_member" || *resp.Trails[0].Email != email {
		t.Fatalf("unexpected response: %+v", out)
	}
	body, _ := json.Marshal(resp)
	for _, field := range []string{"tenantId", "\"rn\"", "\"auth\""} {
		if strings.Contains(string(body), field) {
			t.Fatalf("public response must not expose %s: %s", field, body)
		}
	}
}

type fakeProjects struct {
	projects.Projects
	byKey map[string]*projects.Project
}

func (f *fakeProjects) GetProjectByKeyAndTenant(projectKey string, tenantID int) (*projects.Project, error) {
	if p, ok := f.byKey[projectKey]; ok && p.TenantID == tenantID {
		return p, nil
	}
	return nil, errors.New("no rows in result set")
}

func withProject(rc *api.RequestContext, projectKey string) *api.RequestContext {
	rc.Request = mux.SetURLVars(rc.Request, map[string]string{"project": projectKey})
	return rc
}

func TestPublicSearchProjectTrails(t *testing.T) {
	svc := &fakeTrails{}
	fp := &fakeProjects{byKey: map[string]*projects.Project{
		"own":     {ProjectID: 5, TenantID: 7},
		"foreign": {ProjectID: 9, TenantID: 8},
	}}
	h := &handlersImpl{log: logger.New(), service: svc, projects: fp}

	if _, code, _ := h.publicSearchProjectTrails(withProject(publicRequest("/public/own/trails", 0), "own")); code != http.StatusUnauthorized || svc.called {
		t.Fatalf("missing tenant: got %d called=%v, want 401", code, svc.called)
	}
	for _, key := range []string{"foreign", "missing"} {
		if _, code, _ := h.publicSearchProjectTrails(withProject(publicRequest("/public/"+key+"/trails", 7), key)); code != http.StatusNotFound || svc.called {
			t.Fatalf("project %q: got %d called=%v, want 404", key, code, svc.called)
		}
	}
	if _, code, _ := h.publicSearchProjectTrails(withProject(publicRequest("/public/own/trails?limit=0", 7), "own")); code != http.StatusBadRequest || svc.called {
		t.Fatalf("bad query: got %d called=%v, want 400", code, svc.called)
	}

	if _, code, err := h.publicSearchProjectTrails(withProject(publicRequest("/public/own/trails?userId=42", 7), "own")); err != nil || code != 0 {
		t.Fatalf("unexpected result: %d %v", code, err)
	}
	if svc.tenantID != 7 || svc.params.projectID == nil || *svc.params.projectID != 5 || svc.params.userID == nil || *svc.params.userID != 42 {
		t.Fatalf("unexpected service call: tenant=%d params=%+v", svc.tenantID, svc.params)
	}
}

func TestFiltersProjectScope(t *testing.T) {
	projectID := uint32(5)
	where, args := filters(7, &searchParams{projectID: &projectID})
	if !strings.Contains(where, "traces.tenant_id = @tenantId") || !strings.Contains(where, "traces.project_id = @projectId") || args["projectId"] != projectID {
		t.Fatalf("project scope must keep the tenant filter and add the project filter: %s %v", where, args)
	}
	where, args = filters(7, &searchParams{})
	if strings.Contains(where, "project_id") {
		t.Fatalf("no project filter expected: %s", where)
	}
	if _, ok := args["projectId"]; ok {
		t.Fatalf("no project arg expected: %v", args)
	}
}
