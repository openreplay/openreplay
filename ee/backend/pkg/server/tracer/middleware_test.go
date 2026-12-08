package tracer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"

	"openreplay/backend/pkg/logger"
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
