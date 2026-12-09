package tracer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"

	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/server/tenant"
	"openreplay/backend/pkg/server/user"
)

type fakeSaver struct{ tasks []*Task }

func (f *fakeSaver) Submit(payload interface{}) { f.tasks = append(f.tasks, payload.(*Task)) }
func (f *fakeSaver) Pause()                     {}
func (f *fakeSaver) Stop()                      {}

func TestMiddlewareRecordsProject(t *testing.T) {
	cases := []struct {
		name   string
		route  string
		target string
		want   uint32
	}{
		{"project route", "/{project}/sessions/{session}/replay", "/5/sessions/1/replay", 5},
		{"projectId route", "/{projectId}/cards", "/7/cards", 7},
		{"organization route", "/client/members/{memberId}", "/client/members/3", 0},
		{"project key route", "/public/{project}/trails", "/public/BcOWD1ZYO3ZtUZA9uNJF/trails", 0},
		{"project id out of range", "/{projectId}/cards", "/4294967296/cards", 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			saver := &fakeSaver{}
			tr := &tracerImpl{log: logger.New(), saver: saver, routeMatch: map[string]string{http.MethodGet + c.route: "action"}}
			router := mux.NewRouter()
			router.Use(tr.Middleware)
			router.HandleFunc(c.route, func(w http.ResponseWriter, r *http.Request) {}).Methods(http.MethodGet)
			req := httptest.NewRequest(http.MethodGet, c.target, nil)
			req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 1, TenantID: 1}))
			router.ServeHTTP(httptest.NewRecorder(), req)
			if len(saver.tasks) != 1 {
				t.Fatalf("expected one trace, got %d", len(saver.tasks))
			}
			got := saver.tasks[0].Data.ProjectID
			switch {
			case c.want == 0 && got != nil:
				t.Fatalf("expected no project, got %d", *got)
			case c.want != 0 && (got == nil || *got != c.want):
				t.Fatalf("expected project %d, got %v", c.want, got)
			}
		})
	}
}

func serveTraced(route, target string, values map[string]any) []*Task {
	saver := &fakeSaver{}
	tr := &tracerImpl{log: logger.New(), saver: saver, routeMatch: map[string]string{http.MethodGet + route: "action"}}
	router := mux.NewRouter()
	router.Use(tr.Middleware)
	router.HandleFunc(route, func(w http.ResponseWriter, r *http.Request) {}).Methods(http.MethodGet)
	req := httptest.NewRequest(http.MethodGet, target, nil)
	for key, value := range values {
		req = req.WithContext(context.WithValue(req.Context(), key, value))
	}
	router.ServeHTTP(httptest.NewRecorder(), req)
	return saver.tasks
}

func TestMiddlewareRecordsApiKeyRequests(t *testing.T) {
	tasks := serveTraced("/public/{project}/trails", "/public/BcOWD1ZYO3ZtUZA9uNJF/trails", map[string]any{"tenantData": &tenant.Tenant{TenantID: 3, AuthMethod: "jwt"}})
	if len(tasks) != 1 {
		t.Fatalf("expected one trace, got %d", len(tasks))
	}
	got := tasks[0]
	switch {
	case got.UserID != nil:
		t.Fatalf("expected no user, got %d", *got.UserID)
	case got.TenantID != 3:
		t.Fatalf("expected tenant 3, got %d", got.TenantID)
	case got.Auth == nil || *got.Auth != "apiKey":
		t.Fatalf("expected apiKey auth, got %v", got.Auth)
	case got.Data.Action != "action" || got.Data.Endpoint != "/public/BcOWD1ZYO3ZtUZA9uNJF/trails":
		t.Fatalf("unexpected request data %+v", got.Data)
	}
}

func TestMiddlewareRecordsUserRequests(t *testing.T) {
	tasks := serveTraced("/{projectId}/cards", "/7/cards", map[string]any{"userData": &user.User{ID: 4, TenantID: 2, AuthMethod: "jwt"}})
	if len(tasks) != 1 {
		t.Fatalf("expected one trace, got %d", len(tasks))
	}
	got := tasks[0]
	switch {
	case got.UserID == nil || *got.UserID != 4:
		t.Fatalf("expected user 4, got %v", got.UserID)
	case got.TenantID != 2:
		t.Fatalf("expected tenant 2, got %d", got.TenantID)
	case got.Auth == nil || *got.Auth != "jwt":
		t.Fatalf("expected jwt auth, got %v", got.Auth)
	}
}

func TestMiddlewareSkipsUnauthenticatedRequests(t *testing.T) {
	if tasks := serveTraced("/public/trails", "/public/trails", nil); len(tasks) != 0 {
		t.Fatalf("expected no trace, got %d", len(tasks))
	}
}

func TestMiddlewareRecordsApiKeyProject(t *testing.T) {
	cases := []struct {
		name   string
		route  string
		target string
		values map[string]any
		want   uint32
	}{
		{"project key route", "/public/{project}/trails", "/public/BcOWD1ZYO3ZtUZA9uNJF/trails",
			map[string]any{"tenantData": &tenant.Tenant{TenantID: 3}, "apiKeyProjectID": uint32(9)}, 9},
		{"tenant route", "/public/trails", "/public/trails",
			map[string]any{"tenantData": &tenant.Tenant{TenantID: 3}}, 0},
		{"numeric project in path wins", "/{projectId}/cards", "/7/cards",
			map[string]any{"userData": &user.User{ID: 4, TenantID: 2}, "apiKeyProjectID": uint32(9)}, 7},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tasks := serveTraced(c.route, c.target, c.values)
			if len(tasks) != 1 {
				t.Fatalf("expected one trace, got %d", len(tasks))
			}
			got := tasks[0].Data.ProjectID
			switch {
			case c.want == 0 && got != nil:
				t.Fatalf("expected no project, got %d", *got)
			case c.want != 0 && (got == nil || *got != c.want):
				t.Fatalf("expected project %d, got %v", c.want, got)
			}
		})
	}
}
